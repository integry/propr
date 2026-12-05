import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { resolveExtensionSet, type PluginManifest } from '@propr/shared';
import { getOfficialPlugin, loadPluginHandlers } from '../../plugins/src/index.js';
import { extensionTestResources } from './helpers/extensionTestResources.js';
import { ENVIRONMENT, FIXTURE_REGISTRY, recordingBackend } from './helpers/pluginHandlerFixture.js';
import { up as identityMigration } from '../src/db/migrations/20261013210000_extension_profiles.js';
import { up as grantMigration } from '../src/db/migrations/20261013220000_extension_grant_network.js';
import { up as libraryMigration } from '../src/db/migrations/20261113000000_extension_library.js';
import { up as oauthMigration } from '../src/db/migrations/20261113120000_extension_oauth.js';
import { up as pluginMigration } from '../src/db/migrations/20261114000000_plugin_installations.js';
import { up as stateMigration } from '../src/db/migrations/20261114180000_plugin_state.js';
import { up as journalMigration } from '../src/db/migrations/20261112160000_create_repository_events.js';
import { up as taskDomainMigration } from '../src/db/migrations/20261114120000_add_task_repository_event_domain.js';
import { up as deliveriesMigration } from '../src/db/migrations/20261115000000_plugin_event_deliveries.js';
import { up as webhookKeysMigration } from '../src/db/migrations/20261116000000_plugin_webhook_keys.js';
import { up as commandSettingsMigration } from '../src/db/migrations/20261116120000_plugin_command_settings.js';
import { PluginError, PluginStore } from '../src/plugins/pluginStore.js';
import { authorizePluginCommandWrite, matchPluginCommand, resolvePluginCommand, type PluginCommandRequest } from '../src/plugins/pluginCommands.js';
import { consumePluginCommandWriteGrant, discardPluginCommandWriteGrant } from '../src/plugins/pluginCommandSettings.js';
import { PluginCommandRunner, enqueuePluginCommandDelivery } from '../src/plugins/pluginCommandDeliveries.js';
import { listPluginActivity, prunePluginDeliveries } from '../src/plugins/pluginDeliveries.js';
import { pluginStateStore } from '../src/plugins/pluginStateStore.js';

const ONE = 'fixture-deploy-one';
const TWO = 'fixture-deploy-two';
const fixtureManifest = (id: string): PluginManifest => getOfficialPlugin(id, { root: FIXTURE_REGISTRY, includeDevelopment: true })!.manifest;

async function fixture(t: TestContext, manifests: PluginManifest[] = [fixtureManifest(ONE), fixtureManifest(TWO)]) {
  const database = extensionTestResources(t).database();
  await database.schema.createTable('instance_members', c => { c.string('github_user_id').primary(); c.string('role'); });
  await database('instance_members').insert([{ github_user_id: '1', role: 'admin' }, { github_user_id: '2', role: 'member' }]);
  await database.schema.createTable('agent_definitions', c => { c.string('id').primary(); c.string('name'); });
  for (const migrate of [identityMigration, grantMigration, libraryMigration, oauthMigration, pluginMigration, stateMigration, journalMigration, taskDomainMigration, deliveriesMigration, webhookKeysMigration, commandSettingsMigration]) await migrate(database);
  const catalog = async () => manifests;
  const store = new PluginStore(database, ENVIRONMENT, catalog);
  const enable = async (id: string) => { await store.install('1', id); return store.setEnabled('1', id, true); };
  const writers = new Set<string>(['maintainer']);
  const permissionChecks: string[] = [];
  const deps = {
    database, catalog, library: async () => (await store.library.head()).snapshot,
    writePermission: async (repository: string, login: string) => { permissionChecks.push(`${repository}:${login}`); return writers.has(login); },
  };
  const request = (body: string, overrides: Partial<PluginCommandRequest> = {}): PluginCommandRequest => ({ body, repository: 'owner/app', target: 'pull_request', author: 'maintainer', number: 42, ...overrides });
  const resolve = (body: string, overrides: Partial<PluginCommandRequest> = {}) => resolvePluginCommand(request(body, overrides), deps);
  const match = (body: string, overrides: Partial<PluginCommandRequest> = {}) => matchPluginCommand(request(body, overrides), deps);
  const managed = async (id: string, item: string) => (await store.library.head()).snapshot.servers.find(s => s.managedBy?.plugin === id && s.managedBy.item === item)!;
  const audit = async (id: string) => (await store.get('1', id)).audit.map(event => ({ action: event.action, detail: event.detail }));
  return { database, store, catalog, enable, resolve, match, deps, managed, audit, permissionChecks };
}

test('a needsWrite command is refused until an administrator allows it, and then only for commenters with write permission', async t => {
  const f = await fixture(t);
  await f.enable(ONE);

  const off = await f.resolve('/deploy-one-release v2');
  assert.equal(off.status, 'refused');
  if (off.status === 'refused') assert.match(off.message, /an administrator has not allowed it: "Allow this command to use write access" is off for \/deploy-one-release on the Plugins page\. Nothing was started\.$/);
  assert.deepEqual(f.permissionChecks, [], 'the switch is checked before GitHub is asked');
  assert.equal(await f.database('plugin_command_write_grants').count({ n: '*' }).first().then(r => Number(r?.n)), 0);

  const view = await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  assert.deepEqual(view.commands?.find(c => c.name === 'deploy-one-release'), { name: 'deploy-one-release', needsWrite: true, writeAllowed: true, writeChangedBy: '1', writeChangedAt: view.commands?.find(c => c.name === 'deploy-one-release')?.writeChangedAt });

  const outsider = await f.resolve('/deploy-one-release v2', { author: 'drive-by' });
  assert.equal(outsider.status, 'refused');
  if (outsider.status === 'refused') assert.match(outsider.message, /needs write access: only people with write permission on owner\/app can run it\. Nothing was started\.$/);
  assert.deepEqual(f.permissionChecks, ['owner/app:drive-by']);

  const allowed = await f.resolve('/deploy-one-release v2');
  assert.equal(allowed.status, 'resolved');
  if (allowed.status !== 'resolved') return;
  const writeServer = await f.managed(ONE, 'deploy-one-api');
  const readServer = await f.managed(ONE, 'deploy-one-docs');
  assert.deepEqual(allowed.run.extensions.servers.sort(), [writeServer.name, readServer.name].sort(), 'both servers the command names are added');
  assert.deepEqual(allowed.run.writeGrant && { ...allowed.run.writeGrant, id: 'id' }, { id: 'id', repository: 'owner/app', number: 42, servers: [writeServer.name] }, 'the grant covers the write server only');

  // Switching it off again refuses the next comment.
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', false);
  assert.equal((await f.resolve('/deploy-one-release')).status, 'refused');
  assert.deepEqual((await f.audit(ONE)).filter(e => e.action === 'set_command_write').map(e => e.detail), [
    { command: 'deploy-one-release', allowWrite: false, previous: true, revokedGrants: 1 },
    { command: 'deploy-one-release', allowWrite: true, previous: false },
  ]);
});

test('matching a needsWrite command reads no permission and creates no grant; authorizing it, after intake claimed the comment, does both', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  const grants = async () => Number((await f.database('plugin_command_write_grants').count({ n: '*' }).first())?.n);

  // Comment intake matches before it claims the comment: a redelivered or gate-refused comment stops here.
  const matched = await f.match('/deploy-one-release v2');
  assert.equal(matched.status, 'resolved');
  if (matched.status !== 'resolved') return;
  const writeServer = await f.managed(ONE, 'deploy-one-api');
  assert.deepEqual(matched.pendingWrite, { repository: 'owner/app', number: 42, author: 'maintainer', servers: [writeServer.name] });
  assert.equal(matched.run.writeGrant, undefined);
  assert.deepEqual(f.permissionChecks, [], 'GitHub is not asked');
  assert.equal(await grants(), 0, 'no grant row');

  const authorized = await authorizePluginCommandWrite(matched, f.deps);
  assert.equal(authorized.status, 'resolved');
  if (authorized.status !== 'resolved') return;
  assert.deepEqual(authorized.run.writeGrant && { ...authorized.run.writeGrant, id: 'id' }, { id: 'id', repository: 'owner/app', number: 42, servers: [writeServer.name] });
  assert.equal('pendingWrite' in authorized, false);
  assert.deepEqual(f.permissionChecks, ['owner/app:maintainer']);
  assert.equal(await grants(), 1);

  // A commenter without write permission is refused at authorization, with no grant.
  const outsider = await authorizePluginCommandWrite(await f.match('/deploy-one-release', { author: 'drive-by' }), f.deps);
  assert.equal(outsider.status, 'refused');
  if (outsider.status === 'refused') assert.match(outsider.message, /^\/deploy-one-release of the .+ plugin needs write access: only people with write permission on owner\/app can run it\. Nothing was started\.$/);
  assert.equal(await grants(), 1);
  // Anything else passes through unchanged, without a permission read.
  const refused = { status: 'refused' as const, pluginId: ONE, pluginName: 'One', command: 'deploy-one-release', message: 'no' };
  assert.equal(await authorizePluginCommandWrite(refused, f.deps), refused);
  assert.deepEqual(f.permissionChecks, ['owner/app:maintainer', 'owner/app:drive-by']);
});

test('the write grant is consumed once, by the run it was made for: a retry or a later run gets none', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  const resolved = await f.resolve('/deploy-one-release');
  assert.equal(resolved.status, 'resolved');
  if (resolved.status !== 'resolved') return;
  const grant = resolved.run.writeGrant!;
  const scope = { pluginId: ONE, command: 'deploy-one-release', repository: 'Owner/App', number: 42 };
  assert.equal(await consumePluginCommandWriteGrant(f.database, grant.id, { ...scope, number: 43, taskId: 'other-pr' }), null, 'bound to its pull request');
  assert.equal(await consumePluginCommandWriteGrant(f.database, grant.id, { ...scope, command: 'deploy-one', taskId: 'other' }), null, 'bound to its command');
  assert.deepEqual(await consumePluginCommandWriteGrant(f.database, grant.id, { ...scope, taskId: 'task-1' }), grant.servers);
  assert.equal(await consumePluginCommandWriteGrant(f.database, grant.id, { ...scope, taskId: 'task-1-retry' }), null, 'a retry of the run');
  assert.equal(await consumePluginCommandWriteGrant(f.database, grant.id, { ...scope, taskId: 'later-followup' }), null, 'a later follow-up');
  const row = await f.database('plugin_command_write_grants').where({ id: grant.id }).first();
  assert.equal(row.consumed_by, 'task-1');
  // An expired grant is refused too.
  const late = await f.resolve('/deploy-one-release');
  if (late.status !== 'resolved') return assert.fail('resolved');
  assert.equal(await consumePluginCommandWriteGrant(f.database, late.run.writeGrant!.id, { ...scope, taskId: 'task-2' }, Date.now() + 25 * 60 * 60 * 1000), null);
});

test('switching a command\'s write access off revokes its accepted, unstarted grants: the queued run starts with read servers only, even after the switch is on again', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.enable(TWO);
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  await f.store.setCommandWrite('1', TWO, 'deploy-two-release', true);
  const scope = { pluginId: ONE, command: 'deploy-one-release', repository: 'owner/app', number: 42 };
  const accept = async (body = '/deploy-one-release') => {
    const resolved = await f.resolve(body);
    if (resolved.status !== 'resolved' || !resolved.run.writeGrant) return assert.fail('accepted with a write grant');
    return resolved.run.writeGrant;
  };
  const row = (id: string) => f.database('plugin_command_write_grants').where({ id }).first();

  // Accepted, then switched off before the job starts: the first redemption gets nothing.
  const queued = await accept();
  const started = await accept();
  assert.deepEqual(await consumePluginCommandWriteGrant(f.database, started.id, { ...scope, taskId: 'already-running' }), started.servers);
  const otherCommand = await accept('/deploy-two-release');
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', false);
  assert.equal(await row(queued.id), undefined, 'the unused grant is deleted with the switch-off');
  assert.equal(await consumePluginCommandWriteGrant(f.database, queued.id, { ...scope, taskId: 'queued-run' }), null);
  assert.equal((await row(started.id)).consumed_by, 'already-running', 'a consumed grant stays as the record of its run');
  assert.ok(await row(otherCommand.id), 'another command\'s grant is untouched');
  assert.deepEqual((await f.audit(ONE)).find(e => e.action === 'set_command_write')?.detail, { command: 'deploy-one-release', allowWrite: false, previous: true, revokedGrants: 1 });

  // Accepted, switched off, then on again: the grant accepted before the switch-off stays revoked.
  const beforeOff = await accept().catch(() => null);
  assert.equal(beforeOff, null, 'refused while off');
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  const again = await accept();
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', false);
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  assert.equal(await consumePluginCommandWriteGrant(f.database, again.id, { ...scope, taskId: 'queued-run-2' }), null, 'switching on again does not restore it');
  // A command accepted after the switch is on again gets its own working grant.
  const fresh = await accept();
  assert.deepEqual(await consumePluginCommandWriteGrant(f.database, fresh.id, { ...scope, taskId: 'fresh-run' }), fresh.servers);
});

test('a switch-off while intake checks the commenter\'s permission refuses the command with no grant, and a grant is never redeemed while the switch is off', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  const grants = async () => Number((await f.database('plugin_command_write_grants').count({ n: '*' }).first())?.n);
  const matched = await f.match('/deploy-one-release');
  assert.equal(matched.status, 'resolved');
  // The administrator switches it off while GitHub is being asked about the commenter.
  const racing = { ...f.deps, writePermission: async () => { await f.store.setCommandWrite('1', ONE, 'deploy-one-release', false); return true; } };
  const outcome = await authorizePluginCommandWrite(matched, racing);
  assert.equal(outcome.status, 'refused');
  if (outcome.status === 'refused') assert.match(outcome.message, /an administrator has not allowed it: "Allow this command to use write access" is off for \/deploy-one-release on the Plugins page\. Nothing was started\.$/);
  assert.equal(await grants(), 0);

  // Redemption itself requires the switch to be on, whatever row is left.
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  const accepted = await f.resolve('/deploy-one-release');
  if (accepted.status !== 'resolved') return assert.fail('resolved');
  await f.database('plugin_command_settings').where({ plugin_id: ONE, command: 'deploy-one-release' }).update({ allow_write: false });
  const scope = { pluginId: ONE, command: 'deploy-one-release', repository: 'owner/app', number: 42 };
  assert.equal(await consumePluginCommandWriteGrant(f.database, accepted.run.writeGrant!.id, { ...scope, taskId: 'run' }), null);
});

test('an unused write grant of a command that was not queued is deleted; a consumed grant stays as the record of its run', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  const unused = await f.resolve('/deploy-one-release');
  const used = await f.resolve('/deploy-one-release');
  if (unused.status !== 'resolved' || used.status !== 'resolved') return assert.fail('resolved');
  const scope = { pluginId: ONE, command: 'deploy-one-release', repository: 'Owner/App', number: 42 };
  assert.equal(await discardPluginCommandWriteGrant(f.database, unused.run.writeGrant!.id), true);
  assert.equal(await f.database('plugin_command_write_grants').where({ id: unused.run.writeGrant!.id }).first(), undefined);
  assert.equal(await consumePluginCommandWriteGrant(f.database, unused.run.writeGrant!.id, { ...scope, taskId: 'late' }), null, 'a deleted grant authorizes nothing');
  assert.deepEqual(await consumePluginCommandWriteGrant(f.database, used.run.writeGrant!.id, { ...scope, taskId: 'task-1' }), used.run.writeGrant!.servers);
  assert.equal(await discardPluginCommandWriteGrant(f.database, used.run.writeGrant!.id), false);
  assert.equal((await f.database('plugin_command_write_grants').where({ id: used.run.writeGrant!.id }).first()).consumed_by, 'task-1');
});

test('with the grant the run resolves exactly the plugin\'s write server; other write servers stay out', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.enable(TWO);
  await f.store.setCommandWrite('1', ONE, 'deploy-one-release', true);
  const resolved = await f.resolve('/deploy-one-release');
  if (resolved.status !== 'resolved') return assert.fail('resolved');
  const { snapshot } = await f.store.library.head();
  const context = { repository: 'owner/app', agentAlias: 'claude', runtime: 'claude', additional: resolved.run.extensions };
  const granted = resolveExtensionSet(snapshot, { ...context, allowWrite: true, writeServers: resolved.run.writeGrant!.servers });
  const names = granted.servers.map(s => s.name);
  assert.ok(names.includes((await f.managed(ONE, 'deploy-one-api')).name));
  assert.ok(!names.includes((await f.managed(TWO, 'deploy-two-api')).name), 'another plugin\'s auto-applied write server is not covered');
  assert.ok(names.includes((await f.managed(TWO, 'deploy-two-docs')).name), 'read servers still apply');
  const without = resolveExtensionSet(snapshot, { ...context, allowWrite: false });
  assert.ok(!without.servers.some(s => s.capability === 'write'));
  assert.deepEqual(without.skipped.filter(s => s.source === 'additional').map(s => s.reason), ['write_not_authorized']);
});

test('only administrators change the write switch and shared command owners, and only for commands that have them', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.enable(TWO);
  await assert.rejects(f.store.setCommandWrite('2', ONE, 'deploy-one-release', true), (error: PluginError) => error.status === 403);
  await assert.rejects(f.store.setSharedCommandOwner('2', ONE, 'deploy', ONE), (error: PluginError) => error.status === 403);
  await assert.rejects(f.store.setCommandWrite('1', ONE, 'deploy-one', true), /does not use write access/);
  await assert.rejects(f.store.setCommandWrite('1', ONE, 'missing', true), /Command not found/);
  await assert.rejects(f.store.setCommandWrite('1', ONE, 'deploy-one-release', 'yes'), /allowed must be true or false/);
  await assert.rejects(f.store.setSharedCommandOwner('1', ONE, 'deploy-one', ONE), /is not a shared command/);
  await assert.rejects(f.store.setSharedCommandOwner('1', ONE, 'deploy', 'example-pack'), /is not installed or does not offer \/deploy/);
  assert.equal((await f.database('plugin_command_settings').count({ n: '*' }).first())?.n, 0);
  assert.equal((await f.database('plugin_shared_command_owners').count({ n: '*' }).first())?.n, 0);
});

test('two plugins share /deploy: specific commands work, the plain name follows the owner setting, and without one it names the specific commands', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  // Both mark /deploy shared, so enabling the second is not refused.
  const enabled = await f.enable(TWO);
  assert.equal(enabled.state, 'enabled');

  const specific = await f.resolve('/deploy-two staging');
  assert.equal(specific.status, 'handler');
  if (specific.status === 'handler') assert.deepEqual(specific.delivery, { pluginId: TWO, pluginName: 'Deploy two', command: 'deploy-two', handler: 'deploy', argument: 'staging' });

  const ambiguous = await f.resolve('/deploy staging');
  assert.equal(ambiguous.status, 'refused');
  if (ambiguous.status === 'refused') {
    assert.equal(ambiguous.message, '/deploy is offered by more than one plugin here: use /deploy-one (Deploy one), /deploy-two (Deploy two) instead. An administrator can choose which plugin /deploy runs on the Plugins page. Nothing was started.');
  }

  const view = await f.store.setSharedCommandOwner('1', ONE, 'deploy', TWO);
  assert.deepEqual(view.commands?.find(c => c.name === 'deploy')?.sharedOwner && { ...view.commands.find(c => c.name === 'deploy')!.sharedOwner!, setAt: 0 }, {
    owner: TWO, setBy: '1', setAt: 0,
    candidates: [
      { pluginId: ONE, pluginName: 'Deploy one', specific: ['deploy-one'], enabled: true },
      { pluginId: TWO, pluginName: 'Deploy two', specific: ['deploy-two'], enabled: true },
    ],
  });
  // The setting belongs to the instance: the other plugin shows the same choice.
  assert.equal((await f.store.get('1', TWO)).commands?.find(c => c.name === 'deploy')?.sharedOwner?.owner, TWO);
  const owned = await f.resolve('/deploy staging');
  assert.equal(owned.status === 'handler' && owned.delivery.pluginId, TWO);
  assert.equal((await f.resolve('/deploy-one')).status === 'handler', true, 'the other plugin\'s specific command still works');

  // Recorded on the plugin it was set from and on the new owner.
  assert.deepEqual((await f.audit(ONE)).filter(e => e.action === 'set_shared_command_owner').map(e => e.detail), [{ command: 'deploy', owner: TWO, previous: null }]);
  assert.deepEqual((await f.audit(TWO)).filter(e => e.action === 'set_shared_command_owner').map(e => e.detail), [{ command: 'deploy', owner: TWO, previous: null, changedFrom: ONE }]);

  // With the owner disabled, the only enabled plugin runs the plain name.
  await f.store.setEnabled('1', TWO, false);
  const only = await f.resolve('/deploy');
  assert.equal(only.status === 'handler' && only.delivery.pluginId, ONE);

  // Cleared: with both enabled again it names the specific commands.
  await f.store.setEnabled('1', TWO, true);
  await f.store.setSharedCommandOwner('1', TWO, 'deploy', null);
  assert.equal((await f.resolve('/deploy', { target: 'issue' })).status, 'refused');

  // Uninstalling the owner clears its choice.
  await f.store.setSharedCommandOwner('1', TWO, 'deploy', TWO);
  await f.store.setEnabled('1', TWO, false);
  await f.store.uninstall('1', TWO, TWO);
  assert.equal(await f.database('plugin_shared_command_owners').first(), undefined);
});

test('a command name one plugin shares and another does not still blocks enabling', async t => {
  const unshared = fixtureManifest(TWO);
  const rival: PluginManifest = { ...unshared, contributes: { ...unshared.contributes, commands: unshared.contributes.commands.map(c => (c.name === 'deploy' ? { ...c, shared: false } : c)) } };
  const f = await fixture(t, [fixtureManifest(ONE), rival]);
  await f.enable(ONE);
  await f.store.install('1', TWO);
  await assert.rejects(f.store.setEnabled('1', TWO, true), /Command \/deploy is also contributed by the enabled plugin Deploy one/);
});

test('a handler command is delivered to its handler with the comment context, comments back through ctx.propr and appears in Activity', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  const resolved = await f.resolve('/deploy-one production now');
  if (resolved.status !== 'handler') return assert.fail('a handler command');
  const context = { repository: 'owner/app', number: 42, target: 'pull_request' as const, commentType: 'issue' as const, actor: 'maintainer', commentId: 9001 };
  assert.equal(await enqueuePluginCommandDelivery(f.database, resolved.delivery, context), true);
  assert.equal(await enqueuePluginCommandDelivery(f.database, resolved.delivery, context), false, 'a redelivered comment is recorded once');

  const { backend, calls } = recordingBackend();
  const runner = new PluginCommandRunner({
    database: f.database, environment: ENVIRONMENT, catalog: f.catalog, backend,
    handlers: id => loadPluginHandlers(id, { root: FIXTURE_REGISTRY, includeDevelopment: true }),
  });
  assert.equal(await runner.pass(), 1);
  assert.equal(await runner.pass(), 0, 'a succeeded delivery is not attempted again');

  assert.deepEqual(await pluginStateStore(f.database, ONE).get('seen'), [
    { id: 'cmd-issue-9001', command: 'deploy-one', args: 'production now', repository: 'owner/app', number: 42, target: 'pull_request', actor: 'maintainer', attempt: 1 },
  ]);
  const comment = calls.find(call => call.operation === 'comment')!;
  assert.deepEqual(comment.args.slice(0, 2), ['owner/app', 42]);
  assert.match(String(comment.args[2]), /^Deploying for @maintainer \(\/deploy-one\)/);
  assert.equal(comment.args[3], 'pull_request');

  const { deliveries } = await listPluginActivity(f.database, ONE);
  assert.equal(deliveries.length, 1);
  const [delivery] = deliveries;
  assert.equal(delivery.kind, 'command');
  assert.equal(delivery.deliveryId, 'cmd-issue-9001');
  assert.equal(delivery.eventType, 'command.deploy-one');
  assert.equal(delivery.repository, 'owner/app');
  assert.equal(delivery.eventSeq, 42);
  assert.equal(delivery.handler, 'deploy');
  assert.equal(delivery.status, 'succeeded');
  assert.equal(delivery.attempt, 1);
  assert.ok(delivery.logs.some(line => line.message === '/deploy-one on owner/app#42'));
  await runner.stop();
});

test('a failing handler command is retried on the delivery schedule, and a disabled plugin\'s command is not delivered', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  let now = 1_000_000;
  const delivery = { pluginId: ONE, pluginName: 'Deploy one', command: 'deploy', handler: 'deploy', argument: 'fail' };
  await enqueuePluginCommandDelivery(f.database, delivery, { repository: 'owner/app', number: 7, target: 'issue', commentType: 'issue', actor: 'maintainer', commentId: 1 }, now);
  const { backend } = recordingBackend();
  const runner = new PluginCommandRunner({
    database: f.database, environment: ENVIRONMENT, catalog: f.catalog, backend, now: () => now, retryDelaysMs: [60_000],
    handlers: id => loadPluginHandlers(id, { root: FIXTURE_REGISTRY, includeDevelopment: true }),
  });
  assert.equal(await runner.pass(), 1);
  let [row] = (await listPluginActivity(f.database, ONE)).deliveries;
  assert.equal(row.status, 'retrying');
  assert.equal(row.nextAttemptAt, now + 60_000);
  assert.match(row.error ?? '', /deploy failed on purpose/);
  assert.equal(await runner.pass(), 0, 'not due yet');
  now += 60_000;
  assert.equal(await runner.pass(), 1);
  [row] = (await listPluginActivity(f.database, ONE)).deliveries;
  assert.equal(row.status, 'failed');
  assert.equal(row.attempt, 2);

  await enqueuePluginCommandDelivery(f.database, { ...delivery, argument: '' }, { repository: 'owner/app', number: 7, target: 'issue', commentType: 'issue', actor: 'maintainer', commentId: 2 }, now);
  await f.database('plugin_installations').where({ plugin_id: ONE }).update({ enabled: false });
  assert.equal(await runner.pass(), 0);
  [row] = (await listPluginActivity(f.database, ONE)).deliveries;
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'Not delivered: the plugin was disabled');
  assert.equal(await enqueuePluginCommandDelivery(f.database, delivery, { repository: 'owner/app', number: 7, target: 'issue', commentType: 'issue', actor: 'maintainer', commentId: 3 }, now), false, 'a disabled plugin records no delivery');
});

test('a plugin with paused deliveries does not hold back other plugins\' commands, and its own run after Resume', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.enable(TWO);
  const now = 1_000_000;
  const context = (commentId: number) => ({ repository: 'owner/app', number: 7, target: 'issue' as const, commentType: 'issue' as const, actor: 'maintainer', commentId });
  // More of the paused plugin's commands than one pass attempts, all older than the other plugin's.
  for (const commentId of [1, 2, 3]) {
    assert.equal(await enqueuePluginCommandDelivery(f.database, { pluginId: TWO, pluginName: 'Deploy two', command: 'deploy-two', handler: 'deploy', argument: '' }, context(commentId), now), true);
  }
  assert.equal(await enqueuePluginCommandDelivery(f.database, { pluginId: ONE, pluginName: 'Deploy one', command: 'deploy-one', handler: 'deploy', argument: '' }, context(4), now), true);
  await f.database('plugin_dispatch').where({ plugin_id: TWO }).update({ paused_at: now });

  const { backend } = recordingBackend();
  const runner = new PluginCommandRunner({
    database: f.database, environment: ENVIRONMENT, catalog: f.catalog, backend, now: () => now, batchSize: 2,
    handlers: id => loadPluginHandlers(id, { root: FIXTURE_REGISTRY, includeDevelopment: true }),
  });
  assert.equal(await runner.pass(), 1, 'the unpaused plugin\'s command runs');
  assert.equal((await listPluginActivity(f.database, ONE)).deliveries[0].status, 'succeeded');
  assert.deepEqual((await listPluginActivity(f.database, TWO)).deliveries.map(d => d.status), ['pending', 'pending', 'pending'], 'kept for after Resume');

  await f.database('plugin_dispatch').where({ plugin_id: TWO }).update({ paused_at: null });
  assert.equal(await runner.pass(), 2);
  assert.equal(await runner.pass(), 1);
  assert.deepEqual((await listPluginActivity(f.database, TWO)).deliveries.map(d => d.status), ['succeeded', 'succeeded', 'succeeded']);
  await runner.stop();
});

test('a redelivered shared command comment is a duplicate after its shared owner changed, or its plugin was uninstalled', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.enable(TWO);
  await f.store.setSharedCommandOwner('1', ONE, 'deploy', ONE);
  const context = { repository: 'owner/app', number: 7, target: 'issue' as const, commentType: 'issue' as const, actor: 'maintainer', commentId: 5150 };
  const first = await f.resolve('/deploy production', { target: 'issue', number: 7 });
  if (first.status !== 'handler') return assert.fail('a handler command');
  assert.equal(first.delivery.pluginId, ONE);
  assert.equal(await enqueuePluginCommandDelivery(f.database, first.delivery, context), true);

  await f.store.setSharedCommandOwner('1', ONE, 'deploy', TWO);
  const redelivered = await f.resolve('/deploy production', { target: 'issue', number: 7 });
  if (redelivered.status !== 'handler') return assert.fail('a handler command');
  assert.equal(redelivered.delivery.pluginId, TWO, 'the plain name now runs the new owner');
  assert.equal(await enqueuePluginCommandDelivery(f.database, redelivered.delivery, context), false, 'the comment was already accepted');
  assert.equal((await listPluginActivity(f.database, TWO)).deliveries.length, 0, 'the new owner records nothing for it');

  // Uninstalling the plugin it went to deletes its delivery records, not the comment's acceptance.
  await f.store.setEnabled('1', ONE, false);
  await f.store.uninstall('1', ONE, ONE);
  assert.equal(await enqueuePluginCommandDelivery(f.database, redelivered.delivery, context), false);
  assert.equal((await listPluginActivity(f.database, TWO)).deliveries.length, 0);
  // Another comment is a new command.
  assert.equal(await enqueuePluginCommandDelivery(f.database, redelivered.delivery, { ...context, commentId: 5151 }), true);

  // Past retention, an acceptance whose delivery records are gone is pruned; one with a delivery still waiting is kept.
  await prunePluginDeliveries(f.database, { now: () => Date.now() + 30 * 24 * 60 * 60 * 1000 });
  assert.deepEqual(await f.database('plugin_command_acceptances').pluck('delivery_id'), ['cmd-issue-5151']);
});

test('an issue comment and a review comment with the same number are two command deliveries; each redelivery is a duplicate', async t => {
  const f = await fixture(t);
  await f.enable(ONE);
  await f.enable(TWO);
  const deployOne = { pluginId: ONE, pluginName: 'Deploy one', command: 'deploy-one', handler: 'deploy', argument: '' };
  const deployTwo = { pluginId: TWO, pluginName: 'Deploy two', command: 'deploy-two', handler: 'deploy', argument: '' };
  // GitHub numbers issue comments and pull request review comments separately.
  const conversation = { repository: 'owner/app', number: 42, target: 'pull_request' as const, commentType: 'issue' as const, actor: 'maintainer', commentId: 7070 };
  const line = { repository: 'owner/other', number: 8, target: 'pull_request' as const, commentType: 'review' as const, actor: 'reviewer', commentId: 7070 };
  assert.equal(await enqueuePluginCommandDelivery(f.database, deployOne, conversation), true);
  assert.equal(await enqueuePluginCommandDelivery(f.database, deployTwo, line), true, 'a review comment is not a redelivery of the issue comment');
  assert.equal(await enqueuePluginCommandDelivery(f.database, deployOne, conversation), false);
  assert.equal(await enqueuePluginCommandDelivery(f.database, deployTwo, line), false);
  assert.equal(await enqueuePluginCommandDelivery(f.database, deployOne, line), false, 'whichever plugin it would now go to');
  assert.deepEqual((await f.database('plugin_command_acceptances').orderBy('delivery_id').pluck('delivery_id')), ['cmd-issue-7070', 'cmd-review-7070']);

  const { backend } = recordingBackend();
  const runner = new PluginCommandRunner({
    database: f.database, environment: ENVIRONMENT, catalog: f.catalog, backend,
    handlers: id => loadPluginHandlers(id, { root: FIXTURE_REGISTRY, includeDevelopment: true }),
  });
  assert.equal(await runner.pass(), 2, 'both handlers run');
  assert.deepEqual((await pluginStateStore(f.database, ONE).get('seen') as Array<{ id: string; repository: string }>).map(s => [s.id, s.repository]), [['cmd-issue-7070', 'owner/app']]);
  assert.deepEqual((await pluginStateStore(f.database, TWO).get('seen') as Array<{ id: string; repository: string }>).map(s => [s.id, s.repository]), [['cmd-review-7070', 'owner/other']]);
  await runner.stop();
});
