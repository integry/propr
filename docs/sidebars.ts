import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';
import officialPluginPages from './plugin-pages.json';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

/**
 * Creating a sidebar enables you to:
 - create an ordered group of docs
 - render a sidebar for each doc of that group
 - provide next/previous navigation

 The sidebars can be generated from the filesystem, or explicitly defined here.

 Create as many sidebars as you want.
 */
const sidebars: SidebarsConfig = {
  // Convention: this sidebar lists every page explicitly, so the order here is
  // authoritative. The `sidebar_position` front matter in individual tutorial
  // pages is ignored for ordering — keep those values only as a hint for
  // any auto-generated sidebar and adjust ordering here, not in front matter.
  tutorialSidebar: [
    'intro',
    'faq',
    {
      type: 'category',
      label: 'Setup',
      items: [
        'tutorials/setup',
        'tutorials/setup-local',
        'tutorials/setup-server',
        'tutorials/setup-vps',
        'tutorials/setup-vps-hardening',
        'tutorials/setup-source',
      ],
    },
    {
      type: 'category',
      label: 'Tutorials',
      items: [
        'tutorials/usage',
        'tutorials/end-to-end-workflow',
        'tutorials/planner-studio',
      ],
    },
    {
      type: 'doc',
      id: 'features/overview',
      label: 'Feature Overview',
    },
    {
      type: 'doc',
      id: 'features/web-ui',
      label: 'Web UI Guide',
    },
    {
      type: 'doc',
      id: 'features/voice-briefings',
      label: 'Voice Briefings',
    },
    {
      type: 'category',
      label: 'Core Workflow',
      items: [
        'features/launching-work',
        'features/goals',
        'features/agents',
        'features/dot-agent',
        'features/planning',
        'features/inbox',
        'features/mcp',
        'features/usage-tips',
        'features/work-splitting',
        'features/execution-safety',
        'features/observability',
      ],
    },
    {
      type: 'category',
      label: 'PR Control',
      items: [
        'features/pr-followup',
        'features/pr-status',
        'features/review-status-check',
        'features/assignment',
        'features/pr-commands',
        'features/mcp-chat',
        'features/visual-previews',
      ],
    },
    {
      type: 'category',
      label: 'Repository Context',
      items: [
        'features/repository-knowledge',
        'features/branch-config',
        'features/repository-workflow',
        'features/pr-templates',
      ],
    },
    {
      type: 'category',
      label: 'Plugins',
      items: [
        'features/plugins',
        'plugins/catalog',
        // One page per official plugin, in catalog order: generated from
        // packages/plugins/registry.json by `npm run plugins:docs`.
        ...officialPluginPages,
        'plugins/authoring',
      ],
    },
    {
      type: 'category',
      label: 'Reference',
      items: [
        'features/agents-and-models',
        'features/synthetic-pools',
        'features/propr-cli',
      ],
    },
    {
      type: 'category',
      label: 'Concepts',
      items: [
        'concepts/repository-best-practices',
        'concepts/security-overview',
        'concepts/software-factory',
        'concepts/glossary',
      ],
    },
    {
      type: 'category',
      label: 'Architecture',
      items: [
        'architecture/overview',
        'architecture/daemon',
        'architecture/worker',
        'architecture/coding-agent-integration',
        'architecture/agent-runtime',
        'architecture/runners',
        'architecture/git-management',
        'architecture/repository-event-journal',
        'architecture/plugin-runtime',
        'operations/web-ui-integration',
        'features/cli-workflows',
        {
          type: 'category',
          label: 'Related references',
          collapsed: true,
          items: [
            'architecture/worker-runtime',
            'architecture/git-runtime',
            'architecture/preview-storage-relay',
          ],
        },
      ],
    },
    {
      type: 'category',
      label: 'Operations',
      items: [
        'features/self-hosting',
        'operations/deployment',
        'operations/bullmq-upgrade',
        'operations/github-auth',
        'operations/propr-connect',
        'operations/connect-dashboard',
        'operations/hosted-ui-tunnel',
        'operations/deploy-fly',
        'operations/hosted-ui-release',
        'operations/desktop-application',
        'operations/linux-release-key',
        'operations/linux-rpm-signing',
        'operations/desktop-pairing',
        'operations/pwa-web-push',
        'operations/configuration-reference',
        'operations/settings-locations',
        'operations/metrics',
        'operations/agent-run-capacity',
        'operations/runners',
        'operations/runner-operations',
        'operations/runner-acceptance',
        'operations/idle-shutdown',
        'operations/api-reference',
        'operations/agent-tank',
        'operations/maintenance',
        'operations/troubleshooting',
      ],
    },
  ],
};

export default sidebars;
