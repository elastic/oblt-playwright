import { Logger } from 'winston';
import { REPORT_CLUSTER_API_KEY, REPORT_CLUSTER_KIBANA } from '../env';

/*
Failure screenshots are hosted in the reporting cluster's Kibana through the
Files plugin and get a public share link.
*/

const SHARE_VALIDITY_DAYS = 14;

// One deadline for the whole upload. Without it an unresponsive reporting
// cluster stalls fixture teardown and the JSON report is never written.
const UPLOAD_TIMEOUT_MS = 30_000;

async function kibanaRequest<T>(
  method: string,
  path: string,
  body: object | Buffer,
  signal: AbortSignal,
  contentType = 'application/json',
): Promise<T> {
  const isBlob = Buffer.isBuffer(body);
  let response: Response;
  try {
    response = await fetch(`${REPORT_CLUSTER_KIBANA}${path}`, {
      method,
      signal,
      headers: {
        Authorization: `ApiKey ${REPORT_CLUSTER_API_KEY}`,
        'kbn-xsrf': 'true',
        'x-elastic-internal-origin': 'oblt-playwright',
        'Content-Type': isBlob ? contentType : 'application/json',
      },
      body: isBlob ? new Uint8Array(body) : JSON.stringify(body),
    });
  } catch (error) {
    // Names the call that failed; a bare timeout does not say which of the
    // three it was. The host is left out, as it is everywhere else in reports.
    throw new Error(`${method} ${path} failed: ${String(error)}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(`${method} ${path} returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

// Returns the public URL of the uploaded screenshot, or undefined if the upload failed.
export async function uploadScreenshot(
  log: Logger,
  png: Buffer,
  fileName: string,
): Promise<string | undefined> {
  if (!REPORT_CLUSTER_KIBANA) {
    return undefined;
  }

  const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);

  try {
    const created = await kibanaRequest<{ file: { id: string } }>(
      'POST',
      '/api/files/files/defaultImage',
      { name: fileName, mimeType: 'image/png' },
      signal,
    );

    await kibanaRequest('PUT', `/api/files/files/defaultImage/${created.file.id}/blob`, png, signal, 'image/png');

    const shared = await kibanaRequest<{ token: string }>(
      'POST',
      `/api/files/shares/defaultImage/${created.file.id}`,
      { validUntil: Date.now() + SHARE_VALIDITY_DAYS * 24 * 60 * 60 * 1000 },
      signal,
    );

    return `${REPORT_CLUSTER_KIBANA}/api/files/public/blob/${fileName}.png?token=${shared.token}`;
  } catch (error) {
    log.warn(`Could not upload ${fileName}.png: ${String(error)}`);
    return undefined;
  }
}
