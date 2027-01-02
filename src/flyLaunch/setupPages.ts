/**
 * Server-rendered pages of the Fly dashboard launch setup wizard (#3827).
 * Plain HTML forms in the ProPR look (setupLayout.ts): the wizard runs before
 * the API and the Web UI start, so it serves its own few assets. Every page
 * works without JavaScript; the script enhances the forms and copy controls.
 * Every link that leaves the wizard opens in a new tab; only the GitHub flows
 * that return to the wizard (manifest, install, sign-in) navigate this tab.
 * Each submit button names its busy label in data-busy.
 *
 * Pages never contain stored secrets; token fields are always rendered empty.
 */
import type { HostedConsent } from './hostedEnrollment.js';
import type { RelayInstallation } from './connectSetup.js';
import { GITHUB_TOKEN_SETTINGS_URL, PROPR_APP_INSTALL_URL } from './connectSetup.js';
import { escapeHtml, externalLink, renderPage, secretField, why, type GithubPath, type InstanceInfo } from './setupLayout.js';

export type { GithubPath, InstanceInfo, SetupStep } from './setupLayout.js';
export { CONNECT_SETUP_STEPS, escapeHtml, SETUP_STEPS } from './setupLayout.js';
export { runtimePage, type RuntimeFormValues, type RuntimePageContext } from './setupRuntimePage.js';

export function claimPage(instance: InstanceInfo, error?: string): string {
    if (instance.issuedSetupCode) {
        return renderPage(instance, {
            title: 'Enter the setup code',
            step: 'claim',
            error,
            body: `<p>Enter the setup code shown in your ProPR account.</p>
<form method="post" action="/setup/claim">
${secretField('code', 'Setup code', { required: true, placeholder: 'XXXX-XXXX-XXXX', className: 'code' })}
${why('The first browser to enter the code claims the instance, and no other browser can set it up. Only the account that ordered this instance is shown the code.')}
<button type="submit" data-busy="Checking…">Claim this instance</button></form>`,
        });
    }
    return renderPage(instance, {
        title: 'Enter the setup code',
        step: 'claim',
        error,
        body: `<p>Enter the one-time code from this Machine's logs.</p>
<form method="post" action="/setup/claim">
${secretField('code', 'Setup code', { required: true, placeholder: 'XXXX-XXXX-XXXX', className: 'code' })}
<p class="hint">Find it in the dashboard's ${instance.app ? externalLink(`https://fly.io/apps/${encodeURIComponent(instance.app)}/monitoring`, 'Live Logs') : '<strong>Live Logs</strong>'} (or <code>fly logs</code>) after <code>ProPR setup code</code>.</p>
${why('The first browser to enter the code claims the instance, and no other browser can set it up. A restart before then prints a new code.')}
<button type="submit" data-busy="Checking…">Claim this instance</button></form>`,
    });
}

/** No forms on a no-referrer callback document: Chromium sends Origin: null for those POSTs. */
export function hostedCallbackErrorPage(instance: InstanceInfo, message: string): string {
    return renderPage(instance, {
        title: 'Return to this instance to continue',
        error: message,
        body: '<a class="button" href="/setup">Back to setup</a>',
    });
}

/** The read-only view for another tab while an exclusive hosted callback runs. */
export function hostedCallbackWaitingPage(instance: InstanceInfo): string {
    return renderPage(instance, {
        title: 'Finishing setup',
        refreshSeconds: 3,
        refreshUrl: '/setup',
        body: '<p role="status">ProPR Connect is finishing the current step. This page will continue when the instance receives the result.</p><p class="hint">Keep the confirmation tab open until it returns to setup.</p>',
    });
}

export function claimedElsewherePage(instance: InstanceInfo): string {
    if (instance.issuedSetupCode) {
        return renderPage(instance, {
            title: 'Setup is in progress',
            body: `<p>This instance was claimed in another browser.</p>
${why('<p>Continue in the browser where you entered the setup code. If you lost that session, contact ProPR support from your account.</p>', 'How do I recover access?')}`,
        });
    }
    return renderPage(instance, {
        title: 'Setup is in progress',
        body: `<p>This instance was claimed in another browser.</p>
${why(`<p>If you lost that browser session, run:</p>
<p><code>fly ssh console -C "rm /usr/src/app/data/fly-launch/setup.json"</code></p>
<p>Restart the Machine and use the new code from the logs.</p>
<p>Your saved settings are kept.</p>`, 'How do I recover access?')}`,
    });
}

/** The own-App manifest form. */
function manifestForm(publicUrl: string): string {
    return `<p>GitHub creates an App you own.</p>
${why(`The App manifest already includes this instance's URLs. ProPR reads issues and opens pull requests as that App, with no ProPR-hosted service in the path. Webhook: <code>${escapeHtml(publicUrl)}/webhook</code>; sign-in callback: <code>${escapeHtml(publicUrl)}/api/auth/github/callback</code>.`, 'What does it set up?')}
<form method="post" action="/setup/github/start">
<label for="org">Organization (optional)</label><input id="org" name="org" type="text" autocomplete="off" spellcheck="false" placeholder="Leave empty for your personal account">
<p class="hint">An organization you administer, or empty for your personal account.</p>
<label for="name">App name (optional)</label><input id="name" name="name" type="text" autocomplete="off" maxlength="34" placeholder="ProPR-${escapeHtml(new URL(publicUrl).hostname.split('.')[0])}">
<p class="hint">Unique across GitHub; if it is taken, change it on GitHub.</p>
<button type="submit" data-busy="Opening GitHub…">Continue to GitHub</button></form>`;
}

function installationPicker(installations: RelayInstallation[], heldToken: boolean): string {
    if (!installations.length) return '';
    return `<fieldset class="runtimes"><legend>Installation</legend>${installations.map((entry, i) =>
        `<label class="choice"><input type="radio" name="installation" value="${escapeHtml(entry.installationId)}"${i === 0 ? ' checked' : ''}> ${escapeHtml(entry.accountLogin || `installation ${entry.installationId}`)}${entry.accountType ? ` <span class="hint">(${escapeHtml(entry.accountType)})</span>` : ''}</label>`).join('')}
<p class="hint">${heldToken ? 'Pick one to finish connecting.' : 'Pick one and paste the token again.'}</p></fieldset>`;
}

/** How the ProPR App path gets the one-time GitHub user token for enrollment. */
export type DeviceSignIn = 'available' | 'disabled' | 'off';

export interface GithubPageOptions {
    /** An error from the ProPR App form. */
    connectError?: string;
    hostedEnrollment?: boolean;
    /** An error from the own-App form; opens that section. */
    ownAppError?: string;
    /** Installations to pick from, after a token that can use more than one. */
    installations?: RelayInstallation[];
    /** The installations came from a device sign-in whose token the wizard holds for the pick. */
    heldToken?: boolean;
    /**
     * `available`: sign in with GitHub's device flow (the default), with the
     * pasted token as a fallback; `disabled`: GitHub said the shared App does
     * not enable device flow; `off`: no client ID for the configured relay.
     */
    device?: DeviceSignIn;
}

const DEVICE_DISABLED_NOTE = '<p class="hint" role="status">Device sign-in isn\'t enabled for the ProPR App yet, so paste a token instead.</p>';

function pastedTokenForm(installations: RelayInstallation[]): string {
    return `<form method="post" action="/setup/connect/enroll">${installationPicker(installations, false)}
${secretField('githubToken', 'GitHub token', { required: true, placeholder: 'github_pat_…' })}
<p class="hint">Used once to enroll this instance, then discarded; never stored or logged.</p>
${why('ProPR Connect only reads who you are, to check that you can use the App\'s installation and to issue this instance\'s relay token. You can delete the token on GitHub right after.')}
<button type="submit" data-busy="Connecting…">Connect this instance</button></form>`;
}

const TOKEN_STEP = `<li><strong>Create a GitHub token</strong><br>${externalLink(GITHUB_TOKEN_SETTINGS_URL, 'New fine-grained token', 'secondary')}
<p class="hint">Use no permissions and choose the shortest expiry.</p></li>`;

/** The ProPR App section: install, then a device sign-in (or a pasted token) that enrolls this instance. */
function connectSection(options: GithubPageOptions): string {
    const { connectError, installations = [], heldToken = false, device = 'off' } = options;
    const install = `<li><strong>Install the ProPR App</strong> on your repositories<br>${externalLink(PROPR_APP_INSTALL_URL, 'Install the ProPR App on GitHub', 'secondary')}</li>`;
    let flow: string;
    if (heldToken && installations.length) {
        flow = `</ol><form method="post" action="/setup/connect/enroll">${installationPicker(installations, true)}
<button type="submit" data-busy="Connecting…">Connect this instance</button></form>`;
    } else if (device === 'available' && !installations.length) {
        flow = `<li><strong>Sign in with GitHub</strong>
<p class="hint">GitHub shows a one-time code to confirm.</p></li></ol>
<form method="post" action="/setup/connect/device"><button type="submit" data-busy="Asking GitHub…">Sign in with GitHub</button></form>
${why('ProPR Connect only reads who you are, to check that you can use the App\'s installation and to issue this instance\'s relay token. The GitHub sign-in is used for this once and never stored or logged.')}
<details class="advanced"><summary>Paste a GitHub token instead</summary><div><ol class="todo">${TOKEN_STEP}</ol>${pastedTokenForm([])}</div></details>`;
    } else {
        flow = `${TOKEN_STEP}</ol>${device === 'disabled' ? DEVICE_DISABLED_NOTE : ''}${pastedTokenForm(installations)}`;
    }
    return `<section class="path" aria-labelledby="connect-title"><h3 id="connect-title">Use the ProPR App <span class="badge">Recommended</span></h3>
<p class="hint">GitHub events reach this instance through ProPR Connect.</p>
${why('The shared ProPR App delivers events over Connect, so this instance needs no public webhook and no GitHub App of your own.')}
${connectError ? `<p class="error" role="alert">${escapeHtml(connectError)}</p>` : ''}<ol class="todo">
${install}
${options.hostedEnrollment ? '<li><form method="post" action="/setup/connect/hosted"><button type="submit">Enroll this instance with ProPR Connect</button></form><p class="hint">Confirm the exact Fly address as the installation owner. No GitHub token to paste.</p></li>' : ''}
${flow}</section>`;
}

/** The GitHub step: the ProPR App (recommended, default) or your own App (advanced). */
export function githubPage(instance: InstanceInfo, publicUrl: string, options: GithubPageOptions = {}): string {
    const { ownAppError } = options;
    return renderPage(instance, {
        title: 'Connect GitHub',
        step: 'github',
        body: `${connectSection(options)}
<details class="path"${ownAppError ? ' open' : ''}><summary>Advanced: Create your own GitHub App</summary>
${ownAppError ? `<p class="error" role="alert">${escapeHtml(ownAppError)}</p>` : ''}${manifestForm(publicUrl)}</details>`,
    });
}

/** Keep the trusted, claimed instance page open while the owner compares codes at Connect. */
export function hostedPairingPage(instance: InstanceInfo, consent: HostedConsent): string {
    return renderPage(instance, {
        title: 'Compare the pairing code',
        step: 'github',
        // No JavaScript or cross-origin polling is needed. A consumed, cancelled or
        // expired attempt redirects back to setup; a refresh never replaces a code.
        refreshSeconds: Math.min(10, consent.expiresInSeconds),
        refreshUrl: '/setup/connect/hosted',
        body: `<p>You started enrollment from <strong class="pairing-host">${escapeHtml(instance.host)}</strong>. Keep this page open while you confirm in ProPR Connect.</p>
<code id="hosted-pairing-code" class="pairing-code" aria-label="Pairing code">${escapeHtml(consent.pairingCode)}</code>
<p><strong>Only approve if both pages show the same six-digit code and exact Fly address, and you started setup here yourself.</strong> If you received the enrollment link from someone else, or the codes differ, do not approve.</p>
<p class="hint">Enrollment grants the instance full relay access to your installation. This comparison code expires in five minutes; each new attempt replaces the previous one.</p>
${externalLink(consent.url, 'Open ProPR Connect', 'button')}
<p class="hint" role="status">This page checks for completion automatically. After approval, continue setup in the Connect tab or here.</p>
<form method="post" action="/setup/connect/hosted/cancel"><button type="submit" class="link" data-busy="Cancelling…">Cancel and go back</button></form>
<form method="post" action="/setup/connect/hosted"><button type="submit" class="link" data-busy="Starting…">Start again with a new code</button></form>`,
    });
}

/** The device sign-in in progress: the user code, GitHub's page, and a refresh that checks on each interval. */
export function deviceCodePage(instance: InstanceInfo, waiting: { userCode: string; verificationUri: string; interval: number }, step: 'github' | 'admin' = 'github'): string {
    const path = step === 'admin' ? '/setup/admin/device' : '/setup/connect/device';
    return renderPage(instance, {
        title: 'Confirm on GitHub',
        step,
        refreshSeconds: waiting.interval,
        refreshUrl: path,
        body: `<p>Enter this code on GitHub and authorize the ProPR App.</p>
${step === 'admin' ? '<p class="hint">This signs you in as the administrator.</p>' : ''}
<div class="cmd"><pre class="usercode" aria-label="One-time code">${escapeHtml(waiting.userCode)}</pre></div>
${externalLink(waiting.verificationUri, `Open ${escapeHtml(waiting.verificationUri.replace(/^https:\/\//, ''))}`, 'button')}
<div role="status"><p class="waiting"><span class="spinner" aria-hidden="true"></span>Waiting for GitHub…</p>
<p class="hint">This page continues automatically after you confirm.</p></div>
${step === 'admin' ? '' : why('The code proves to ProPR Connect that you can use the ProPR App\'s installation, so it can issue this instance\'s relay token. ProPR uses the GitHub sign-in for that once, then discards it; it is never stored or logged. The code works only in this browser and expires in about 15 minutes.')}
<form method="post" action="${path}/cancel"><button type="submit" class="link" data-busy="Cancelling…">Cancel and go back</button></form>`,
    });
}

export function manifestRedirectPage(instance: InstanceInfo, action: string, manifest: unknown, nonce: string): string {
    return renderPage(instance, {
        title: 'Opening GitHub…',
        step: 'github',
        path: 'own-app',
        nonce,
        script: `document.getElementById('manifest-form').submit()`,
        body: `<form id="manifest-form" method="post" action="${escapeHtml(action)}"><input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<p>Review the App on GitHub and select <strong>Create GitHub App</strong>.</p><button type="submit" data-busy="Opening GitHub…">Continue to GitHub</button></form>`,
    });
}

export function installPage(instance: InstanceInfo, slug: string, error?: string): string {
    return renderPage(instance, {
        title: 'Install the GitHub App',
        step: 'install',
        path: 'own-app',
        error,
        notice: error ? undefined : `GitHub App ${slug} created`,
        noticeHint: 'Credentials stored on the volume.',
        body: `<p>Install it on the repositories ProPR should work on.</p>
<p class="hint">Choose <strong>Only select repositories</strong> to limit what agents can reach.</p>
<a class="button" href="/setup/github/install" data-busy="Opening GitHub…">Install on GitHub</a>`,
    });
}

export function adminPage(instance: InstanceInfo, repositories: string[], error?: string, options: { path?: GithubPath; verifiedLogin?: string; hostedSignIn?: boolean } = {}): string {
    const { path = 'own-app', verifiedLogin } = options;
    const app = path === 'connect' ? 'ProPR App' : 'App';
    const repositoryList = repositories.length
        ? `<ul class="hint">${repositories.slice(0, 8).map(name => `<li>${escapeHtml(name)}</li>`).join('')}${repositories.length > 8 ? `<li>${repositories.length - 8} more</li>` : ''}</ul>`
        : '';
    return renderPage(instance, {
        title: verifiedLogin ? 'Confirm the administrator' : 'Sign in as the administrator',
        step: 'admin',
        path,
        error,
        body: `${error ? '' : `<div class="notice" role="status"><strong>✓ ${app} installed</strong>${repositoryList}</div>`}
<p>${verifiedLogin ? `You are <strong>@${escapeHtml(verifiedLogin)}</strong>. You will be the first administrator.` : 'Sign in with GitHub to become the first administrator.'}</p>
<p class="hint">You can add others later in Settings → Access.</p>
${options.hostedSignIn && !verifiedLogin ? '<form method="post" action="/setup/admin/hosted"><button type="submit">Sign in with ProPR Connect</button></form>' : ''}
${verifiedLogin
        ? `<form method="post" action="/setup/admin/confirm"><button type="submit" data-busy="Confirming…">Continue as administrator</button></form>
<form method="post" action="/setup/admin/device"><button class="secondary" type="submit" data-busy="Starting sign-in…">Use a different GitHub account</button></form>`
        : path === 'connect'
    ? '<form method="post" action="/setup/admin/device"><button type="submit" data-busy="Starting sign-in…">Sign in with GitHub</button></form>'
    : '<a class="button" href="/setup/github/signin" data-busy="Opening GitHub…">Sign in with GitHub</a>'}`,
    });
}

const IDLE_WHY: Record<GithubPath, string> = {
    'own-app': `<p class="hint">GitHub webhooks wake the Machine directly.</p>
<p class="hint">A browser tab polling the dashboard keeps it awake.</p>`,
    connect: `<p class="hint">ProPR Connect holds GitHub events and delivers them when the Machine wakes.</p>
<p class="hint">The free Connect tier keeps the newest 25 events for up to an hour.</p>`,
};

function repositoryPicker(repositories: string[], selected: ReadonlySet<string>): string {
    if (!repositories.length) return `<p>No repositories are available to monitor.</p>
<p class="hint">You can add repositories on the Repositories page after setup.</p>`;
    return `<fieldset class="runtimes" aria-describedby="repository-help">
<legend>Which repositories should this instance monitor?</legend>
<div id="repository-help"><p class="hint">Leave all boxes unchecked to skip repository monitoring.</p>
<p class="hint">You can change this on the Repositories page.</p></div>
<div class="repository-choices">${repositories.map(repository => {
        const name = escapeHtml(repository);
        return `<label class="choice"><input type="checkbox" name="repository" value="${name}"${selected.has(repository) ? ' checked' : ''}> <span>${name}</span></label>`;
    }).join('')}</div></fieldset>`;
}

/** `checked`: what the runtime check found, shown as the step's notice. */
export function finishPage(instance: InstanceInfo, runtimeLabel: string, error?: string, options: {
    path?: GithubPath; checked?: string; repositories?: string[]; selected?: ReadonlySet<string>; idle?: boolean; signInAtFinish?: boolean;
} = {}): string {
    const { path = 'own-app', checked, repositories = [], selected = new Set<string>(), idle = true } = options;
    const check = checked?.split(' · ') ?? [];
    return renderPage(instance, {
        title: 'Start ProPR',
        step: 'finish',
        path,
        error,
        notice: error ? undefined : check.slice(0, 2).join(' · '),
        noticeHint: check.slice(2).join(' · '),
        body: `<p>Agent runtime: <strong>${escapeHtml(runtimeLabel)}</strong></p>
<p class="hint">Your settings are kept when ProPR sleeps or restarts.</p>
<form method="post" action="/setup/finish">
${repositoryPicker(repositories, selected)}
<label class="choice"><input type="checkbox" name="idleShutdown" value="on" aria-describedby="idle-shutdown-hint"${idle ? ' checked' : ''}> Sleep when idle to save Fly compute</label>
<div id="idle-shutdown-hint">
<p class="hint">After 15 minutes without work, the Machine stops and uses less of your Fly allowance.</p>
<p class="hint">A GitHub event or opening the dashboard wakes it in about 10–20 seconds.</p>
</div>
${why(IDLE_WHY[path])}
<button type="submit" data-busy="Starting…">Finish setup and start ProPR</button></form>
<p class="hint">Next, ${options.signInAtFinish ? '' : 'sign in and '}add a model provider in Settings → Agents.</p>`,
    });
}

export function startingPage(instance: InstanceInfo, signIn?: { url: string; nonce: string }): string {
    return renderPage(instance, {
        title: 'ProPR is starting',
        refreshSeconds: 20,
        refreshUrl: signIn?.url,
        refreshWithoutScript: Boolean(signIn),
        nonce: signIn?.nonce,
        script: signIn && `async function waitForDashboard() {
    try {
        const response = await fetch('/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        if (response.ok && !(await response.json()).setup) {
            location.replace(document.querySelector('[data-dashboard]').dataset.dashboard);
            return;
        }
    } catch { /* The API is still starting. */ }
    setTimeout(waitForDashboard, 2000);
}
setTimeout(waitForDashboard, 2000);`,
        body: `<p class="waiting" role="status"${signIn ? ` data-dashboard="${escapeHtml(signIn.url)}"` : ''}><span class="spinner" aria-hidden="true"></span>Setup is complete. The dashboard opens ${signIn ? 'when ProPR is ready' : 'in about 20 seconds'}.</p>
<h2>Next steps</h2>
<ul>
<li>${signIn ? 'Add' : 'Sign in with GitHub and add'} a model provider in <strong>Settings → Agents</strong>.</li>
<li>Label an issue <code>AI</code> to get a pull request.</li>
<li><a href="/connect-agent">Connect via MCP</a> to use ProPR from a compatible chat app, CLI, or editor.</li>
</ul>`,
    });
}

/** A setup step that finished after Finish: nothing of it was saved. */
export function setupCompletedPage(instance: InstanceInfo): string {
    return renderPage(instance, {
        title: 'Setup already completed',
        refreshSeconds: 20,
        body: `<p>Setup finished before this step could save its result.</p>
<p class="hint">The settings chosen before Finish are kept.</p>
${why('Set a Fly secret with the same name, or use the dashboard’s Secrets page. The Fly secret takes effect on the next boot.', 'How do I change a saved setting?')}`,
    });
}
