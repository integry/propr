import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { getStatusPill } from './utils.tsx';

describe('lifecycle status presentation', () => {
  it.each(['active', 'implementing', 'processing', 'claude_execution', 'post_processing'])(
    'renders the Implementing badge for the %s worker state',
    status => {
      render(<>{getStatusPill(status)}</>);
      const pill = screen.getByText('Implementing');
      expect(pill).toBeInTheDocument();
      expect(pill.parentElement!.querySelector('svg')).toHaveClass('motion-safe:animate-spin');
    }
  );

  it.each(['active', 'processing', 'claude_execution', 'post_processing'])(
    'labels an active review as Review in the %s state', status => {
      render(<>{getStatusPill(status, 'Review')}</>);
      expect(screen.getByText('Review')).toBeInTheDocument();
      expect(screen.queryByText('Implementing')).not.toBeInTheDocument();
    }
  );

  it.each(['completed', 'failed', 'cancelled', 'pending'])(
    'preserves the %s lifecycle for reviews', status => {
      render(<>{getStatusPill(status, 'Review')}</>);
      expect(screen.queryByText('Review')).not.toBeInTheDocument();
    }
  );

  it.each(['waiting', 'pending', 'queued'])('renders a clock and Pending for the %s queue state', status => {
    render(<>{getStatusPill(status)}</>);
    const pill = screen.getByText('Pending');
    expect(pill.parentElement!.querySelector('svg')).toHaveClass('lucide-clock-3');
    expect(pill.parentElement!.querySelector('svg')).not.toHaveClass('motion-safe:animate-spin');
  });

  it('distinguishes merged, completed and failed runs without relying on color', () => {
    render(<>{getStatusPill('merged')}{getStatusPill('completed')}{getStatusPill('failed')}</>);
    expect(screen.getByText('Merged').parentElement).toContainElement(screen.getByTestId('status-merged-icon'));
    expect(screen.getByText('Completed').parentElement!.querySelector('svg')).toHaveClass('lucide-circle-check');
    expect(screen.getByText('Failed').parentElement!.querySelector('svg')).toHaveClass('lucide-circle-x');
  });
});
