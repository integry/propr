import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ProviderLogo } from './ProviderLogo';

describe('Dot provider icon', () => {
  it('uses the Dot model identity for a renamed Dot agent', () => {
    render(<ProviderLogo provider="external-worker" modelId="dot-gpt-6.3-astra" />);
    expect(screen.getByTestId('dot-provider-logo')).toHaveAttribute('aria-hidden', 'true');
  });

  it('does not brand another model Dot on the strength of a dot-like alias', () => {
    render(<ProviderLogo provider="dot-team" modelId="claude-opus-5-5" />);
    expect(screen.queryByTestId('dot-provider-logo')).not.toBeInTheDocument();
  });
});
