import { fireEvent, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listPlugins } from '../../api/pluginsApi';
import { exampleAt, examplePlugin, member, renderPluginsPage } from './pluginFixtures.testUtils';

vi.mock('../../api/pluginsApi', async importOriginal => ({ ...(await importOriginal<object>()), listPlugins: vi.fn() }));

const named = (id: string, name: string, category: NonNullable<ReturnType<typeof examplePlugin>['manifest']>['category'], over = {}) => {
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
    const branded = ['cloudflare', 'discord', 'jira', 'linear', 'notion', 'sentry', 'slack', 'teams', 'vercel'];
    const fallback = ['webhooks', 'constructor'];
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

  it('shows Notion’s cube and keeps trademark notices available without showing the list by default', async () => {
    vi.mocked(listPlugins).mockResolvedValue({ plugins: [
      named('notion', 'Notion', 'context'), named('slack', 'Slack', 'messaging'), named('teams', 'Microsoft Teams', 'messaging'),
      named('cloudflare', 'Cloudflare', 'deployment'), named('vercel', 'Vercel', 'deployment'), named('webhooks', 'Outbound webhooks', 'other'),
    ] });
    renderPluginsPage();
    const notion = await screen.findByRole('link', { name: 'Notion: open' });
    expect(within(notion).getByTestId('plugin-mark')).toHaveAttribute('data-brand', 'notion');
    expect(within(notion).queryByRole('img', { name: 'Made for Notion' })).not.toBeInTheDocument();
    expect(within(notion).getByTestId('plugin-category')).toHaveTextContent('Context');
    const notices = [/^Notion and the Notion logo/, /^Slack is a trademark and service mark/, /^Microsoft and Microsoft Teams/, /^Cloudflare and the Cloudflare logo/, /^Vercel, the Vercel design,/];
    const disclosure = screen.getByText('Trademark notices', { selector: 'summary' });
    expect(disclosure.parentElement).not.toHaveAttribute('open');
    for (const notice of notices) expect(screen.getByText(notice)).not.toBeVisible();
    fireEvent.click(disclosure);
    for (const notice of notices) expect(screen.getByText(notice)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Cloudflare: open' }).querySelector('sup')).toHaveTextContent('®');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'context' } });
    expect(within(notion).getByTestId('plugin-mark')).toHaveAttribute('data-brand', 'notion');
    expect(screen.getByText(notices[0])).toBeVisible();
    for (const notice of notices.slice(1)) expect(screen.queryByText(notice)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search by name'), { target: { value: 'no results' } });
    expect(screen.queryByText('Trademark notices', { selector: 'summary' })).not.toBeInTheDocument();
    expect(screen.queryByText(notices[0])).not.toBeInTheDocument();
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
