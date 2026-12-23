// Fixed local adapter boundary. The job cannot specify a URL, runner ID, credential,
// model, shell command or cleanup selector. No dependency installation on staging.
import { request } from 'node:http';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const REPO = 'integry/propr-test';
const SOCKET = '/run/propr-runner-staging/acceptance.sock';
const SHA = /^[a-f0-9]{40}$/;
const NONCE = /^[a-f0-9]{32}$/;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
function expect(condition, message) { if (!condition) throw new Error(message); }

export async function acceptance(call, { revision, nonce }) {
  expect(SHA.test(revision) && NONCE.test(nonce), 'invalid invocation');
  const scope = { version: 1, repo: REPO, revision, run: `runner-e2e-${nonce}` };
  // Operator runner aliases are capped at 32 characters (agentRunners.ts).
  const a = 's-' + nonce.slice(0, 27) + '-a', b = 's-' + nonce.slice(0, 27) + '-b';
  async function step(action, condition) {
    const reply = await call(action, condition ? { ...scope, condition } : scope);
    expect(reply?.version === 1 && reply.run === scope.run && reply.revision === revision &&
      reply.repo === REPO && reply.action === action, 'stale or unrelated evidence: ' + action);
    return reply;
  }
  // Inspect must be read-only. Doubly fence before making any request that can mutate.
  const gate = await step('inspect');
  expect(gate.disposable === true && gate.exclusive === true && gate.providersDisabled === true &&
    gate.syntheticOnly === true && gate.githubRepoOnly === REPO && gate.realDockerHosts === 2 &&
    gate.capacity === 1 && gate.protocol === 'dial-out' && gate.runNamespaceAvailable === true,
    'not a dedicated two-host, single-slot, synthetic-only fixture');
  const issueNumbers = new Set(), taskIds = new Set();
  function task(r, runner, state) {
    expect(Number.isSafeInteger(r.issue) && r.issue > 0 && !issueNumbers.has(r.issue) &&
      typeof r.task === 'string' && r.task.length > 0 && !taskIds.has(r.task) &&
      r.runner === runner && r.state === state && r.intake === 'github' &&
      r.executor === 'synthetic' && r.matchedTasks === 1, 'missing distinct GitHub intake/task evidence');
    issueNumbers.add(r.issue); taskIds.add(r.task);
  }
  function singleton(inventory, expected) {
    return Array.isArray(inventory) && inventory.length === 1 &&
      Object.entries(expected).every(([key, value]) => inventory[0]?.[key] === value);
  }
  let scenarioError;
  try {
    const provision = await step('prepare');
    expect(provision.first === a && provision.second === b && provision.joined === 2 &&
      typeof provision.firstMachine === 'string' && ID.test(provision.firstMachine) &&
      typeof provision.secondMachine === 'string' && ID.test(provision.secondMachine) &&
      provision.firstMachine !== provision.secondMachine, 'missing run-owned joined pair');
    const fallback = await step('fallback');
    task(fallback, b, 'completed');
    const route = fallback.routing;
    expect(route?.issue === fallback.issue && route.task === fallback.task && route.selected === b &&
      Array.isArray(route.order) && route.order.length === 2 &&
      route.order[0]?.runner === a && route.order[0].configured === true &&
      route.order[0].availabilityAtRoute === 'offline' &&
      route.order[1]?.runner === b && route.order[1].configured === true &&
      route.order[1].availabilityAtRoute === 'ready' &&
      fallback.dockerExit === 0, 'ordered healthy fallback not observed for this GitHub task');
    const holder = await step('hold');
    task(holder, a, 'running');
    expect(holder.containerRunning === true && holder.machine === provision.firstMachine &&
      typeof holder.holderId === 'string' && ID.test(holder.holderId) &&
      typeof holder.container === 'string' && ID.test(holder.container), 'missing live holder/container on first host');
    const expected = { run: scope.run, machine: provision.firstMachine, runner: a, holderId: holder.holderId,
      task: holder.task, issue: holder.issue, container: holder.container, state: 'recovering' };
    const revoke = await step('revoke');
    expect(revoke.runner === a && revoke.holder === holder.task && revoke.admission === 'recovering' &&
      revoke.ordinary === true, 'ordinary revoke did not fence this holder');
    const waiting = await step('waiter');
    task(waiting, b, 'waiting');
    expect(waiting.blockedBy === holder.task && waiting.started === false, 'no waiting task blocked by revoked holder');
    const removal = await step('observe-removal');
    expect(removal.runner === a && removal.holder === holder.task && removal.absentOnDockerHost === true &&
      removal.stillCharged === true && singleton(removal.machineHolders, expected),
      'missing exact singleton pre-release holder/removal evidence; refusing release');
    // This is a conditional request, not an instruction to trust the earlier observation.
    // The controller must recheck the complete inventory and physical absence under its fixture lock.
    const release = await step('confirmed-release', { expectedHolder: expected });
    expect(release.runner === a && release.holder === holder.task && release.released === 1 &&
      release.recheckedUnderFixtureLock === true && release.absentBeforeMutation === true &&
      singleton(release.machineHoldersBeforeMutation, expected),
      'release did not prove the guarded singleton recheck and return this slot');
    const finish = await step('completion');
    expect(finish.issue === waiting.issue && finish.task === waiting.task && finish.runner === b &&
      finish.startedAfterRelease === true && finish.matchedTasks === 1 && finish.state === 'completed' &&
      finish.dockerExit === 0, 'the waiting GitHub task did not finish on the healthy runner');
  } catch (error) {
    scenarioError = error;
    throw error;
  } finally {
    try {
      const clean = await step('cleanup');
      expect(clean.runOwnedOnly === true && clean.remainingResources === 0, 'run cleanup unverified');
    } catch (error) {
      if (scenarioError) throw new AggregateError([scenarioError, error], 'scenario and cleanup both failed');
      throw error;
    }
  }
}

export function localAdapter(action, scope) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('staging adapter unavailable or invalid response: ' + action));
    const req = request({ socketPath: SOCKET, path: '/v1/' + action, method: 'POST',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(action === 'observe-removal' ? 330_000 : 85_000) }, res => {
      if (res.statusCode !== 200) { res.destroy(); return fail(); }
      let bytes = 0; const chunks = [];
      res.on('data', chunk => {
        if ((bytes += chunk.length) > 16_384) { res.destroy(); fail(); return; }
        chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { fail(); } });
    });
    req.on('error', fail);
    req.end(JSON.stringify(scope));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  expect(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'integry/propr' &&
    process.env.GITHUB_REF === 'refs/heads/main' && ['schedule', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME),
    'requires the protected scheduled or manual default-branch workflow');
  const nonce = randomUUID().replaceAll('-', '');
  console.log('Isolated staging run:', 'runner-e2e-' + nonce);
  await acceptance(localAdapter, { revision: process.env.GITHUB_SHA, nonce });
  console.log('Healthy fallback and confirmed capacity reuse passed on isolated staging.');
}
