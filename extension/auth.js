// Ensure global SiteConfig is initialized even when this module is imported from
// a service worker (background) that doesn't explicitly load site-config.js.
import './site-config.js';

import { authSiteName, AUTH_CONFIG } from './auth/auth-config.js';
import { authTelemetryLog, authTelemetryDump, authTelemetryClear } from './auth/auth-telemetry.js';
import { hasAnyEntitlement, resolveEntitlementNames, isTokenFresh } from './auth/auth-token.js';
import { getOrCreateDeviceId, readStoredAuth } from './auth/auth-storage.js';
import {
  requestSignInOtp,
  login,
  checkEntitlement,
  exchangeSessionForToken,
  trialStatus,
  trialConsume,
  registerAuthMessageListener,
  storageKeys,
} from './auth/auth-api.js';

const AUTH_ACCESS_TIMEOUT_MS = 12000;

// Owner decision (2026-10-24, docs/plans/active/2026-10-24-extension-access-trial-and-support-context.md):
// when SERP Auth cannot be reached, keep the last confirmed paid state for this long. Change only
// with owner approval.
export const ACCESS_UNKNOWN_GRACE_MS = 72 * 60 * 60 * 1000;
export const TRIAL_RESERVATION_PROTOCOL = 'reservation';
export const ACCESS_UNKNOWN_MESSAGE = "Can't reach SERP to confirm your access \u2014 retrying. Please try again in a moment.";
const TRIAL_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const TERMINAL_SESSION_CODE_PATTERN = /\b(MISSING_SESSION_TOKEN|SESSION_EXPIRED|SESSION_INVALID|SESSION_MISSING_EMAIL)\b/;
const ACCESS_DIAGNOSTICS_KEY = `${AUTH_CONFIG.storagePrefix}:accessDiagnostics`;
const FINALIZATION_REASONS = new Set([
  'download_succeeded',
  'download_failed',
  'save_failed',
  'cancelled',
  'queued_cancelled',
  'user_cancelled',
  'worker_recovery',
]);

// Persisted trial holds. A reservation otherwise lives only in this worker's memory (heartbeat
// timer, download-id map). When Chrome stops the service worker mid-download that memory is gone,
// the file still finishes, and the hold expires uncharged (tmp/trial-e2e R8). Each hold is also
// written to chrome.storage.local, which survives worker stops and browser restarts, and a new
// worker reconciles it with chrome.downloads: complete -> commit, interrupted -> release, still
// downloading -> heartbeat again.
const TRIAL_HOLDS_KEY = `${AUTH_CONFIG.storagePrefix}:trialHolds`;
const TRIAL_HOLD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A hold not yet tied to a Chrome download (offscreen processing) gets as long as the background's
// own save timeout before a later worker releases it.
const TRIAL_UNBOUND_HOLD_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const TRIAL_HOLDS_MAX = 50;

// Funnel telemetry (serp-auth POST /telemetry/events, docs/README.md "Extension funnel events").
// Device-scoped, no PII: never URLs, titles, media ids, emails or account names.
const FUNNEL_EVENT_NAMES = new Set([
  'installed',
  'signed_in',
  'media_detected',
  'download_attempted',
  'download_finished',
  'download_failed',
]);
const FUNNEL_STATE_KEY = `${AUTH_CONFIG.storagePrefix}:funnelEvents`;
// installed: once per install. media_detected: at most once a day (the funnel needs "ever
// detected", not every page view).
const FUNNEL_EVENT_INTERVALS_MS = { installed: Infinity, media_detected: 24 * 60 * 60 * 1000 };
// The server allows 30 requests per device per ten minutes; stay well under it.
const FUNNEL_BURST_LIMIT = 20;
const FUNNEL_BURST_WINDOW_MS = 10 * 60 * 1000;
const FUNNEL_TIMEOUT_MS = 5000;
const funnelSentAt = [];
// channel (serp-auth #73): where this build is distributed, sent on every funnel event. The build
// stamps the literal below ('zip' in scripts/build/canonical-build.js, 'cws' in the Chrome Web Store
// package); an unpacked checkout reports 'unknown'. See scripts/lib/distribution-channel.mjs.
const DISTRIBUTION_CHANNEL_STAMP = 'serp-distribution-channel:unknown';
const DISTRIBUTION_CHANNELS = new Set(['cws', 'zip', 'unknown']);

// SERP Auth's per-email resend cooldown (serp-auth rate-limit emailCooldown: 1 per 60 s).
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*\.[^\s@.]{2,}$/;

// True for a plausible email address. Checked before asking SERP Auth to send a code.
export function isValidEmailAddress(value) {
  const email = String(value || '').trim();
  return email.length > 0 && email.length <= 254 && EMAIL_PATTERN.test(email);
}

function timeoutError(label, timeoutMs) {
  return new Error(`${label} timed out after ${timeoutMs}ms`);
}

async function withTimeout(label, task, timeoutMs = AUTH_ACCESS_TIMEOUT_MS) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(label, timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function entitlementNames() {
  return resolveEntitlementNames(AUTH_CONFIG.entitlementName, AUTH_CONFIG.entitlementAliases);
}

function sanitizeErrorCode(value) {
  const code = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_]+/g, '_').slice(0, 40);
  return code || null;
}

// Classify a failed /auth/token or /trial/* call. Only "transient" failures can produce the
// unknown access state; "terminal" clears the session and "denied" is a definite answer.
export function classifyAuthFailure(error) {
  const status = Number(error?.status) || 0;
  const message = error instanceof Error ? error.message : String(error?.message || error || '');
  const terminal = message.match(TERMINAL_SESSION_CODE_PATTERN);
  if (terminal) return { kind: 'terminal', code: terminal[1] };
  if (/timed out|AbortError|aborted/i.test(message) || error?.name === 'AbortError') {
    return { kind: 'transient', code: 'TIMEOUT' };
  }
  const statusMatch = message.match(/\((\d{3})\)/);
  const httpStatus = status || (statusMatch ? Number(statusMatch[1]) : 0);
  if (httpStatus) {
    if (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500) {
      return { kind: 'transient', code: `HTTP_${httpStatus}` };
    }
    if (httpStatus >= 400) {
      const named = message.slice(message.indexOf(')') + 1).match(/\b([A-Z][A-Z0-9_]{3,39})\b/);
      return { kind: 'denied', code: sanitizeErrorCode(error?.code || (named && named[1])) || `HTTP_${httpStatus}` };
    }
  }
  return { kind: 'transient', code: 'NETWORK' };
}

// True when the last successful /auth/token exchange (stored entitlements + lastCheck) granted
// this app and happened within the grace window.
export function hasRecentPaidState(stored, names, aliases = [], now = Date.now(), graceMs = ACCESS_UNKNOWN_GRACE_MS) {
  if (!stored) return false;
  const lastCheck = Number(stored.lastCheck) || 0;
  if (!lastCheck || now - lastCheck > graceMs || lastCheck - now > 60 * 1000) return false;
  const entitlements = Array.isArray(stored.entitlements) ? stored.entitlements : [];
  return hasAnyEntitlement(entitlements, names, aliases);
}

function accessUnknownError(code) {
  const error = new Error(ACCESS_UNKNOWN_MESSAGE);
  error.code = 'ACCESS_UNKNOWN';
  error.accessErrorCode = code || 'ACCESS_UNKNOWN';
  return error;
}

function appVersion() {
  try {
    const version = String(chrome.runtime?.getManifest?.()?.version || '');
    return /^[A-Za-z0-9._+-]{1,64}$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

async function recordAccess(result) {
  try {
    await chrome.storage.local.set({
      [ACCESS_DIAGNOSTICS_KEY]: { mode: result.state, code: result.code || null, at: Date.now() },
    });
  } catch {}
  return result;
}

// Signed-in identity from storage only (no network): the popup shows "Signed in as <email>".
async function getSignedInState() {
  const stored = await readStoredAuth(storageKeys).catch(() => ({}));
  return { signedIn: Boolean(stored.sessionToken), email: stored.sessionToken ? stored.email || null : null };
}

// Forget the session but keep the device id, so switching email never resets device trial counts.
async function signOut() {
  stopAllReservationHeartbeats();
  try {
    await chrome.storage.local.remove([
      storageKeys.token,
      storageKeys.entitlements,
      storageKeys.expiresAt,
      storageKeys.sessionToken,
      storageKeys.lastCheck,
      storageKeys.email,
      ACCESS_DIAGNOSTICS_KEY,
    ]);
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
  } catch {}
}

async function readAccessDiagnostics() {
  try {
    const data = await chrome.storage.local.get(ACCESS_DIAGNOSTICS_KEY);
    return data?.[ACCESS_DIAGNOSTICS_KEY] || null;
  } catch {
    return null;
  }
}

async function recordAccessErrorCode(code) {
  const current = (await readAccessDiagnostics()) || {};
  await recordAccess({ state: current.mode || 'none', code });
}

async function clearStoredSession() {
  try {
    await chrome.storage.local.remove([
      storageKeys.token,
      storageKeys.entitlements,
      storageKeys.expiresAt,
      storageKeys.sessionToken,
      storageKeys.lastCheck,
    ]);
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
  } catch {}
}

// Decide paid / none / unknown from /auth/token. Unlike checkEntitlement(), a network error,
// timeout, 408, 429 or 5xx after the JWT expires is "unknown", never "unpaid".
async function resolveAccess({ timeoutMs = AUTH_ACCESS_TIMEOUT_MS } = {}) {
  const names = entitlementNames();
  const aliases = AUTH_CONFIG.entitlementAliases;
  const stored = await readStoredAuth(storageKeys);

  if (!stored.sessionToken) {
    const res = await withTimeout('Entitlement check', () => checkEntitlement(names, storageKeys), timeoutMs)
      .catch(() => ({ ok: false }));
    if (res?.ok) return recordAccess({ state: 'paid', source: 'cached-token', signedIn: false });
    return recordAccess({ state: 'none', code: stored.token ? 'NO_ENTITLEMENT' : 'NOT_SIGNED_IN', signedIn: false });
  }

  const deviceId = stored.deviceId || (await getOrCreateDeviceId(storageKeys));
  let exchanged = null;
  try {
    exchanged = await withTimeout(
      'Entitlement check',
      () => exchangeSessionForToken({ baseUrl: AUTH_CONFIG.baseUrl, sessionToken: stored.sessionToken, deviceId }),
      timeoutMs
    );
  } catch (err) {
    const failure = classifyAuthFailure(err);
    authTelemetryLog('auth.access.check.error', { kind: failure.kind, code: failure.code, ctx: AUTH_CONFIG.storagePrefix });
    if (failure.kind === 'terminal') {
      await clearStoredSession();
      return recordAccess({ state: 'none', code: failure.code, signedIn: false, reauthRequired: true });
    }
    if (failure.kind === 'denied') {
      return recordAccess({ state: 'none', code: failure.code, signedIn: true });
    }
    const cachedEntitlements = stored.entitlements && stored.entitlements.length ? stored.entitlements : stored.token;
    if (stored.token && isTokenFresh(stored.expiresAt) && hasAnyEntitlement(cachedEntitlements, names, aliases)) {
      return recordAccess({ state: 'paid', source: 'cached-token', code: failure.code, signedIn: true });
    }
    const graceActive = hasRecentPaidState(stored, names, aliases);
    return recordAccess({ state: 'unknown', code: failure.code, graceActive, signedIn: true });
  }

  const entitled = hasAnyEntitlement(exchanged.entitlements || exchanged.token, names, aliases);
  await chrome.storage.local.set({
    [storageKeys.token]: exchanged.token,
    [storageKeys.entitlements]: exchanged.entitlements,
    [storageKeys.expiresAt]: exchanged.expiresAt,
    [storageKeys.sessionToken]: stored.sessionToken,
    [storageKeys.deviceId]: deviceId,
    [storageKeys.lastCheck]: Date.now(),
    ...(entitled ? { [storageKeys.activatedFlag]: true } : {}),
  });
  return recordAccess({ state: entitled ? 'paid' : 'none', code: entitled ? null : 'NO_ENTITLEMENT', signedIn: true });
}

async function resolveAccessSafely(options) {
  try {
    return await resolveAccess(options);
  } catch (err) {
    const failure = classifyAuthFailure(err);
    const stored = await readStoredAuth(storageKeys).catch(() => ({}));
    const graceActive = hasRecentPaidState(stored, entitlementNames(), AUTH_CONFIG.entitlementAliases);
    return recordAccess({ state: 'unknown', code: failure.code, graceActive, signedIn: Boolean(stored.sessionToken) });
  }
}

async function getTrialStatus() {
  const stored = await readStoredAuth(storageKeys);
  const sessionToken = stored.sessionToken;
  if (!sessionToken) return { ok: false, remaining: 0 };
  const deviceId = stored.deviceId || (await getOrCreateDeviceId(storageKeys));
  return trialStatus({
    baseUrl: AUTH_CONFIG.baseUrl,
    sessionToken,
    deviceId,
    entitlement: AUTH_CONFIG.entitlementName,
  });
}

async function postTrial(path, body, timeoutMs = AUTH_ACCESS_TIMEOUT_MS) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(new URL(path, AUTH_CONFIG.baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data: data && typeof data === 'object' ? data : {} };
  } catch (err) {
    if (err?.name === 'AbortError') throw timeoutError(path, timeoutMs);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function trialHttpError(label, res) {
  const code = sanitizeErrorCode(res?.data?.error) || `HTTP_${res?.status || 0}`;
  const error = new Error(`${label} failed (${res?.status || 0}): ${code}`);
  error.status = res?.status || 0;
  error.code = code;
  return error;
}

function randomId() {
  return (
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' && crypto.randomUUID()) ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  );
}

function createIntentId() {
  return `dl-${randomId()}`.slice(0, 128);
}

// Identifies this service-worker instance. Holds written by another instance are orphans.
const WORKER_INSTANCE_ID = `w-${randomId()}`;

function sanitizeIntentId(value) {
  const id = String(value || '').trim();
  return id && id.length <= 128 && /^[a-zA-Z0-9._:-]+$/.test(id) ? id : null;
}

async function trialRequestBase() {
  const stored = await readStoredAuth(storageKeys);
  if (!stored.sessionToken) return null;
  const deviceId = stored.deviceId || (await getOrCreateDeviceId(storageKeys));
  return { sessionToken: stored.sessionToken, deviceId, entitlement: AUTH_CONFIG.entitlementName };
}

async function trialAllowedResult(data, extra = {}) {
  if (data?.mode === 'paid' || data?.paid === true) {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
    return { ok: true, mode: 'paid', remaining: null };
  }
  const allowed = Boolean(data?.allowed);
  const remaining = Number(data?.remaining) || 0;
  // If this was the last free download, remaining will be 0 *after* consume.
  // We still allow this request, but future actions should be gated.
  await chrome.storage.local.set({ [storageKeys.activatedFlag]: allowed });
  if (!allowed) {
    await recordAccessErrorCode(sanitizeErrorCode(data?.reason) || 'TRIAL_EXHAUSTED');
    const error = new Error('Free trial used up. Please purchase access to continue.');
    error.code = 'TRIAL_EXHAUSTED';
    throw error;
  }
  await recordAccess({ state: 'trial', code: null });
  return { ok: true, mode: 'trial', remaining, ...extra };
}

const activeReservationHeartbeats = new Map();
const finalizedReservations = new Map();
const finalizingReservations = new Map();

function sanitizeHold(value) {
  if (!value || typeof value !== 'object') return null;
  const reservationId = value.reservationId ? String(value.reservationId) : '';
  if (!reservationId) return null;
  const pending = value.pending && (value.pending.action === 'commit' || value.pending.action === 'release')
    ? { action: value.pending.action, reason: String(value.pending.reason || '') }
    : null;
  return {
    reservationId,
    entitlement: value.entitlement ? String(value.entitlement) : null,
    downloadIntentId: value.downloadIntentId ? String(value.downloadIntentId) : null,
    workerId: value.workerId ? String(value.workerId) : null,
    createdAt: Number(value.createdAt) || 0,
    downloadId: value.downloadId === undefined || value.downloadId === null ? null : String(value.downloadId),
    chromeDownloadId: Number.isInteger(value.chromeDownloadId) ? value.chromeDownloadId : null,
    pending,
    source: value.source ? funnelSource(value.source) : null,
  };
}

async function readTrialHolds() {
  try {
    const data = await chrome.storage.local.get(TRIAL_HOLDS_KEY);
    const list = data?.[TRIAL_HOLDS_KEY];
    return Array.isArray(list) ? list.map(sanitizeHold).filter(Boolean) : [];
  } catch {
    return [];
  }
}

let trialHoldsQueue = Promise.resolve();

// Serialised read-modify-write of the hold list. mutate returns the new list, or null for no change.
function updateTrialHolds(mutate) {
  const run = trialHoldsQueue.then(async () => {
    const holds = await readTrialHolds();
    const next = mutate(holds);
    if (!Array.isArray(next)) return holds;
    const trimmed = next.slice(-TRIAL_HOLDS_MAX);
    if (trimmed.length) await chrome.storage.local.set({ [TRIAL_HOLDS_KEY]: trimmed });
    else await chrome.storage.local.remove(TRIAL_HOLDS_KEY);
    return trimmed;
  });
  trialHoldsQueue = run.catch(() => {});
  return run.catch(() => []);
}

function persistTrialHold(access) {
  const hold = sanitizeHold({ ...access, workerId: WORKER_INSTANCE_ID, createdAt: Date.now() });
  if (!hold) return Promise.resolve([]);
  return updateTrialHolds((holds) => [...holds.filter((item) => item.reservationId !== hold.reservationId), hold]);
}

function removeTrialHold(reservationId) {
  return updateTrialHolds((holds) =>
    holds.some((hold) => hold.reservationId === reservationId) ? holds.filter((hold) => hold.reservationId !== reservationId) : null
  );
}

function markTrialHoldPending(reservationId, action, reason) {
  return updateTrialHolds((holds) =>
    holds.some((hold) => hold.reservationId === reservationId)
      ? holds.map((hold) => (hold.reservationId === reservationId ? { ...hold, pending: { action, reason } } : hold))
      : null
  );
}

// Record which download carries a reservation, so a later worker can settle it. A numeric id is a
// Chrome download id; offscreen jobs use string ids until Chrome reports chromeDownloadId.
async function bindDownloadHold(access, ids = {}) {
  const reservationId = access?.reservationId ? String(access.reservationId) : '';
  if (!reservationId) return false;
  let found = false;
  await updateTrialHolds((holds) => {
    if (!holds.some((hold) => hold.reservationId === reservationId)) return null;
    found = true;
    return holds.map((hold) => {
      if (hold.reservationId !== reservationId) return hold;
      const next = { ...hold };
      if (ids.downloadId !== undefined && ids.downloadId !== null) next.downloadId = String(ids.downloadId);
      const chromeId = Number.isInteger(ids.chromeDownloadId)
        ? ids.chromeDownloadId
        : Number.isInteger(ids.downloadId)
          ? ids.downloadId
          : null;
      if (chromeId !== null) next.chromeDownloadId = chromeId;
      return next;
    });
  });
  return found;
}

// The Chrome download item, null when Chrome no longer has it, undefined when it cannot be checked.
function findChromeDownload(id) {
  return new Promise((resolve) => {
    const done = (items) => resolve(Array.isArray(items) ? items.find((item) => item?.id === id) || null : undefined);
    try {
      if (typeof chrome.downloads?.search !== 'function') return resolve(undefined);
      const maybe = chrome.downloads.search({ id }, done);
      if (maybe && typeof maybe.then === 'function') maybe.then(done, () => resolve(undefined));
    } catch {
      resolve(undefined);
    }
  });
}

function chromeItemOutcome(item) {
  if (item?.state === 'complete') return { action: 'commit', reason: 'download_succeeded' };
  if (item?.state === 'interrupted') {
    return { action: 'release', reason: item.error === 'USER_CANCELED' ? 'user_cancelled' : 'save_failed' };
  }
  return null;
}

// Settle a hold from Chrome's final state and report the outcome the stopped worker never saw.
// Startup reconciliation and the download event that woke the worker can both see the same outcome.
const recoveredOutcomeReported = new Set();

async function settleHoldFromChrome(hold, item) {
  const outcome = chromeItemOutcome(item);
  if (!outcome) return null;
  const firstReport = !recoveredOutcomeReported.has(hold.reservationId);
  recoveredOutcomeReported.add(hold.reservationId);
  await finalizeDownloadAccess(hold, outcome.action, outcome.reason);
  if (!firstReport) return outcome;
  const source = hold.source ? { source: hold.source } : {};
  void trackFunnelEvent(
    outcome.action === 'commit' ? 'download_finished' : 'download_failed',
    outcome.action === 'commit' ? source : { errorCode: item?.error || outcome.reason, ...source }
  );
  return outcome;
}

function isOrphanedHold(hold) {
  return Boolean(hold) && hold.workerId !== WORKER_INSTANCE_ID;
}

// Settle the holds a previous worker left behind. Holds owned by this worker are skipped: its own
// download listeners settle them.
async function reconcileTrialHolds({ now = Date.now() } = {}) {
  const summary = { committed: 0, released: 0, resumed: 0, retried: 0, dropped: 0 };
  const holds = await readTrialHolds();
  for (const hold of holds) {
    if (!isOrphanedHold(hold)) continue;
    const age = now - hold.createdAt;
    if (!hold.createdAt || age > TRIAL_HOLD_MAX_AGE_MS) {
      // Its lease ended long ago; the server already expired it uncharged.
      await removeTrialHold(hold.reservationId);
      summary.dropped += 1;
      continue;
    }
    if (hold.pending) {
      await finalizeDownloadAccess(hold, hold.pending.action, hold.pending.reason);
      summary.retried += 1;
      continue;
    }
    const item = hold.chromeDownloadId !== null ? await findChromeDownload(hold.chromeDownloadId) : undefined;
    const outcome = await settleHoldFromChrome(hold, item);
    if (outcome) {
      summary[outcome.action === 'commit' ? 'committed' : 'released'] += 1;
      continue;
    }
    if (item === null || (hold.chromeDownloadId === null && age > TRIAL_UNBOUND_HOLD_MAX_AGE_MS)) {
      // Chrome has no such download (history cleared) or none ever started: nothing proves a
      // saved file, so the customer is not charged.
      await finalizeDownloadAccess(hold, 'release', 'worker_recovery');
      summary.released += 1;
      continue;
    }
    // Still downloading (or offscreen processing): keep the lease alive until Chrome reports.
    startReservationHeartbeat(hold);
    summary.resumed += 1;
  }
  return summary;
}

function handleOrphanedDownloadChange(delta) {
  const state = delta?.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  void (async () => {
    const holds = await readTrialHolds();
    const hold = holds.find((item) => isOrphanedHold(item) && item.chromeDownloadId === delta.id);
    if (!hold) return;
    await settleHoldFromChrome(hold, { state, error: delta.error?.current });
  })().catch(() => {});
}

// Called by a restarted worker's background when an offscreen job reports for a download id this
// worker never saw. Returns true when a persisted hold was found and settled.
async function settleOrphanedDownload(downloadId, ok, reason) {
  if (downloadId === undefined || downloadId === null) return false;
  const key = String(downloadId);
  const holds = await readTrialHolds();
  const hold = holds.find(
    (item) => isOrphanedHold(item) && (item.downloadId === key || (Number.isInteger(downloadId) && item.chromeDownloadId === downloadId))
  );
  if (!hold) return false;
  await finalizeDownloadAccess(hold, ok ? 'commit' : 'release', reason);
  return true;
}

let backgroundRuntimeRegistered = false;

// Call synchronously at the top level of the background service worker, so Chrome wakes a stopped
// worker for download events. Registers orphaned-hold recovery and the install event, then
// reconciles holds left by a previous worker.
function registerBackgroundRuntime() {
  if (backgroundRuntimeRegistered) return false;
  backgroundRuntimeRegistered = true;
  try {
    chrome.downloads?.onChanged?.addListener?.(handleOrphanedDownloadChange);
  } catch {}
  try {
    chrome.runtime?.onInstalled?.addListener?.((details) => {
      if (details?.reason === 'install') void trackFunnelEvent('installed');
    });
  } catch {}
  void reconcileTrialHolds().catch(() => {});
  return true;
}

function startReservationHeartbeat(access) {
  if (!access?.reservationId || activeReservationHeartbeats.has(access.reservationId)) return;
  const timer = setInterval(() => {
    void (async () => {
      const base = await trialRequestBase();
      if (!base) return;
      const res = await postTrial('/trial/heartbeat', { ...base, entitlement: access.entitlement || base.entitlement, reservationId: access.reservationId });
      if (res.status === 404 || res.status === 409) {
        // The server no longer holds it (expired or already settled).
        stopReservationHeartbeat(access.reservationId);
        await removeTrialHold(String(access.reservationId));
      }
    })().catch(() => {});
  }, TRIAL_HEARTBEAT_INTERVAL_MS);
  if (timer && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  activeReservationHeartbeats.set(access.reservationId, timer);
}

function stopAllReservationHeartbeats() {
  for (const reservationId of [...activeReservationHeartbeats.keys()]) stopReservationHeartbeat(reservationId);
}

function stopReservationHeartbeat(reservationId) {
  const timer = activeReservationHeartbeats.get(reservationId);
  if (timer) clearInterval(timer);
  activeReservationHeartbeats.delete(reservationId);
}

// Spend (legacy) or reserve (reservation protocol) one free download.
// context.reservation === true advertises that the caller will commit/release; only then is the
// trialProtocol flag sent. Old servers ignore the flag, and a server without an enabled policy
// answers the flagged consume exactly like the legacy consume.
async function startTrialDownload(context = {}) {
  const base = await trialRequestBase();
  if (!base) throw new Error('Please sign in to start your free trial.');

  if (context?.reservation !== true) {
    const consumed = await trialConsume({ baseUrl: AUTH_CONFIG.baseUrl, ...base });
    return trialAllowedResult(consumed);
  }

  let res = await postTrial('/trial/consume', { ...base, trialProtocol: TRIAL_RESERVATION_PROTOCOL });
  if (!(res.status === 409 && res.data?.error === 'USE_RESERVATION_PROTOCOL')) {
    if (!res.ok) throw trialHttpError('Trial consume', res);
    return trialAllowedResult(res.data);
  }

  const downloadIntentId = sanitizeIntentId(context.downloadIntentId || context.intentId) || createIntentId();
  const reserveBody = {
    ...base,
    trialProtocol: TRIAL_RESERVATION_PROTOCOL,
    downloadIntentId,
    operationType: String(context.operationType || 'download').replace(/[^a-z0-9._-]+/gi, '-').slice(0, 40) || 'download',
  };
  if (context.assetKey) reserveBody.assetKey = String(context.assetKey).slice(0, 512);
  const version = appVersion();
  if (version) reserveBody.metadata = { appVersion: version };
  res = await postTrial('/trial/reserve', reserveBody);
  if (res.status === 409 && res.data?.error === 'WEEKLY_POLICY_DISABLED') {
    // The policy was switched off between the two calls: fall back to the legacy counter.
    const legacy = await postTrial('/trial/consume', base);
    if (!legacy.ok) throw trialHttpError('Trial consume', legacy);
    return trialAllowedResult(legacy.data);
  }
  if (!res.ok) throw trialHttpError('Trial reserve', res);
  if (!res.data?.reservationId || res.data?.mode === 'paid') return trialAllowedResult(res.data);
  const result = await trialAllowedResult(res.data, {
    reservationId: String(res.data.reservationId),
    downloadIntentId: res.data.downloadIntentId || downloadIntentId,
    leaseExpiresAt: res.data.leaseExpiresAt || null,
    entitlement: base.entitlement,
  });
  // The funnel source travels with the hold, so a restarted worker reports it with the outcome.
  result.source = funnelSource(context.downloadSource);
  // Persist before the download starts, so a worker stop at any later point can be recovered.
  await persistTrialHold(result);
  startReservationHeartbeat(result);
  return result;
}

// Commit a reservation on a confirmed save, release it on error or cancel. No-op for paid and
// legacy-consumed downloads. Never throws: an unsettled reservation expires server-side.
async function finalizeDownloadAccess(access, action, reason) {
  const reservationId = access?.reservationId ? String(access.reservationId) : '';
  if (!reservationId) return { ok: true, skipped: true };
  if (finalizedReservations.has(reservationId)) {
    return { ok: true, idempotent: true, state: finalizedReservations.get(reservationId) };
  }
  // The live listener and the orphaned-hold recovery can report the same download: one request.
  const inFlight = finalizingReservations.get(reservationId);
  if (inFlight) return inFlight;
  const run = finalizeReservation(access, reservationId, action, reason).finally(() => {
    finalizingReservations.delete(reservationId);
  });
  finalizingReservations.set(reservationId, run);
  return run;
}

async function finalizeReservation(access, reservationId, action, reason) {
  const desired = action === 'commit' ? 'commit' : 'release';
  stopReservationHeartbeat(reservationId);
  const finalReason = FINALIZATION_REASONS.has(reason) ? reason : desired === 'commit' ? 'download_succeeded' : 'download_failed';
  const base = await trialRequestBase().catch(() => null);
  if (!base) {
    await markTrialHoldPending(reservationId, desired, finalReason);
    return { ok: false, error: 'NOT_SIGNED_IN' };
  }
  const body = { ...base, entitlement: access.entitlement || base.entitlement, reservationId, reason: finalReason };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await postTrial(`/trial/${desired}`, body);
      if (res.ok) {
        const state = desired === 'commit' ? 'committed' : 'released';
        finalizedReservations.set(reservationId, state);
        await removeTrialHold(reservationId);
        authTelemetryLog('auth.trial.reservation.finalized', { action: desired, reason: finalReason, ctx: AUTH_CONFIG.storagePrefix });
        return { ok: true, state };
      }
      if (res.status !== 408 && res.status !== 429 && res.status < 500) {
        // A definite answer (already settled, expired, policy off): nothing left to retry.
        finalizedReservations.set(reservationId, res.data?.state || 'conflict');
        await removeTrialHold(reservationId);
        return { ok: false, status: res.status, error: res.data?.error || null };
      }
    } catch {}
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  // Keep the hold with the intended outcome; the next worker start retries it inside the lease.
  await markTrialHoldPending(reservationId, desired, finalReason);
  authTelemetryLog('auth.trial.reservation.finalize_failed', { action: desired, ctx: AUTH_CONFIG.storagePrefix });
  return { ok: false, error: 'FINALIZE_FAILED' };
}

// The server's allowance object ({ mode, total, used, reserved, remaining, resetsAt }) with
// resetsAt in milliseconds (the server sends epoch seconds).
function sanitizeAllowance(value) {
  if (!value || typeof value !== 'object') return null;
  const count = (input) => {
    const number = Number(input);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
  };
  const resets = Number(value.resetsAt);
  const resetsAt = value.resetsAt !== null && Number.isFinite(resets) && resets > 0 ? (resets < 1e12 ? resets * 1000 : resets) : null;
  return {
    mode: typeof value.mode === 'string' ? value.mode.replace(/[^a-z_]+/gi, '').slice(0, 40) : null,
    total: count(value.total),
    used: count(value.used),
    reserved: count(value.reserved),
    remaining: count(value.remaining),
    resetsAt,
  };
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function resetDayLabel(resetsAt, now) {
  const reset = new Date(resetsAt);
  const today = new Date(now);
  if (reset.toDateString() === today.toDateString()) return 'today';
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (reset.toDateString() === tomorrow.toDateString()) return 'tomorrow';
  return WEEKDAYS[reset.getDay()];
}

// Popup text for a trial status: "2 free downloads left this week \u00b7 resets Tue" under a
// weekly allowance, else the lifetime wording "2 downloads left". Null when not on a trial.
export function describeTrialAllowance(status, now = Date.now()) {
  if (!status || (status.mode !== 'trial' && status.mode !== 'trial_exhausted')) return null;
  const remaining = status.mode === 'trial' ? Math.max(0, Number(status.remaining) || 0) : 0;
  const allowance = status.allowance && typeof status.allowance === 'object' ? status.allowance : null;
  const resetsAt = Number(allowance?.resetsAt) || 0;
  const plural = remaining === 1 ? '' : 's';
  if (allowance?.mode === 'reservation_weekly' && resetsAt > now) {
    const resetDay = resetDayLabel(resetsAt, now);
    const text = remaining > 0
      ? `${remaining} free download${plural} left this week \u00b7 resets ${resetDay}`
      : `No free downloads left this week \u00b7 resets ${resetDay}`;
    return { text, remaining, weekly: true, resetDay, resetsAt };
  }
  return { text: remaining > 0 ? `${remaining} download${plural} left` : 'No free downloads left', remaining, weekly: false, resetDay: null, resetsAt: null };
}

function funnelProduct() {
  const product = String(AUTH_CONFIG.entitlementName || '').trim().toLowerCase();
  return product && product.length <= 120 && /^[a-z0-9][a-z0-9._-]*$/.test(product) ? product : null;
}

function distributionChannel() {
  const value = String(DISTRIBUTION_CHANNEL_STAMP).split(':').pop();
  return DISTRIBUTION_CHANNELS.has(value) ? value : 'unknown';
}

// source (serp-auth #73): the provider that handled the download, as a slug ('vimeo', 'loom',
// 'wistia', ...). The site's own player, or no provider, is 'native'; a URL or hostname is never
// sent ('other').
function funnelSource(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'native';
  if (/[./]/.test(raw)) return 'other';
  const slug = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return /^[a-z0-9_-]{1,24}$/.test(slug) ? slug : 'other';
}

function funnelErrorCode(value) {
  const code = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64);
  return code || null;
}

// Fire-and-forget funnel event. Never throws and never blocks a download; resolves true when the
// server accepted it. Sends only the random device id, product slug, version, event name, a
// random event id, a timestamp, the build's channel, the download's source (when the caller knows
// it) and (for download_failed) a short error code.
async function trackFunnelEvent(event, details = {}) {
  let timer = null;
  try {
    if (!FUNNEL_EVENT_NAMES.has(event)) return false;
    const product = funnelProduct();
    if (!product || !AUTH_CONFIG.baseUrl || typeof fetch !== 'function') return false;
    const now = Date.now();
    while (funnelSentAt.length && now - funnelSentAt[0] > FUNNEL_BURST_WINDOW_MS) funnelSentAt.shift();
    if (funnelSentAt.length >= FUNNEL_BURST_LIMIT) return false;
    const interval = FUNNEL_EVENT_INTERVALS_MS[event];
    if (interval) {
      const data = await chrome.storage.local.get(FUNNEL_STATE_KEY);
      const state = data?.[FUNNEL_STATE_KEY] && typeof data[FUNNEL_STATE_KEY] === 'object' ? data[FUNNEL_STATE_KEY] : {};
      const last = Number(state[event]) || 0;
      if (last && (interval === Infinity || now - last < interval)) return false;
      await chrome.storage.local.set({ [FUNNEL_STATE_KEY]: { ...state, [event]: now } });
    }
    funnelSentAt.push(now);
    const deviceId = await getOrCreateDeviceId(storageKeys);
    const body = { deviceId, event, product, eventId: `ev-${randomId()}`.slice(0, 64), ts: Math.floor(now / 1000) };
    const version = appVersion();
    if (version) body.appVersion = version;
    body.channel = distributionChannel();
    // A factory app downloads from its own site: a download event without a known provider is 'native'.
    if (details && details.source !== undefined && details.source !== null) body.source = funnelSource(details.source);
    else if (/^download_/.test(event)) body.source = 'native';
    if (event === 'download_failed') {
      const errorCode = funnelErrorCode(details.errorCode);
      if (errorCode) body.errorCode = errorCode;
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (controller) timer = setTimeout(() => controller.abort(), FUNNEL_TIMEOUT_MS);
    const res = await fetch(new URL('/telemetry/events', AUTH_CONFIG.baseUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    return Boolean(res?.ok);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Turn "OTP request failed (429): {json}" into the server's readable message, keeping the wait.
function otpRequestError(err) {
  const raw = err instanceof Error ? err.message : String(err || '');
  const status = Number(raw.match(/\((\d{3})\)/)?.[1]) || 0;
  let data = null;
  try {
    const jsonStart = raw.indexOf('{');
    if (jsonStart >= 0) data = JSON.parse(raw.slice(jsonStart));
  } catch {}
  const retryAfterSeconds = Number(data?.retryAfterSeconds) > 0 ? Math.ceil(Number(data.retryAfterSeconds)) : null;
  const message = typeof data?.message === 'string' && data.message.trim()
    ? data.message.trim()
    : status === 429
      ? 'Too many code requests. Please wait a moment and try again.'
      : raw || 'Failed to send code.';
  const error = new Error(message);
  error.status = status;
  error.code = sanitizeErrorCode(data?.error) || (status ? `HTTP_${status}` : 'NETWORK');
  if (retryAfterSeconds) error.retryAfterSeconds = retryAfterSeconds;
  return error;
}

function statusFromAccess(access, stored, extra = {}) {
  return {
    isActivated: false,
    mode: 'none',
    remaining: null,
    licenseKey: null,
    email: stored?.email || null,
    signedIn: Boolean(stored?.sessionToken),
    errorCode: access?.code || null,
    ...extra,
  };
}

async function checkActivationStatus() {
  const access = await resolveAccessSafely();
  const stored = await readStoredAuth(storageKeys).catch(() => ({}));
  if (access.state === 'paid') {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
    return statusFromAccess(access, stored, { isActivated: true, mode: 'paid' });
  }
  if (access.state === 'unknown') {
    // Do not fall back to the trial UI or the OTP screen: we simply cannot confirm right now.
    return statusFromAccess(access, stored, {
      isActivated: true,
      mode: 'unknown',
      accessUnknown: true,
      graceActive: Boolean(access.graceActive),
    });
  }
  if (!stored.sessionToken) {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
    return statusFromAccess(access, stored);
  }

  try {
    const trial = await withTimeout('Trial status', () => getTrialStatus());
    if (trial?.mode === 'paid' || trial?.paid === true) {
      await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
      return statusFromAccess(access, stored, { isActivated: true, mode: 'paid', errorCode: null });
    }
    const remaining = Number(trial?.remaining) || 0;
    const ok = Boolean(trial?.ok) && remaining > 0;
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: ok });
    const mode = ok ? 'trial' : trial?.ok ? 'trial_exhausted' : 'none';
    await recordAccess({ state: ok ? 'trial' : 'none', code: mode === 'trial_exhausted' ? 'TRIAL_EXHAUSTED' : access.code || null });
    return statusFromAccess(access, stored, {
      isActivated: ok,
      mode,
      remaining,
      allowance: sanitizeAllowance(trial?.allowance),
      errorCode: mode === 'trial_exhausted' ? 'TRIAL_EXHAUSTED' : access.code || null,
    });
  } catch (err) {
    const failure = classifyAuthFailure(err);
    if (failure.kind === 'transient') {
      await recordAccess({ state: 'unknown', code: failure.code });
      return statusFromAccess(access, stored, {
        isActivated: true,
        mode: 'unknown',
        accessUnknown: true,
        graceActive: false,
        errorCode: failure.code,
      });
    }
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
    return statusFromAccess(access, stored, { errorCode: failure.code });
  }
}

async function ensureDownloadAccess(context = {}) {
  // Prefer entitlement check first (paid users should never consume trial).
  const access = await resolveAccessSafely({ timeoutMs: AUTH_ACCESS_TIMEOUT_MS });
  if (access.state === 'paid') {
    await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
    return { ok: true, mode: 'paid', remaining: null };
  }
  if (access.state === 'unknown') {
    authTelemetryLog('auth.download.access.unknown', { code: access.code, graceActive: Boolean(access.graceActive), ctx: AUTH_CONFIG.storagePrefix });
    // Never spend or reserve a trial while access is unknown.
    if (access.graceActive) return { ok: true, mode: 'paid-grace', remaining: null, accessUnknown: true };
    throw accessUnknownError(access.code);
  }

  try {
    return await withTimeout('Trial access', () => startTrialDownload(context));
  } catch (err) {
    if (err?.code === 'TRIAL_EXHAUSTED' || /sign in/i.test(String(err?.message || ''))) throw err;
    const failure = classifyAuthFailure(err);
    authTelemetryLog('auth.download.trial.error', { kind: failure.kind, code: failure.code, ctx: AUTH_CONFIG.storagePrefix });
    if (failure.kind === 'transient') {
      await recordAccess({ state: 'unknown', code: failure.code });
      throw accessUnknownError(failure.code);
    }
    await recordAccessErrorCode(failure.code);
    throw err;
  }
}

function productSlug() {
  const config = globalThis.SiteConfig || {};
  if (config.PRODUCT_SLUG) return String(config.PRODUCT_SLUG);
  try {
    const segment = new URL(String(config.PRODUCT_URL || '')).pathname.split('/').filter(Boolean).pop();
    if (segment) return segment;
  } catch {}
  return null;
}

// Context for the support deep link. Never includes the email, tokens or device id.
async function getSupportContext() {
  const diagnostics = await readAccessDiagnostics();
  const mode = ['paid', 'trial', 'unknown', 'none'].includes(diagnostics?.mode) ? diagnostics.mode : null;
  return {
    product: productSlug(),
    entitlement: AUTH_CONFIG.entitlementName || null,
    version: appVersion(),
    access: mode,
    errorCode: diagnostics?.code || null,
  };
}

const Auth = {
  requestCode: async (email) => {
    if (!email) throw new Error('Email is required');
    if (!isValidEmailAddress(email)) {
      const error = new Error('Please enter a valid email address.');
      error.code = 'INVALID_EMAIL';
      throw error;
    }
    authTelemetryLog('auth.otp.request', { email, ctx: AUTH_CONFIG.storagePrefix });
    try {
      await requestSignInOtp({ baseUrl: AUTH_CONFIG.baseUrl, email: String(email).trim() });
      authTelemetryLog('auth.otp.sent', { email, ctx: AUTH_CONFIG.storagePrefix });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      authTelemetryLog('auth.otp.error', { email, error: message, ctx: AUTH_CONFIG.storagePrefix });
      throw otpRequestError(err);
    }
  },
  activate: async ({ email, code }) => {
    if (!email || !code) throw new Error('Email and code are required');
    const result = await login(email, code, storageKeys);
    void trackFunnelEvent('signed_in');
    return result;
  },
  activateLicense: async (licenseKey, email) => {
    if (!email) return { success: false, error: 'Email is required' };
    if (!licenseKey) {
      await requestSignInOtp({ baseUrl: AUTH_CONFIG.baseUrl, email });
      return { success: false, error: 'Code sent. Please enter the verification code.' };
    }
    try {
      const res = await login(email, licenseKey, storageKeys);
      void trackFunnelEvent('signed_in');
      const entitled = hasAnyEntitlement(
        res.entitlements || res.token,
        AUTH_CONFIG.entitlementName,
        AUTH_CONFIG.entitlementAliases
      );
      if (!entitled) {
        await chrome.storage.local.set({ [storageKeys.activatedFlag]: false });
        return { success: false, error: `This email does not have access to ${authSiteName}.` };
      }
      await chrome.storage.local.set({ [storageKeys.activatedFlag]: true });
      return { success: true };
    } catch (err) {
      return { success: false, error: err?.message || 'Activation failed' };
    }
  },
  hasEntitlement: async (scope) => {
    const res = await checkEntitlement(
      scope || resolveEntitlementNames(AUTH_CONFIG.entitlementName, AUTH_CONFIG.entitlementAliases),
      storageKeys
    );
    return Boolean(res.ok);
  },
  checkActivation: () => checkActivationStatus(),
  checkActivationStatus: () => checkActivationStatus(),
  ensureDownloadAccess: async (context = {}) => {
    const access = await ensureDownloadAccess(context);
    // The access a download runs under carries its funnel source (see funnelSource).
    if (access && typeof access === 'object' && !access.source) access.source = funnelSource(context?.downloadSource);
    return access;
  },
  finalizeDownloadAccess: (access, action, reason) => finalizeDownloadAccess(access, action, reason),
  bindDownloadHold: (access, ids) => bindDownloadHold(access, ids),
  settleOrphanedDownload: (downloadId, ok, reason) => settleOrphanedDownload(downloadId, ok, reason),
  reconcileTrialHolds: (options) => reconcileTrialHolds(options),
  registerBackgroundRuntime: () => registerBackgroundRuntime(),
  trackEvent: (event, details) => trackFunnelEvent(event, details),
  describeTrialAllowance: (status, now) => describeTrialAllowance(status, now),
  isValidEmail: (value) => isValidEmailAddress(value),
  resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
  getSupportContext: () => getSupportContext(),
  getSignedInState: () => getSignedInState(),
  signOut: () => signOut(),
  deactivate: async () => {
    try {
      await chrome.storage.local.remove([...Object.values(storageKeys), ACCESS_DIAGNOSTICS_KEY]);
    } catch {}
  },
  registerAuthMessageListener: () => registerAuthMessageListener(storageKeys),
  telemetryDump: () => authTelemetryDump(),
  telemetryClear: () => authTelemetryClear(),
  storageKeys,
  config: AUTH_CONFIG,
  accessUnknownGraceMs: ACCESS_UNKNOWN_GRACE_MS,
};

globalThis.Auth = Auth;
