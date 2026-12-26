import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HTMLAttributes, PropsWithChildren } from 'react';
import type { AgentConfig } from '../api/proprApi';
import type { SyntheticAgentConfig } from '@propr/shared';
import { CommittedConfigWriteError } from '../api/apiClient';
import AiAgentsPage from './AiAgentsPage';

const apiMocks = vi.hoisted(() => ({
  chatWithAgents: vi.fn(),
  getAgents: vi.fn(),
  saveAgents: vi.fn(),
  getSyntheticAgents: vi.fn(),
  saveSyntheticAgents: vi.fn(),
}));

const agentTankApiMocks = vi.hoisted(() => ({
  getAgentTankStatus: vi.fn(),
}));

vi.mock('../api/proprApi', () => apiMocks);
vi.mock('../api/revertApi', () => agentTankApiMocks);

type MockPanelProps = PropsWithChildren<HTMLAttributes<HTMLDivElement> & {
  defaultSize?: number;
  direction?: string;
  hitAreaMargins?: unknown;
  keyboardResizeBy?: number;
  minSize?: number;
  order?: number;
}>;

vi.mock('react-resizable-panels', () => ({
  Panel: ({ children, defaultSize, minSize, order, ...props }: MockPanelProps) => (
    <div
      {...props}
      data-mock-panel="true"
      data-default-size={defaultSize}
      data-min-size={minSize}
      data-order={order}
    >
      {children}
    </div>
  ),
  PanelGroup: ({ children, direction, keyboardResizeBy, ...props }: MockPanelProps) => (
    <div {...props} data-mock-panel-group={direction} data-keyboard-resize-by={keyboardResizeBy}>
      {children}
    </div>
  ),
  PanelResizeHandle: ({ children, ...props }: MockPanelProps) => {
    const { hitAreaMargins, ...htmlProps } = props;
    void hitAreaMargins;
    return <div {...htmlProps}>{children}</div>;
  }
}));

const sharedModelId = 'provider:model:1';
const sharedModelDisplayName = 'Provider Model 1';

const agents: AgentConfig[] = [
  {
    id: 'agent:first',
    type: 'codex',
    alias: 'First Codex',
    enabled: true,
    dockerImage: 'codex',
    configPath: '/first',
    supportedModels: [sharedModelId]
  },
  {
    id: 'agent:second',
    type: 'codex',
    alias: 'Second Codex',
    enabled: true,
    dockerImage: 'codex',
    configPath: '/second',
    supportedModels: [sharedModelId]
  },
  {
    id: 'agent:disabled',
    type: 'codex',
    alias: 'Disabled Codex',
    enabled: false,
    dockerImage: 'codex',
    configPath: '/disabled',
    supportedModels: [sharedModelId]
  }
];

const syntheticPool: SyntheticAgentConfig = {
  id: '11111111-1111-4111-8111-111111111111',
  alias: 'Balanced Pool',
  enabled: true,
  defaultModel: 'balanced',
  models: [{
    id: 'balanced',
    displayName: 'Balanced',
    enabled: true,
    strategy: 'round_robin',
    members: [{
      id: '22222222-2222-4222-8222-222222222222',
      directAgentAlias: 'First Codex',
      model: sharedModelId,
      enabled: true,
      priority: 100,
    }],
  }],
};

describe('AiAgentsPage model selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getAgents.mockResolvedValue({ agents });
    apiMocks.chatWithAgents.mockResolvedValue({ results: [] });
    apiMocks.saveAgents.mockResolvedValue({ success: true, agents });
    apiMocks.getSyntheticAgents.mockResolvedValue({ synthetic_agents: [syntheticPool] });
    apiMocks.saveSyntheticAgents.mockResolvedValue({ success: true, synthetic_agents: [syntheticPool] });
    agentTankApiMocks.getAgentTankStatus.mockResolvedValue({ available: true });
  });

  it('places each desktop header and content region in the same resizable pane', async () => {
    render(<AiAgentsPage />);

    await screen.findAllByRole('button', { name: `First Codex: ${sharedModelDisplayName}` });

    const group = screen.getByTestId('ai-agents-panel-group');
    const configurationPane = screen.getByTestId('ai-agents-configuration-pane');
    const playgroundPane = screen.getByTestId('ai-agents-playground-pane');
    const configurationPanel = configurationPane.parentElement;
    const playgroundPanel = playgroundPane.parentElement;

    expect(document.querySelectorAll('[data-mock-panel-group]')).toHaveLength(1);
    expect(group.querySelectorAll(':scope > [data-mock-panel="true"]')).toHaveLength(2);
    expect(configurationPanel).toContainElement(screen.getByRole('heading', { name: 'Coding agents', level: 2 }));
    expect(configurationPanel).toContainElement(screen.getByTestId('ai-agents-configuration-scroll'));
    expect(configurationPanel).toContainElement(screen.getByRole('button', { name: '+ Add Agent' }));
    expect(playgroundPanel).toContainElement(screen.getByRole('heading', { name: 'Playground', level: 2 }));
    expect(playgroundPanel).toContainElement(screen.getByTestId('ai-agents-playground-content'));
  });

  it('replaces Playground selections with the exact enabled agent/model pair and opens the mobile Playground', async () => {
    render(<AiAgentsPage />);

    const firstChips = await screen.findAllByRole('button', {
      name: `First Codex: ${sharedModelDisplayName}`
    });
    await waitFor(() => {
      firstChips.forEach(chip => expect(chip).toHaveAttribute('aria-pressed', 'true'));
    });

    const modelSearch = screen.getAllByRole('combobox', { name: 'Search and add models to compare' })[0];
    fireEvent.focus(modelSearch);
    fireEvent.change(modelSearch, { target: { value: 'Second Codex' } });
    fireEvent.click(screen.getByRole('option', { name: /Second Codex/ }));

    await waitFor(() => {
      screen.getAllByRole('button', {
        name: `First Codex: ${sharedModelDisplayName}`
      }).forEach(chip => expect(chip).toHaveAttribute('aria-pressed', 'true'));
      screen.getAllByRole('button', {
        name: `Second Codex: ${sharedModelDisplayName}`
      }).forEach(chip => expect(chip).toHaveAttribute('aria-pressed', 'true'));
    });

    fireEvent.click(screen.getByRole('button', { name: 'Configuration' }));

    for (const group of screen.getAllByRole('region', { name: 'Codex account group' })) {
      fireEvent.click(within(group).getByRole('button', { name: /Codex accounts/ }));
    }
    const disabledModelButtons = screen.getAllByRole('button', {
      name: `Select ${sharedModelDisplayName} from Disabled Codex in Playground`
    });
    disabledModelButtons.forEach(button => expect(button).toBeDisabled());
    fireEvent.click(disabledModelButtons[0]);

    expect(screen.getByRole('button', {
      name: `First Codex: ${sharedModelDisplayName}`
    })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', {
      name: `Second Codex: ${sharedModelDisplayName}`
    })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getAllByRole('button', {
      name: `Select ${sharedModelDisplayName} from Second Codex in Playground`
    })[0]);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Playground' })).toHaveClass('border-b-2');
      expect(screen.queryByRole('button', {
        name: `First Codex: ${sharedModelDisplayName}`
      })).not.toBeInTheDocument();
      screen.getAllByRole('button', {
        name: `Second Codex: ${sharedModelDisplayName}`
      }).forEach(chip => expect(chip).toHaveAttribute('aria-pressed', 'true'));
    });

    const playgroundInput = screen.getAllByPlaceholderText('Type a message to test...')[0];
    fireEvent.change(playgroundInput, { target: { value: 'Hello' } });
    fireEvent.keyDown(playgroundInput, { key: 'Enter' });

    await waitFor(() => {
      expect(apiMocks.chatWithAgents).toHaveBeenCalledWith(
        [{ agentId: 'agent:second', model: sharedModelId }],
        'Hello',
        ''
      );
    });
  });

  it('sends the stable synthetic configuration ID and virtual model from the Playground', async () => {
    render(<AiAgentsPage />);

    const directChips = await screen.findAllByRole('button', { name: `First Codex: ${sharedModelDisplayName}` });
    await waitFor(() => directChips.forEach(chip => expect(chip).toHaveAttribute('aria-pressed', 'true')));
    const modelSearch = screen.getAllByRole('combobox', { name: 'Search and add models to compare' })[0];
    fireEvent.focus(modelSearch);
    fireEvent.change(modelSearch, { target: { value: 'Balanced Pool' } });
    fireEvent.click(screen.getByRole('option', { name: /Balanced Pool/ }));
    fireEvent.click(directChips[0]);

    const playgroundInput = screen.getAllByPlaceholderText('Type a message to test...')[0];
    fireEvent.change(playgroundInput, { target: { value: 'Route this' } });
    fireEvent.keyDown(playgroundInput, { key: 'Enter' });

    await waitFor(() => expect(apiMocks.chatWithAgents).toHaveBeenCalledWith(
      [{
        agentId: syntheticPool.id,
        syntheticConfigId: syntheticPool.id,
        model: 'balanced',
      }],
      'Route this',
      '',
    ));
  });

  it('reloads persisted synthetic pools and closes the editor after a committed save warning', async () => {
    const persistedPool = { ...syntheticPool, alias: 'Persisted Pool' };
    apiMocks.getSyntheticAgents
      .mockResolvedValueOnce({ synthetic_agents: [syntheticPool] })
      .mockResolvedValueOnce({ synthetic_agents: [persistedPool] });
    apiMocks.saveSyntheticAgents.mockRejectedValueOnce(new CommittedConfigWriteError(500, {
      committed: true,
      warning: 'Synthetic pools were saved, but registry publication failed.',
    }));

    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Pools' }));
    const poolName = await screen.findByText('Balanced Pool');
    fireEvent.click(poolName.closest('button')!);
    fireEvent.change(screen.getByLabelText('Alias'), { target: { value: 'Draft Pool' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pool' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Synthetic pool editor' })).not.toBeInTheDocument());
    expect(apiMocks.getSyntheticAgents).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('Persisted Pool')).toBeInTheDocument();
    expect(screen.getByText(/Synthetic pools were saved, but registry publication failed.*has been reloaded/)).toBeInTheDocument();
  });

  it('blocks synthetic mutations when committed state cannot be reloaded', async () => {
    apiMocks.getSyntheticAgents
      .mockResolvedValueOnce({ synthetic_agents: [syntheticPool] })
      .mockRejectedValueOnce(new Error('refresh unavailable'));
    apiMocks.saveSyntheticAgents.mockRejectedValueOnce(new CommittedConfigWriteError(500, {
      committed: true,
      error: 'Synthetic pools were saved, but registry publication failed.',
    }));

    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Pools' }));
    const poolName = await screen.findByText('Balanced Pool');
    fireEvent.click(poolName.closest('button')!);
    fireEvent.change(screen.getByLabelText('Alias'), { target: { value: 'Draft Pool' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save pool' }));

    expect(await screen.findByText(/Automatic refresh failed \(refresh unavailable\).*Reload this page/)).toBeInTheDocument();
    expect(screen.getByLabelText('Alias')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save pool' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save pool' }));
    expect(apiMocks.saveSyntheticAgents).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Close synthetic pool editor' }));
    expect(screen.getByRole('button', { name: '+ Add Pool' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete synthetic pool Balanced Pool' })).toBeDisabled();
  });

  it('blocks synthetic mutations when the initial configuration load fails', async () => {
    apiMocks.getSyntheticAgents.mockRejectedValueOnce(new Error('initial load unavailable'));

    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Pools' }));
    expect(await screen.findByText('initial load unavailable')).toBeInTheDocument();

    const addPoolButton = screen.getByRole('button', { name: '+ Add Pool' });
    const createPoolButton = screen.getByRole('button', { name: 'Create synthetic pool' });
    expect(addPoolButton).toBeDisabled();
    expect(createPoolButton).toBeDisabled();

    fireEvent.click(addPoolButton);
    fireEvent.click(createPoolButton);

    expect(screen.queryByRole('dialog', { name: 'Synthetic pool editor' })).not.toBeInTheDocument();
    expect(apiMocks.saveSyntheticAgents).not.toHaveBeenCalled();
  });

  it('consumes a cancelled add request before switching configuration views', async () => {
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Pools' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add Pool' }));
    expect(await screen.findByRole('dialog', { name: 'Synthetic pool editor' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Synthetic pool editor' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Direct agents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic Pools' }));

    expect(screen.queryByRole('dialog', { name: 'Synthetic pool editor' })).not.toBeInTheDocument();
  });

  it('keeps the virtual model ID focused while it is edited', async () => {
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Pools' }));
    fireEvent.click((await screen.findByText('Balanced Pool')).closest('button')!);

    const modelId = screen.getByLabelText('Virtual model ID');
    modelId.focus();
    fireEvent.change(modelId, { target: { value: 'balanced-next' } });

    expect(modelId).toHaveFocus();
    expect(modelId).toHaveValue('balanced-next');
  });

  it('shows each synthetic model GitHub label and updates the editor preview', async () => {
    const labeledPool: SyntheticAgentConfig = {
      ...syntheticPool,
      alias: 'balanced-pool',
      models: [
        syntheticPool.models[0],
        {
          ...syntheticPool.models[0],
          id: 'review',
          displayName: 'Review',
          members: [{
            ...syntheticPool.models[0].members[0],
            id: '33333333-3333-4333-8333-333333333333',
          }],
        },
      ],
    };
    apiMocks.getSyntheticAgents.mockResolvedValue({ synthetic_agents: [labeledPool] });

    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Pools' }));
    expect(await screen.findByText('llm-balanced-pool~balanced')).toBeInTheDocument();
    expect(screen.getByText('llm-balanced-pool~review')).toBeInTheDocument();

    fireEvent.click(screen.getByText('balanced-pool').closest('button')!);
    fireEvent.change(screen.getByLabelText('Alias'), { target: { value: 'routing-pool' } });
    fireEvent.change(screen.getAllByLabelText('Virtual model ID')[0], { target: { value: 'primary' } });

    expect(screen.getByText('llm-routing-pool~primary')).toBeInTheDocument();
    expect(screen.getByText('llm-routing-pool~review')).toBeInTheDocument();
  });

  it.each([
    [true, false],
    [false, true],
  ])('shows the usage-cap warning only when Agent Tank availability is %s', async (available, warningExpected) => {
    agentTankApiMocks.getAgentTankStatus.mockResolvedValue({ available });
    apiMocks.getSyntheticAgents.mockResolvedValue({
      synthetic_agents: [{
        ...syntheticPool,
        models: [{
          ...syntheticPool.models[0],
          members: [{
            ...syntheticPool.models[0].members[0],
            usageLimits: { weeklyMaxPercent: 80 },
          }],
        }],
      }],
    });

    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Pools' }));
    fireEvent.click((await screen.findByText('Balanced Pool')).closest('button')!);
    await waitFor(() => expect(agentTankApiMocks.getAgentTankStatus).toHaveBeenCalled());

    const warning = screen.queryByText(/Usage caps require fresh Agent Tank data/);
    if (warningExpected) expect(warning).toBeInTheDocument();
    else expect(warning).not.toBeInTheDocument();
  });
});
