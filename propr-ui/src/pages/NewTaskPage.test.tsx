import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import NewTaskPage from './NewTaskPage';
import { getInstanceCatalog } from '../api/proprApi';
import { API_BASE_URL } from '../api/apiClient';
import * as submissions from '../api/taskSubmissions';
import * as planner from '../api/plannerApi';

vi.mock('../api/taskSubmissions', () => ({ getTaskExtensionsPreview: vi.fn(), submitTask: vi.fn(), getTaskSubmission: vi.fn(), retryTaskSubmission: vi.fn(), listTaskSnapshots: vi.fn().mockResolvedValue([]), taskSnapshotStorage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../api/plannerApi', () => ({ createDraft: vi.fn(), uploadAttachment: vi.fn() }));
vi.mock('../api/proprApi', () => ({ getInstanceCatalog: vi.fn().mockResolvedValue({ repositories: [{ name: 'acme/billing', enabled: true }], agents: [{ alias: 'issue-only', enabled: true, supportedModels: ['model-1'], defaultModel: 'model-1' }] }) }));
vi.mock('../contexts/AuthContext', async importOriginal => ({ ...await importOriginal<typeof import('../contexts/AuthContext')>(), useCurrentUser: () => ({ id: 'alice', permissions: [] }) }));
vi.mock('../contexts/DemoModeContext', () => ({ useDemoMode: () => ({ isDemoMode: false }) }));
vi.mock('../components/RepositorySelector', () => ({ RepositorySelector: ({ selectedRepo, onRepoChange }: { selectedRepo: string; onRepoChange: (value: string) => void }) => <select aria-label="Repository" value={selectedRepo} onChange={event => onRepoChange(event.target.value)}><option value="" /><option>acme/billing</option></select> }));
function Destination() { const location = useLocation(); return <div data-testid="destination">{location.pathname} {JSON.stringify(location.state)}</div>; }
const pending = { id: 'submission', state: 'failed' as const, issueNumber: 42, issueUrl: 'https://github.com/acme/billing/issues/42', taskId: null, error: 'Queue unavailable' };
const renderPage = () => render(<MemoryRouter initialEntries={[{ pathname: '/tasks/new', state: { initialRepository: 'acme/billing', initialPrompt: 'Fix invoice dates', todoIds: ['todo-1'] } }]}><Routes><Route path="/tasks/new" element={<NewTaskPage />} /><Route path="*" element={<Destination />} /></Routes></MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); sessionStorage.clear(); vi.mocked(submissions.getTaskExtensionsPreview).mockResolvedValue({ qualified: true, revision: 1, servers: [], skills: [] }); vi.mocked(submissions.taskSnapshotStorage).mockResolvedValue(undefined); vi.mocked(submissions.listTaskSnapshots).mockResolvedValue([]); });
describe('New Task issue launcher', () => {
  it('opens a modal with collapsed settings and no promotional cards', async () => {
    renderPage();
    expect(screen.getByRole('dialog', { name: 'New task' })).toBeInTheDocument();
    expect(screen.getByText('Advanced Options').closest('details')).not.toHaveAttribute('open');
    expect(screen.queryByRole('link', { name: /New Plan|New Goal/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toHaveFocus());
  });

  it('protects edited input on dismissal and returns to tasks on cancel', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    renderPage();
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Keep this request' } });
    fireEvent.keyDown(document, { key: 'Escape' });
    // The app's own dialog asks; keeping the draft leaves the form as it was.
    const question = screen.getByRole('dialog', { name: 'Discard this unsaved task?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('dialog', { name: 'Discard this unsaved task?' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Prompt')).toHaveValue('Keep this request');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard this unsaved task?' })).getByRole('button', { name: 'Discard' }));
    expect(await screen.findByTestId('destination')).toHaveTextContent('/tasks');
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('retains the issue and request on failure, retries that submission, then opens the ordinary task', async () => {
    vi.mocked(submissions.submitTask).mockResolvedValue(pending);
    vi.mocked(submissions.retryTaskSubmission).mockResolvedValue({ ...pending, state: 'queued', error: null, taskId: 'ordinary-issue-task' });
    renderPage();
    const run = await screen.findByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    expect(screen.getByLabelText('Prompt')).toHaveValue('Fix invoice dates');
    fireEvent.click(run);
    expect(await screen.findByText('Issue #42 created, but agent failed to queue')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View issue #42' })).toHaveAttribute('href', pending.issueUrl);
    const [key, payload] = vi.mocked(submissions.submitTask).mock.calls[0];
    expect(payload).toMatchObject({ repository: 'acme/billing', instruction: 'Fix invoice dates', todoIds: ['todo-1'] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry agent' }));
    expect(await screen.findByTestId('destination')).toHaveTextContent('/tasks/ordinary-issue-task');
    expect(submissions.retryTaskSubmission).toHaveBeenCalledWith(key);
    expect(submissions.submitTask).toHaveBeenCalledTimes(1);
    expect(submissions.taskSnapshotStorage).toHaveBeenCalledWith(`${API_BASE_URL}:alice`, key, null);
    expect(planner.createDraft).not.toHaveBeenCalled();
    expect(screen.queryByText(/What's done|Continue|Pause goal/)).not.toBeInTheDocument();
  });
  it('reports a recovery storage failure without submitting or losing the request and files', async () => {
    vi.mocked(submissions.taskSnapshotStorage).mockImplementation(async (_scope, _key, value) => {
      if (value) throw new Error('Could not save task recovery data in this browser. Error preparing Blob/File data to be stored in object store');
      return undefined;
    });
    renderPage();
    const file = new File(['Invoice date: 09/22/2026'], 'invoice.txt', { type: 'text/plain' });
    await act(async () => fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } }));
    const run = screen.getByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Task not submitted: this browser could not save it for safe retry.');
    expect(alert).toHaveTextContent('Error preparing Blob/File data');
    expect(submissions.submitTask).not.toHaveBeenCalled();
    expect(submissions.getTaskSubmission).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(`task-active-submission:${API_BASE_URL}:alice`)).toBeNull();
    expect(screen.getByLabelText('Prompt')).toBeEnabled();
    expect(screen.getByLabelText('Prompt')).toHaveValue('Fix invoice dates');
    expect(screen.getByText('invoice.txt')).toBeInTheDocument();
    expect(screen.queryByTestId('destination')).not.toBeInTheDocument();
    vi.mocked(submissions.taskSnapshotStorage).mockResolvedValue(undefined);
    vi.mocked(submissions.submitTask).mockResolvedValue(pending);
    fireEvent.click(screen.getByRole('button', { name: 'Run task' }));
    expect(await screen.findByText('Issue #42 created, but agent failed to queue')).toBeInTheDocument();
    expect(vi.mocked(submissions.submitTask).mock.calls[0][2]).toEqual([file]);
  });
  it('shows submission progress on the button and a partial failure as one warning', async () => {
    let resolve!: (value: submissions.TaskSubmission) => void;
    vi.mocked(submissions.submitTask).mockReturnValue(new Promise(done => { resolve = done; }));
    renderPage();
    const run = await screen.findByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    expect(await screen.findByRole('button', { name: 'Submitting…' })).toBeDisabled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Prompt')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Start over' })).not.toBeInTheDocument();
    await act(async () => resolve(pending));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Issue #42 created, but agent failed to queue');
    expect(alert).toHaveTextContent('Queue unavailable');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText(/Start over opens a new request/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start over' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Retry agent' })).toBeEnabled();
  });
  it('closes a partial failure without keeping its local retry state', async () => {
    vi.mocked(submissions.submitTask).mockResolvedValue(pending);
    renderPage();
    const run = await screen.findByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    const close = await screen.findByRole('button', { name: 'Close' });
    const key = vi.mocked(submissions.submitTask).mock.calls[0][0];
    fireEvent.click(close);
    expect(await screen.findByTestId('destination')).toHaveTextContent('/tasks');
    expect(submissions.taskSnapshotStorage).toHaveBeenCalledWith(`${API_BASE_URL}:alice`, key, null);
    expect(sessionStorage.getItem(`task-active-submission:${API_BASE_URL}:alice`)).toBeNull();
    expect(submissions.retryTaskSubmission).not.toHaveBeenCalled();
  });
  it('recovers the same identity after reload without resubmitting an issue', async () => {
    sessionStorage.setItem(`task-active-submission:${API_BASE_URL}:alice`, 'saved-key');
    vi.mocked(submissions.taskSnapshotStorage).mockResolvedValue({ key: 'saved-key', payload: { repository: 'acme/billing', instruction: 'Saved request' }, files: [] });
    vi.mocked(submissions.getTaskSubmission).mockResolvedValue(pending);
    renderPage();
    expect(await screen.findByText('Issue #42 created, but agent failed to queue')).toBeInTheDocument();
    expect(screen.getByLabelText('Prompt')).toHaveValue('Saved request');
    expect(submissions.getTaskSubmission).toHaveBeenCalledWith('saved-key');
    expect(submissions.submitTask).not.toHaveBeenCalled();
  });
  it('transfers files to Plan first before navigation and preserves failed transfers for retry', async () => {
    vi.mocked(planner.createDraft).mockResolvedValue({ draft_id: 'plan-1' } as never);
    vi.mocked(planner.uploadAttachment).mockRejectedValueOnce(new Error('Upload unavailable')).mockResolvedValue({} as never);
    renderPage();
    const file = new File(['Invoice date: 09/22/2026'], 'invoice.txt', { type: 'text/plain' });
    await act(async () => fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } }));
    const plan = screen.getByRole('button', { name: 'Plan first' });
    await waitFor(() => expect(plan).toBeEnabled());
    fireEvent.click(plan);
    expect(await screen.findByRole('alert')).toHaveTextContent('Your files are kept here');
    expect(screen.getByText('invoice.txt')).toBeInTheDocument();
    fireEvent.click(plan);
    expect(await screen.findByTestId('destination')).toHaveTextContent('/studio/plan-1');
    expect(planner.createDraft).toHaveBeenCalledTimes(1);
    expect(planner.createDraft).toHaveBeenCalledWith('acme/billing', 'Fix invoice dates', { todoIds: ['todo-1'] });
    expect(planner.uploadAttachment).toHaveBeenLastCalledWith('plan-1', file);
    expect(submissions.submitTask).not.toHaveBeenCalled();
  });
  it('rejects stale remembered routing and allows issue-only agents', async () => {
    localStorage.setItem(`task-routing:${API_BASE_URL}:alice`, JSON.stringify({ agentAlias: 'retired', model: 'old' }));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('saved agent or model is unavailable');
    expect(screen.getByRole('button', { name: 'Run task' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'issue-only' } });
    expect(screen.getByRole('button', { name: 'Run task' })).toBeEnabled();
  });
  it('shows the instance default agent and its default model preselected without pinning them', async () => {
    vi.mocked(submissions.submitTask).mockResolvedValue({ ...pending, state: 'issue_created', error: null });
    renderPage();
    await waitFor(() => expect(screen.getByLabelText('Agent')).toHaveValue('issue-only'));
    expect(screen.getByLabelText('Model')).toHaveValue('model-1');
    expect(screen.getByText('Advanced Options')).toHaveTextContent('issue-only · Model 1');
    expect(screen.queryByRole('option', { name: /default/i })).not.toBeInTheDocument();
    const run = screen.getByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(submissions.submitTask).toHaveBeenCalled());
    const payload = vi.mocked(submissions.submitTask).mock.calls[0][1];
    expect(payload).not.toHaveProperty('agentAlias');
    expect(payload).not.toHaveProperty('model');
  });
  it('submits the shown fallback model for an agent without a configured default model', async () => {
    const { getInstanceCatalog } = await import('../api/proprApi');
    vi.mocked(getInstanceCatalog).mockResolvedValueOnce({ repositories: [{ name: 'acme/billing', enabled: true }], agents: [{ alias: 'issue-only', enabled: true, supportedModels: ['model-1'], defaultModel: 'model-1' }, { alias: 'single', enabled: true, supportedModels: ['model-2'] }] } as Awaited<ReturnType<typeof getInstanceCatalog>>);
    vi.mocked(submissions.submitTask).mockResolvedValue({ ...pending, state: 'issue_created', error: null });
    renderPage();
    await screen.findByRole('option', { name: 'single' });
    fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'single' } });
    expect(screen.getByLabelText('Model')).toHaveValue('model-2');
    const run = screen.getByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(submissions.submitTask).toHaveBeenCalled());
    expect(vi.mocked(submissions.submitTask).mock.calls[0][1]).toMatchObject({ agentAlias: 'single', model: 'model-2' });
  });
  it('remembers the last used repository, agent, and model once the issue is created', async () => {
    vi.mocked(submissions.submitTask).mockResolvedValue({ ...pending, state: 'issue_created', error: null });
    renderPage();
    await screen.findByRole('option', { name: 'issue-only' });
    fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'issue-only' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'model-1' } });
    const run = screen.getByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(`task-routing:${API_BASE_URL}:alice`) || '{}'))
      .toEqual({ repository: 'acme/billing', agentAlias: 'issue-only', model: 'model-1' }));
  });
  it('preselects the remembered repository and drops it when no longer available', async () => {
    localStorage.setItem(`task-routing:${API_BASE_URL}:alice`, JSON.stringify({ repository: 'acme/billing', agentAlias: 'issue-only', model: 'model-1' }));
    const { unmount } = render(<MemoryRouter initialEntries={['/tasks/new']}><Routes><Route path="/tasks/new" element={<NewTaskPage />} /></Routes></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('option', { name: 'Model 1' })).toBeInTheDocument());
    expect(screen.getByLabelText('Repository')).toHaveValue('acme/billing');
    expect(screen.getByLabelText('Agent')).toHaveValue('issue-only');
    expect(screen.getByLabelText('Model')).toHaveValue('model-1');
    unmount();
    localStorage.setItem(`task-routing:${API_BASE_URL}:alice`, JSON.stringify({ repository: 'acme/retired' }));
    render(<MemoryRouter initialEntries={['/tasks/new']}><Routes><Route path="/tasks/new" element={<NewTaskPage />} /></Routes></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Fix invoice dates' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'issue-only' })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Run task' })).toBeDisabled();
  });
  it.each(['prepared', 'failed'] as const)('allows a %s submission without an issue to be abandoned and a new identity submitted', async state => {
    vi.mocked(submissions.submitTask).mockResolvedValue({ ...pending, state, issueNumber: null, issueUrl: null });
    renderPage();
    const run = await screen.findByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    const reset = await screen.findByRole('button', { name: state === 'prepared' ? 'Edit request' : 'Start over' });
    await waitFor(() => expect(reset).toBeEnabled());
    expect(screen.getByLabelText('Prompt')).toBeDisabled();
    const oldKey = vi.mocked(submissions.submitTask).mock.calls[0][0];
    fireEvent.click(reset);
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toBeEnabled());
    expect(submissions.taskSnapshotStorage).toHaveBeenCalledWith(`${API_BASE_URL}:alice`, oldKey, null);
    expect(screen.getByLabelText('Prompt')).toHaveValue(state === 'prepared' ? 'Fix invoice dates' : '');
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Corrected invoice request' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run task' }));
    await waitFor(() => expect(submissions.submitTask).toHaveBeenCalledTimes(2));
    expect(vi.mocked(submissions.submitTask).mock.calls[1][0]).not.toBe(oldKey);
    expect(submissions.retryTaskSubmission).not.toHaveBeenCalled();
  });
  it('keeps ambiguous creation identity for retry and preserves it when starting unrelated work', async () => {
    vi.mocked(submissions.submitTask).mockRejectedValue(new Error('Response lost'));
    vi.mocked(submissions.getTaskSubmission).mockResolvedValue({ ...pending, state: 'creating', issueNumber: null, issueUrl: null });
    vi.mocked(submissions.retryTaskSubmission).mockResolvedValue({ ...pending, state: 'creating', issueNumber: null, issueUrl: null });
    renderPage();
    const run = await screen.findByRole('button', { name: 'Run task' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await screen.findByRole('alert');
    const retry = screen.getByRole('button', { name: 'Retry submission' });
    await waitFor(() => expect(retry).toBeEnabled());
    const key = vi.mocked(submissions.submitTask).mock.calls[0][0];
    fireEvent.click(retry);
    await waitFor(() => expect(submissions.retryTaskSubmission).toHaveBeenCalledWith(key));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start over' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toBeEnabled());
    expect(submissions.taskSnapshotStorage).not.toHaveBeenCalledWith(`${API_BASE_URL}:alice`, key, null);
  });

  it('reopens unresolved work after starting another request and reloading, preserving its key and files', async () => {
    const saved = new Map<string, submissions.TaskSnapshot>();
    vi.mocked(submissions.taskSnapshotStorage).mockImplementation(async (_scope, key, value) => {
      if (value === null) saved.delete(key!);
      else if (value) saved.set(key!, value);
      else return saved.get(key!);
    });
    vi.mocked(submissions.listTaskSnapshots).mockImplementation(async () => [...saved.values()]);
    vi.mocked(submissions.submitTask).mockRejectedValue(new Error('Response lost'));
    vi.mocked(submissions.getTaskSubmission).mockRejectedValue(new Error('Offline'));
    const page = renderPage();
    const file = new File(['Expected invoice date'], 'invoice.txt', { type: 'text/plain' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run task' })).toBeEnabled());
    await act(async () => fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Run task' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start over' })).toBeEnabled());
    const original = vi.mocked(submissions.submitTask).mock.calls[0];
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    expect(await screen.findByRole('region', { name: 'Unresolved submissions' })).toHaveTextContent('Fix invoice dates');
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Another request' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run task' }));
    await waitFor(() => expect(submissions.submitTask).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start over' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Reopen submission' })).toHaveLength(2));
    page.unmount();
    renderPage();
    const reopen = await screen.findAllByRole('button', { name: 'Reopen submission' });
    fireEvent.click(reopen[0]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry submission' })).toBeEnabled());
    expect(screen.getByLabelText('Prompt')).toHaveValue('Fix invoice dates');
    expect(screen.getByText('invoice.txt')).toBeInTheDocument();
    expect(submissions.getTaskSubmission).toHaveBeenLastCalledWith(original[0]);
    vi.mocked(submissions.submitTask).mockResolvedValue({ ...pending, state: 'queued', taskId: 'recovered-task', error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Retry submission' }));
    expect(await screen.findByTestId('destination')).toHaveTextContent('/tasks/recovered-task');
    expect(vi.mocked(submissions.submitTask).mock.calls[2]).toEqual(original);
    expect(saved.has(original[0])).toBe(false);
    expect(saved.size).toBe(1);
  });

});


it('shows the library items that apply read-only, with the write opt-in only when a write server applies', async () => {
  vi.mocked(submissions.submitTask).mockResolvedValue(pending);
  vi.mocked(submissions.getTaskExtensionsPreview).mockResolvedValue({ qualified: true, revision: 3, servers: [{ name: 'docs', capability: 'read' }, { name: 'tracker', capability: 'write' }], skills: [{ name: 'release-notes' }] });
  renderPage();
  const applied = await screen.findByTestId('task-extensions-applied');
  expect(applied).toHaveTextContent('MCP servers: docs');
  expect(applied).toHaveTextContent('Write MCP servers (opt-in): tracker');
  expect(applied).toHaveTextContent('Skills: release-notes');
  await waitFor(() => expect(submissions.getTaskExtensionsPreview).toHaveBeenCalledWith('acme/billing', undefined, undefined, expect.any(AbortSignal)));
  fireEvent.click(screen.getByLabelText(/Allow write servers/));
  const run = await screen.findByRole('button', { name: 'Run task' }); await waitFor(() => expect(run).toBeEnabled()); fireEvent.click(run);
  await waitFor(() => expect(submissions.submitTask).toHaveBeenCalledTimes(1));
  const payload = vi.mocked(submissions.submitTask).mock.calls[0][1];
  expect(payload).toMatchObject({ extensionAllowWrite: true });
  expect(payload).not.toHaveProperty('disableExtensions');
});

it('"Run without extensions" sends the disable switch and withdraws the write opt-in', async () => {
  vi.mocked(submissions.submitTask).mockResolvedValue(pending);
  vi.mocked(submissions.getTaskExtensionsPreview).mockResolvedValue({ qualified: true, revision: 3, servers: [{ name: 'tracker', capability: 'write' }], skills: [] });
  renderPage();
  fireEvent.click(await screen.findByLabelText(/Allow write servers/));
  fireEvent.click(screen.getByRole('switch', { name: /Run without extensions/ }));
  expect(screen.queryByLabelText(/Allow write servers/)).toBeNull();
  const run = await screen.findByRole('button', { name: 'Run task' }); await waitFor(() => expect(run).toBeEnabled()); fireEvent.click(run);
  await waitFor(() => expect(submissions.submitTask).toHaveBeenCalledTimes(1));
  const payload = vi.mocked(submissions.submitTask).mock.calls[0][1];
  expect(payload).toMatchObject({ disableExtensions: true });
  expect(payload).not.toHaveProperty('extensionAllowWrite');
});

it('names the agent in a short note when its runtime cannot receive extensions, without extension controls', async () => {
  vi.mocked(submissions.submitTask).mockResolvedValue(pending);
  vi.mocked(submissions.getTaskExtensionsPreview).mockResolvedValue({ qualified: false, revision: 3, servers: [], skills: [], unsupported: { agentAlias: 'opencode-main', runtime: 'opencode' } });
  renderPage();
  expect(await screen.findByTestId('task-extensions-unavailable')).toHaveTextContent('Extensions aren’t available for opencode-main.');
  expect(screen.queryByTestId('task-extensions-applied')).toBeNull();
  expect(screen.queryByRole('switch', { name: /Run without extensions/ })).toBeNull();
  const run = await screen.findByRole('button', { name: 'Run task' }); await waitFor(() => expect(run).toBeEnabled()); fireEvent.click(run);
  await waitFor(() => expect(submissions.submitTask).toHaveBeenCalledTimes(1));
  const payload = vi.mocked(submissions.submitTask).mock.calls[0][1];
  expect(payload).not.toHaveProperty('disableExtensions');
  expect(payload).not.toHaveProperty('extensionAllowWrite');
});

it('with no applicable library items shows no extension controls and submits no extension fields', async () => {
  vi.mocked(submissions.submitTask).mockResolvedValue(pending);
  renderPage();
  await waitFor(() => expect(submissions.getTaskExtensionsPreview).toHaveBeenCalled());
  expect(screen.queryByText(/extension/i)).toBeNull();
  expect(screen.queryByLabelText(/MCP write/i)).toBeNull();
  const run = await screen.findByRole('button', { name: 'Run task' }); await waitFor(() => expect(run).toBeEnabled()); fireEvent.click(run);
  await waitFor(() => expect(submissions.submitTask).toHaveBeenCalledTimes(1));
  const payload = vi.mocked(submissions.submitTask).mock.calls[0][1];
  expect(payload).not.toHaveProperty('extensionProfile');
  expect(payload).not.toHaveProperty('extensionAllowWrite');
});

it('restores an older draft that selected extensions without showing extension controls', async () => {
  sessionStorage.setItem(`task-active-submission:${API_BASE_URL}:alice`, 'saved-key');
  const payload = { repository: 'acme/billing', instruction: 'Saved request', extensionProfile: { instanceId: 'instance', profileId: 'docs', revision: 1 }, extensionAllowWrite: true };
  vi.mocked(submissions.taskSnapshotStorage).mockResolvedValue({ key: 'saved-key', payload, files: [] } as unknown as Awaited<ReturnType<typeof submissions.taskSnapshotStorage>>);
  vi.mocked(submissions.getTaskSubmission).mockResolvedValue(pending);
  renderPage();
  await waitFor(() => expect(screen.getByLabelText('Prompt')).toHaveValue('Saved request'));
  expect(screen.queryByText(/extension/i)).toBeNull();
  expect(screen.queryByLabelText(/MCP write/i)).toBeNull();
});

it('requires a deliberate replacement when the configured automatic account default is missing', async () => {
  vi.mocked(getInstanceCatalog).mockResolvedValueOnce({ repositories: [{ name: 'acme/billing', enabled: true }],
    agents: [{ alias: 'weekend', enabled: true, supportedModels: ['gpt-6-luna'], defaultModel: 'gpt-6-luna' }],
    defaultAgentAlias: 'accounts-codex' });
  renderPage();
  const select = screen.getByLabelText('Agent');
  await waitFor(() => expect(select).toHaveValue('accounts-codex'));
  expect(screen.getByRole('option', { name: /Codex accounts.*unavailable/ })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Run task' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Plan first' })).toBeDisabled();
  expect(submissions.submitTask).not.toHaveBeenCalled();
  fireEvent.change(select, { target: { value: 'weekend' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run task' })).toBeEnabled());
  expect(screen.getByLabelText('Model')).toHaveValue('gpt-6-luna');
});
