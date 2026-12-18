import type { PluginManifestView } from '../../api/pluginsApi';

type Presentation = { summary: string; note?: string };

export function isOfficialPlugin(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(PRESENTATION, id);
}

/** Brief user-facing introductions for shipped integrations. The full manifest stays available on the detail page. */
const PRESENTATION: Record<string, Presentation> = {
  webhooks: { summary: 'Send signed ProPR events to an HTTPS endpoint you choose.' },
  slack: { summary: 'Send ProPR updates to Slack. With a Slack app, bot mentions can start work.' },
  discord: { summary: 'Send ProPR updates to a Discord channel.' },
  teams: { summary: 'Send ProPR updates to Microsoft Teams through a Workflows webhook.' },
  linear: { summary: 'Turn labeled Linear tickets into GitHub issues and sync progress back to Linear.' },
  jira: { summary: 'Turn labeled Jira Cloud tickets into GitHub issues and sync progress back to Jira.', note: 'Jira Data Center is not supported.' },
  sentry: { summary: 'Create GitHub issues from Sentry errors. Starting tasks automatically is off by default.' },
  notion: { summary: 'Let agents read and search linked Notion pages without editing them.' },
  cloudflare: {
    summary: 'Request a pull request preview on Cloudflare with a comment.',
    note: 'Use a dedicated preview project and credentials without production access. This command is intended for previews; production follows the merge into the production branch.',
  },
  vercel: {
    summary: 'Request a pull request preview on Vercel with a comment.',
    note: 'Use a dedicated preview project and credentials without production access for preview work. Production requests require an administrator to enable them and a comment that explicitly asks for production.',
  },
};

export function pluginPresentation(manifest: PluginManifestView): Presentation {
  return isOfficialPlugin(manifest.id) ? PRESENTATION[manifest.id] : { summary: manifest.description };
}
