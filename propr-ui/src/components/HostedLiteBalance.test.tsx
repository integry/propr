import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import HostedLiteBalance from './HostedLiteBalance';

it('does not advertise a hosted plan on an ordinary instance or confuse failed reads with zero', () => {
  const { rerender } = render(<HostedLiteBalance />);
  expect(screen.queryByRole('region')).toBeNull();
  rerender(<HostedLiteBalance balance={{ state: 'unavailable' }} />);
  expect(screen.getByRole('status')).toHaveTextContent('Balance unavailable');
  expect(screen.queryByText(/0 sec/)).toBeNull();
  rerender(<HostedLiteBalance balance={{ state: 'available', readAt: 1, spendableSeconds: 0, allowance: null, packs: [] }} />);
  expect(screen.getByText('0 sec')).toBeVisible();
  expect(screen.getByText('No current plan allowance.')).toBeVisible();
  expect(screen.getByText('No unexpired time packs.')).toBeVisible();
});

it('shows exact agent time, separate credits, freeze state and absolute expiries', () => {
  render(<HostedLiteBalance balance={{
    state: 'available', readAt: 1800000000, spendableSeconds: 95,
    allowance: { kind: 'monthly', remainingSeconds: 64, spendable: true, expiresAt: 1800000120 },
    packs: [{ remainingSeconds: 31, spendable: true, expiresAt: 1800000240 }, { remainingSeconds: 65, spendable: false, expiresAt: 1800000360 }],
  }} />);
  const region = screen.getByRole('region', { name: 'Hosted Lite agent time' });
  expect(within(region).getByText('1 min 35 sec')).toBeVisible();
  const lines = within(region).getAllByRole('listitem');
  expect(lines[0]).toHaveTextContent('Monthly allowance: 1 min 4 sec · Available');
  expect(lines[1]).toHaveTextContent('Time pack 1: 31 sec · Available');
  expect(lines[2]).toHaveTextContent('Time pack 2: 1 min 5 sec · Frozen, not included in available time');
  expect(lines[2].querySelector('time')).toHaveAttribute('datetime', new Date(1800000360 * 1000).toISOString());
  expect(within(region).queryByRole('button')).toBeNull();
});
