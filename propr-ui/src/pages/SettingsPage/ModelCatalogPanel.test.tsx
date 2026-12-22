import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AGENT_MODELS } from '../../config/modelDefinitions';
import { applyModelCatalog, readModelCatalog, type CatalogStatus } from '../../api/modelCatalogApi';
import { useModelCatalog } from './useModelCatalog';
import { ModelCatalogPanel } from './ModelCatalogPanel';

vi.mock('../../api/modelCatalogApi', () => ({ readModelCatalog: vi.fn(), applyModelCatalog: vi.fn() }));
const oldModel = { ...AGENT_MODELS.codex[0], lifecycle: 'active' as const };
const newModel = { ...oldModel, id: 'next', name: 'Next fixture' };
const initial: CatalogStatus = { installed: { revision: 'abc', source: 'bundled', changedAt: null, agents: { codex: [oldModel] } },
  check: 'available', available: { revision: 'def', changedAt: '2026-12-01T10:00:00Z' } };
const updated: CatalogStatus = { installed: { revision: 'def', source: 'downloaded', changedAt: initial.available!.changedAt,
  agents: { codex: [{ ...oldModel, lifecycle: 'legacy' }, newModel] } }, check: 'current', available: null };
function View({ owner }: { owner: string | null }) {
  const catalog = useModelCatalog(owner);
  return owner ? <ModelCatalogPanel catalog={catalog} /> : null;
}
beforeEach(() => { vi.resetAllMocks(); });
describe('Coding agents model catalog', () => {
  it('only checks on mount, applies the shown revision on click and reports real changes', async () => {
    vi.mocked(readModelCatalog).mockResolvedValue(initial);
    vi.mocked(applyModelCatalog).mockResolvedValue(updated);
    render(<View owner="admin" />);
    const button = await screen.findByRole('button', { name: 'Update model list' });
    expect(applyModelCatalog).not.toHaveBeenCalled();
    expect(screen.getByText(/Last catalog change:/).querySelector('time')).toHaveAttribute('datetime', initial.available!.changedAt);
    fireEvent.click(button);
    expect(await screen.findByText(/Added: Next fixture/)).toHaveTextContent(`Moved to legacy: ${oldModel.name}`);
    expect(applyModelCatalog).toHaveBeenCalledExactlyOnceWith('def', expect.any(AbortSignal));
  });
  it('does not present success on mismatch; requires a fresh check before retry', async () => {
    vi.mocked(readModelCatalog).mockResolvedValue(initial);
    vi.mocked(applyModelCatalog).mockResolvedValue(initial);
    render(<View owner="admin" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update model list' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('not confirmed');
    expect(screen.queryByRole('button', { name: 'Update model list' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await screen.findByRole('button', { name: 'Update model list' });
    expect(readModelCatalog).toHaveBeenCalledTimes(2);
  });
  it('identifies compatibility adjustments on a reconciled installed feed', async () => {
    vi.mocked(readModelCatalog).mockResolvedValue({ ...updated, installed: { ...updated.installed, reconciledWithBundled: true } });
    render(<View owner="admin" />);
    await screen.findByText('Includes compatibility adjustments for this ProPR version.');
    expect(screen.getByText(/Last catalog change:/).querySelector('time')).toHaveAttribute('datetime', updated.installed.changedAt!);
  });
  it('distinguishes an unreachable feed from an up-to-date catalog', async () => {
    vi.mocked(readModelCatalog).mockResolvedValue({ ...initial, check: 'unavailable', available: null });
    render(<View owner="admin" />);
    await screen.findByText(/Update check unavailable/);
    expect(screen.queryByText(/up to date/)).toBeNull();
  });
  it('does not fetch without permission, and ignores results after access is removed', async () => {
    let finish!: (value: CatalogStatus) => void;
    vi.mocked(readModelCatalog).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<View owner={null} />);
    expect(readModelCatalog).not.toHaveBeenCalled();
    view.rerender(<View owner="admin" />);
    await waitFor(() => expect(readModelCatalog).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled();
    view.rerender(<View owner={null} />);
    await act(async () => finish(initial));
    expect(vi.mocked(readModelCatalog).mock.calls[0][0].aborted).toBe(true);
    expect(screen.queryByText('New model list available')).toBeNull();
  });
});
