import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { AgentHeaderStatus } from './AgentHeaderStatus';
import type { AgentHealthState } from './useAgentHealth';

it.each<[AgentHealthState | undefined,string]>([
  [undefined,'Not checked'],
  [{status:'checking'},'Checking…'],
  [{agentId:'dot',status:'preparing'},'Preparing…'],
  [{agentId:'dot',status:'error',dotSetupStatus:'worker_not_configured',errorCode:'runtime_unavailable'},'Needs setup'],
  [{agentId:'dot',status:'ready',dotSetupStatus:'repository_not_configured'},'Needs repository'],
  [{agentId:'dot',status:'error',dotSetupStatus:'unavailable'},'Unavailable'],
  [{agentId:'dot',status:'error',errorCode:'runtime_unavailable'},'Unavailable'],
  [{agentId:'dot',status:'error',error:'private fixture detail',detail:'private fixture detail'},'Needs attention'],
  [{agentId:'dot',status:'ready',dotSetupStatus:'configured'},'Configured'],
  [{agentId:'dot',status:'ready'},'Configured'],
  [{agentId:'dot',status:'disabled'},'Inactive'],
])('shows safe compact Dot status %j', (health,label) => {
  render(<AgentHeaderStatus type="dot" enabled health={health} />);
  const status=screen.getByRole('status');
  expect(status).toHaveTextContent(label);
  expect(status.outerHTML).not.toContain('private fixture detail');
});

it('preserves disabled Dot and ordinary agent states', () => {
  const view=render(<AgentHeaderStatus type="dot" enabled={false} health={{agentId:'dot',status:'error'}} />);
  expect(screen.getByRole('status')).toHaveTextContent('Inactive');
  view.rerender(<AgentHeaderStatus type="codex" enabled health={{agentId:'codex',status:'error'}} />);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  view.rerender(<AgentHeaderStatus type="codex" enabled health={{agentId:'codex',status:'ready',model:'gpt-6.3-astra'}} />);
  expect(screen.getByRole('status')).toHaveTextContent('Ready');
});
