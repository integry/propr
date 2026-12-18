import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAgentHealth } from '../../api/agentHealthApi';
import type { AgentConfig } from '../../api/proprApi';
import { useAgentHealth } from './useAgentHealth';

vi.mock('../../api/agentHealthApi', () => ({ checkAgentHealth: vi.fn() }));
const check = vi.mocked(checkAgentHealth);
const dot: AgentConfig = {
  id: 'dot-fixture', type: 'dot', alias: 'dot', enabled: false,
  dockerImage: '', configPath: '', supportedModels: ['dot-gpt-6.3-astra'],
};
const flushReceipts = () => act(async () => { await Promise.resolve(); });

describe('disabled Dot setup checks', () => {
  beforeEach(() => {
    check.mockReset();
    check.mockResolvedValue({ agentId: dot.id, status: 'disabled', dotSetupStatus: 'configured' });
  });

  async function startSetupCheck() {
    const hook = renderHook(({ agents }) => useAgentHealth(agents, false), { initialProps: { agents: [dot] } });
    expect(check).not.toHaveBeenCalled();
    act(() => hook.result.current.recheck(dot.id, true, true));
    await flushReceipts();
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenLastCalledWith(dot.id, expect.any(String), true);
    expect(hook.result.current.health(dot)).toMatchObject({ dotSetupStatus: 'configured' });
    return hook;
  }

  it('does not start a new disabled check after an enabled period without another explicit request', async () => {
    const { rerender, result } = await startSetupCheck();
    rerender({ agents: [{ ...dot, enabled: true }] });
    await flushReceipts();
    expect(check).toHaveBeenCalledTimes(2); // ordinary enabled health
    rerender({ agents: [dot] });
    await flushReceipts();
    expect(check).toHaveBeenCalledTimes(2);
    expect(result.current.health(dot)).toBeUndefined();
    act(() => result.current.recheck(dot.id, true, true));
    await flushReceipts();
    expect(check).toHaveBeenCalledTimes(3);
  });

  it.each(['deleted', 'changed to a local type'])('does not reuse a setup check after the agent is %s', async (transition) => {
    const { rerender, result } = await startSetupCheck();
    rerender({ agents: transition === 'deleted' ? [] : [{ ...dot, type: 'claude' }] });
    await flushReceipts();
    expect(check).toHaveBeenCalledTimes(1);
    rerender({ agents: [dot] });
    await flushReceipts();
    expect(check).toHaveBeenCalledTimes(1);
    expect(result.current.health(dot)).toBeUndefined();
  });
});
