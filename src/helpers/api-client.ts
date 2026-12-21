import {
  APIRequestContext,
  expect
} from '@playwright/test';
import { Logger } from 'winston';
import {
  ABSOLUTE_TIME_RANGE,
  API_KEY,
  ELASTICSEARCH_HOST,
  END_DATE,
  START_DATE,
  TIME_UNIT,
  TIME_VALUE,
} from '../env';

/**
 * Custom fetch wrapper for Elasticsearch requests.
 * Bypasses TLS certificate verification for local development
 * (e.g. self-signed certificates on localhost).
 */
function isLocalHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

export async function esFetch(url: string, options: RequestInit = {}): Promise<Response> {
  if (isLocalHost(url)) {
    const original = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      return await fetch(url, options);
    } finally {
      if (original === undefined) {
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      } else {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = original;
      }
    }
  }
  return fetch(url, options);
}

function kibanaDefaultHeaders(): Record<string, string> {
  return {
    accept: 'application/json',
    Authorization: `ApiKey ${API_KEY}`,
    'Content-Type': 'application/json;charset=UTF-8',
    'kbn-xsrf': 'true',
    'x-elastic-internal-origin': 'kibana',
  };
}

function esDefaultHeaders(): Record<string, string> {
  return {
    "accept": "*/*",
    "Authorization": `ApiKey ${API_KEY}`,
    "Content-Type": "application/json",
    "kbn-xsrf": "reporting"
  };
}

export async function getHostData(request: APIRequestContext) {
  const currentTime: number = Date.now();
  const startTime: number = currentTime - 86400000;

  const response = await request.post('api/metrics/snapshot', {
    headers: kibanaDefaultHeaders(),
    data: {
      "filterQuery": "",
      "metrics": [{ "type": "memory" }],
      "nodeType": "host",
      "sourceId": "default",
      "accountId": "",
      "region": "",
      "groupBy": [],
      "timerange": { "interval": "1m", "to": currentTime, "from": startTime, "lookbackSize": 5 },
      "includeTimeseries": true,
      "dropPartialBuckets": true
    }
  });
  expect(response.status()).toBe(200);
  return await response.json();
}

export async function getPodData(request: APIRequestContext) {
  const currentTime: number = Date.now();
  const startTime: number = currentTime - 86400000;

  const response = await request.post('api/metrics/snapshot', {
    headers: kibanaDefaultHeaders(),
    data: {
      "filterQuery": "",
      "metrics": [{ "type": "cpu" }],
      "nodeType": "pod",
      "sourceId": "default",
      "accountId": "",
      "region": "",
      "groupBy": [],
      "timerange": { "interval": "1m", "to": currentTime, "from": startTime, "lookbackSize": 5 },
      "includeTimeseries": true,
      "dropPartialBuckets": true
    }
  })
  expect(response.status()).toBe(200);
  return await response.json();
}

export async function checkApmData(request: APIRequestContext): Promise<boolean> {
  const response = await request.get('internal/apm/has_data', {
    headers: kibanaDefaultHeaders(),
    data: {}
  })
  expect(response.status()).toBe(200);
  const body = await response.json();
  return body.hasData;
}

export async function fetchClusterData() {
  const jsonDataCluster: object = await esFetch(ELASTICSEARCH_HOST, {
    method: 'GET',
    headers: esDefaultHeaders()
  }).then(response => {
    if (!response.ok) {
      throw new Error(response.statusText);
    }
    return response.text();
  }).then(json => {
    return JSON.parse(json);
  });
  return jsonDataCluster;
}

export async function getDocCount() {
  const indices: string[] = [
    `apm-*,logs-*.otel-*,logs-apm*,metrics-*.otel-*,metrics-apm*,traces-*.otel-*,traces-apm*`,
    `logs-*`,
    `metrics-*`
  ];

  const count: {
    apm: number;
    logs: number;
    metrics: number;
  } = {
    apm: 0,
    logs: 0,
    metrics: 0
  };

  let request_body: object;

  if (ABSOLUTE_TIME_RANGE) {
    request_body = {
      "query": {
        "range": {
          "@timestamp": {
            "gte": `${START_DATE}`,
            "lt": `${END_DATE}`,
            "format": "strict_date_optional_time||epoch_millis"
          }
        }
      }
    }
  } else {
    request_body = {
      "query": {
        "range": {
          "@timestamp": {
            "gte": `now-${TIME_VALUE}${TIME_UNIT.charAt(0).toLowerCase()}/${TIME_UNIT.charAt(0).toLowerCase()}`,
            "lt": "now"
          }
        }
      }
    }
  }

  const fetchPromises = indices.map(async (item) => {
    const url = `${ELASTICSEARCH_HOST}/${item}/_count`;
    const response = await esFetch(url, {
      method: 'POST',
      headers: esDefaultHeaders(),
      body: JSON.stringify(request_body)
    });

    if (!response.ok) {
      throw new Error(response.statusText);
    }

    const jsonDataNode = JSON.parse(await response.text());

    switch (item) {
      case `apm-*,logs-*.otel-*,logs-apm*,metrics-*.otel-*,metrics-apm*,traces-*.otel-*,traces-apm*`:
        count.apm = jsonDataNode.count;
        break;
      case `logs-*`:
        count.logs = jsonDataNode.count;
        break;
      case `metrics-*`:
        count.metrics = jsonDataNode.count;
        break;
    }
  });

  await Promise.all(fetchPromises);
  return count;
}

/**
 * Waits until every value of `label` has a `metric` sample between 1 and 5 minutes old.
 * Polls Elasticsearch, not Kibana, so a Kibana or query engine failure can't pass for
 * missing data.
 */
export async function waitForMetricSamples(
  log: Logger,
  metric: string,
  label: string,
  values: string[],
  timeout: number,
): Promise<void> {
  await expect(async () => {
    const response = await esFetch(`${ELASTICSEARCH_HOST}/metrics-*/_search`, {
      method: 'POST',
      headers: esDefaultHeaders(),
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        size: 0,
        query: {
          bool: {
            filter: [
              { exists: { field: metric } },
              { terms: { [label]: values } },
              { range: { '@timestamp': { gte: 'now-5m', lte: 'now-1m' } } },
            ],
          },
        },
        aggs: { found: { terms: { field: label, size: values.length } } },
      }),
    });
    if (!response.ok) {
      throw new Error(`Elasticsearch search failed: ${response.status} ${response.statusText}`);
    }

    const result = (await response.json()) as {
      _shards: { total: number };
      aggregations: { found: { buckets: { key: string }[] } };
    };
    // Elasticsearch silently drops wildcard indices an API key can't read, which
    // would otherwise look like missing data.
    if (result._shards.total === 0) {
      throw new Error('metrics-* matched no readable indices');
    }

    const found = new Set(result.aggregations.found.buckets.map((b) => b.key));
    const missing = values.filter((value) => !found.has(value));
    if (missing.length > 0) {
      log.info(`Waiting for test data: ${missing.join(', ')}`);
      throw new Error(`Test data not ready: no ${metric} samples from 1–5 minutes ago for ${missing.join(', ')}`);
    }
  }).toPass({ timeout, intervals: [15_000] });
}

export async function getCacheStats() {
  const url = `${ELASTICSEARCH_HOST}/_searchable_snapshots/cache/stats?human`;
  const response = await esFetch(url, {
    method: 'GET',
    headers: esDefaultHeaders()
  });
  if (!response.ok) {
    throw new Error(response.statusText);
  }
  const jsonDataNode = JSON.parse(await response.text());
  return jsonDataNode;
}

async function deleteAgentBuilderObject(
  request: APIRequestContext,
  path: string,
  description: string,
): Promise<void> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'kbn-xsrf': 'true',
    'x-elastic-internal-origin': 'kibana',
  };
  if (API_KEY) {
    headers.Authorization = `ApiKey ${API_KEY}`;
  }

  const response = await request.delete(path, { headers });

  if (response.status() === 404) {
    return;
  }
  if (!response.ok()) {
    throw new Error(
      `Failed to delete ${description}. Status: ${response.status()} ${await response.text()}`,
    );
  }
}

export async function deleteAgentBuilderAgent(request: APIRequestContext, id: string): Promise<void> {
  await deleteAgentBuilderObject(request, `/api/agent_builder/agents/${id}`, `agent "${id}"`);
}

export async function deleteAgentBuilderConversation(request: APIRequestContext, id: string): Promise<void> {
  await deleteAgentBuilderObject(request, `/api/agent_builder/conversations/${id}`, `conversation "${id}"`);
}

export type DataView = {
  name: string;
  pattern: string;
  timestampField: string;
};

export async function listDataViews(request: APIRequestContext): Promise<any[]> {
  const response = await request.get('/api/data_views', { headers: kibanaDefaultHeaders() });
  expect(response.status()).toBe(200);
  const payload = await response.json();
  return payload.data_view;
}

export async function createDataView(
  request: APIRequestContext,
  spec: DataView,
): Promise<any> {
  const response = await request.post('/api/data_views/data_view', {
    headers: kibanaDefaultHeaders(),
    data: {
      data_view: {
        name: spec.name,
        title: spec.pattern,
        timeFieldName: spec.timestampField,
      },
      override: false,
    },
  });

  if (response.status() !== 200) {
    throw new Error(`Failed to create data view "${spec.name}". Status: ${response.status()}`);
  }
  
  const payload = await response.json();
  return payload.data_view ?? payload;
}

export async function ensureDataViews(
  request: APIRequestContext,
  specs: DataView[],
  log?: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<{ existing: any[]; created: DataView[] }> {
  const created: DataView[] = [];
  let existing = await listDataViews(request);
  const existingNames = new Set(existing.map(v => v.name?.trim()));

  for (const spec of specs) {
    if (existingNames.has(spec.name.trim())) {
      log?.info?.(`Data view already exists: "${spec.name}"`);
      continue;
    }

    log?.warn?.(`Creating data view: "${spec.name}"`);
    try {
      await createDataView(request, spec);
      created.push(spec);
      existingNames.add(spec.name.trim());
    } catch (e) {
      existing = await listDataViews(request);
      if (existing.some(v => v.name?.trim() === spec.name.trim())) {
        log?.info?.(`Data view appeared after create attempt: "${spec.name}"`);
        continue;
      }
      throw e;
    }
  }

  return { existing: await listDataViews(request), created };
}
