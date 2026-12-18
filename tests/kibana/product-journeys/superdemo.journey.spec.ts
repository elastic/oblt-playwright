import { test } from 'oblt-playwright/fixtures/journey-fixtures';
import { deleteAgentBuilderAgent, waitForMetricSamples } from 'oblt-playwright/helpers/api-client';
import { journeyStep } from 'oblt-playwright/helpers/journey-steps';
import type { AgentDefinition } from 'oblt-playwright/pom/pages/agent-builder.page';

const ASSISTANT_RESPONSE_TIMEOUT = 25_000;

// The demo workload's Prometheus can still be starting when the journeys run, and the
// PromQL query needs about a minute of samples per region.
const DATA_WAIT = 10 * 60_000;

// A unique ID keeps a leftover agent from a failed run out of the way of the
// next run, which would otherwise fail on a duplicate agent ID.
const runId = Date.now().toString(36);
const agent: AgentDefinition = {
  id: `hello_world_${runId}`,
  displayName: `Hello World ${runId}`,
  description: 'Test agent',
  instructions: 'When prompted with the phrase "hello world", simply reply "hi"',
};

test.beforeEach(async ({ page }) => {
  await page.goto('/app/observability/overview');
});

test.describe('Agent Builder', () => {
  test.afterEach('Remove the agent', async ({ request, log }) => {
    log.info(`Cleaning up the "${agent.id}" agent`);
    await deleteAgentBuilderAgent(request, agent.id);
  });

  test('Creates, tests, and updates an agent', async ({
    agentBuilderPage,
    notifications,
    sideNav,
  }) => {
    await journeyStep('Create a new agent', async () => {
      await sideNav.clickAgents();
      await agentBuilderPage.openManageAgents();
      await agentBuilderPage.createAgent(agent);
      await agentBuilderPage.filterAgents(agent.displayName);
      await agentBuilderPage.assertAgentListed(agent.id);
    });

    await journeyStep('Test the new agent', async () => {
      await agentBuilderPage.openAgent(agent.displayName);
      await agentBuilderPage.openChatTab();
      await agentBuilderPage.sendPrompt('hello world');
      await agentBuilderPage.assertResponseContains('hi', ASSISTANT_RESPONSE_TIMEOUT);
      await agentBuilderPage.assertResponseCompleted();
    });

    await journeyStep('Update the new agent', async () => {
      await agentBuilderPage.openOverviewTab();
      await agentBuilderPage.updateInstructions(
        'When prompted with the phrase "hello world", simply reply "hi" and nothing else.',
      );
      await Promise.race([
        notifications.assertToast('Agent details updated'),
        notifications.assertErrorAgentDetailsUpdate().then(() => {
          throw new Error('Unable to update agent details');
        }),
      ]);
    });

    await journeyStep('Delete the agent', async () => {
      await agentBuilderPage.openManageAgents();
      await agentBuilderPage.filterAgents(agent.displayName);
      await agentBuilderPage.deleteAgent(agent.id);
      await agentBuilderPage.assertAgentDeleted(agent.id);
    });
  });
});

test.describe('PromQL', () => {
  test('Runs a PromQL query in Discover', async ({ discoverPage, headerBar, log, notifications, sideNav }) => {
    test.setTimeout(test.info().timeout + DATA_WAIT);

    await journeyStep('Wait for the test data', async () => {
      // A retry follows an attempt that has already waited, so it only checks briefly.
      await waitForMetricSamples(
        log,
        'metrics.http_requests_total',
        'region',
        ['trading-na', 'trading-emea'],
        test.info().retry === 0 ? DATA_WAIT : 30_000,
      );
    });

    await journeyStep('Run a PromQL query', async () => {
      await sideNav.clickDiscover();
      await discoverPage.switchToEsqlMode();
      await discoverPage.runEsqlQuery(
        'PROMQL index=metrics-* start=?_tstart end=?_tend step=5m sum by (region) (rate(metrics.http_requests_total[5m]))',
      );
      // Discover keeps showing the previous query's results until the PromQL result
      // arrives, so only the PromQL cell values are a reliable signal that it finished.
      await Promise.race([
        Promise.all([
          discoverPage.assertVisibilityDataGridRowCellValue('trading-na'),
          discoverPage.assertVisibilityDataGridRowCellValue('trading-emea'),
        ]),
        notifications.assertErrorFetchingResource().then(() => {
          throw new Error('Error while fetching resource');
        }),
        discoverPage.assertDiscoverNoResults().then(() => {
          throw new Error('Discover shows no results');
        }),
      ]);
      await discoverPage.assertSearchSettled();
      await headerBar.assertLoadingIndicator();
      await discoverPage.assertVisibilityTotalDocumentsProcessed();
      await discoverPage.assertVisibilityCanvas();
    });
  });
});
