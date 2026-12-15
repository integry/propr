import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import AgentCredentialSetup from './AgentCredentialSetup';

const props = { type: 'opencode' as const, configPath: '~/.propr/agent-credentials/a/opencode', credentialSetup: 'login' as const, onCredentialSetupChange: vi.fn(), onConfigPathChange: vi.fn() };

describe('AgentCredentialSetup', () => {
  it('points an existing agent to Log in on its card, since editing has no credential choice', () => {
    render(<AgentCredentialSetup {...props} isEditing />);
    expect(screen.getByTestId('agent-edit-login-hint').textContent).toContain('Log in');
  });

  it('offers the credential choices, not the hint, when adding an agent', () => {
    render(<AgentCredentialSetup {...props} isEditing={false} />);
    expect(screen.queryByTestId('agent-edit-login-hint')).toBeNull();
    expect(screen.getByRole('group', { name: 'Credential setup' })).toBeTruthy();
  });
});
