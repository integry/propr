import { expect, test } from '@playwright/test';
import type { AgentConfig } from '../src/api/proprTypes';
import { capture, mockConfiguration, piArgon, piAstra, piDiscoveryResponse } from './coding-agents-configuration.fixtures';

test('Pi uses discovery for saved keys and keeps unprobed models selectable on the card', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const pi = {
    id: 'pi-config', type: 'pi', alias: 'pi', enabled: true, dockerImage: 'propr/agent:test',
    configPath: '~/.pi/agent', defaultModel: piAstra,
    supportedModels: [piAstra, piArgon, 'pi-custom/local-model'],
    envVars: { GEMINI_API_KEY: 'fixture-saved-key' },
  } satisfies AgentConfig;
  const discovery = piDiscoveryResponse(pi);
  await mockConfiguration(page, [pi], () => undefined, {
    [`/api/agents/${pi.id}/health`]: {
      agentId: pi.id, status: 'ready', model: piAstra,
      credentials: {
        status: 'ready', provider: 'openai-codex', checkedProvider: 'openai-codex',
        providerStatuses: { 'openai-codex': 'ready', google: 'ready', custom: 'not_ready' },
      },
    },
    [`/api/agents/${pi.id}/discovered-models`]: {
      ...discovery,
      catalog: discovery.catalog.filter(model => pi.supportedModels.includes(model.id)),
    },
  });

  await page.goto('/ai-agents');
  const card = page.getByTestId('ai-agents-configuration-pane').locator('.coding-agent-card');
  await expect(card.getByRole('status')).toHaveText('Ready');
  await card.getByRole('button', { name: 'Expand pi models' }).click();
  await expect(card.getByRole('button', { name: 'Select Local Model from pi in Playground' })).toBeEnabled();
  await capture(page, card, 'pi-card-custom-model');

  await card.getByRole('button', { name: 'Edit models', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Edit models for pi' });
  await expect(editor.getByRole('region', { name: 'OpenAI (ChatGPT subscription)' })).toBeVisible();
  await expect(editor.getByRole('region', { name: 'Google Gemini' })).toHaveCount(0);
  await editor.getByText('Available after login', { exact: true }).click();
  const geminiDefault = editor.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' });
  await expect(geminiDefault).toBeDisabled();
  await expect(geminiDefault).toBeInViewport();
  await capture(page, editor.getByTestId('pi-model-discovery'), 'pi-discovery-saved-key');
});
