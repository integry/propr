import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { updateSettings } from '../../api/configApi';
import { PluginDestinationLimitsSection } from './PluginDestinationLimitsSection';

vi.mock('../../api/configApi', () => ({ updateSettings: vi.fn() }));

it('uses saved/default limits, rejects out-of-range values and sends only the one edited policy', async () => {
  const saved = vi.fn();
  render(<PluginDestinationLimitsSection saved={{ plugin_outbound_endpoint_limit: 12 }} onSaved={saved} />);
  const outbound = screen.getByLabelText('Outbound webhook endpoints');
  const chat = screen.getByLabelText('Named webhook destinations per chat plugin');
  expect(outbound).toHaveValue(12);
  expect(chat).toHaveValue(25);
  const button = within(outbound.parentElement!).getByRole('button');
  fireEvent.change(outbound, { target: { value: '17' } });
  expect(button).toBeDisabled();
  fireEvent.change(outbound, { target: { value: '3' } });
  vi.mocked(updateSettings).mockResolvedValueOnce({ success: true });
  fireEvent.click(button);
  await waitFor(() => expect(saved).toHaveBeenCalledWith('plugin_outbound_endpoint_limit', 3));
  expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ plugin_outbound_endpoint_limit: 3 });
  expect(chat).toHaveValue(25);
  vi.mocked(updateSettings).mockRejectedValueOnce(new Error('Permission denied'));
  fireEvent.change(chat, { target: { value: '50' } });
  fireEvent.click(within(chat.parentElement!).getByRole('button'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied');
  expect(saved).toHaveBeenCalledTimes(1);
});
