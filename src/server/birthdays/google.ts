/**
 * Google People API: OAuth token exchange and contact-birthday fetching.
 *
 * Protocol layer only — no database, no cookies. Token storage, state cookies
 * and failure bookkeeping live in `services/google-contacts.ts` and the routes.
 */
import { createHash } from 'node:crypto';
import { googleClientCredentials } from '@/lib/env';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const GOOGLE_PEOPLE_URL = 'https://people.googleapis.com/v1';
export const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

/** Read-only access to the user's own Google Contacts. */
export const GOOGLE_CONTACTS_SCOPE = 'https://www.googleapis.com/auth/contacts.readonly';
/** `openid email` only to identify which Google account was connected. */
export const GOOGLE_OAUTH_SCOPES = `${GOOGLE_CONTACTS_SCOPE} openid email`;

const FETCH_TIMEOUT_MS = 15_000;
/** Hard bound on People API pagination: 50 × 1000 contacts. */
const MAX_CONNECTION_PAGES = 50;

export interface GoogleContactBirthday {
  /** People API resource name, e.g. `people/c1234567890`. */
  resourceName: string;
  displayName: string;
  birthYear: number | null;
  birthMonth: number;
  birthDay: number;
}

export interface GoogleTokenResponse {
  accessToken: string;
  expiresInSeconds: number;
  refreshToken: string | null;
  scope: string;
  tokenType: string;
}

export interface GoogleProfile {
  sub: string;
  email: string;
  name: string | null;
}

export interface GoogleConnectionsResult {
  /** Contacts that have a usable birthday. */
  birthdays: GoogleContactBirthday[];
  /** Total contacts read across all pages, birthdays or not. */
  scanned: number;
}

/** Non-2xx answer from Google; `status` lets the caller retry once on 401. */
export class GoogleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GoogleApiError';
  }
}

/**
 * Non-2xx answer from the OAuth token endpoint; `errorCode` is Google's OAuth
 * error string (`invalid_client`, `invalid_grant`, `redirect_uri_mismatch`, …)
 * so the callback can tell a bad credential from an expired code.
 */
export class GoogleOAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode: string,
  ) {
    super(message);
    this.name = 'GoogleOAuthError';
  }
}

function requireClient(): { clientId: string; clientSecret: string } {
  const client = googleClientCredentials();
  if (!client) {
    throw new Error(
      'Google Contacts is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
    );
  }
  return client;
}

/** S256 PKCE challenge for a verifier. */
export function googlePkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/**
 * The Google consent URL. `access_type=offline` asks for a refresh token and
 * `prompt=consent` forces one even on a repeat connect, where Google would
 * otherwise return an access token only and the next sync would die on expiry.
 */
export function googleAuthorizeUrl(params: {
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const { clientId } = requireClient();
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_OAUTH_SCOPES);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Pull a human-readable message out of either OAuth or People API error shapes. */
function errorDetail(body: Record<string, unknown>): string {
  const nested = body.error;
  if (nested && typeof nested === 'object') {
    const message = (nested as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  if (typeof body.error_description === 'string' && body.error_description) return body.error_description;
  if (typeof body.error === 'string' && body.error) return body.error;
  if (typeof body.message === 'string' && body.message) return body.message;
  return '';
}

function describeFailure(context: string, status: number, body: Record<string, unknown>): string {
  const detail = errorDetail(body);
  return detail ? `${context} (${status}): ${detail}` : `${context} (${status})`;
}

function parseTokenResponse(body: Record<string, unknown>): GoogleTokenResponse {
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  if (!accessToken) throw new Error('Google token response did not include an access token.');
  const rawExpires = typeof body.expires_in === 'number' ? body.expires_in : Number(body.expires_in);
  return {
    accessToken,
    expiresInSeconds: Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 3600,
    refreshToken:
      typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
    scope: typeof body.scope === 'string' ? body.scope : '',
    tokenType: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
  };
}

async function postTokenForm(form: URLSearchParams, context: string): Promise<GoogleTokenResponse> {
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const json = await readJson(res);
  if (!res.ok) {
    const errorCode = typeof json.error === 'string' ? json.error : '';
    const detail = errorDetail(json);
    // `detail` already falls back to the bare error code, so only join when it
    // carries the description too.
    const parts = [errorCode, detail !== errorCode ? detail : ''].filter(Boolean).join(' — ');
    const message = parts ? `${context} (${res.status}): ${parts}` : `${context} (${res.status})`;
    throw new GoogleOAuthError(message, res.status, errorCode);
  }
  return parseTokenResponse(json);
}

/** Exchanges the authorization code returned to the callback for tokens. */
export async function exchangeGoogleCode(params: {
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<GoogleTokenResponse> {
  const { clientId, clientSecret } = requireClient();
  return postTokenForm(
    new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code: params.code,
      code_verifier: params.codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: params.redirectUri,
    }),
    'Google token exchange failed',
  );
}

/** Gets a new access token from a stored refresh token. */
export async function refreshGoogleAccessToken(refreshToken: string): Promise<GoogleTokenResponse> {
  const { clientId, clientSecret } = requireClient();
  return postTokenForm(
    new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    'Google token refresh failed',
  );
}

/** Reads which Google account the access token belongs to. */
export async function fetchGoogleProfile(accessToken: string): Promise<GoogleProfile> {
  const res = await fetch(GOOGLE_USERINFO_URL, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const json = await readJson(res);
  if (!res.ok) throw new GoogleApiError(describeFailure('Google profile request failed', res.status, json), res.status);
  const sub = typeof json.sub === 'string' ? json.sub : '';
  const email = typeof json.email === 'string' ? json.email : '';
  if (!sub || !email) {
    throw new Error('Google profile response did not include an account id and email.');
  }
  return { sub, email, name: typeof json.name === 'string' ? json.name : null };
}

/** Revokes a token at Google; best effort, the local row is already gone. */
export async function revokeGoogleToken(token: string): Promise<boolean> {
  const res = await fetch(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  return res.ok;
}

/* -------------------------------------------------------------------------- */
/* People API parsing                                                         */
/* -------------------------------------------------------------------------- */

/** Maximum day per month, with February allowing 29 (a Feb 29 birthday exists). */
const MAX_DAY_BY_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validMonthDay(month: unknown, day: unknown): { month: number; day: number } | null {
  if (typeof month !== 'number' || typeof day !== 'number') return null;
  if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > (MAX_DAY_BY_MONTH[month - 1] ?? 0)) return null;
  return { month, day };
}

interface Named {
  displayName?: unknown;
  metadata?: { primary?: unknown };
}

/**
 * One contact → its birthday, or null when the person has no usable name or
 * date. Prefers entries Google marks primary; a primary entry with an invalid
 * date falls through to the next valid one rather than dropping the contact.
 */
export function parseGoogleBirthdays(person: unknown): GoogleContactBirthday | null {
  if (!person || typeof person !== 'object') return null;
  const record = person as { resourceName?: unknown; names?: unknown; birthdays?: unknown };
  const resourceName = typeof record.resourceName === 'string' ? record.resourceName.trim() : '';
  if (!resourceName) return null;

  const nameEntries = (Array.isArray(record.names) ? record.names : []).filter(
    (entry): entry is Named => Boolean(entry && typeof entry === 'object'),
  );
  const primaryName = nameEntries.find((entry) => entry.metadata?.primary === true) ?? nameEntries[0];
  const displayName =
    typeof primaryName?.displayName === 'string' ? primaryName.displayName.trim() : '';
  if (!displayName) return null;

  const birthdayEntries = (Array.isArray(record.birthdays) ? record.birthdays : []).filter(
    (entry): entry is { date?: unknown; metadata?: { primary?: unknown } } =>
      Boolean(entry && typeof entry === 'object'),
  );
  const ordered = [...birthdayEntries].sort(
    (a, b) => Number(b.metadata?.primary === true) - Number(a.metadata?.primary === true),
  );
  for (const entry of ordered) {
    const date = entry.date;
    if (!date || typeof date !== 'object') continue;
    const parts = date as { year?: unknown; month?: unknown; day?: unknown };
    const monthDay = validMonthDay(parts.month, parts.day);
    if (!monthDay) continue;
    const year =
      typeof parts.year === 'number' &&
      Number.isInteger(parts.year) &&
      parts.year > 0 &&
      parts.year < 10000
        ? parts.year
        : null;
    return {
      resourceName,
      displayName,
      birthYear: year,
      birthMonth: monthDay.month,
      birthDay: monthDay.day,
    };
  }
  return null;
}

/** One page of `people.connections.list` → contacts with usable birthdays. */
export function parsePeopleConnections(payload: unknown): {
  contacts: GoogleContactBirthday[];
  nextPageToken: string | null;
} {
  if (!payload || typeof payload !== 'object') return { contacts: [], nextPageToken: null };
  const record = payload as { connections?: unknown; nextPageToken?: unknown };
  const connections = Array.isArray(record.connections) ? record.connections : [];
  const contacts: GoogleContactBirthday[] = [];
  const seen = new Set<string>();
  for (const person of connections) {
    const parsed = parseGoogleBirthdays(person);
    if (!parsed || seen.has(parsed.resourceName)) continue;
    seen.add(parsed.resourceName);
    contacts.push(parsed);
  }
  return {
    contacts,
    nextPageToken:
      typeof record.nextPageToken === 'string' && record.nextPageToken
        ? record.nextPageToken
        : null,
  };
}

/**
 * Reads every connection of the authorized Google account and extracts
 * birthday dates. Paginates until Google stops returning `nextPageToken`,
 * bounded at {@link MAX_CONNECTION_PAGES}; exceeding the bound is an error,
 * never a silently partial list.
 */
export async function fetchGoogleConnections(
  accessToken: string,
): Promise<GoogleConnectionsResult> {
  const birthdays: GoogleContactBirthday[] = [];
  const seen = new Set<string>();
  let scanned = 0;
  let pageToken: string | null = null;

  for (let page = 0; page < MAX_CONNECTION_PAGES; page += 1) {
    const url = new URL(`${GOOGLE_PEOPLE_URL}/people/me/connections`);
    url.searchParams.set('personFields', 'names,birthdays');
    url.searchParams.set('pageSize', '1000');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetch(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const json = await readJson(res);
    if (!res.ok) {
      throw new GoogleApiError(describeFailure('Google People API request failed', res.status, json), res.status);
    }

    scanned += Array.isArray(json.connections) ? json.connections.length : 0;
    const parsed = parsePeopleConnections(json);
    for (const contact of parsed.contacts) {
      if (seen.has(contact.resourceName)) continue;
      seen.add(contact.resourceName);
      birthdays.push(contact);
    }

    pageToken = parsed.nextPageToken;
    if (!pageToken) return { birthdays, scanned };
  }

  throw new Error(
    `Google Contacts returned more than ${MAX_CONNECTION_PAGES} pages; contact sync stopped to avoid an unbounded read.`,
  );
}
