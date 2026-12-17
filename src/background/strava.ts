import type { StravaUpload } from "matrix-workouts-core";
import type { StravaOutcome } from "../ui/actions.js";
import { messageType } from "./message.js";

/**
 * The Strava client: sign-in, the upload, and waiting for Strava to process it.
 *
 * Everything that touches a platform arrives through `StravaDeps`, so the whole
 * flow runs in tests against a stub. `main.ts` passes in `fetch`, `chrome.identity`
 * and `chrome.storage`.
 *
 * **The app is the rider's own.** Strava gives no sign-in without a client secret,
 * and a new API app only lets its owner connect, so there is no shared app this
 * extension could ship with. The rider registers one and enters it on the options
 * page, which calls `saveApp`. Everything Strava-related in `chrome.storage.local`
 * is written and read here. No athlete profile is kept: the token
 * response carries one, and it is dropped here.
 */

const STRAVA_ORIGIN = "https://www.strava.com";
const UPLOADS = `${STRAVA_ORIGIN}/api/v3/uploads`;
const TOKEN = `${STRAVA_ORIGIN}/oauth/token`;
const DEAUTHORIZE = `${STRAVA_ORIGIN}/oauth/deauthorize`;
const ACTIVITIES = `${STRAVA_ORIGIN}/api/v3/activities`;
/**
 * Upload, take the default bike off the new ride, and read back one activity: the
 * one a "duplicate" names, to tell our own earlier upload from another app's copy.
 * `activity:write` covers the upload, its status and the bike. `read_all`, because a
 * rider whose default is "Only You" has nothing `activity:read` can see.
 */
const SCOPES = ["activity:write", "activity:read_all"];

/** Storage keys, exported for the tests. */
export const APP_KEY = "stravaApp";
export const TOKENS_KEY = "stravaTokens";

export interface StravaApp {
  clientId: string;
  clientSecret: string;
}

export interface StravaTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds since the epoch, as Strava gives it. */
  expiresAt: number;
  /**
   * The scopes Strava granted, as the consent page's redirect listed them; a refresh
   * keeps the grant it came from. Absent on tokens kept before 17 Dec 2026, which may
   * be from before `activity:read_all` was asked for.
   */
  scope?: string | undefined;
}

/** The upload as it crosses from the content script: core's `stravaUpload`, with the bytes in base64. */
export interface UploadMessage {
  type: "stravaUpload";
  fields: StravaUpload["fields"];
  filename: string;
  fileBase64: string;
}

export function isUploadMessage(message: unknown): message is UploadMessage {
  const m = message as Partial<UploadMessage>;
  return (
    messageType(message) === "stravaUpload" &&
    typeof m.fields === "object" &&
    typeof m.filename === "string" &&
    typeof m.fileBase64 === "string"
  );
}

export interface StravaDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  load<T>(key: string): Promise<T | undefined>;
  save(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  /** Open Strava's consent page and resolve with the URL it redirected to. Rejects if the rider closes it. */
  authorize(url: string): Promise<string>;
  redirectUri: string;
  /** Show the options page, where the rider's app is entered. */
  openSetup(): Promise<void>;
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Strava's guidance is to poll no faster than once a second; processing averages under two. */
const POLL_INTERVAL_MS = 1000;
const POLL_ATTEMPTS = 30;
/** Refresh a token this close to expiry rather than have the upload fail on it. */
const EXPIRY_MARGIN_SECONDS = 120;

export function authorizeUrl(clientId: string, redirectUri: string): string {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    // "auto" can skip the page and hand back an older, narrower grant; a sign-in is
    // rare enough to always show it.
    approval_prompt: "force",
    scope: SCOPES.join(","),
  });
  return `${STRAVA_ORIGIN}/oauth/authorize?${query}`;
}

/**
 * Whether a grant ("read,activity:write,…", as Strava lists it) holds every scope
 * this asks for.
 *
 * A refresh keeps the scopes of the grant it came from, so a token from before a
 * scope was added never gains it, and Strava does not say so: a token without
 * `activity:read_all` reads and updates nothing, and every activity answers 404
 * "Record Not Found". On 17 Dec 2026 that is what kept the bike on every upload.
 */
const holdsScopes = (scope: string | null | undefined): boolean => {
  const granted = (scope ?? "").split(",");
  return SCOPES.every((wanted) => granted.includes(wanted));
};

/**
 * The code and the scopes granted from Strava's redirect, or null when the rider
 * declined. Unticking a box on the consent page still redirects with a code, just
 * without that scope, so the scopes are checked too.
 */
export function grantFromRedirect(redirect: string): { code: string; scope: string } | null {
  const params = new URL(redirect).searchParams;
  const code = params.get("code");
  const scope = params.get("scope");
  return code && scope && !params.has("error") && holdsScopes(scope) ? { code, scope } : null;
}

/**
 * The activity a duplicate upload collided with. Strava reports it only inside the
 * error text, as "… duplicate of activity 123" or as a link to `/activities/123`.
 */
export function duplicateOf(error: string): number | null {
  const match = /duplicate of\D*?(\d{5,})/i.exec(error);
  return match ? Number(match[1]) : null;
}

const activityUrl = (id: number): string => `${STRAVA_ORIGIN}/activities/${id}`;
const bearer = (tokens: StravaTokens) => ({ Authorization: `Bearer ${tokens.accessToken}` });

class NeedsSignIn extends Error {}

async function requestTokens(
  deps: StravaDeps,
  app: StravaApp,
  grant: Record<string, string>,
  scope: string | undefined,
): Promise<StravaTokens> {
  const response = await deps.fetch(TOKEN, {
    method: "POST",
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...grant }),
  });
  if (response.status === 400 || response.status === 401) throw new NeedsSignIn();
  if (!response.ok) throw new Error(`Strava sign-in answered ${response.status}.`);
  const body = (await response.json()) as { access_token?: unknown; refresh_token?: unknown; expires_at?: unknown };
  if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string" || typeof body.expires_at !== "number") {
    throw new Error("Strava's sign-in response was not in the expected shape.");
  }
  const tokens: StravaTokens = { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: body.expires_at, scope };
  await deps.save(TOKENS_KEY, tokens);
  return tokens;
}

/** The stored tokens if they are good for a few more minutes, refreshed ones if not. */
function current(deps: StravaDeps, app: StravaApp, tokens: StravaTokens): Promise<StravaTokens> | StravaTokens {
  return tokens.expiresAt - EXPIRY_MARGIN_SECONDS > deps.now() / 1000
    ? tokens
    : requestTokens(deps, app, { refresh_token: tokens.refreshToken, grant_type: "refresh_token" }, tokens.scope);
}

/** Ask the rider to connect, from scratch. Null if they declined or closed the window. */
async function signIn(deps: StravaDeps, app: StravaApp): Promise<StravaTokens | null> {
  await deps.remove(TOKENS_KEY);
  let redirect: string;
  try {
    redirect = await deps.authorize(authorizeUrl(app.clientId, deps.redirectUri));
  } catch {
    return null;
  }
  const grant = grantFromRedirect(redirect);
  if (!grant) return null;
  return requestTokens(deps, app, { code: grant.code, grant_type: "authorization_code" }, grant.scope);
}

/**
 * Make a request, and on a 401 ask the rider to connect again, once, and repeat it.
 * A 401 is a token revoked from Strava's side, or one from before a scope was asked
 * for. Null if the rider declined; otherwise the response, and the tokens it used.
 */
async function authorized(
  deps: StravaDeps,
  app: StravaApp,
  tokens: StravaTokens,
  request: (tokens: StravaTokens) => Promise<Response>,
): Promise<{ response: Response; tokens: StravaTokens } | null> {
  const response = await request(tokens);
  if (response.status !== 401) return { response, tokens };
  const fresh = await signIn(deps, app);
  return fresh ? { response: await request(fresh), tokens: fresh } : null;
}

/**
 * A usable token: the stored one, a refreshed one, or a new sign-in when Strava
 * refuses to refresh or the stored grant lacks a scope.
 */
async function accessToken(deps: StravaDeps, app: StravaApp): Promise<StravaTokens | null> {
  const stored = await deps.load<StravaTokens>(TOKENS_KEY);
  if (stored && holdsScopes(stored.scope)) {
    try {
      return await current(deps, app, stored);
    } catch (error) {
      if (!(error instanceof NeedsSignIn)) throw error;
    }
  }
  return signIn(deps, app);
}

interface UploadStatus {
  id?: number;
  activity_id?: number | null;
  error?: string | null;
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * What one status response says: the activity a finished upload made, a failure,
 * the activity a "duplicate" collided with (whose it is still to be found out), or
 * null while Strava is processing.
 */
function settled(status: UploadStatus): { made: number } | { kind: "failed" } | { collidedWith: number } | null {
  if (status.error) {
    const existing = duplicateOf(status.error);
    return existing ? { collidedWith: existing } : { kind: "failed" };
  }
  return status.activity_id ? { made: status.activity_id } : null;
}

/**
 * Take the bike off a ride this upload just made. Strava gives every new activity
 * the athlete's default bike, a bike they ride outdoors rather than the Matrix, and
 * the upload request has no field for gear. So it is a second request, which
 * `activity:write` covers.
 *
 * The ride is on Strava either way, so a refusal here never fails the send: the
 * outcome says the bike stayed, and the button says so. No second sign-in on a 401
 * either: the token was good a moment ago, and a consent page for a bike is too much.
 *
 * Why it stayed goes two places, because a refusal here cannot be reproduced from
 * outside: the same request with another app's token works. The page gets the HTTP
 * status alone, which quotes nothing; the worker's console gets Strava's answer too,
 * which stays in the worker like every other Strava error text.
 */
async function withoutBike(deps: StravaDeps, tokens: StravaTokens, id: number): Promise<StravaOutcome> {
  let refusal: string;
  try {
    const response = await deps.fetch(`${ACTIVITIES}/${id}`, {
      method: "PUT",
      headers: { ...bearer(tokens), "Content-Type": "application/json" },
      body: JSON.stringify({ gear_id: "none" }),
    });
    if (response.ok) return { kind: "uploaded", activityUrl: activityUrl(id) };
    refusal = String(response.status);
    const answer = await response.text().catch(() => "");
    console.warn(`Strava kept the bike on activity ${id}: PUT answered ${response.status}`, answer.slice(0, 500));
  } catch (error) {
    // Offline between the two requests, or the request never left: the ride is up, the bike stayed.
    refusal = "no answer";
    console.warn(`Strava kept the bike on activity ${id}: the PUT got no answer`, error);
  }
  return { kind: "bikeKept", activityUrl: activityUrl(id), refusal };
}

/**
 * Whose activity a duplicate collided with. Strava reports a duplicate both for our
 * own file sent twice and, sometimes, for another app's copy of the same ride: on
 * 28 Oct 2026, 6 of 46 uploads were refused as duplicates of the Apple Watch ride.
 * Only the first is "already on Strava". The activity's `external_id` tells them
 * apart: ours begins with the one this upload sent ("matrix-workout-…Z.fit"), the
 * watch's is "stripped_<uuid>.fit".
 */
async function collision(
  deps: StravaDeps,
  app: StravaApp,
  tokens: StravaTokens,
  id: number,
  message: UploadMessage,
): Promise<StravaOutcome> {
  const read = await authorized(deps, app, tokens, (t) => deps.fetch(`${ACTIVITIES}/${id}`, { headers: bearer(t) }));
  if (!read) return { kind: "cancelled" };
  if (!read.response.ok) return { kind: "failed" };
  const { external_id } = (await read.response.json()) as { external_id?: unknown };
  const ours = typeof external_id === "string" && external_id.startsWith(message.fields.external_id);
  return { kind: ours ? "duplicate" : "conflict", activityUrl: activityUrl(id) };
}

async function post(deps: StravaDeps, tokens: StravaTokens, message: UploadMessage): Promise<Response> {
  const form = new FormData();
  for (const [name, value] of Object.entries(message.fields)) form.append(name, value);
  form.append("file", new Blob([fromBase64(message.fileBase64)]), message.filename);
  return deps.fetch(UPLOADS, { method: "POST", headers: bearer(tokens), body: form });
}

/** There is no app to sign in with: show the rider where to enter one. */
async function needsSetup(deps: StravaDeps): Promise<StravaOutcome> {
  await deps.openSetup().catch(() => undefined);
  return { kind: "setup" };
}

/**
 * Upload one ride and wait until Strava has made an activity of it.
 *
 * A failure never carries Strava's error text up to the
 * page: the outcome says what happened, and the page shows its own words. This
 * never rejects, because the page is waiting on the answer.
 */
export async function uploadRide(deps: StravaDeps, message: UploadMessage): Promise<StravaOutcome> {
  try {
    const app = await deps.load<StravaApp>(APP_KEY);
    if (!app?.clientId || !app.clientSecret) return await needsSetup(deps);
    return await upload(deps, app, message);
  } catch (error) {
    // Strava turning down a fresh code means the app's id or secret is wrong.
    return error instanceof NeedsSignIn ? needsSetup(deps) : { kind: "failed" };
  }
}

async function upload(deps: StravaDeps, app: StravaApp, message: UploadMessage): Promise<StravaOutcome> {
  const stored = await accessToken(deps, app);
  if (!stored) return { kind: "cancelled" };
  const sent = await authorized(deps, app, stored, (t) => post(deps, t, message));
  if (!sent) return { kind: "cancelled" };
  if (!sent.response.ok) return { kind: "failed" };
  const { tokens } = sent;

  let status = (await sent.response.json()) as UploadStatus;
  for (let attempt = 0; ; attempt += 1) {
    const outcome = settled(status);
    if (outcome) {
      if ("made" in outcome) return withoutBike(deps, tokens, outcome.made);
      if ("collidedWith" in outcome) return collision(deps, app, tokens, outcome.collidedWith, message);
      return outcome;
    }
    if (attempt === POLL_ATTEMPTS) return { kind: "processing" };
    if (typeof status.id !== "number") return { kind: "failed" };
    await deps.sleep(POLL_INTERVAL_MS);
    const poll = await deps.fetch(`${UPLOADS}/${status.id}`, { headers: bearer(tokens) });
    if (!poll.ok) return { kind: "failed" };
    status = (await poll.json()) as UploadStatus;
  }
}

/**
 * For the options page: whether Strava is connected, and if not, whether there is an
 * app to connect with. Tokens without every scope do not count: the next upload
 * replaces them with a sign-in.
 */
export async function connection(deps: StravaDeps): Promise<{ app: StravaApp | undefined; connected: boolean }> {
  const app = await deps.load<StravaApp>(APP_KEY);
  const tokens = await deps.load<StravaTokens>(TOKENS_KEY);
  return { app, connected: tokens !== undefined && holdsScopes(tokens.scope) };
}

/** Keep the rider's app. Tokens belong to the app that issued them, so a different app starts over. */
export async function saveApp(deps: StravaDeps, app: StravaApp): Promise<void> {
  const before = await deps.load<StravaApp>(APP_KEY);
  await deps.save(APP_KEY, app);
  if (before?.clientId !== app.clientId) await deps.remove(TOKENS_KEY);
}

/**
 * Forget the connection: revoke the token on Strava's side where it can, then drop
 * the tokens and the app's details here. The local half happens whatever the
 * network does, because "Disconnect" has to work offline too.
 */
export async function disconnect(deps: StravaDeps): Promise<void> {
  try {
    const app = await deps.load<StravaApp>(APP_KEY);
    const stored = await deps.load<StravaTokens>(TOKENS_KEY);
    if (app && stored) {
      // An expired access token cannot revoke anything, so refresh it first.
      const tokens = await current(deps, app, stored);
      await deps.fetch(DEAUTHORIZE, { method: "POST", body: new URLSearchParams({ access_token: tokens.accessToken }) });
    }
  } catch {
    // Offline, or Strava already forgot us: the local half still happens.
  }
  await deps.remove(TOKENS_KEY);
  await deps.remove(APP_KEY);
}
