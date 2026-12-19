import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePluginManifest, publicPluginManifest, PLUGIN_PERMISSION_DESCRIPTIONS, type PluginManifestInput } from '../src/plugins.js';
import { parseAgentRunnerDefinitions } from '../src/agentRunners.js';
import { parseProviderRunnerConfig, providerMachinesMax } from '../src/pluginRunnerProviders.js';
import {
  parsePluginRunnerListResult, parsePluginRunnerPriceResult, parsePluginRunnerProvisionResult, parsePluginRunnerStatusResult,
} from '../src/pluginSdk.js';

const provider = () => ({
  id: 'vm', name: 'Acme VM', mode: 'host' as const,
  settings: { type: 'object' as const, properties: {
    region: { type: 'string' as const, label: 'Region', optionsFrom: 'regions' },
    size: { type: 'string' as const, label: 'Machine size', default: 'small' },
  }, required: ['region'] },
  handlers: { provision: 'provisionVm', status: 'vmStatus', destroy: 'destroyVm', list: 'listVms', price: 'vmPrice' },
  capabilities: { add: ['restricted-network' as const], remove: [] },
  machine: { size: 'size', region: 'region' },
});
const manifest = (changes: Partial<PluginManifestInput> = {}): PluginManifestInput => ({
  manifestVersion: 1, id: 'acme-cloud', name: 'Acme Cloud', description: 'Runs ProPR runners on Acme Cloud.', version: '1.0.0',
  category: 'other', homepage: 'https://acme.example.com', icon: 'icon.svg', permissions: ['runners.provision'],
  connections: [{ type: 'token', name: 'api-token', label: 'API token', help: 'Create an API token.', helpUrl: 'https://acme.example.com/tokens', required: true }],
  outboundHosts: ['api.acme.example.com'],
  contributes: { runnerProviders: [provider()] },
  ...changes,
});

test('a manifest declares runner providers with a mode, settings, handlers and capabilities', () => {
  const result = parsePluginManifest(manifest());
  assert.ok(result.ok, result.ok ? '' : result.errors.join('\n'));
  const [parsed] = result.manifest.contributes.runnerProviders;
  assert.equal(parsed.mode, 'host');
  assert.deepEqual(parsed.capabilities, { add: ['restricted-network'], remove: [] });
  assert.equal(parsed.handlers.list, 'listVms');
  const view = publicPluginManifest(result.manifest);
  assert.deepEqual(view.contributes.runnerProviders[0], {
    id: 'vm', name: 'Acme VM', mode: 'host', settings: parsed.settings, capabilities: { add: ['restricted-network'], remove: [] }, priced: true,
  });
  assert.ok(!JSON.stringify(view.contributes.runnerProviders).includes('provisionVm'), 'handler names are not shown');
  // The install review shows what the permission means.
  assert.match(view.permissions.find(p => p.name === 'runners.provision')!.description, /billable machines.*repository and agent credentials/);
  assert.match(PLUGIN_PERMISSION_DESCRIPTIONS['runners.provision'], /billable/);
});

test('the manifest check refuses runner providers it cannot run safely', () => {
  const errors = (input: PluginManifestInput) => {
    const result = parsePluginManifest(input);
    return result.ok ? [] : result.errors;
  };
  assert.match(errors(manifest({ permissions: [] })).join('\n'), /need the runners\.provision permission/);
  assert.match(errors(manifest({ contributes: {} })).join('\n'), /runners\.provision permission is for plugins that contribute runner providers/);
  assert.match(errors(manifest({ outboundHosts: [] })).join('\n'), /list its hosts in outboundHosts/);
  const sameHandler = { ...provider(), handlers: { ...provider().handlers, destroy: 'provisionVm' } };
  assert.match(errors(manifest({ contributes: { runnerProviders: [sameHandler] } })).join('\n'), /uses handler provisionVm for more than one role/);
  const listSetting = { ...provider(), settings: { type: 'object' as const, properties: { tags: { type: 'array' as const, label: 'Tags', items: { type: 'string' as const } } }, required: [] }, machine: undefined, handlers: { ...provider().handlers, price: undefined } };
  assert.match(errors(manifest({ contributes: { runnerProviders: [listSetting] } })).join('\n'), /runner settings are strings, numbers or booleans/);
  const unpriced = { ...provider(), machine: undefined };
  assert.match(errors(manifest({ contributes: { runnerProviders: [unpriced] } })).join('\n'), /name the machine size setting/);
  const unknownSize = { ...provider(), machine: { size: 'missing' } };
  assert.match(errors(manifest({ contributes: { runnerProviders: [unknownSize] } })).join('\n'), /prices by setting missing, which it does not define/);
  // A size of several settings: string and number settings, each named once; the region stays a string setting.
  const sized = (size: string[], cpus: object = { type: 'number' as const, label: 'CPUs', integer: true }) => ({ ...provider(), settings: { ...provider().settings,
    properties: { ...provider().settings.properties, cpus, debug: { type: 'boolean' as const, label: 'Debug' } } }, machine: { size, region: 'region' } });
  assert.deepEqual(errors(manifest({ contributes: { runnerProviders: [sized(['size', 'cpus'])] } })), []);
  assert.match(errors(manifest({ contributes: { runnerProviders: [sized(['size', 'debug'])] } })).join('\n'), /prices by setting debug, which is not a string or number setting/);
  assert.match(errors(manifest({ contributes: { runnerProviders: [sized(['size', 'size'])] } })).join('\n'), /names setting size more than once in machine\.size/);
  assert.match(errors(manifest({ contributes: { runnerProviders: [{ ...provider(), machine: { size: 'cpus' } }] } })).join('\n'), /does not define/);
  const numberSize = { ...sized(['size']), machine: { size: 'cpus', region: 'region' } };
  assert.match(errors(manifest({ contributes: { runnerProviders: [numberSize] } })).join('\n'), /prices by setting cpus, which is not a string setting/, 'a single size setting stays a string');
  assert.ok(errors(manifest({ contributes: { runnerProviders: [sized([])] } })).length, 'an empty size list');
  const badMode = { ...provider(), mode: 'cluster' };
  assert.ok(errors(manifest({ contributes: { runnerProviders: [badMode as never] } })).length);
  const twice = { ...provider(), capabilities: { add: ['restricted-network' as const], remove: ['restricted-network' as const] } };
  assert.match(errors(manifest({ contributes: { runnerProviders: [twice] } })).join('\n'), /lists capability restricted-network more than once/);
  assert.match(errors(manifest({ contributes: { runnerProviders: [provider(), provider()] } })).join('\n'), /Duplicate runner provider id vm/);
});

test('a provider-backed runner definition needs a provider and scaling limits', () => {
  const ok = parseAgentRunnerDefinitions([{ id: 'cloud', kind: 'plugin', limit: 4, settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, minWarm: 1, 'provider.region': 'eu' } }]);
  assert.deepEqual(ok.errors, []);
  const parsed = parseProviderRunnerConfig(ok.runners[0].settings);
  assert.ok('config' in parsed);
  assert.deepEqual(parsed.config, { plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, runsPerMachine: 2, minWarm: 1, idleMs: 600_000, joinTimeoutMs: 600_000, settings: { region: 'eu' } });
  for (const [settings, pattern] of [
    [{ provider: 'vm', maxMachines: 1 }, /settings\.plugin/],
    [{ plugin: 'acme-cloud', maxMachines: 1 }, /settings\.provider/],
    [{ plugin: 'acme-cloud', provider: 'vm' }, /maxMachines/],
    [{ plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, minWarm: 3 }, /minWarm/],
    [{ plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, idleSeconds: 5 }, /idleSeconds/],
  ] as const) {
    const result = parseAgentRunnerDefinitions([{ id: 'cloud', kind: 'plugin', settings }]);
    assert.equal(result.runners.length, 0);
    assert.match(result.errors.join('\n'), pattern);
  }
  assert.equal(providerMachinesMax({}), 10);
  assert.equal(providerMachinesMax({ PROPR_PROVIDER_MACHINES_MAX: '3' }), 3);
  assert.equal(providerMachinesMax({ PROPR_PROVIDER_MACHINES_MAX: 'many' }), 10);
});

test('provider handler results are checked before core acts on them', () => {
  assert.deepEqual(parsePluginRunnerProvisionResult({ machineId: 'm-1' }), { machineId: 'm-1', state: 'starting' });
  assert.equal(parsePluginRunnerProvisionResult({ machineId: '' }), null);
  assert.equal(parsePluginRunnerProvisionResult('m-1'), null);
  assert.deepEqual(parsePluginRunnerStatusResult({ state: 'gone' }), { state: 'gone' });
  assert.equal(parsePluginRunnerStatusResult({ state: 'exploded' }), null);
  assert.deepEqual(parsePluginRunnerListResult({ machines: [{ machineId: 'm-1', tags: { 'propr-instance': 'i', n: 1 } }] }), [{ machineId: 'm-1', tags: { 'propr-instance': 'i' } }]);
  assert.equal(parsePluginRunnerListResult({ machines: [{ tags: {} }] }), null);
  assert.deepEqual(parsePluginRunnerPriceResult({ perHourUsd: 0.12 }), { perHourUsd: 0.12 });
  assert.equal(parsePluginRunnerPriceResult({ perHourUsd: -1 }), null);
  assert.equal(parsePluginRunnerPriceResult({}), null);
});
