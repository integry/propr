import { fireEvent, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listPlugins } from '../../api/pluginsApi';
import { exampleAt, examplePlugin, member, renderPluginsPage } from './pluginFixtures.testUtils';

vi.mock('../../api/pluginsApi', async importOriginal => ({ ...(await importOriginal<object>()), listPlugins: vi.fn() }));

const named = (id: string, name: string, category: 'messaging' | 'deployment', over = {}) => {
  const base = examplePlugin();
  return { ...base, ...over, id, manifest: { ...base.manifest!, id, name, category } };
};

describe('Plugins catalog', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('shows a card per plugin with its name, description, category and state badge', async () => {
    vi.mocked(listPlugins).mockResolvedValue({ plugins: [examplePlugin(), named('chat', 'Team chat', 'messaging', { ...exampleAt('enabled') })] });
    renderPluginsPage();
    const cards = await screen.findAllByTestId('plugin-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent('Example pack');
    expect(cards[0]).toHaveTextContent('A small development plugin.');
    expect(cards[0]).toHaveTextContent('Other');
    expect(within(cards[0]).getByTestId('plugin-state')).toHaveTextContent('Not installed');
    expect(within(cards[1]).getByTestId('plugin-state')).toHaveTextContent('Enabled');
    expect(within(cards[1]).getByRole('link')).toHaveAttribute('href', '/plugins/chat');
  });

  it('shows a concise, accessible summary instead of the deployment manifest paragraph', async () => {
    const cloudflare = named('cloudflare', 'Cloudflare', 'deployment');
    cloudflare.manifest.description = 'A read-only server, a deploy skill and a long manifest.';
    vi.mocked(listPlugins).mockResolvedValue({ plugins: [cloudflare] });
    renderPluginsPage();
    const card = await screen.findByTestId('plugin-card');
    const link = within(card).getByRole('link', { name: 'Cloudflare: open' });
    expect(link).toHaveAccessibleDescription('Request a pull request preview on Cloudflare with a comment.');
    expect(card).not.toHaveTextContent(cloudflare.manifest.description);
  });

  it('places decorative category icons by the label and permits only bundled provider marks', async () => {
    const branded = ['discord', 'jira', 'linear', 'sentry', 'vercel'];
    const fallback = ['slack', 'teams', 'notion', 'cloudflare', 'webhooks', 'constructor'];
    const plugins = [...branded, ...fallback].map(id => named(id, id, 'messaging'));
    vi.mocked(listPlugins).mockResolvedValue({ plugins });
    renderPluginsPage();
    const cards = await screen.findAllByTestId('plugin-card');
    for (const [index, card] of cards.entries()) {
      const content = within(card);
      const mark = content.getByTestId('plugin-mark');
      const category = content.getByTestId('plugin-category');
      const { id } = plugins[index];
      expect(mark).toHaveAttribute('aria-hidden', 'true');
      expect(category).toHaveTextContent('Messaging');
      expect(category.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      if (branded.includes(id)) {
        expect(mark).toHaveAttribute('data-brand', id);
        expect(mark.querySelector('img')).toHaveAttribute('alt', '');
      } else {
        expect(mark).not.toHaveAttribute('data-brand');
        expect(mark.querySelector('img')).toBeNull();
      }
    }
  });

  it('only shows Vercel attribution while the Vercel mark is displayed', async () => {
    vi.mocked(listPlugins).mockResolvedValue({ plugins: [named('vercel', 'Vercel', 'deployment'), named('webhooks', 'Outbound webhooks', 'messaging')] });
    renderPluginsPage();
    await screen.findByText(/^Vercel, the Vercel design,/);
    fireEvent.change(screen.getByLabelText('Search by name'), { target: { value: 'webhooks' } });
    expect(screen.queryByText(/^Vercel, the Vercel design,/)).not.toBeInTheDocument();
  });

  it('filters by category and searches by name', async () => {
    vi.mocked(listPlugins).mockResolvedValue({ plugins: [examplePlugin(), named('chat', 'Team chat', 'messaging'), named('ship', 'Shipper', 'deployment')] });
    renderPluginsPage();
    await screen.findAllByTestId('plugin-card');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'messaging' } });
    expect(screen.getAllByTestId('plugin-card').map(card => card.textContent)).toEqual([expect.stringContaining('Team chat')]);
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Search by name'), { target: { value: 'SHIP' } });
    expect(screen.getAllByTestId('plugin-card').map(card => card.textContent)).toEqual([expect.stringContaining('Shipper')]);
    fireEvent.change(screen.getByLabelText('Search by name'), { target: { value: 'nothing' } });
    expect(screen.queryAllByTestId('plugin-card')).toHaveLength(0);
    expect(screen.getByRole('status')).toHaveTextContent('No plugin matches this search.');
  });

  it('shows the API refusal when the list cannot be read', async () => {
    vi.mocked(listPlugins).mockRejectedValue(new Error('Current durable instance administrator access is required'));
    renderPluginsPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Current durable instance administrator access is required');
  });

  it('is not shown to members without instance settings administration', () => {
    renderPluginsPage('/plugins', member);
    expect(screen.getByRole('heading', { name: 'Administrator access required' })).toBeInTheDocument();
    expect(listPlugins).not.toHaveBeenCalled();
  });

  it('renders manifest text as plain text, never as markup', async () => {
    const base = examplePlugin();
    vi.mocked(listPlugins).mockResolvedValue({ plugins: [{ ...base, manifest: { ...base.manifest!, name: '<img src=x onerror=alert(1)>' } }] });
    const { container } = renderPluginsPage();
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });
});
