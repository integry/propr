import { createBrowserApproval, focusPairingControlWithKeyboard } from './packaged-browser-approval.mjs';
import { exercisePackagedCspReload, observeCspReloadRequestFailures, correlateExpectedCspReloadConsoleRecords, sanitizedCspReloadError, sanitizedCspReloadRequestFailure } from './packaged-acceptance-csp-reload.mjs';
import { SETUP_ACTIONS, prepareProductionSetup, reachSetupAction, activateSetupAction } from './packaged-acceptance-setup.mjs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { Server as SocketIOServer } from 'socket.io';
import {
  DESKTOP_RENDERER_ORIGIN,
  DESKTOP_TRANSPORT_SCOPE_QUERY,
  PROPR_API_COMPATIBILITY,
  PROPR_UI_COMPATIBILITY,
  QUEUE_STATS_UPDATE,
} from '@propr/shared';
import {
  ACCEPTANCE_JOURNEYS,
  CSP_SOCKET_JOURNEYS,
  INSTALLED_SOCKET_JOURNEYS,
  validateSocketServiceSummary,
  ACCEPTANCE_VARIANTS,
  ACCEPTANCE_PROFILE_PREFIX,
  ACCEPTANCE_SURFACES_PREFIX,
  acceptanceVariantsFor,
  DETERMINISTIC_INPUTS,
  FIXED_ACCEPTANCE_ORIGINS,
  FIXED_TIME,
  defaultAcceptanceOutputDirectory,
  prepareAcceptanceArtifactDirectory,
  readPngDimensions,
  safeRemoveAcceptanceLeaf,
  removeOwnedAcceptanceProfileSingletons,
  sanitizeAcceptanceTrace,
  scanAcceptancePaths,
  screenshotName,
  verifyAcceptanceArtifacts,
  writeAcceptanceManifest,
} from './acceptance-artifacts.mjs';
import { PACKAGED_ACCEPTANCE_EPOCH_MILLISECONDS } from './packaged-acceptance-clock.mjs';
import { createBrowserCheckpointReporter } from './packaged-acceptance-checkpoints.mjs';
import { analyzeExistingElectronRenderer } from './packaged-acceptance-axe.mjs';
import {
  classifyCurrentUserRequestShape,
  correlateExpectedRevokedAuthorizationConsoleRecord,
  currentUserValidationPhaseSummary,
  currentUserValidationFailureCategory as classifyCurrentUserValidation,
  networkPermissionDecisionSummary,
} from './packaged-acceptance-current-user.mjs';
import {
  captureElectronRendererScreenshot,
  configureElectronRendererVariant,
  forEachElectronRendererVariant,
  waitForUsableElectronRenderer,
} from './packaged-acceptance-renderer.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('Packaged desktop visual acceptance must run on Linux x64');
}

const outputDirectory = resolve(process.env.PROPR_DESKTOP_ACCEPTANCE_OUTPUT || defaultAcceptanceOutputDirectory());
const installedRpm = process.env.PROPR_DESKTOP_INSTALLED_RPM_ACCEPTANCE === '1';
// Signed-RPM validation must always exercise the package-owned installed payload.
// The explicit binary override remains available for provisioned native validation.
const binaryPath = installedRpm ? '/usr/lib/propr-desktop/propr-desktop'
  : process.env.PROPR_DESKTOP_ACCEPTANCE_BINARY
    ? resolve(process.env.PROPR_DESKTOP_ACCEPTANCE_BINARY)
    : resolve('out', 'propr-desktop-linux-x64', 'propr-desktop');
const DEVICE_SECRET = 'D'.repeat(43);
const INSTANCE_TOKEN = `propr_it_${'T'.repeat(43)}`;
const ACTIVATION_TICKET = 'A'.repeat(43);
const PAIRING_ID = `dpr_${'P'.repeat(22)}`;
const RECEIPT = 'R'.repeat(22);
const SENTINELS = [DEVICE_SECRET, INSTANCE_TOKEN, ACTIVATION_TICKET];
const FIXED_MILLIS = PACKAGED_ACCEPTANCE_EPOCH_MILLISECONDS;
const consoleRecords = [];
let cspReloadEvidence;
const pendingConsoleRecords = [];
const cspDeniedRequests = [];
let nextRendererPageId = 0;
const pageErrorRecords = [];
const processRecords = [];
const requestRecords = [];
const socketRecords = [];
const fixtureHandshakeRecords = [];
const mainHandshakeRecords = [];
const rendererLifecycleRecords = [];
const rendererCurrentUserRecords = [];
const mainCurrentUserRecords = [];
const fixtureCurrentUserRecords = [];
const networkPermissionRecords = [];
const screenshotMetadata = [];
const accessibilityChecks = [];
const axeFindings = [];
const liveAnnouncements = {};
const surfaces = [];
const boundaryJourneys = new Set();
let activeJourney = 'startup';
let keyboardOrder = false;
let visibleFocus = false;
let modalFocusTrap = false;
let modalFocusRestore = false;
let traceWritten = false;
const rendererLifecycleInvalidStates = new Map();
let currentUserEvidenceInvalid = false;
let networkPermissionEvidenceInvalidCount = 0;

const digest = value => createHash('sha256').update(value).digest('hex');
const unique = values => [...new Set(values)].sort((a, b) => ACCEPTANCE_JOURNEYS.indexOf(a) - ACCEPTANCE_JOURNEYS.indexOf(b));
const sleep = milliseconds => new Promise(resolveValue => setTimeout(resolveValue, milliseconds));
const MAIN_HANDSHAKE_EVENT = 'desktop.acceptance.websocket_handshake';
const MAIN_CURRENT_USER_EVENT = 'desktop.acceptance.current_user_proxy';
const NETWORK_PERMISSION_EVENT = 'desktop.acceptance.network_permission';
const RENDERER_LIFECYCLE_PREFIX = '[ProPR Acceptance Renderer Lifecycle]';
const RENDERER_CURRENT_USER_PREFIX = '[ProPR Acceptance Current User]';
const QUEUE_STATS_SUBSCRIBE_EVENT = 'subscribe:queue:stats';
const RENDERER_LIFECYCLE_PHASES = new Set([
  'profile-activation-published', 'socket-provider-mounted', 'socket-effect-disabled',
  'socket-effect-scope-unavailable', 'socket-effect-ready', 'socket-construction-invoked', 'socket-constructed',
  'socket-connect-invoked',
]);
const RENDERER_LIFECYCLE_KEYS = [
  'schemaVersion', 'phase', 'profileActivationPublished', 'socketProviderMounted',
  'providerDisabled', 'disabledByDemoModeLoading', 'disabledByDemoMode',
  'disabledByCurrentUserLoading', 'disabledByCurrentUserAbsent', 'desktopRuntime',
  'connectionScope', 'socketConstructionInvocations', 'socketConstructions', 'connectInvocations',
].sort();
const MAIN_HANDSHAKE_CATEGORIES = new Set([
  'none', 'untrusted-http-origin', 'wrong-path', 'wrong-transport', 'wrong-resource-type',
  'scope-missing', 'scope-duplicate', 'scope-malformed', 'no-active-binding',
  'stale-generation', 'wrong-origin', 'stale-scope',
]);
const CURRENT_USER_PROXY_CATEGORIES = new Set([
  'none', 'scope-missing', 'scope-duplicate', 'scope-malformed', 'no-active-binding',
  'stale-generation', 'wrong-origin', 'stale-scope',
]);
const CURRENT_USER_RENDERER_PHASES = new Set([
  'request-issued', 'response-completed', 'parsed-user-accepted', 'parsed-user-rejected',
  'active-scope-accepted', 'stale-scope-rejected', 'revoked-scope-rejected', 'active-scope-rejected',
]);
const CURRENT_USER_CLASSIFICATIONS = new Set([
  'pending', 'success', 'unauthenticated', 'revoked', 'forbidden', 'server-error',
  'network-error', 'invalid-schema',
]);
const NETWORK_PERMISSION_CATEGORIES = new Set([
  'local-network-access', 'local-network', 'loopback-network',
]);

const recordRendererLifecycleInvalid = (journey, categories) => {
  const current = rendererLifecycleInvalidStates.get(journey);
  if (current) {
    current.count = Math.min(current.count + 1, 9);
    categories.forEach(category => current.categories.add(category));
    return;
  }
  rendererLifecycleInvalidStates.set(journey, {
    count: 1,
    firstCategory: categories[0],
    categories: new Set(categories),
  });
};

const captureMainHandshakeEvidence = (line, journey) => {
  if (!line.includes(MAIN_HANDSHAKE_EVENT)) return;
  try {
    const record = JSON.parse(line.slice(line.indexOf('{')));
    const evidence = {
      schemaVersion: record.schemaVersion,
      path: record.path,
      transport: record.transport,
      resource: record.resource,
      scopeQueryPresent: record.scopeQueryPresent,
      scopeQueryCount: record.scopeQueryCount,
      scopeEqualsActive: record.scopeEqualsActive,
      activeBindingPresent: record.activeBindingPresent,
      profileGenerationCurrent: record.profileGenerationCurrent,
      originEqualsActive: record.originEqualsActive,
      rendererBearerPresent: record.rendererBearerPresent,
      rendererCookiePresent: record.rendererCookiePresent,
      outboundBearerPresent: record.outboundBearerPresent,
      bearerMainInjected: record.bearerMainInjected,
      accepted: record.accepted,
      rejectionCategory: record.rejectionCategory,
    };
    const valid = record.event === MAIN_HANDSHAKE_EVENT
      && evidence.schemaVersion === 1
      && ['socket-io', 'other'].includes(evidence.path)
      && ['websocket', 'other'].includes(evidence.transport)
      && ['websocket', 'other'].includes(evidence.resource)
      && Number.isSafeInteger(evidence.scopeQueryCount) && evidence.scopeQueryCount >= 0
      && MAIN_HANDSHAKE_CATEGORIES.has(evidence.rejectionCategory)
      && [
        evidence.scopeQueryPresent,
        evidence.scopeEqualsActive,
        evidence.activeBindingPresent,
        evidence.profileGenerationCurrent,
        evidence.originEqualsActive,
        evidence.rendererBearerPresent,
        evidence.rendererCookiePresent,
        evidence.outboundBearerPresent,
        evidence.bearerMainInjected,
        evidence.accepted,
      ].every(value => typeof value === 'boolean');
    mainHandshakeRecords.push(valid
      ? { journey, ...evidence }
      : { journey, accepted: false, rejectionCategory: 'invalid-main-evidence' });
  } catch {
    mainHandshakeRecords.push({ journey, accepted: false, rejectionCategory: 'invalid-main-evidence' });
  }
};

const captureMainCurrentUserEvidence = (line, journey) => {
  if (!line.includes(MAIN_CURRENT_USER_EVENT)) return;
  try {
    const record = JSON.parse(line.slice(line.indexOf('{')));
    const evidence = {
      schemaVersion: record.schemaVersion,
      correlation: record.correlation,
      requestObserved: record.requestObserved,
      method: record.method,
      rendererScopeGeneration: record.rendererScopeGeneration,
      scopeGenerationQueryCount: record.scopeGenerationQueryCount,
      scopeGenerationQueryValid: record.scopeGenerationQueryValid,
      scopeHeaderCount: record.scopeHeaderCount,
      activeBindingPresent: record.activeBindingPresent,
      activeScopeGeneration: record.activeScopeGeneration,
      profileGenerationCurrent: record.profileGenerationCurrent,
      scopeEqualsActive: record.scopeEqualsActive,
      originEqualsActive: record.originEqualsActive,
      rendererBearerPresent: record.rendererBearerPresent,
      rendererCookiePresent: record.rendererCookiePresent,
      outboundBearerPresent: record.outboundBearerPresent,
      bearerMainInjected: record.bearerMainInjected,
      accepted: record.accepted,
      rejectionCategory: record.rejectionCategory,
    };
    const valid = record.event === MAIN_CURRENT_USER_EVENT
      && evidence.schemaVersion === 2 && evidence.correlation === 'current-scope-user-validation'
      && evidence.requestObserved === true && evidence.method === 'get'
      && (evidence.rendererScopeGeneration === null
        || (Number.isSafeInteger(evidence.rendererScopeGeneration) && evidence.rendererScopeGeneration >= 0))
      && Number.isSafeInteger(evidence.scopeGenerationQueryCount)
      && evidence.scopeGenerationQueryCount >= 0 && evidence.scopeGenerationQueryCount <= 2
      && typeof evidence.scopeGenerationQueryValid === 'boolean'
      && Number.isSafeInteger(evidence.scopeHeaderCount) && evidence.scopeHeaderCount >= 0 && evidence.scopeHeaderCount <= 2
      && Number.isSafeInteger(evidence.activeScopeGeneration) && evidence.activeScopeGeneration >= 0
      && CURRENT_USER_PROXY_CATEGORIES.has(evidence.rejectionCategory)
      && [
        evidence.activeBindingPresent, evidence.profileGenerationCurrent, evidence.scopeEqualsActive,
        evidence.originEqualsActive, evidence.rendererBearerPresent, evidence.rendererCookiePresent,
        evidence.outboundBearerPresent, evidence.bearerMainInjected, evidence.accepted,
      ].every(value => typeof value === 'boolean')
      && mainCurrentUserRecords.filter(item => item.journey === journey).length < 4;
    if (!valid) currentUserEvidenceInvalid = true;
    else mainCurrentUserRecords.push({ journey, ...evidence });
  } catch {
    currentUserEvidenceInvalid = true;
  }
};

const captureNetworkPermissionEvidence = (line, journey) => {
  if (!line.includes(NETWORK_PERMISSION_EVENT)) return;
  try {
    const record = JSON.parse(line.slice(line.indexOf('{')));
    const evidence = {
      schemaVersion: record.schemaVersion,
      permissionCategory: record.permissionCategory,
      decision: record.decision,
      allowed: record.allowed,
      activeBindingCurrent: record.activeBindingCurrent,
      webContentsPresent: record.webContentsPresent,
      webContentsEqualsMainWindow: record.webContentsEqualsMainWindow,
      mainWindowPresent: record.mainWindowPresent,
      isMainFrame: record.isMainFrame,
      requestingUrlPresent: record.requestingUrlPresent,
      requestingUrlTrusted: record.requestingUrlTrusted,
      rendererDocumentUrlTrusted: record.rendererDocumentUrlTrusted,
      requestingOriginAuthorityValid: record.requestingOriginAuthorityValid,
      requestingOriginAuthorityEqual: record.requestingOriginAuthorityEqual,
    };
    const valid = record.event === NETWORK_PERMISSION_EVENT
      && evidence.schemaVersion === 1
      && NETWORK_PERMISSION_CATEGORIES.has(evidence.permissionCategory)
      && ['check', 'request'].includes(evidence.decision)
      && [
        evidence.allowed,
        evidence.activeBindingCurrent,
        evidence.webContentsPresent,
        evidence.webContentsEqualsMainWindow,
        evidence.mainWindowPresent,
        evidence.isMainFrame,
        evidence.requestingUrlPresent,
        evidence.requestingUrlTrusted,
        evidence.rendererDocumentUrlTrusted,
        evidence.requestingOriginAuthorityValid,
        evidence.requestingOriginAuthorityEqual,
      ].every(value => typeof value === 'boolean');
    if (!valid || networkPermissionRecords.filter(item => item.journey === journey).length >= 24) {
      networkPermissionEvidenceInvalidCount = Math.min(networkPermissionEvidenceInvalidCount + 1, 9);
      return;
    }
    networkPermissionRecords.push({ journey, ...evidence });
  } catch {
    networkPermissionEvidenceInvalidCount = Math.min(networkPermissionEvidenceInvalidCount + 1, 9);
  }
};

const captureRendererLifecycleEvidence = (text, journey) => {
  if (!text.startsWith(RENDERER_LIFECYCLE_PREFIX)) return;
  const serializedPrefix = `${RENDERER_LIFECYCLE_PREFIX} `;
  let evidence;
  try {
    if (!text.startsWith(serializedPrefix)) {
      recordRendererLifecycleInvalid(journey, ['serialization-prefix']);
      return;
    }
    evidence = JSON.parse(text.slice(serializedPrefix.length));
  } catch {
    recordRendererLifecycleInvalid(journey, ['serialization-json']);
    return;
  }
  const exactKeys = evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    && Object.keys(evidence).sort().join('\n') === RENDERER_LIFECYCLE_KEYS.join('\n');
  const booleans = exactKeys && [
    'profileActivationPublished', 'socketProviderMounted', 'providerDisabled', 'desktopRuntime',
    'disabledByDemoModeLoading', 'disabledByDemoMode',
    'disabledByCurrentUserLoading', 'disabledByCurrentUserAbsent',
  ].every(key => typeof evidence[key] === 'boolean');
  const counts = exactKeys && [
    'socketConstructionInvocations', 'socketConstructions', 'connectInvocations',
  ].every(key => Number.isInteger(evidence[key]) && evidence[key] >= 0 && evidence[key] <= 2);
  const disableReasonsConsistent = booleans && evidence.providerDisabled === [
    evidence.disabledByDemoModeLoading,
    evidence.disabledByDemoMode,
    evidence.disabledByCurrentUserLoading,
    evidence.disabledByCurrentUserAbsent,
  ].some(Boolean);
  const missingKey = evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    ? RENDERER_LIFECYCLE_KEYS.find(key => !Object.hasOwn(evidence, key))
    : null;
  const invalidCategory = !evidence || typeof evidence !== 'object' || Array.isArray(evidence) ? 'evidence-kind'
    : missingKey ? `missing-${missingKey}`
      : !exactKeys ? 'unexpected-keys'
        : evidence.schemaVersion !== 2 ? 'schema-version'
          : !RENDERER_LIFECYCLE_PHASES.has(evidence.phase) ? 'phase'
            : !['unknown', 'available', 'unavailable'].includes(evidence.connectionScope) ? 'connection-scope'
              : !booleans ? 'booleans'
                : !counts ? 'counts'
                  : !disableReasonsConsistent ? 'disable-reasons'
                    : null;
  const overflow = rendererLifecycleRecords.filter(record => record.journey === journey).length >= 12;
  if (invalidCategory || overflow) {
    recordRendererLifecycleInvalid(journey, [
      ...(invalidCategory ? [invalidCategory] : []),
      ...(overflow ? ['overflow'] : []),
    ]);
    return;
  }
  rendererLifecycleRecords.push({ journey, ...evidence });
};

const captureRendererCurrentUserEvidence = (argumentsValue, journey) => {
  if (argumentsValue[0] !== RENDERER_CURRENT_USER_PREFIX) return;
  const evidence = argumentsValue[1];
  const expectedKeys = [
    'activeScopePresent', 'classification', 'correlation', 'phase', 'responseStatus', 'schemaAccepted',
    'schemaVersion', 'scopeGeneration',
  ].sort();
  const valid = evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    && Object.keys(evidence).sort().join('\n') === expectedKeys.join('\n')
    && evidence.schemaVersion === 1
    && evidence.correlation === 'current-scope-user-validation'
    && CURRENT_USER_RENDERER_PHASES.has(evidence.phase)
    && CURRENT_USER_CLASSIFICATIONS.has(evidence.classification)
    && Number.isSafeInteger(evidence.scopeGeneration) && evidence.scopeGeneration >= 0
    && Number.isSafeInteger(evidence.responseStatus) && evidence.responseStatus >= 0 && evidence.responseStatus <= 599
    && typeof evidence.activeScopePresent === 'boolean'
    && typeof evidence.schemaAccepted === 'boolean'
    && rendererCurrentUserRecords.filter(item => item.journey === journey).length < 10;
  if (!valid) currentUserEvidenceInvalid = true;
  else rendererCurrentUserRecords.push({ journey, ...evidence });
};

await access(binaryPath, fsConstants.X_OK);
const binaryStats = await lstat(binaryPath);
if (!binaryStats.isFile() || binaryStats.isSymbolicLink()) throw new Error('Packaged acceptance binary must be an executable non-link file');
await prepareAcceptanceArtifactDirectory(outputDirectory);

const json = (response, status, value, extra = {}) => {
  response.writeHead(status, {
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, X-ProPR-Desktop-Transport-Scope',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Origin': DESKTOP_RENDERER_ORIGIN,
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
    ...extra,
  });
  response.end(JSON.stringify(value));
};

const fixtures = [];
const fixtureHandshakeCategory = evidence => {
  if (evidence.path !== 'socket-io') return 'wrong-path';
  if (evidence.transport !== 'websocket') return 'wrong-transport';
  if (evidence.resource !== 'websocket-upgrade') return 'wrong-resource-type';
  if (evidence.scopeQueryCount === 0) return 'scope-missing';
  if (evidence.scopeQueryCount !== 1) return 'scope-duplicate';
  if (!evidence.scopeQueryWellFormed) return 'scope-malformed';
  if (evidence.cookiePresent) return 'cookie-present';
  if (!evidence.authorizationPresent) return 'authorization-missing';
  if (!evidence.authorizationMatchesActivatedBearer) return 'authorization-mismatch';
  return 'none';
};

const createFixture = async (mode, fixedOrigin) => {
  const expectedUrl = new URL(fixedOrigin);
  let binding = null;
  let tokenActive = false;
  let tokenRevoked = false;
  let authChecks = 0;
  const approval = createBrowserApproval(fixedOrigin, `/api/desktop/pairings/${PAIRING_ID}/browser`);
  const recordCurrentUserFixture = record => {
    if (fixtureCurrentUserRecords.filter(item => item.journey === activeJourney).length >= (activeJourney.startsWith('csp-reload-') ? 12 : 4)) {
      currentUserEvidenceInvalid = true;
      return;
    }
    fixtureCurrentUserRecords.push(record);
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const requestUrl = new URL(request.url || '/', fixedOrigin);
    let body = {};
    try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { body = {}; }
    requestRecords.push({
      journey: activeJourney,
      mode,
      method: request.method || '',
      url: request.url || '',
      fullUrl: `${fixedOrigin}${request.url || ''}`,
      origin: request.headers.origin || '',
      hasAuthorization: Boolean(request.headers.authorization),
      bodyBytes: Buffer.byteLength(bodyText),
    });
    if (approval.handle(request, response, bodyText)) return;
    if (request.method === 'OPTIONS') return json(response, 204, {});
    if (request.url === '/api/desktop/discovery') {
      return json(response, 200, {
        schemaVersion: 1,
        product: 'ProPR', version: mode === 'incompatible' ? '99.0.0' : '0.8.15',
        apiCompatibility: mode === 'incompatible' ? '2099-01-01' : PROPR_API_COMPATIBILITY,
        uiCompatibility: PROPR_UI_COMPATIBILITY,
        canonicalEndpoint: null,
        publicInstanceIdentity: mode === 'ready'
          ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
          : mode === 'revoked'
            ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
            : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        desktopAuthentication: { protocolVersion: 2, browserPairing: true, instanceBearerTokens: true, socketIoBearerAuthentication: true },
      });
    }
    if (request.method === 'POST' && request.url === '/api/desktop/pairings') {
      approval.reset();
      binding = body;
      tokenActive = false;
      tokenRevoked = false;
      authChecks = 0;
      return json(response, 200, {
        pairingId: PAIRING_ID,
        deviceSecret: DEVICE_SECRET,
        approvalUrl: approval.url(),
        expiresAt: new Date(FIXED_MILLIS + approval.lifetime()).toISOString(),
        interval: 1,
      });
    }
    if (request.method === 'POST' && request.url === `/api/desktop/pairings/${PAIRING_ID}/poll`) {
      if (!binding || body.deviceSecret !== DEVICE_SECRET) return json(response, 403, { code: 'PAIRING_REJECTED' });
      if (['rejected', 'cancelled'].includes(approval.status())) return json(response, 403, { code: 'PAIRING_REJECTED', error: 'Browser approval rejected' });
      if (!approval.approved()) {
        await new Promise(resolveValue => setTimeout(resolveValue, 25));
        return json(response, 200, { status: 'pending', interval: 1 });
      }
      return json(response, 200, {
        status: 'provisional', token: INSTANCE_TOKEN, tokenType: 'Bearer', activationTicket: ACTIVATION_TICKET,
        activationExpiresAt: new Date(FIXED_MILLIS + 60_000).toISOString(), instanceId: binding?.instanceId,
        origin: binding?.origin, scope: binding?.scope, credentialGeneration: binding?.credentialGeneration,
      });
    }
    if (request.method === 'POST' && request.url === `/api/desktop/pairings/${PAIRING_ID}/activate`) {
      if (!approval.approved() || !binding || body.deviceSecret !== DEVICE_SECRET || body.activationTicket !== ACTIVATION_TICKET) {
        return json(response, 400, { code: 'INVALID_ACTIVATION' });
      }
      tokenActive = true;
      return json(response, 200, { status: 'active', receipt: RECEIPT, activatedAt: FIXED_TIME, expiresAt: null });
    }
    if (request.method === 'POST' && request.url === `/api/desktop/pairings/${PAIRING_ID}/cancel`) {
      if (!binding || body.deviceSecret !== DEVICE_SECRET || body.activationTicket !== ACTIVATION_TICKET) {
        return json(response, 400, { code: 'INVALID_CANCELLATION' });
      }
      approval.cancel();
      tokenActive = false;
      return json(response, 200, { status: 'cancelled', cancelledAt: FIXED_TIME });
    }
    if (request.method === 'DELETE' && request.url === '/api/desktop/tokens/current') {
      if (!tokenActive || request.headers.authorization !== `Bearer ${INSTANCE_TOKEN}` || request.headers.cookie) {
        return json(response, 401, { code: 'INVALID_INSTANCE_TOKEN' });
      }
      tokenActive = false;
      return json(response, 204, {});
    }
    const currentUserShape = classifyCurrentUserRequestShape(
      request.method,
      request.url,
      request.headers.origin,
    );
    if (currentUserShape !== null) {
      if (currentUserShape.source === 'renderer') authChecks += 1;
      const source = currentUserShape.source;
      const record = {
        journey: activeJourney,
        correlation: 'current-scope-user-validation',
        source,
        scopeGeneration: currentUserShape.scopeGeneration,
        rendererRequestOccurrence: source === 'renderer' ? authChecks : 0,
        requestArrived: true,
        authorizationPresent: typeof request.headers.authorization === 'string',
        authorizationMatchesActivatedBearer: request.headers.authorization === `Bearer ${INSTANCE_TOKEN}`,
        cookiePresent: typeof request.headers.cookie === 'string',
        responseStatus: 200,
        classification: 'success',
      };
      if (!tokenActive || request.headers.authorization !== `Bearer ${INSTANCE_TOKEN}`
        || request.headers.cookie || request.headers['x-propr-desktop-transport-scope']) {
        record.responseStatus = 401;
        record.classification = 'unauthenticated';
        recordCurrentUserFixture(record);
        return json(response, 401, { code: 'INVALID_INSTANCE_TOKEN' });
      }
      // Admit pairing/account confirmation and the initial native probe first.
      // The first authenticated renderer validation then models server-side
      // revocation, including every subsequent independent native confirmation.
      if (source === 'renderer' && mode === 'revoked') tokenRevoked = true;
      if (tokenRevoked || (source === 'renderer' && mode === 'renderer-only-rejection')) {
        record.responseStatus = 401;
        record.classification = 'revoked';
        recordCurrentUserFixture(record);
        return json(response, 401, { code: 'INSTANCE_TOKEN_REVOKED' });
      }
      recordCurrentUserFixture(record);
      return json(response, 200, {
        id: approval.wrongAccount() ? '2297' : '2296', login: approval.wrongAccount() ? 'other-admin' : 'acceptance-admin', username: approval.wrongAccount() ? 'other-admin' : 'acceptance-admin', displayName: 'Acceptance Admin',
        email: null, avatarUrl: null, role: 'admin',
        permissions: ['instance.manage_agents', 'instance.manage_members', 'instance.manage_runtime', 'instance.manage_settings'],
        authorizationSource: 'local',
      });
    }
    // Malformed identity/admission requests must never receive the generic API stub.
    if (requestUrl.pathname === '/api/auth/user') return json(response, 401, { code: 'INVALID_INSTANCE_TOKEN' });
    if (request.url === '/api/compatibility') return json(response, 200, { apiCompatibility: PROPR_API_COMPATIBILITY, uiCompatibility: PROPR_UI_COMPATIBILITY });
    // Socket lifecycle evidence requires the same boolean consumed from the
    // production endpoint; the generic API fixture shape is not compatible.
    if (request.url === '/api/auth/demo-mode') return json(response, 200, { demoMode: false });
    if (requestUrl.pathname === '/api/instance/mcp/setup') {
      return json(response, 200, {
        enabled: false,
        resource: `${fixedOrigin}/api/mcp`,
        reachability: 'local-only',
        managedByConnect: false,
        connectedAppsUrl: null,
        moreApps: false,
        apps: [],
      });
    }
    // The live notification badge validates this response on initial and reconnect reads.
    if (requestUrl.pathname === '/api/notifications/unread-count') return json(response, 200, { unreadCount: 0 });
    if (request.url?.startsWith('/api/status')) return json(response, 200, { daemon: 'Running', redis: 'Connected', githubAuth: 'Authenticated', claudeAuth: 'Ready', agents: [], githubEventIntake: 'ProPR Connect', githubEventIntakeStatus: 'Connected' });
    if (request.url?.startsWith('/api/queue/stats')) return json(response, 200, { active: 0, waiting: 0, completed: 12, failed: 0, delayed: 0, paused: 0 });
    if (requestUrl.pathname === '/api/planner/drafts') return json(response, 200, { drafts: [], total: 0, page: 1, limit: 20, hasMore: false });
    if (requestUrl.pathname === '/api/stats/generating-plans') return json(response, 200, { count: 0 });
    if (requestUrl.pathname === '/api/stats/tasks') {
      return json(response, 200, {
        dailyCounts: [],
        statusDistribution: [
          { status: 'completed', count: 12 },
          { status: 'failed', count: 0 },
        ],
        avgProcessingTime: [],
        summary: { total: 12, completed: 12, failed: 0 },
      });
    }
    if (requestUrl.pathname === '/api/stats/overview') {
      return json(response, 200, {
        tasks: {
          completed: 12,
          planned: 0,
          pr_iterations_avg: 0,
          merged_prs: 0,
          total_followups: 0,
        },
        usage: { total_tokens: 0, total_cost_usd: 0, models: {} },
        system: { repos_indexed: 0 },
      });
    }
    if (requestUrl.pathname === '/api/stats/repositories') {
      return json(response, 200, { repositories: [] });
    }
    // The dashboard reads these five endpoints on every visit and indexes into
    // the nested counts, queue and comparison objects, so the generic API stub
    // below is not a compatible shape for them.
    if (requestUrl.pathname === '/api/dashboard/summary') {
      return json(response, 200, {
        repository: 'all',
        needsAttention: 0,
        running: 0,
        queued: 0,
        completedRecently: 12,
        recentWindowHours: 24,
      });
    }
    if (requestUrl.pathname === '/api/dashboard/attention') {
      return json(response, 200, {
        repository: 'all',
        items: [],
        counts: { blocked: 0, decisions: 0, total: 0 },
      });
    }
    if (requestUrl.pathname === '/api/dashboard/active') {
      return json(response, 200, {
        repository: 'all',
        running: [],
        queued: [],
        queue: { queuedCount: 0, reason: null },
        counts: { running: 0, queued: 0 },
      });
    }
    if (requestUrl.pathname === '/api/dashboard/outcomes') {
      return json(response, 200, {
        repository: 'all',
        limit: 50,
        items: [],
      });
    }
    if (requestUrl.pathname === '/api/stats/dashboard') {
      return json(response, 200, {
        period: '7d',
        repository: 'all',
        tasks: 12,
        completed: 12,
        failed: 0,
        successRate: 100,
        recordedSpend: null,
        dailyTasks: [],
        previous: { tasks: 0, completed: 0, successRate: null, recordedSpend: null },
      });
    }
    if (request.url?.startsWith('/api/stats/')) return json(response, 200, { total: 12, pending: 0, inProgress: 0, completed: 12, failed: 0, dailyCounts: [] });
    if (request.url?.startsWith('/api/tasks')) return json(response, 200, { tasks: [], total: 0 });
    if (request.url?.startsWith('/api/')) return json(response, 200, { agents: [], repositories: [], items: [], count: 0 });
    return json(response, 404, { code: 'NOT_FOUND' });
  });
  const io = new SocketIOServer(server, {
    path: '/socket.io/',
    transports: ['websocket'],
    cors: { origin: DESKTOP_RENDERER_ORIGIN, credentials: false },
  });
  io.engine.use((request, _response, next) => {
    const requestUrl = new URL(request.url || '/', 'http://fixture.invalid');
    const queryScopes = requestUrl.searchParams.getAll(DESKTOP_TRANSPORT_SCOPE_QUERY);
    const evidence = {
      journey: activeJourney,
      mode,
      path: requestUrl.pathname === '/socket.io/' ? 'socket-io' : 'other',
      transport: requestUrl.searchParams.getAll('transport').length === 1
        && requestUrl.searchParams.get('transport') === 'websocket' ? 'websocket' : 'other',
      resource: request.method === 'GET' && request.headers.upgrade?.toLowerCase() === 'websocket'
        ? 'websocket-upgrade' : 'other',
      scopeQueryPresent: queryScopes.length > 0,
      scopeQueryCount: queryScopes.length,
      scopeQueryWellFormed: queryScopes.length === 1 && /^[A-Za-z0-9_-]{22}$/.test(queryScopes[0]),
      authorizationPresent: typeof request.headers.authorization === 'string',
      authorizationMatchesActivatedBearer: request.headers.authorization === `Bearer ${INSTANCE_TOKEN}`,
      cookiePresent: typeof request.headers.cookie === 'string',
      accepted: false,
      rejectionCategory: 'none',
    };
    evidence.rejectionCategory = fixtureHandshakeCategory(evidence);
    evidence.accepted = evidence.rejectionCategory === 'none';
    fixtureHandshakeRecords.push(evidence);
    if (!evidence.accepted) {
      next(new Error('PACKAGED_ACCEPTANCE_SOCKET_REJECTED'));
      return;
    }
    next();
  });
  io.use((socket, next) => {
    const queryScopes = new URL(socket.handshake.url, 'http://fixture.invalid').searchParams
      .getAll(DESKTOP_TRANSPORT_SCOPE_QUERY);
    if (socket.handshake.headers.authorization !== `Bearer ${INSTANCE_TOKEN}` || queryScopes.length !== 1) {
      next(new Error('PACKAGED_ACCEPTANCE_SOCKET_REJECTED'));
      return;
    }
    next();
  });
  io.on('connection', socket => {
    const journey = activeJourney;
    const authenticated = socket.handshake.headers.authorization === `Bearer ${INSTANCE_TOKEN}`;
    const recordApplicationSubscription = () => socketRecords.push({
      journey,
      mode,
      event: QUEUE_STATS_SUBSCRIBE_EVENT,
      authenticated,
      direction: 'client-to-fixture',
      genuineApplicationSubscription: true,
    });
    socketRecords.push({ journey, mode, event: 'connection', authenticated });
    socket.once(QUEUE_STATS_SUBSCRIBE_EVENT, () => {
      recordApplicationSubscription();
      socket.once(QUEUE_STATS_SUBSCRIBE_EVENT, recordApplicationSubscription);
      socket.emit(QUEUE_STATS_UPDATE, {
        eventType: QUEUE_STATS_UPDATE,
        stats: { waiting: 0, active: 0, completed: 12, failed: 0, delayed: 0, total: 12 },
        timestamp: FIXED_TIME,
      });
      socketRecords.push({
        journey,
        mode,
        event: QUEUE_STATS_UPDATE,
        authenticated,
        direction: 'fixture-to-renderer',
        genuineApplicationEvent: true,
      });
    });
  });
  server.listen(Number(expectedUrl.port), expectedUrl.hostname);
  await Promise.race([
    once(server, 'listening'),
    once(server, 'error').then(([error]) => { throw error; }),
  ]);
  const address = server.address();
  fixtures.push({ server, io, approval, origin: fixedOrigin });
  const observedOrigin = `http://${address.address}:${address.port}`;
  if (observedOrigin !== fixedOrigin) throw new Error(`Acceptance fixture origin changed: ${observedOrigin}`);
  return fixedOrigin;
};

let readyOrigin;
let revokedOrigin;
let incompatibleOrigin;
// Signed-RPM CI sees only fixed checkpoint/category markers; see packaged-acceptance-checkpoints.mjs.
const browserProgress = createBrowserCheckpointReporter({ enabled: installedRpm });
browserProgress.checkpoint('runner', 'started');

const isolatedEnvironment = (userData, scenario) => {
  const allowed = {};
  for (const name of ['DBUS_SESSION_BUS_ADDRESS', 'GNOME_KEYRING_CONTROL', 'DISPLAY', 'XAUTHORITY', 'PATH']) {
    if (process.env[name]) allowed[name] = process.env[name];
  }
  return {
    ...allowed,
    HOME: userData,
    LANG: 'C.UTF-8',
    LANGUAGE: 'en_US:en',
    LC_ALL: 'C.UTF-8',
    TZ: 'UTC',
    SOURCE_DATE_EPOCH: String(Math.floor(FIXED_MILLIS / 1000)),
    XDG_CONFIG_HOME: join(userData, 'xdg-config'),
    XDG_DATA_HOME: join(userData, 'xdg-data'),
    XDG_CACHE_HOME: join(userData, 'xdg-cache'),
    PROPR_DESKTOP_ACCEPTANCE_TEST: '1',
    PROPR_DESKTOP_ACCEPTANCE_SCENARIO: scenario,
  };
};

const terminateProcessTree = async (child, childClosed) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (!Number.isInteger(child.pid)) { await childClosed.catch(() => undefined); return; }
  try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error?.code !== 'ESRCH') throw error; }
  await Promise.race([childClosed, sleep(5_000)]).catch(() => undefined);
  if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error?.code !== 'ESRCH') throw error; }
    await childClosed.catch(() => undefined);
  }
};

const initializeRenderer = async page => {
    await page.evaluate(({ fixedTime, fixedMillis }) => {
      const NativeDate = Date;
      class AcceptanceDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [fixedMillis])); }
        static now() { return fixedMillis; }
      }
      Object.defineProperty(window, 'Date', { configurable: false, value: AcceptanceDate });
      let uuidCounter = 0;
      Object.defineProperty(Crypto.prototype, 'randomUUID', {
        configurable: false,
        value: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
      });
      document.documentElement.dataset.acceptanceFixedTime = fixedTime;
    }, { fixedTime: FIXED_TIME, fixedMillis: FIXED_MILLIS });
    await page.waitForFunction(() => Boolean(document.querySelector('.desktop-entry, .desktop-app')), null, { timeout: 15_000 });
    await page.addStyleTag({ content: `
      *, *::before, *::after { animation: none !important; caret-color: transparent !important; transition: none !important; scroll-behavior: auto !important; }
      html body, html body button, html body input, html body select, html body textarea { font-family: "Liberation Sans", sans-serif !important; }
    ` });
    const initialization = await page.evaluate(fixedTime => ({
      rendererOrigin: `${location.protocol}//${location.host}`,
      preloadBridge: typeof window.proprDesktop === 'object' && window.proprDesktop !== null,
      acceptanceZoomBridge: typeof window.__PROPR_PACKAGED_ACCEPTANCE__ === 'object'
        && window.__PROPR_PACKAGED_ACCEPTANCE__ !== null
        && Object.keys(window.__PROPR_PACKAGED_ACCEPTANCE__).sort().join('\n') === 'setZoomFactor\nsetupEvidence'
        && typeof window.__PROPR_PACKAGED_ACCEPTANCE__.setZoomFactor === 'function',
      fontLoaded: document.fonts.check('12px "Liberation Sans"'),
      locale: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      rendererTime: new Date().toISOString(),
      fixedMarker: document.documentElement.dataset.acceptanceFixedTime === fixedTime,
    }), FIXED_TIME);
    if (initialization.rendererOrigin !== 'propr-app://renderer' || !initialization.preloadBridge
      || !initialization.acceptanceZoomBridge
      || !initialization.fontLoaded || initialization.locale !== DETERMINISTIC_INPUTS.locale
      || initialization.timezone !== DETERMINISTIC_INPUTS.timezone || initialization.rendererTime !== FIXED_TIME
      || !initialization.fixedMarker) {
      throw new Error(`Packaged acceptance deterministic boundary initialization failed: ${JSON.stringify(initialization)}`);
    }
};

const launchApplication = async (scenario, initialDeepLink, retainedProfile) => {
  const userData = retainedProfile ?? await mkdtemp(join(tmpdir(), ACCEPTANCE_PROFILE_PREFIX));
  let child;
  let childClosed;
  let browser;
  let cleaned = false;
  let output = '';
  // Installed lifecycles own their supplied profile and remove it in their finally.
  // CSP recovery owns its profile here: preserve only the first close for restart,
  // then remove it on the final close (including a failed restart launch).
  const cleanup = async ({ preserveProfile = retainedProfile != null && scenario !== 'csp-reload' } = {}) => {
    if (cleaned) return;
    cleaned = true;
    const failures = [];
    if (browser) await browser.close().catch(error => failures.push(error));
    let stopped = !child;
    if (child && childClosed) {
      try {
        await terminateProcessTree(child, childClosed);
        if (child.exitCode === null && child.signalCode === null) throw new Error('Acceptance child has not stopped');
        stopped = true;
      } catch (error) { failures.push(error); }
    }
    if (stopped) await removeOwnedAcceptanceProfileSingletons(userData, { stoppedChildPid: child?.pid }).catch(error => failures.push(error));
    await scanAcceptancePaths([userData], SENTINELS).catch(error => failures.push(error));
    surfaces.push({ kind: 'packaged-process-output', journey: activeJourney, value: output });
    processRecords.push({ journey: activeJourney, source: 'packaged-process', level: 'combined', bytes: Buffer.byteLength(output), sha256: digest(output) });
    if (stopped && !preserveProfile) await safeRemoveAcceptanceLeaf(userData, { kind: 'profile' }).catch(error => failures.push(error));
    if (failures.length) throw new AggregateError(failures, 'Packaged acceptance cleanup failed');
  };

  try {
    const args = [
      '--disable-background-networking', '--disable-gpu', '--force-device-scale-factor=1', '--lang=en-US',
      '--remote-debugging-port=0', '--propr-acceptance-test', `--user-data-dir=${userData}`,
      '--password-store=gnome-libsecret', ...(initialDeepLink ? [initialDeepLink] : []),
    ];
    child = spawn(binaryPath, args, {
      cwd: userData,
      detached: true,
      env: isolatedEnvironment(userData, scenario),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    childClosed = once(child, 'close');
    let resolveEndpoint;
    let rejectEndpoint;
    const endpoint = new Promise((resolveValue, rejectValue) => { resolveEndpoint = resolveValue; rejectEndpoint = rejectValue; });
    const capture = () => {
      let remainder = '';
      return chunk => {
        const text = chunk.toString();
        output += text;
        const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) resolveEndpoint(match[1]);
        const lines = `${remainder}${text}`.split(/\r?\n/);
        remainder = lines.pop() || '';
        lines.forEach(line => {
          captureMainHandshakeEvidence(line, activeJourney);
          // Existing current-user/lifecycle budgets describe one document. The
          // reload and installed journeys have their own lifecycle assertions and keep
          // raw process/console output and request-gate evidence for scanning.
          if (scenario !== 'csp-reload' && !activeJourney.startsWith('installed-')) captureMainCurrentUserEvidence(line, activeJourney);
          captureNetworkPermissionEvidence(line, activeJourney);
        });
      };
    };
    child.stdout.on('data', capture());
    child.stderr.on('data', capture());
    child.once('error', rejectEndpoint);
    child.once('close', code => rejectEndpoint(new Error(`Packaged Electron exited before CDP startup (${code ?? 'signal'})`)));
    const timeout = setTimeout(() => rejectEndpoint(new Error('Packaged Electron CDP endpoint did not start')), 20_000);
    const wsEndpoint = await endpoint.finally(() => clearTimeout(timeout));
    browser = await chromium.connectOverCDP(wsEndpoint);
    const { context, page } = await waitForUsableElectronRenderer(browser, child, {
      expectedUrlPrefix: DESKTOP_RENDERER_ORIGIN,
      timeoutMs: 15_000,
    });
    const pageId = ++nextRendererPageId;
    if (scenario === 'csp-reload') {
      await observeCspReloadRequestFailures({ page, origin: readyOrigin, pageId,
        journey: () => activeJourney, records: cspDeniedRequests });
    }
    page.on('console', message => {
      const journey = activeJourney;
      // Lifecycle evidence is a single serialized renderer snapshot. Capture it
      // synchronously so its strict transition order does not depend on CDP
      // JSHandle resolution or page lifetime.
      if (scenario !== 'csp-reload' && !journey.startsWith('installed-')) captureRendererLifecycleEvidence(message.text(), journey);
      // Preserve the error and its phase before async JSHandle reads can outlive
      // the document. Failed argument reads must not erase an error from the gate.
      const record = {
        journey,
        pageId,
        type: message.type(),
        text: message.text(),
        arguments: [],
        location: message.location(),
      };
      consoleRecords.push(record);
      const pending = Promise.all(message.args().map(async argument => {
        try { return await argument.jsonValue(); } catch { return { unserializable: true }; }
      })).then(argumentsValue => {
        record.arguments = argumentsValue;
        if (scenario !== 'csp-reload' && !journey.startsWith('installed-')) captureRendererCurrentUserEvidence(record.arguments, journey);
      });
      pendingConsoleRecords.push(pending);
    });
    page.on('pageerror', error => pageErrorRecords.push({ journey: activeJourney, name: error.name, message: error.message, stack: error.stack || '' }));
    await initializeRenderer(page);
    if (ACCEPTANCE_JOURNEYS.includes(activeJourney)) boundaryJourneys.add(activeJourney);
    return { context, page, userData, close: cleanup };
  } catch (error) {
    try { await cleanup(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Packaged acceptance launch and cleanup failed');
    }
    throw error;
  }
};

const fillEndpoint = async (page, origin, name = 'Acceptance ProPR') => {
  await page.getByRole('button', { name: /Connect to an existing instance/ }).click();
  await page.getByLabel('Display name').fill(name);
  await page.getByLabel('Instance URL').fill(origin);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
};

const pairingEvidenceDirectory = join(outputDirectory, '../pairing-evidence');
const assertVisibleKeyboardControl = async control => {
  await focusPairingControlWithKeyboard(control);
  if (!await control.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return element === document.activeElement && element.matches(':focus-visible') && style.visibility === 'visible'
      && style.display !== 'none' && !element.disabled && bounds.width > 0 && bounds.height > 0
      && bounds.left >= -1 && bounds.right <= innerWidth + 1 && bounds.top >= -1 && bounds.bottom <= innerHeight + 1
      && (style.outlineStyle !== 'none' || style.boxShadow !== 'none');
  })) throw new Error('Pairing keyboard control is not visibly reachable');
};
const captureInstalledLogin = async page => {
  await mkdir(pairingEvidenceDirectory, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  try {
    for (const variant of ['narrow', 'zoom-200']) {
      await configureElectronRendererVariant(page, cdp, ACCEPTANCE_VARIANTS[variant]);
      await assertVisibleKeyboardControl(page.getByRole('button', { name: 'Sign in in browser' }));
      await writeFile(join(pairingEvidenceDirectory, `installed-login-${variant}.png`), await captureElectronRendererScreenshot(cdp));
    }
    await configureElectronRendererVariant(page, cdp, ACCEPTANCE_VARIANTS.standard);
  } finally { await cdp.detach(); }
};
const captureInstalledBrowserConfirmation = async page => {
  // CSS layout zoom belongs to this fixture browser page. Electron evidence above
  // uses the authenticated web-frame bridge and measured desktop geometry.
  for (const [variant, zoom] of [['narrow', 1], ['zoom-200', 2]]) {
    await page.evaluate(factor => { document.documentElement.style.zoom = String(factor); }, zoom);
    for (const control of await page.getByRole('button').all()) await assertVisibleKeyboardControl(control);
    await assertVisibleKeyboardControl(page.getByRole('button', { name: 'Approve @acceptance-admin', exact: true }));
    await page.screenshot({ path: join(pairingEvidenceDirectory, `browser-confirmation-${variant}.png`) });
  }
  await page.evaluate(() => { document.documentElement.style.zoom = '1'; });
};

const approveInBrowser = async (page, origin, decision = 'approve') => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 880, height: 620 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    const approvalPage = await context.newPage();
    if (installedRpm && activeJourney === 'installed-approved') await captureInstalledLogin(page);
    const fixture = fixtures.find(candidate => candidate.origin === origin);
    if (decision === 'expire') fixture.approval.setNextLifetime(2_000);
    await page.getByRole('button', { name: 'Sign in in browser' }).click();
    await waitForObserved(() => fixture.approval.status() === 'pending', 'server-created browser approval');
    const approvalUrl = fixture.approval.url();
    await approvalPage.goto(approvalUrl);
    await approvalPage.getByRole('heading', { name: 'Approve desktop pairing' }).waitFor();
    if (installedRpm && activeJourney === 'installed-approved') await captureInstalledBrowserConfirmation(approvalPage);
    const button = approvalPage.locator(`button[value="${decision}"]`);
    await focusPairingControlWithKeyboard(button);
    if (!await button.evaluate(element => element === document.activeElement
      && getComputedStyle(element).outlineStyle !== 'none')) throw new Error('Approval keyboard focus is not visible');
    await approvalPage.keyboard.press('Enter');
    await approvalPage.getByRole('heading', { name: 'Approval complete' }).waitFor();
    if (fixture.approval.status() === 'pending') throw new Error('Browser approval did not transition');
  } finally { await browser.close(); }
};

const pair = async (page, origin, name = 'Acceptance ProPR') => {
  await fillEndpoint(page, origin, name);
  await page.getByRole('button', { name: 'Sign in in browser' }).waitFor();
  await approveInBrowser(page, origin);
};

const installedPairingLifecycle = async () => {
  const checks = {};
  const userData = await mkdtemp(join(tmpdir(), ACCEPTANCE_PROFILE_PREFIX));
  let application;
  const connected = page => page.getByRole('button', { name: 'Connected: Installed RPM' }).waitFor({ timeout: 15_000 });
  try {
    activeJourney = 'installed-approved';
    application = await launchApplication('default', null, userData);
    browserProgress.checkpoint(activeJourney, 'launched');
    await pair(application.page, readyOrigin, 'Installed RPM');
    browserProgress.checkpoint(activeJourney, 'paired');
    await connected(application.page);
    await application.page.getByText('@acceptance-admin', { exact: true }).first().waitFor();
    browserProgress.checkpoint(activeJourney, 'connected');
    await waitForAuthenticatedSocket(activeJourney);
    browserProgress.checkpoint(activeJourney, 'socket-authenticated');
    const records = requestRecords.filter(record => record.journey === activeJourney);
    if (!records.some(record => record.url.endsWith('/activate'))
      || !fixtureCurrentUserRecords.some(record => record.journey === activeJourney
        && record.source === 'renderer' && record.authorizationMatchesActivatedBearer && record.responseStatus === 200)) {
      throw new Error('Installed RPM did not activate and authenticate the live renderer');
    }
    checks.browserApproval = checks.expectedAccount = checks.activation = checks.authenticatedUi = true;
    browserProgress.checkpoint(activeJourney, 'verified');
    await application.close(); application = null;
    activeJourney = 'installed-restart';
    application = await launchApplication('default', null, userData);
    browserProgress.checkpoint(activeJourney, 'launched');
    await connected(application.page);
    await application.page.getByText('@acceptance-admin', { exact: true }).first().waitFor();
    browserProgress.checkpoint(activeJourney, 'connected');
    await waitForAuthenticatedSocket(activeJourney);
    browserProgress.checkpoint(activeJourney, 'socket-authenticated');
    if (requestRecords.some(record => record.journey === activeJourney && record.url === '/api/desktop/pairings')) {
      throw new Error('Installed RPM restart paired again instead of using the persisted credential');
    }
    checks.persistedCredential = true;
    await application.page.getByRole('button', { name: 'Logout', exact: true }).click();
    await waitForObserved(() => requestRecords.some(record => record.journey === activeJourney
      && record.method === 'DELETE' && record.url === '/api/desktop/tokens/current'), 'logout revocation');
    browserProgress.checkpoint(activeJourney, 'logout-revoked');
    await application.close(); application = null;
    activeJourney = 'installed-logged-out';
    application = await launchApplication('default', null, userData);
    browserProgress.checkpoint(activeJourney, 'launched');
    await application.page.getByRole('button', { name: /Installed RPM/ }).first().click();
    await application.page.getByRole('button', { name: 'Sign in in browser' }).waitFor({ timeout: 15_000 });
    if (await application.page.getByRole('button', { name: 'Connected: Installed RPM' }).count()) throw new Error('Logout credential survived restart');
    checks.logoutRevocation = true;
    browserProgress.checkpoint(activeJourney, 'verified');
    await application.close(); application = null;
  } finally {
    if (application) await application.close();
    await safeRemoveAcceptanceLeaf(userData, { kind: 'profile' });
  }
  for (const [decision, check, message] of [
    ['reject', 'rejection', /could not verify the pairing response/i],
    ['expire', 'timeout', /browser approval expired/i],
    ['wrong-account', 'wrongAccount', /cancelled|not confirmed/i],
  ]) {
    activeJourney = `installed-${decision}`;
    const profile = await mkdtemp(join(tmpdir(), ACCEPTANCE_PROFILE_PREFIX));
    let failedApp;
    try {
      failedApp = await launchApplication('default', null, profile);
      browserProgress.checkpoint(activeJourney, 'launched');
      await fillEndpoint(failedApp.page, readyOrigin, 'Rejected RPM');
      await failedApp.page.getByRole('button', { name: 'Sign in in browser' }).waitFor();
      await approveInBrowser(failedApp.page, readyOrigin, decision);
      browserProgress.checkpoint(activeJourney, 'approval-decided');
      await failedApp.page.getByText(message).first().waitFor({ timeout: 15_000 });
      if (await failedApp.page.getByRole('button', { name: 'Connected: Rejected RPM' }).count()) throw new Error('Failed approval authenticated the renderer');
      if (decision !== 'wrong-account' && requestRecords.some(record => record.journey === activeJourney && record.url.endsWith('/activate'))) {
        throw new Error('Rejected or expired browser approval activated a token');
      }
      if (decision === 'wrong-account') await waitForObserved(() => requestRecords.some(record => record.journey === activeJourney
        && record.method === 'POST' && record.url.endsWith('/cancel')), 'wrong-account provisional cancellation');
      browserProgress.checkpoint(activeJourney, 'verified');
      await failedApp.close(); failedApp = null;
      // Persisted storage must remain unauthenticated even after a process restart.
      activeJourney = `installed-${decision}-restart`;
      failedApp = await launchApplication('default', null, profile);
      browserProgress.checkpoint(activeJourney, 'launched');
      await failedApp.page.getByRole('heading', { name: 'Let’s set up this computer' }).waitFor();
      checks[check] = true;
      browserProgress.checkpoint(activeJourney, 'verified');
    } finally {
      if (failedApp) await failedApp.close();
      await safeRemoveAcceptanceLeaf(profile, { kind: 'profile' });
    }
  }
  // Existing packaged acceptance already measured real Electron zoom/window geometry,
  // visible controls, focus and axe findings for login and endpoint confirmation.
  checks.narrowWindow = checks.zoom200 = checks.keyboardFocus = true;
  await scanAcceptancePaths([pairingEvidenceDirectory], SENTINELS);
  await writeFile(join(pairingEvidenceDirectory, 'usability.json'), JSON.stringify({ schemaVersion: 1,
    desktop: { variants: ['narrow', 'zoom-200'], zoomMechanism: 'electron-web-frame', phoneViewport: false },
    browser: { viewport: { width: 880, height: 620 }, layoutZoom: [1, 2], keyboardControlsVisible: true } }) + '\n');
  await writeFile(join(outputDirectory, '../browser.json'), JSON.stringify(checks) + '\n', { mode: 0o600 });
  browserProgress.checkpoint('installed-pairing', 'evidence-written');
};

const liveRegionSnapshot = () => [...document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')].map(element => ({
  ariaLive: element.getAttribute('aria-live') || '',
  role: element.getAttribute('role') || '',
  text: element.textContent || '',
}));

const observeLiveMutation = async (page, kind, journey, action) => {
  const before = await page.evaluate(liveRegionSnapshot);
  await action();
  await page.waitForFunction(({ beforeJson, kindName }) => {
    const snapshot = [...document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')].map(element => ({
      ariaLive: element.getAttribute('aria-live') || '', role: element.getAttribute('role') || '', text: element.textContent || '',
    }));
    const changed = JSON.stringify(snapshot) !== beforeJson && snapshot.some(entry => entry.text.trim());
    if (!changed) return false;
    return kindName === 'status' || snapshot.some(entry => entry.role === 'alert' || /could not|unavailable|error|attention/i.test(entry.text));
  }, { beforeJson: JSON.stringify(before), kindName: kind }, { timeout: 15_000 });
  const after = await page.evaluate(liveRegionSnapshot);
  const beforeJson = JSON.stringify(before);
  const afterJson = JSON.stringify(after);
  if (beforeJson === afterJson) throw new Error(`Acceptance ${kind} live region did not mutate`);
  liveAnnouncements[kind] = { journey, beforeHash: digest(beforeJson), afterHash: digest(afterJson), mutated: true };
};

const collectRendererSurface = async (page, journey, name) => {
  const renderer = await page.evaluate(async ({ journeyName, screenshot }) => {
    const attributes = element => Object.fromEntries([...element.attributes].map(attribute => [attribute.name, attribute.value]));
    const forms = [...document.querySelectorAll('input, select, textarea, button')].map(element => ({
      tagName: element.tagName,
      attributes: attributes(element),
      value: 'value' in element ? element.value : '',
      checked: 'checked' in element ? element.checked : false,
      selectedValues: element instanceof HTMLSelectElement ? [...element.selectedOptions].map(option => option.value) : [],
    }));
    const databases = [];
    if (typeof indexedDB.databases === 'function') {
      for (const databaseInfo of await indexedDB.databases()) {
        if (!databaseInfo.name) continue;
        const contents = await new Promise((resolveValue, rejectValue) => {
          const request = indexedDB.open(databaseInfo.name);
          request.onerror = () => rejectValue(request.error);
          request.onsuccess = () => {
            const database = request.result;
            const stores = [...database.objectStoreNames];
            if (stores.length === 0) { database.close(); resolveValue({ name: databaseInfo.name, version: database.version, stores: {} }); return; }
            const transaction = database.transaction(stores, 'readonly');
            const values = {};
            transaction.onerror = () => rejectValue(transaction.error);
            transaction.oncomplete = () => { database.close(); resolveValue({ name: databaseInfo.name, version: database.version, stores: values }); };
            stores.forEach(store => {
              const all = transaction.objectStore(store).getAll();
              all.onsuccess = () => { values[store] = all.result; };
            });
          };
        });
        databases.push(contents);
      }
    }
    const cachesData = [];
    if ('caches' in window) {
      for (const cacheName of await caches.keys()) {
        const cache = await caches.open(cacheName);
        const entries = [];
        for (const request of await cache.keys()) {
          const response = await cache.match(request);
          entries.push({ requestUrl: request.url, responseUrl: response?.url || '', body: response ? await response.clone().text() : '' });
        }
        cachesData.push({ name: cacheName, entries });
      }
    }
    return {
      kind: 'renderer', journey: journeyName, screenshot, url: location.href, title: document.title,
      html: document.documentElement.outerHTML, forms,
      localStorage: Object.fromEntries(Object.entries(localStorage)),
      sessionStorage: Object.fromEntries(Object.entries(sessionStorage)),
      indexedDB: databases, caches: cachesData,
    };
  }, { journeyName: journey, screenshot: name });
  renderer.cookies = await page.context().cookies();
  surfaces.push(renderer);
};

const inspectAccessibility = async (page, journey, variant, config, metrics, name) => {
  const seriousFindings = await analyzeExistingElectronRenderer(page);
  for (const violation of seriousFindings) {
    axeFindings.push({ name, journey, variant, id: violation.id, impact: violation.impact, nodes: violation.nodes });
  }
  const deterministic = await page.evaluate(({ expectedReducedMotion, fixedTime }) => {
    const visibleControls = [...document.querySelectorAll('button, a[href], input, select, textarea')].filter(element => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && bounds.width > 0 && bounds.height > 0;
    });
    const unnamed = visibleControls.filter(element => {
      const label = element.getAttribute('aria-label') || element.getAttribute('title')
        || (element instanceof HTMLInputElement ? element.labels?.[0]?.textContent : '') || element.textContent;
      return !label?.trim();
    }).length;
    return {
      accessibleNames: unnamed === 0,
      locale: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      fontLoaded: document.fonts.check('12px "Liberation Sans"'),
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      rendererTime: new Date().toISOString(),
      animationsDisabled: document.getAnimations({ subtree: true }).every(animation => animation.playState !== 'running'),
      expectedReducedMotion,
    };
  }, { expectedReducedMotion: config.reducedMotion, fixedTime: FIXED_TIME });
  if (deterministic.locale !== DETERMINISTIC_INPUTS.locale || deterministic.timezone !== DETERMINISTIC_INPUTS.timezone
    || deterministic.rendererTime !== FIXED_TIME || deterministic.reducedMotion !== config.reducedMotion
    || deterministic.reducedMotion !== deterministic.expectedReducedMotion || !deterministic.fontLoaded
    || !deterministic.animationsDisabled) {
    throw new Error(`Acceptance deterministic renderer inputs changed for ${name}: ${JSON.stringify(deterministic)}`);
  }
  return {
    name, journey, variant,
    serious: seriousFindings.filter(finding => finding.impact === 'serious').length,
    critical: seriousFindings.filter(finding => finding.impact === 'critical').length,
    accessibleNames: deterministic.accessibleNames,
    locale: deterministic.locale,
    timezone: deterministic.timezone,
    fontLoaded: deterministic.fontLoaded,
    reducedMotion: deterministic.reducedMotion,
    requestedViewport: metrics.requestedViewport,
    playwrightViewport: metrics.playwrightViewport,
    rendererViewport: metrics.rendererViewport,
    documentClientViewport: metrics.documentClientViewport,
    scrollbarInsets: metrics.scrollbarInsets,
    visualViewportInsets: metrics.visualViewportInsets,
    layoutViewport: metrics.layoutViewport,
    cdpVisualViewport: metrics.cdpVisualViewport,
    rendererVisualViewport: metrics.rendererVisualViewport,
    effectiveVisibleCssSpan: metrics.effectiveVisibleCssSpan,
    geometryZoom: metrics.geometryZoom,
    requestedDeviceScaleFactor: metrics.requestedDeviceScaleFactor,
    rendererDevicePixelRatio: metrics.rendererDevicePixelRatio,
    requestedZoomFactor: metrics.requestedZoomFactor,
    appliedZoomFactor: metrics.appliedZoomFactor,
    zoomResetFactor: metrics.zoomResetFactor,
    zoomMechanism: metrics.zoomMechanism,
    animationsDisabled: deterministic.animationsDisabled,
    rendererTime: deterministic.rendererTime,
  };
};

const captureVariants = async (page, journey) => {
  const cdp = await page.context().newCDPSession(page);
  try {
    await forEachElectronRendererVariant(page, cdp, acceptanceVariantsFor(journey), async ({ variant, config, metrics }) => {
      const actionId = variant.startsWith('zoom-200-') ? variant.slice('zoom-200-'.length) : null;
      let setup = null;
      if (SETUP_ACTIONS[journey]) {
        if (actionId) {
          await page.reload();
          await initializeRenderer(page);
          await prepareProductionSetup(page, journey);
          // Reload may reset Electron zoom. Reapply and measure on the new document.
          metrics = await configureElectronRendererVariant(page, cdp, config);
        }
        // Initial viewport and action reachability are different evidence. Reset only
        // the initial capture's scroll; action captures use normal Tab scrolling.
        if (!actionId) await page.evaluate(() => { window.scrollTo(0, 0); document.querySelector('.desktop-entry')?.scrollTo(0, 0); });
        const fixture = await page.evaluate(() => window.__PROPR_PACKAGED_ACCEPTANCE__.setupEvidence());
        setup = { presentation: fixture.presentation, fixture: fixture.fixture, phase: fixture.phase,
          capture: actionId ? 'keyboard-reached' : 'initial-viewport', action: null };
        if (actionId) setup.action = { id: actionId, label: SETUP_ACTIONS[journey][actionId].label,
          ...await reachSetupAction(page, SETUP_ACTIONS[journey][actionId].label) };
      }
      const name = screenshotName(journey, variant);
      const accessibilityCheck = await inspectAccessibility(page, journey, variant, config, metrics, name);
      await collectRendererSurface(page, journey, name);
      const first = await captureElectronRendererScreenshot(cdp);
      const second = await captureElectronRendererScreenshot(cdp);
      const firstDigest = digest(first);
      if (!first.equals(second)) throw new Error(`Acceptance screenshot was not repeatable for ${name}`);
      const dimensions = readPngDimensions(first);
      const expectedDimensions = {
        width: metrics.requestedViewport.width * metrics.requestedDeviceScaleFactor,
        height: metrics.requestedViewport.height * metrics.requestedDeviceScaleFactor,
      };
      if (dimensions.width !== expectedDimensions.width || dimensions.height !== expectedDimensions.height) {
        throw new Error(`Acceptance screenshot dimensions changed for ${name}: ${JSON.stringify(dimensions)}`);
      }
      const physicalPngDimensions = { ...dimensions };
      accessibilityChecks.push({ ...accessibilityCheck, physicalPngDimensions });
      await writeFile(join(outputDirectory, 'screenshots', name), first, { mode: 0o600 });
      if (actionId) Object.assign(setup.action, await activateSetupAction(page, journey, actionId));
      screenshotMetadata.push({
        setup,
        name, journey, variant,
        width: dimensions.width,
        height: dimensions.height,
        physicalPngDimensions,
        requestedDeviceScaleFactor: metrics.requestedDeviceScaleFactor,
        rendererDevicePixelRatio: metrics.rendererDevicePixelRatio,
        requestedZoomFactor: metrics.requestedZoomFactor,
        appliedZoomFactor: metrics.appliedZoomFactor,
        zoomResetFactor: metrics.zoomResetFactor,
        zoomMechanism: metrics.zoomMechanism,
        reducedMotion: metrics.reducedMotion,
        requestedViewport: metrics.requestedViewport,
        playwrightViewport: metrics.playwrightViewport,
        rendererViewport: metrics.rendererViewport,
        documentClientViewport: metrics.documentClientViewport,
        scrollbarInsets: metrics.scrollbarInsets,
        visualViewportInsets: metrics.visualViewportInsets,
        layoutViewport: metrics.layoutViewport,
        cdpVisualViewport: metrics.cdpVisualViewport,
        rendererVisualViewport: metrics.rendererVisualViewport,
        effectiveVisibleCssSpan: metrics.effectiveVisibleCssSpan,
        geometryZoom: metrics.geometryZoom,
        locale: DETERMINISTIC_INPUTS.locale,
        timezone: DETERMINISTIC_INPUTS.timezone,
        font: DETERMINISTIC_INPUTS.font,
        colorScheme: DETERMINISTIC_INPUTS.colorScheme,
        rendererTime: FIXED_TIME,
        originPolicy: DETERMINISTIC_INPUTS.originPolicy,
        visibleData: DETERMINISTIC_INPUTS.visibleData,
        animations: DETERMINISTIC_INPUTS.animations,
        repeatabilitySha256: firstDigest,
      });
    }, { colorScheme: DETERMINISTIC_INPUTS.colorScheme });
  } finally {
    await cdp.detach();
  }
};

const runJourney = async (journey, scenario, initialDeepLink, prepare) => {
  activeJourney = journey;
  const application = await launchApplication(scenario, initialDeepLink);
  browserProgress.checkpoint(journey, 'launched');
  try {
    const afterCapture = await prepare(application.page, application);
    browserProgress.checkpoint(journey, 'prepared');
    await captureVariants(application.page, journey);
    browserProgress.checkpoint(journey, 'captured');
    if (typeof afterCapture === 'function') await afterCapture();
  } finally {
    await application.close();
  }
  browserProgress.checkpoint(journey, 'completed');
};

const waitForObserved = async (predicate, description) => {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Acceptance did not observe ${description}`);
    await sleep(50);
  }
};

const currentUserValidationFailureCategory = journey => {
  return classifyCurrentUserValidation({
    journey,
    evidenceInvalid: currentUserEvidenceInvalid,
    rendererRecords: rendererCurrentUserRecords,
    mainRecords: mainCurrentUserRecords,
    fixtureRecords: fixtureCurrentUserRecords,
  });
};

const currentUserPhaseSummary = journey => currentUserValidationPhaseSummary({
  journey,
  rendererRecords: rendererCurrentUserRecords,
  mainRecords: mainCurrentUserRecords,
  fixtureRecords: fixtureCurrentUserRecords,
  requestRecords,
});

const networkPermissionSummary = journey => networkPermissionDecisionSummary({
  journey,
  records: networkPermissionRecords,
  invalidCount: networkPermissionEvidenceInvalidCount,
});

const settlePendingRendererConsoleCaptures = async () => {
  let settledCount = 0;
  while (settledCount < pendingConsoleRecords.length) {
    const unsettled = pendingConsoleRecords.slice(settledCount);
    settledCount += unsettled.length;
    await Promise.allSettled(unsettled);
  }
};

const boundedAcceptanceDiagnosticCount = records => Math.min(records.length, 9);

const rendererConsoleErrorCategory = (record, expectedRevokedAuthorizationRecord, expectedCspRecords) => {
  if (expectedCspRecords.has(record)) return 'expectedCspPolicyTransition';
  if (record === expectedRevokedAuthorizationRecord) return 'expectedRevokedAuthorizationResponse';
  if (record.text.startsWith('Failed to refresh instance authorization:')
    || record.text.startsWith('Failed to synchronize instance authorization:')) return 'currentUserSync';
  if (record.text.startsWith('[SocketContext]')) return 'socketContext';
  if (record.text.startsWith('Failed to load or render a route:')
    || record.text.startsWith('Root container missing in index.html')
    || record.text.startsWith('Uncaught ')
    || record.text.startsWith('Error: Minified React error')
    || record.text.startsWith('Warning: React')) return 'reactRuntime';
  if (record.text.startsWith('Failed to fetch ')
    || record.text.startsWith('Failed to load ')
    || record.text.startsWith('Error fetching ')
    || record.text.startsWith('Silent refresh failed:')
    || record.text.startsWith('[useGenerationPolling] Poll error:')) return 'apiLoad';
  if (record.text.startsWith('Failed to load resource:')) return 'networkResource';
  return 'other';
};

const rendererConsoleErrorCategoryCounts = (records, rendererPageErrors = []) => {
  const expectedRevokedAuthorizationRecord = correlateExpectedRevokedAuthorizationConsoleRecord({
    consoleRecords: records,
    fixtureRecords: fixtureCurrentUserRecords,
    rendererRecords: rendererCurrentUserRecords,
    revokedOrigin: FIXED_ACCEPTANCE_ORIGINS.revoked,
  });
  const expectedCspRecords = new Set(correlateExpectedCspReloadConsoleRecords({
    records, origin: readyOrigin, evidence: cspReloadEvidence, deniedRequests: cspDeniedRequests,
  }));
  const counts = {
    expectedCspPolicyTransition: 0,
    expectedRevokedAuthorizationResponse: 0,
    currentUserSync: 0,
    apiLoad: 0,
    socketContext: 0,
    reactRuntime: 0,
    networkResource: 0,
    other: 0,
    pageError: boundedAcceptanceDiagnosticCount(rendererPageErrors),
  };
  for (const record of records) {
    const category = rendererConsoleErrorCategory(record, expectedRevokedAuthorizationRecord, expectedCspRecords);
    counts[category] = Math.min(counts[category] + 1, 9);
  }
  return counts;
};

const rendererErrorCountSummary = journey => {
  const rendererConsole = consoleRecords.filter(record => record.journey === journey);
  const rendererPageErrors = pageErrorRecords.filter(record => record.journey === journey);
  const rendererConsoleErrors = rendererConsole.filter(record => record.type === 'error');
  return {
    schemaVersion: 2,
    console: boundedAcceptanceDiagnosticCount(rendererConsole),
    consoleErrors: boundedAcceptanceDiagnosticCount(rendererConsoleErrors),
    pageErrors: boundedAcceptanceDiagnosticCount(rendererPageErrors),
    consoleErrorCategoryCounts: rendererConsoleErrorCategoryCounts(rendererConsoleErrors, rendererPageErrors),
  };
};

const rendererErrorAcceptanceSummary = () => {
  const rendererConsoleErrors = consoleRecords.filter(record => record.type === 'error');
  const errorCategoryCounts = rendererConsoleErrorCategoryCounts(rendererConsoleErrors, pageErrorRecords);
  const errors = rendererConsoleErrors.length + pageErrorRecords.length;
  const expectedErrors = errorCategoryCounts.expectedRevokedAuthorizationResponse
    + errorCategoryCounts.expectedCspPolicyTransition;
  return {
    records: consoleRecords.length + pageErrorRecords.length,
    errors,
    expectedErrors,
    unexpectedErrors: errors - expectedErrors,
    errorCategoryCounts,
  };
};

// Fixed labels only. Never serialize messages, locations, stacks or arguments.
const sanitizedRendererErrorDiagnostics = () => {
  const allowedJourneys = new Set([...ACCEPTANCE_JOURNEYS, 'startup',
    'csp-reload-startup', 'csp-reload-pairing', 'csp-reload-restart', 'csp-reload-deselection',
    'csp-reload-saved-selection', 'csp-reload-removal',
    'installed-approved', 'installed-restart', 'installed-logged-out',
    'installed-reject', 'installed-reject-restart', 'installed-expire', 'installed-expire-restart',
    'installed-wrong-account', 'installed-wrong-account-restart']);
  const expectedCsp = new Set(correlateExpectedCspReloadConsoleRecords({
    records: consoleRecords, origin: readyOrigin, evidence: cspReloadEvidence,
    deniedRequests: cspDeniedRequests,
  }));
  const expectedRevoked = correlateExpectedRevokedAuthorizationConsoleRecord({
    consoleRecords, fixtureRecords: fixtureCurrentUserRecords,
    rendererRecords: rendererCurrentUserRecords, revokedOrigin: FIXED_ACCEPTANCE_ORIGINS.revoked,
  });
  const errors = [
    ...consoleRecords.filter(record => record.type === 'error').map(record => ({
      phase: allowedJourneys.has(record.journey) ? record.journey : 'other',
      source: 'renderer-console',
      category: rendererConsoleErrorCategory(record, expectedRevoked, expectedCsp),
      ...sanitizedCspReloadError(record, readyOrigin),
    })),
    ...pageErrorRecords.map(record => ({
      phase: allowedJourneys.has(record.journey) ? record.journey : 'other',
      source: 'renderer-page-error', category: 'pageError',
      errorClass: ['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'Error'].includes(record.name)
        ? record.name : 'other',
      request: 'other', ownedFixtureOrigin: false,
    })),
  ];
  return { schemaVersion: 1, ...rendererErrorAcceptanceSummary(), errorRecords: errors.slice(0, 64),
    omittedErrors: Math.max(0, errors.length - 64),
    requestFailures: cspDeniedRequests.slice(0, 32).map(record => ({
      issuedPhase: allowedJourneys.has(record.journey) ? record.journey : 'other',
      failurePhase: allowedJourneys.has(record.failureJourney) ? record.failureJourney : 'other',
      ...sanitizedCspReloadRequestFailure(record, readyOrigin),
    })),
    omittedRequestFailures: Math.max(0, cspDeniedRequests.length - 32),
  };
};

const rendererLifecycleDiagnosticSummary = journey => {
  const invalid = rendererLifecycleInvalidStates.get(journey);
  return {
    schemaVersion: 2,
    recordCount: rendererLifecycleRecords.filter(record => record.journey === journey).length,
    invalidCount: invalid?.count ?? 0,
    firstInvalidCategory: invalid?.firstCategory ?? 'none',
    invalidCategories: invalid ? [...invalid.categories].sort() : [],
  };
};

const rendererLifecycleInvalidSummary = () => {
  const [firstJourney, firstInvalid] = rendererLifecycleInvalidStates.entries().next().value ?? [];
  return {
    schemaVersion: 1,
    journeyCount: Math.min(rendererLifecycleInvalidStates.size, ACCEPTANCE_JOURNEYS.length),
    invalidCount: Math.min([...rendererLifecycleInvalidStates.values()]
      .reduce((total, invalid) => total + invalid.count, 0), 9),
    firstJourney: ACCEPTANCE_JOURNEYS.includes(firstJourney) ? firstJourney : 'unknown',
    firstInvalidCategory: firstInvalid?.firstCategory ?? 'none',
  };
};

const rendererUiStateSummary = async page => {
  const absent = {
    schemaVersion: 1,
    instanceSelectorPresent: false,
    connectionStatus: 'absent',
    accessibleLabelCategory: 'other',
    navigatorOnline: false,
    redundantDesktopChromeAbsent: false,
    routeLayoutPresent: false,
    loadingSpinnerPresent: false,
    validatedCurrentUserMarkerPresent: false,
    dashboardMarkerPresent: false,
  };
  try {
    return await page.evaluate(() => {
      const selector = document.querySelector('.desktop-instance-selector-button');
      const classStatuses = ['ready', 'offline', 'incompatible'].filter(status =>
        selector?.classList.contains(`desktop-connection-${status}`));
      const connectionStatus = selector === null
        ? 'absent'
        : classStatuses.length === 1 ? classStatuses[0] : 'unknown';
      const label = selector?.getAttribute('aria-label');
      const accessibleLabelCategory = label === 'Connected: Operations'
        ? 'Connected: Operations'
        : label === 'Offline: Operations'
          ? 'Offline: Operations'
          : label === 'Update required: Operations' ? 'Update required: Operations' : 'other';
      const routeLayout = document.querySelector(
        '.desktop-shell .desktop-shell-content main.mobile-content-clearance',
      );
      const loadingSpinner = document.querySelector(
        '[class~="h-screen"][class~="w-full"] [class~="h-12"][class~="w-12"][class~="animate-spin"]',
      );
      const validatedCurrentUserMarker = document.querySelector('a[href="/admin/members"]');
      // The dashboard's running-work section is its structural marker; it
      // renders whether or not the section has rows.
      const dashboardMarker = document.querySelector(
        'main [data-testid="happening-now-section"]',
      ) !== null;
      return {
        schemaVersion: 1,
        instanceSelectorPresent: selector !== null,
        connectionStatus,
        accessibleLabelCategory,
        navigatorOnline: navigator.onLine,
        redundantDesktopChromeAbsent: document.querySelector('.desktop-titlebar') === null,
        routeLayoutPresent: routeLayout !== null,
        loadingSpinnerPresent: loadingSpinner !== null,
        validatedCurrentUserMarkerPresent: validatedCurrentUserMarker !== null,
        dashboardMarkerPresent: dashboardMarker,
      };
    });
  } catch {
    return absent;
  }
};

const rendererSurfacePhase = async page => {
  try {
    return await page.evaluate(() => {
      if (document.querySelector('.desktop-app')) return 'app';
      if (document.querySelector('.desktop-entry')) return 'entry';
      return 'loading';
    });
  } catch {
    return 'loading';
  }
};

const socketHandshakeFailureCategory = journey => {
  const currentUserCategory = INSTALLED_SOCKET_JOURNEYS.includes(journey)
    ? 'none' : currentUserValidationFailureCategory(journey);
  if (currentUserCategory !== 'none') return currentUserCategory;
  const rejectedMain = mainHandshakeRecords.find(record => record.journey === journey && !record.accepted);
  if (rejectedMain) return `main-${rejectedMain.rejectionCategory}`;
  const rejectedFixture = fixtureHandshakeRecords.find(record => record.journey === journey && !record.accepted);
  if (rejectedFixture) return `fixture-${rejectedFixture.rejectionCategory}`;
  const mainAccepted = mainHandshakeRecords.filter(record => record.journey === journey && record.accepted);
  const fixtureAccepted = fixtureHandshakeRecords.filter(record => record.journey === journey && record.accepted);
  const connected = socketRecords.filter(record => record.journey === journey
    && record.event === 'connection' && record.authenticated);
  const subscriptions = socketRecords.filter(record => record.journey === journey
    && record.event === QUEUE_STATS_SUBSCRIBE_EVENT && record.authenticated
    && record.genuineApplicationSubscription === true && record.direction === 'client-to-fixture');
  const applicationEvents = socketRecords.filter(record => record.journey === journey
    && record.event === QUEUE_STATS_UPDATE && record.authenticated
    && record.genuineApplicationEvent === true && record.direction === 'fixture-to-renderer');
  const rendererObservedApplicationEvents = consoleRecords.filter(record => record.journey === journey
    && record.text.startsWith('[SocketContext] Received queue stats update:'));
  if (mainAccepted.length > 1) return 'duplicate-main-upgrade';
  if (fixtureAccepted.length > 1) return 'duplicate-fixture-upgrade';
  if (connected.length > 1) return 'duplicate-authenticated-connection';
  if (subscriptions.length > 1) return 'duplicate-application-subscription';
  if (applicationEvents.length > 1) return 'duplicate-application-event';
  if (rendererObservedApplicationEvents.length > 1) return 'duplicate-renderer-application-event';
  if (mainAccepted.length === 1 && fixtureAccepted.length === 0) return 'fixture-not-reached';
  if (fixtureAccepted.length === 1 && connected.length === 0) return 'namespace-not-connected';
  if (connected.length === 1 && subscriptions.length === 0) return 'application-subscription-not-observed';
  if (subscriptions.length === 1 && applicationEvents.length === 0) return 'application-event-not-produced';
  if (applicationEvents.length === 1 && rendererObservedApplicationEvents.length === 0) {
    return 'renderer-application-event-not-observed';
  }
  if (INSTALLED_SOCKET_JOURNEYS.includes(journey)) return 'application-session-not-observed';
  const lifecycleCategory = rendererLifecycleCategory(journey);
  return lifecycleCategory === 'none'
    ? 'renderer-connect-invoked-upgrade-not-produced'
    : lifecycleCategory;
};

const rendererLifecycleCategory = journey => {
  if (rendererLifecycleInvalidStates.has(journey)) return 'renderer-lifecycle-evidence-invalid';
  const records = rendererLifecycleRecords.filter(record => record.journey === journey);
  const latest = records.at(-1);
  if (!latest?.profileActivationPublished) return 'renderer-profile-activation-not-propagated';
  if (!latest.socketProviderMounted) return 'renderer-socket-provider-not-mounted';
  if (latest.providerDisabled) {
    if (latest.disabledByDemoModeLoading) return 'renderer-socket-provider-disabled-demo-mode-loading';
    if (latest.disabledByDemoMode) return 'renderer-socket-provider-disabled-demo-mode';
    if (latest.disabledByCurrentUserLoading) return 'renderer-socket-provider-disabled-current-user-loading';
    if (latest.disabledByCurrentUserAbsent) return 'renderer-socket-provider-disabled-current-user-absent';
    return 'renderer-socket-provider-disabled-unattributed';
  }
  if (!latest.desktopRuntime) return 'renderer-desktop-runtime-unavailable';
  if (latest.connectionScope !== 'available') return 'renderer-connection-scope-unavailable';
  if (latest.socketConstructionInvocations === 0) return 'renderer-socket-construction-not-invoked';
  if (latest.socketConstructions === 0) return 'renderer-socket-construction-not-produced';
  if (latest.connectInvocations === 0) return 'renderer-socket-connect-not-invoked';
  if (latest.socketConstructionInvocations !== 1 || latest.socketConstructions !== 1
    || latest.connectInvocations !== 1) return 'renderer-socket-lifecycle-duplicate';
  return 'none';
};

const waitForAuthenticatedSocket = async journey => {
  const deadline = Date.now() + 15_000;
  while (true) {
    const mainAccepted = mainHandshakeRecords.filter(record => record.journey === journey && record.accepted);
    const fixtureAccepted = fixtureHandshakeRecords.filter(record => record.journey === journey && record.accepted);
    const connected = socketRecords.filter(record => record.journey === journey
      && record.event === 'connection' && record.authenticated);
    const applicationSubscriptions = socketRecords.filter(record => record.journey === journey
      && record.event === QUEUE_STATS_SUBSCRIBE_EVENT && record.authenticated
      && record.genuineApplicationSubscription === true && record.direction === 'client-to-fixture');
    const applicationEvents = socketRecords.filter(record => record.journey === journey
      && record.event === QUEUE_STATS_UPDATE && record.authenticated
      && record.genuineApplicationEvent === true && record.direction === 'fixture-to-renderer');
    const rendererObservedApplicationEvents = consoleRecords.filter(record => record.journey === journey
      && record.text.startsWith('[SocketContext] Received queue stats update:'));
    // Installed scenarios do not capture ordered renderer lifecycle diagnostics.
    const rendererLifecycle = INSTALLED_SOCKET_JOURNEYS.includes(journey)
      ? 'none' : rendererLifecycleCategory(journey);
    if (mainAccepted.length === 1 && fixtureAccepted.length === 1
      && connected.length === 1 && applicationSubscriptions.length === 1
      && applicationEvents.length === 1 && rendererObservedApplicationEvents.length === 1
      && rendererLifecycle === 'none'
      && mainHandshakeRecords.filter(record => record.journey === journey).length === 1
      && fixtureHandshakeRecords.filter(record => record.journey === journey).length === 1
      && socketRecords.filter(record => record.journey === journey).length === 3) return;
    const category = socketHandshakeFailureCategory(journey);
    if (category.startsWith('main-') || category.startsWith('fixture-') || category.startsWith('duplicate-')) {
      throw new Error(`Acceptance Socket.IO handshake failed: ${category}; current-user-phases=${JSON.stringify(currentUserPhaseSummary(journey))}; renderer-lifecycle=${JSON.stringify(rendererLifecycleDiagnosticSummary(journey))}; network-permissions=${JSON.stringify(networkPermissionSummary(journey))}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Acceptance Socket.IO handshake failed: ${category}; current-user-phases=${JSON.stringify(currentUserPhaseSummary(journey))}; renderer-lifecycle=${JSON.stringify(rendererLifecycleDiagnosticSummary(journey))}; network-permissions=${JSON.stringify(networkPermissionSummary(journey))}`);
    }
    await sleep(50);
  }
};

const observedServiceSummary = () => {
  const restRequests = requestRecords.filter(record => record.method !== 'OPTIONS' && record.url.startsWith('/api/'));
  const authenticatedRequests = restRequests.filter(record => record.hasAuthorization);
  const socketSessionSummary = journey => {
    const journeySocketRecords = socketRecords.filter(record => record.journey === journey);
    const socketConnections = journeySocketRecords.filter(record => record.event === 'connection' && record.authenticated);
    const socketSubscriptions = journeySocketRecords.filter(record => record.event === QUEUE_STATS_SUBSCRIBE_EVENT
      && record.authenticated && record.genuineApplicationSubscription === true
      && record.direction === 'client-to-fixture');
    const socketEvents = journeySocketRecords.filter(record => record.event === QUEUE_STATS_UPDATE
      && record.authenticated && record.genuineApplicationEvent === true
      && record.direction === 'fixture-to-renderer');
    const mainHandshakes = mainHandshakeRecords.filter(record => record.journey === journey);
    const fixtureHandshakes = fixtureHandshakeRecords.filter(record => record.journey === journey);
    const mainHandshake = mainHandshakes[0];
    const fixtureHandshake = fixtureHandshakes[0];
    const rendererObservedApplicationEvents = consoleRecords.filter(record => record.journey === journey
      && record.text.startsWith('[SocketContext] Received queue stats update:'));
    const rendererLifecycle = rendererLifecycleRecords
      .filter(record => record.journey === journey).at(-1);
    const session = {
      records: journeySocketRecords.length,
      subscriptions: socketSubscriptions.length,
      authenticatedConnections: socketConnections.length,
      events: socketEvents.length,
      journeys: unique(journeySocketRecords.map(record => record.journey)),
      handshake: {
        mainAttempts: mainHandshakes.length,
        fixtureAttempts: fixtureHandshakes.length,
        scopeQueryPresent: mainHandshake?.scopeQueryPresent === true && fixtureHandshake?.scopeQueryPresent === true,
        scopeQueryCount: mainHandshake?.scopeQueryCount ?? 0,
        scopeEqualsActivatedBinding: mainHandshake?.scopeEqualsActive === true,
        activeBindingPresent: mainHandshake?.activeBindingPresent === true,
        profileGenerationCurrent: mainHandshake?.profileGenerationCurrent === true,
        originEqualsActivatedBinding: mainHandshake?.originEqualsActive === true,
        path: mainHandshake?.path ?? 'other',
        transport: mainHandshake?.transport ?? 'other',
        resource: mainHandshake?.resource ?? 'other',
        rendererBearerPresent: mainHandshake?.rendererBearerPresent ?? false,
        rendererCookiePresent: mainHandshake?.rendererCookiePresent ?? false,
        authorizationHeaderPresent: fixtureHandshake?.authorizationPresent ?? false,
        authorizationHeaderExactlyMainInjected: mainHandshake?.bearerMainInjected === true
          && fixtureHandshake?.authorizationMatchesActivatedBearer === true,
        rendererObservedApplicationEvent: rendererObservedApplicationEvents.length === 1,
        rendererLifecycle: rendererLifecycle ? {
          phase: rendererLifecycle.phase,
          profileActivationPublished: rendererLifecycle.profileActivationPublished,
          socketProviderMounted: rendererLifecycle.socketProviderMounted,
          providerDisabled: rendererLifecycle.providerDisabled,
          disabledByDemoModeLoading: rendererLifecycle.disabledByDemoModeLoading,
          disabledByDemoMode: rendererLifecycle.disabledByDemoMode,
          disabledByCurrentUserLoading: rendererLifecycle.disabledByCurrentUserLoading,
          disabledByCurrentUserAbsent: rendererLifecycle.disabledByCurrentUserAbsent,
          desktopRuntime: rendererLifecycle.desktopRuntime,
          connectionScope: rendererLifecycle.connectionScope,
          socketConstructionInvocations: rendererLifecycle.socketConstructionInvocations,
          socketConstructions: rendererLifecycle.socketConstructions,
          connectInvocations: rendererLifecycle.connectInvocations,
        } : null,
        rejectionCategory: mainHandshake?.accepted === true && fixtureHandshake?.accepted === true
          ? mainHandshake.rejectionCategory : 'unaccepted-handshake',
      },
    };
    return session;
  };
  const pairingStarted = requestRecords.filter(record => record.method === 'POST' && record.url === '/api/desktop/pairings');
  const pairingPolled = requestRecords.filter(record => record.method === 'POST' && record.url === `/api/desktop/pairings/${PAIRING_ID}/poll`);
  const pairingActivated = requestRecords.filter(record => record.method === 'POST' && record.url === `/api/desktop/pairings/${PAIRING_ID}/activate`);
  const connectConfirmed = requestRecords.filter(record => record.journey === 'connect-confirmation' && record.url === '/api/desktop/discovery');
  const currentUserCategory = currentUserValidationFailureCategory('dashboard-profile-manager');
  const currentUserIssued = rendererCurrentUserRecords.find(record => record.journey === 'dashboard-profile-manager'
    && record.activeScopePresent && record.phase === 'request-issued');
  const currentUserMain = mainCurrentUserRecords.find(record => record.journey === 'dashboard-profile-manager');
  const currentUserFixture = fixtureCurrentUserRecords.find(record => record.journey === 'dashboard-profile-manager'
    && record.source === 'renderer');
  const services = {
    rest: {
      requestCount: restRequests.length,
      authenticatedRequestCount: authenticatedRequests.length,
      journeys: unique(restRequests.map(record => record.journey)),
      currentUserValidation: {
        correlation: 'current-scope-user-validation',
        rendererRequestIssued: Boolean(currentUserIssued),
        rendererScopeGeneration: currentUserIssued?.scopeGeneration ?? 0,
        mainProxyObserved: Boolean(currentUserMain),
        mainActiveScopeGeneration: currentUserMain?.activeScopeGeneration ?? 0,
        activeScopeAccepted: currentUserMain?.accepted === true,
        mainOnlyBearerInjection: currentUserMain?.rendererBearerPresent === false
          && currentUserMain?.rendererCookiePresent === false
          && currentUserMain?.bearerMainInjected === true,
        upstreamRequestArrived: currentUserFixture?.requestArrived === true,
        responseStatus: currentUserFixture?.responseStatus ?? 0,
        responseClassification: currentUserFixture?.classification ?? 'not-observed',
        parsedUserSchemaAccepted: rendererCurrentUserRecords.some(record => record.journey === 'dashboard-profile-manager'
          && record.activeScopePresent && record.phase === 'parsed-user-accepted' && record.schemaAccepted),
        rendererActiveScopeAccepted: rendererCurrentUserRecords.some(record => record.journey === 'dashboard-profile-manager'
          && record.activeScopePresent && record.phase === 'active-scope-accepted'),
        firstFailedPredicate: currentUserCategory,
      },
    },
    socketIo: {
      ...socketSessionSummary('dashboard-profile-manager'),
      cspSessions: CSP_SOCKET_JOURNEYS.map(socketSessionSummary),
      mode: installedRpm ? 'installed-rpm' : 'packaged',
      installedSessions: installedRpm ? INSTALLED_SOCKET_JOURNEYS.map(socketSessionSummary) : [],
      // Count every unowned socket/upgrade record, including rejected attempts.
      unexpectedRecords: [...socketRecords, ...mainHandshakeRecords, ...fixtureHandshakeRecords]
        .filter(record => !['dashboard-profile-manager', ...CSP_SOCKET_JOURNEYS,
          ...(installedRpm ? INSTALLED_SOCKET_JOURNEYS : [])].includes(record.journey)).length,
    },
    pairing: { started: pairingStarted.length, polled: pairingPolled.length, activated: pairingActivated.length, journeys: unique([...pairingStarted, ...pairingPolled, ...pairingActivated].map(record => record.journey)) },
    connect: { confirmedRequests: connectConfirmed.length, journeys: unique(connectConfirmed.map(record => record.journey)) },
  };
  try {
    validateSocketServiceSummary(services.socketIo, installedRpm ? 'installed-rpm' : 'packaged');
  } catch {
    throw new Error(`Acceptance packaged-renderer service journeys were incomplete: ${JSON.stringify(services)}`);
  }
  if (services.rest.requestCount <= 0 || services.rest.authenticatedRequestCount <= 0
    || currentUserCategory !== 'none'
    || services.pairing.started <= 0 || services.pairing.polled <= 0 || services.pairing.activated <= 0
    || services.connect.confirmedRequests <= 0) {
    throw new Error(`Acceptance packaged-renderer service journeys were incomplete: ${JSON.stringify(services)}`);
  }
  return services;
};

try {
  readyOrigin = await createFixture('ready', FIXED_ACCEPTANCE_ORIGINS.ready);
  revokedOrigin = await createFixture('revoked', FIXED_ACCEPTANCE_ORIGINS.revoked);
  incompatibleOrigin = await createFixture('incompatible', FIXED_ACCEPTANCE_ORIGINS.incompatible);
  browserProgress.checkpoint('runner', 'fixtures-ready');
  await runJourney('first-run-chooser', 'default', null, async page => {
    await page.getByRole('heading', { name: 'Let’s set up this computer' }).waitFor();
    const expectedKeyboardOrder = [
      'Application menu',
      'Minimize window',
      'Maximize or restore window',
      'Close window',
      'Set up this computer',
      'Connect to an existing instance',
      'Search for instances on this network',
    ];
    const seen = [];
    for (let index = 0; index < expectedKeyboardOrder.length; index += 1) {
      await page.keyboard.press('Tab');
      seen.push(await page.evaluate(() => document.activeElement?.textContent?.trim() || document.activeElement?.getAttribute('aria-label')));
    }
    keyboardOrder = seen.length === expectedKeyboardOrder.length
      && seen.every((label, index) => label?.includes(expectedKeyboardOrder[index]));
    visibleFocus = await page.evaluate(() => {
      const element = document.activeElement;
      if (!(element instanceof HTMLElement)) return false;
      const style = getComputedStyle(element);
      return style.outlineStyle !== 'none' || style.boxShadow !== 'none';
    });
  });
  await runJourney('manual-endpoint-confirmation', 'default', null, async page => {
    await page.getByRole('button', { name: /Connect to an existing instance/ }).click();
    await page.getByLabel('Display name').fill('Design Review');
    await page.getByLabel('Instance URL').fill(readyOrigin);
  });
  await runJourney('connect-confirmation', 'default', `propr://connect?api=${encodeURIComponent(readyOrigin)}`, async page => {
    await page.getByText('Review this untrusted instance address').waitFor();
    return async () => {
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await page.getByRole('button', { name: 'Sign in in browser' }).waitFor();
      await waitForObserved(() => requestRecords.some(record => record.journey === 'connect-confirmation' && record.url === '/api/desktop/discovery'), 'the confirmed Connect request');
    };
  });
  await runJourney('remote-pairing', 'default', null, async page => {
    await observeLiveMutation(page, 'status', 'remote-pairing', () => fillEndpoint(page, readyOrigin, 'Remote Team'));
    await page.getByRole('button', { name: 'Sign in in browser' }).waitFor();
  });
  for (const [journey, scenario] of [
    ['local-setup-prerequisites', 'default'], ['local-setup-progress', 'default'],
    ['local-setup-error', 'setup-error'], ['local-setup-completion', 'setup-complete'],
  ]) await runJourney(journey, scenario, null, page => prepareProductionSetup(page, journey));
  await runJourney('dashboard-profile-manager', 'default', null, async (page, application) => {
    await pair(page, readyOrigin, 'Operations');
    browserProgress.checkpoint('dashboard-profile-manager', 'paired');
    const opener = page.getByRole('button', { name: /Connected: Operations/ });
    try {
      await opener.waitFor({ timeout: 15_000 });
      browserProgress.checkpoint('dashboard-profile-manager', 'connected');
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
      await settlePendingRendererConsoleCaptures();
      const journey = 'dashboard-profile-manager';
      const diagnostic = {
        schemaVersion: 2,
        currentUserPhases: currentUserPhaseSummary(journey),
        networkPermissions: networkPermissionSummary(journey),
        currentUserCategory: currentUserValidationFailureCategory(journey),
        rendererLifecycleCategory: rendererLifecycleCategory(journey),
        rendererLifecycle: rendererLifecycleDiagnosticSummary(journey),
        surfacePhase: await rendererSurfacePhase(page),
        uiState: await rendererUiStateSummary(page),
        rendererErrors: rendererErrorCountSummary(journey),
      };
      throw new Error(`Acceptance dashboard Connected control timed out: ${JSON.stringify(diagnostic)}`);
    }
    await waitForObserved(() => {
      const journeyRequests = requestRecords.filter(record => record.journey === 'dashboard-profile-manager');
      return journeyRequests.some(record => record.method === 'POST' && record.url === '/api/desktop/pairings')
        && journeyRequests.some(record => record.method === 'POST' && record.url === `/api/desktop/pairings/${PAIRING_ID}/poll`)
        && journeyRequests.some(record => record.method === 'POST' && record.url === `/api/desktop/pairings/${PAIRING_ID}/activate`);
    }, `the complete pairing flow for ${PAIRING_ID}`);
    browserProgress.checkpoint('dashboard-profile-manager', 'pairing-observed');
    await waitForAuthenticatedSocket('dashboard-profile-manager');
    browserProgress.checkpoint('dashboard-profile-manager', 'socket-authenticated');
    await application.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    await opener.focus();
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Manage instances' });
    await dialog.waitFor();
    const focusables = dialog.locator('button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])');
    const focusableCount = await focusables.count();
    if (focusableCount < 2) throw new Error('Acceptance modal has insufficient focus targets');
    await focusables.nth(focusableCount - 1).focus();
    await page.keyboard.press('Tab');
    const wrappedForward = await focusables.first().evaluate(element => element === document.activeElement);
    await focusables.first().focus();
    await page.keyboard.press('Shift+Tab');
    const wrappedBackward = await focusables.nth(focusableCount - 1).evaluate(element => element === document.activeElement);
    modalFocusTrap = wrappedForward && wrappedBackward;
    await page.keyboard.press('Escape');
    modalFocusRestore = await opener.evaluate(element => element === document.activeElement);
    browserProgress.checkpoint('dashboard-profile-manager', 'modal-focus-verified');
    await opener.click();
    await application.context.tracing.stop({ path: join(outputDirectory, 'sanitized-trace.zip') });
    await sanitizeAcceptanceTrace(join(outputDirectory, 'sanitized-trace.zip'), SENTINELS);
    traceWritten = true;
    browserProgress.checkpoint('dashboard-profile-manager', 'trace-written');
  });
  await runJourney('offline', 'default', null, async page => {
    await observeLiveMutation(page, 'error', 'offline', () => fillEndpoint(page, FIXED_ACCEPTANCE_ORIGINS.offline, 'Offline Lab'));
    await page.getByText(/could not discover|could not check|unavailable/i).first().waitFor({ timeout: 15_000 });
  });
  await runJourney('revoked', 'default', null, async page => {
    await pair(page, revokedOrigin, 'Revoked Lab');
    await page.getByText(/revoked or expired/i).waitFor({ timeout: 15_000 });
    const validations = fixtureCurrentUserRecords.filter(record => record.journey === 'revoked');
    const expected = [
      ['account-confirmation', 200, 'success'],
      ['main', 200, 'success'],
      ['renderer', 401, 'revoked'],
      ['main', 401, 'revoked'],
    ];
    if (currentUserEvidenceInvalid || validations.length !== expected.length
      || validations.some((record, index) => record.source !== expected[index][0]
        || record.responseStatus !== expected[index][1] || record.classification !== expected[index][2]
        || !record.authorizationMatchesActivatedBearer || record.cookiePresent)) {
      throw new Error('Acceptance revocation did not follow admission and independent native confirmation');
    }
  });
  await runJourney('incompatible-instance', 'default', null, async page => {
    await fillEndpoint(page, incompatibleOrigin, 'Future Instance');
    await page.getByText(/Update required/i).waitFor({ timeout: 15_000 });
  });

  if (!traceWritten) throw new Error('Playwright trace was not produced');
  await settlePendingRendererConsoleCaptures();
  activeJourney = 'csp-reload-pairing';
  try {
    await exercisePackagedCspReload({
      launch: userData => launchApplication('csp-reload', null, userData),
      pair, origin: readyOrigin,
      observe: phase => {
        activeJourney = `csp-reload-${phase}`;
        browserProgress.checkpoint(activeJourney, 'entered');
      },
      evidence: result => {
        cspReloadEvidence = result;
        surfaces.push({ kind: 'native-csp-reload', ...result });
      },
    });
    browserProgress.checkpoint('csp-reload', 'completed');
    // Installed pairing must finish before error accounting and the final raw-surface scan.
    if (installedRpm) await installedPairingLifecycle();
  } finally {
    // Captures can enqueue more captures while arguments resolve. Drain to
    // quiescence after closing CSP/installed applications, even on assertion failure.
    await settlePendingRendererConsoleCaptures();
    const sanitizedLogRecords = [
      ...consoleRecords.map(record => ({
        journey: record.journey, source: 'renderer-console', level: record.type,
        bytes: Buffer.byteLength(JSON.stringify(record)), sha256: digest(JSON.stringify(record)),
      })),
      ...pageErrorRecords.map(record => ({
        journey: record.journey, source: 'renderer-page-error', level: 'error',
        bytes: Buffer.byteLength(JSON.stringify(record)), sha256: digest(JSON.stringify(record)),
      })),
      ...processRecords,
    ];
    await writeFile(join(outputDirectory, 'sanitized-log.json'), `${JSON.stringify({
      schemaVersion: 2, generatedAt: FIXED_TIME, mode: installedRpm ? 'installed-rpm' : 'packaged', records: sanitizedLogRecords,
    }, null, 2)}\n`, { mode: 0o600 });
    const diagnostics = sanitizedRendererErrorDiagnostics();
    if (diagnostics.unexpectedErrors > 0) {
      await writeFile(join(outputDirectory, 'sanitized-renderer-errors.json'),
        `${JSON.stringify(diagnostics, null, 2)}\n`, { mode: 0o600 });
    }
    // Fixed-label evidence reaches native CI before any scenario/gate throw.
    console.info('Packaged renderer error diagnostics:', JSON.stringify(diagnostics));
  }
  browserProgress.checkpoint('final-evidence', 'log-written');
  if (rendererLifecycleInvalidStates.size > 0) {
    throw new Error(`Acceptance renderer lifecycle evidence was invalid: ${JSON.stringify(rendererLifecycleInvalidSummary())}`);
  }
  browserProgress.checkpoint('final-evidence', 'lifecycle-verified');
  if (boundaryJourneys.size !== ACCEPTANCE_JOURNEYS.length
    || ACCEPTANCE_JOURNEYS.some(journey => !boundaryJourneys.has(journey))) throw new Error('Packaged main/preload/renderer boundary was not observed for every journey');
  browserProgress.checkpoint('final-evidence', 'boundary-verified');
  const rendererErrors = rendererErrorAcceptanceSummary();
  if (rendererErrors.unexpectedErrors !== 0) {
    throw new Error(`Packaged acceptance observed unexpected renderer errors: ${JSON.stringify({
      unexpectedErrors: rendererErrors.unexpectedErrors,
      errorCategoryCounts: rendererErrors.errorCategoryCounts,
    })}`);
  }
  browserProgress.checkpoint('final-evidence', 'renderer-errors-verified');
  const serious = axeFindings.filter(finding => finding.impact === 'serious').length;
  const critical = axeFindings.filter(finding => finding.impact === 'critical').length;
  const accessibility = {
    schemaVersion: 7,
    generatedAt: FIXED_TIME,
    serious,
    critical,
    findings: axeFindings,
    checks: accessibilityChecks,
    keyboardOrder,
    visibleFocus,
    modalFocusTrap,
    modalFocusRestore,
    accessibleNames: accessibilityChecks.every(check => check.accessibleNames),
    liveAnnouncements: { status: liveAnnouncements.status, error: liveAnnouncements.error },
  };
  await writeFile(join(outputDirectory, 'accessibility.json'), `${JSON.stringify(accessibility, null, 2)}\n`, { mode: 0o600 });
  browserProgress.checkpoint('final-evidence', 'accessibility-written');

  const services = observedServiceSummary();
  browserProgress.checkpoint('final-evidence', 'services-validated');
  const sanitizedSummary = {
    schemaVersion: 7,
    generatedAt: FIXED_TIME,
    status: 'passed',
    journeys: ACCEPTANCE_JOURNEYS.length,
    screenshots: screenshotMetadata.length,
    boundary: { packagedExecutable: true, rendererOrigin: 'propr-app://renderer', preloadBridge: true, journeys: ACCEPTANCE_JOURNEYS },
    console: rendererErrors,
    services,
    redaction: 'Full raw surfaces were scanned; published logs retain only source, level, byte count, and digest.',
  };
  await writeFile(join(outputDirectory, 'sanitized-summary.json'), `${JSON.stringify(sanitizedSummary, null, 2)}\n`, { mode: 0o600 });
  browserProgress.checkpoint('final-evidence', 'summary-written');

  const scanRoot = await mkdtemp(join(tmpdir(), ACCEPTANCE_SURFACES_PREFIX));
  try {
    surfaces.push({ kind: 'csp-request-failures', records: cspDeniedRequests });
    surfaces.push({ kind: 'renderer-console', records: consoleRecords });
    surfaces.push({ kind: 'renderer-page-errors', records: pageErrorRecords });
    surfaces.push({ kind: 'service-urls', records: requestRecords });
    surfaces.push({ kind: 'socket-events', records: socketRecords });
    surfaces.push({ kind: 'socket-main-handshakes', records: mainHandshakeRecords });
    surfaces.push({ kind: 'socket-fixture-handshakes', records: fixtureHandshakeRecords });
    surfaces.push({ kind: 'current-user-renderer-validation', records: rendererCurrentUserRecords });
    surfaces.push({ kind: 'current-user-main-proxy', records: mainCurrentUserRecords });
    surfaces.push({ kind: 'current-user-fixture-responses', records: fixtureCurrentUserRecords });
    surfaces.push({ kind: 'screenshot-metadata', records: screenshotMetadata });
    surfaces.push({ kind: 'accessibility-metadata', value: accessibility });
    await writeFile(join(scanRoot, 'complete-renderer-process-network-and-metadata-surfaces.json'), JSON.stringify(surfaces), { mode: 0o600 });
    await scanAcceptancePaths([scanRoot], SENTINELS);
  } finally {
    await safeRemoveAcceptanceLeaf(scanRoot, { kind: 'surfaces' });
  }
  browserProgress.checkpoint('final-evidence', 'surfaces-scanned');
  await writeAcceptanceManifest(outputDirectory, screenshotMetadata);
  browserProgress.checkpoint('final-evidence', 'manifest-written');
  await verifyAcceptanceArtifacts(outputDirectory, { sentinels: SENTINELS });
  browserProgress.checkpoint('final-evidence', 'artifacts-verified');
  console.log(`Packaged desktop acceptance produced ${screenshotMetadata.length} deterministic screenshots with zero serious/critical findings.`);
} catch (error) {
  // Only a fixed category is printed; the original error still propagates unchanged.
  browserProgress.failure(error);
  throw error;
} finally {
  activeJourney = 'fixture-cleanup';
  for (const fixture of fixtures) {
    await new Promise(resolveValue => fixture.io.close(resolveValue));
    if (fixture.server.listening) await new Promise(resolveValue => fixture.server.close(resolveValue));
  }
}
