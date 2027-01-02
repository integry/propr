import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { type AgentType, type InstanceCatalogResponse } from '@propr/shared';
import { getInstanceCatalog } from '../../api/proprApi';
import { getAuthenticatedApiReadScopeGeneration } from '../../api/apiClient';
import { checkAgentHealth } from '../../api/agentHealthApi';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { checkableAgents, configKey, explainCheck, hasKnownRunner, primary, secondary, type CheckMessage } from './firstRunModel';

import { validReadinessCatalog } from '../../hooks/instanceCatalogReadiness';
import { loadCapabilities } from '../../hooks/useAgentExecutionCapabilities';
import { FirstRunProviders } from './FirstRunProviders';

const AgentEditor = lazy(() => import('./FirstRunAgentEditor'));
const RepositoryEditor = lazy(() => import('./FirstRunRepository'));
const stages = ['Coding agent', 'Repository', 'First task'] as const;
type Stage = 0 | 1 | 2;
type Check = CheckMessage & { key: string };

function githubIssues(repo?: { name: string }) {
  return repo && /^[\w.-]+\/[\w.-]+$/.test(repo.name) && !repo.name.split('/').some(s => s === '.' || s === '..')
    ? 'https://github.com/' + repo.name + '/issues' : undefined;
}
function initialStage(catalog: InstanceCatalogResponse): Stage {
  if (!checkableAgents(catalog).length) return 0;
  return catalog.repositories.length ? 2 : 1;
}
function chooseCandidate(candidates: ReturnType<typeof checkableAgents>, selected: string, preferred?: string) {
  return candidates.find(a => a.id === selected) ?? candidates.find(a => a.alias === preferred) ?? candidates[0];
}

function FirstTask({ catalog, checked, agent, onCheck }: {
  catalog: InstanceCatalogResponse; checked: boolean; agent?: InstanceCatalogResponse['agents'][number]; onCheck: () => void;
}) {
  const [repoName, setRepoName] = useState('');
  const repo = catalog.repositories.find(r => r.name === repoName) ?? catalog.repositories[0];
  const issueList = githubIssues(repo);
  return <>
    {repo && <label className="block font-medium">Repository<select className="ml-2 max-w-full rounded border p-2" value={repo.name} onChange={event => setRepoName(event.target.value)}>
      {[...new Set(catalog.repositories.map(r => r.name))].map(name => <option key={name}>{name}</option>)}
    </select></label>}
    <p>Start with one small change. Opening a task lets you review its instructions and routing; nothing runs until you submit it.</p>
    <div className="flex flex-wrap gap-2">{checked && repo ? <Link className={primary} to="/tasks/new" state={{ initialRepository: repo.name, initialAgentAlias: agent?.alias, initialModel: agent?.defaultModel }}>Create first task</Link>
      : <button type="button" className={primary} onClick={onCheck}>Check your agent first</button>}
    {issueList && <a className={secondary} href={issueList} target="_blank" rel="noreferrer">Browse existing GitHub issues</a>}
    </div>
    <p className="text-slate-600">You can also explore the dashboard and come back later.</p>
  </>;
}

export default function FirstRun({ initial, onStart, onExit }: { initial: InstanceCatalogResponse; onStart: () => void; onExit: () => void }) {
  useDocumentTitle('Workspace setup');
  const [catalog, setCatalog] = useState(initial);
  const [stage, setStage] = useState<Stage>(() => initialStage(initial));
  const [editing, setEditing] = useState(false);
  const [newProvider, setNewProvider] = useState<AgentType>();
  const [selectedId, setSelectedId] = useState('');
  const [check, setCheck] = useState<Check>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reloadFailed, setReloadFailed] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const title = useRef<HTMLHeadingElement>(null);
  const candidates = checkableAgents(catalog);
  const agent = chooseCandidate(candidates, selectedId, catalog.defaultAgentAlias);
  const key = configKey(agent);
  const checked = !!key && check?.key === key && check.ok && !reloadFailed;
  const move = (next: Stage) => {
    onStart();
    setStage(next);
    setError('');
    requestAnimationFrame(() => title.current?.focus());
  };

  const reload = async (after: 'edit' | 'repo') => {
    const run = ++generation.current;
    setBusy(true);
    setError('');
    try {
      const current = await getInstanceCatalog();
      if (run !== generation.current) return;
      if (!validReadinessCatalog(current)) throw new Error();
      setCatalog(current);
      setReloadFailed(false);
      if (after === 'edit') { setEditing(false); move(0); }
      else if (current.repositories.length) move(2);
      else setError('No saved repository is visible yet. Check the save status and try again.');
    } catch {
      if (run === generation.current) { setReloadFailed(true); setError('Could not reload the saved setup. Try again before continuing.'); }
    } finally { if (run === generation.current) setBusy(false); }
  };
  const verify = async () => {
    if (!agent || !key || busy || reloadFailed) return;
    onStart();
    const run = ++generation.current;
    const scope = getAuthenticatedApiReadScopeGeneration();
    const isCurrent = () => run === generation.current && scope === getAuthenticatedApiReadScopeGeneration();
    setCheck(undefined);
    setBusy(true);
    setError('');
    try {
      if (agent.type !== 'dot' && !hasKnownRunner(agent, await loadCapabilities())) {
        if (isCurrent()) setCheck({ key, ok: false, message: 'A supported agent runtime could not be established. Check runner settings before starting a task.' });
        return;
      }
      if (!isCurrent()) return;
      const result = await checkAgentHealth(agent.id, key, true);
      if (isCurrent()) setCheck({ key, ...explainCheck(agent, result) });
    } catch { if (isCurrent()) setError('The agent check did not complete. Check your access and runner, then try again.'); }
    finally { if (run === generation.current) setBusy(false); }
  };
  const chooseAgent = (type?: AgentType) => { onStart(); setNewProvider(type); setEditing(true); setCheck(undefined); setError(''); };
  const nextAfterAgent = () => move(catalog.repositories.length ? 2 : 1);

  return <section className="mx-auto w-full max-w-3xl overflow-y-auto px-5 py-8 text-slate-800 sm:px-8 sm:py-12" aria-label="Workspace setup">
    <div className="mb-9 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-4">
      <span className="text-sm font-semibold">Workspace setup</span>
      <button type="button" onClick={onExit} className="min-h-11 text-sm font-medium text-teal-800 underline">Explore dashboard</button>
    </div>
    <ol aria-label="Setup progress" className="mb-6 flex flex-wrap gap-x-5 gap-y-2 text-sm">
      {stages.map((label, index) => <li key={label} aria-current={index === stage ? 'step' : undefined} className={index === stage ? 'font-semibold text-teal-800' : 'text-slate-500'}>{index + 1}. {label}</li>)}
    </ol>
    <h1 ref={title} tabIndex={-1} className="mb-3 text-2xl font-semibold tracking-tight text-slate-950">{['Set up a coding agent', 'Connect a repository', 'Try your first task'][stage]}</h1>
    <div className="space-y-4 text-sm leading-6">
      <Suspense fallback={<p role="status">Opening settings…</p>}>
        {stage === 0 && (editing ? <AgentEditor initialType={newProvider} onDone={() => void reload('edit')} /> : <>
          <p>Choose a provider, connect its account and set a default model.</p>
          <p className="text-slate-600">Tasks need a runner. If this instance only hosts the control plane, you can connect a repository now and finish agent setup later.</p>
          <FirstRunProviders disabled={busy} onChoose={chooseAgent} />
          <button type="button" className={secondary} disabled={busy} onClick={() => chooseAgent()}>Manage saved agents</button>
          {agent && <>
            <label className="block font-medium">Account to check<select className="ml-2 max-w-full rounded border p-2" value={agent.id} disabled={busy} onChange={event => { setSelectedId(event.target.value); setCheck(undefined); setError(''); }}>
              {candidates.map(a => <option key={a.id} value={a.id}>{a.alias} · {a.defaultModel}</option>)}
            </select></label>
            <p>Checking this account verifies runner configuration and may prepare its runtime or use provider quota. No task is submitted.</p>
            <button type="button" className={secondary} disabled={busy || reloadFailed} onClick={() => void verify()}>{busy ? 'Checking…' : 'Check agent'}</button>
            {check?.key === key && <p role="status">{check?.message}</p>}
          </>}
          {checked ? <button type="button" className={primary} onClick={nextAfterAgent}>Continue</button>
            : <button type="button" className={secondary} disabled={busy} onClick={() => move(1)}>Set up repository first</button>}
        </>)}
        {stage === 1 && <>
          <RepositoryEditor onSetupContinue={() => void reload('repo')} />
          <button type="button" className={secondary} disabled={busy} onClick={() => move(0)}>Back to agent</button>
        </>}
        {stage === 2 && <FirstTask catalog={catalog} checked={checked} agent={agent} onCheck={() => move(0)} />}
      </Suspense>
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </div>
  </section>;
}
