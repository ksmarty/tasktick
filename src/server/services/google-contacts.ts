/**
 * Google Contacts birthdays: OAuth connection and contact sync.
 *
 * One row in `google_contact_accounts` per user holds the encrypted refresh
 * token; sync pulls People API connections, diffs them into
 * `google_contact_birthdays`, and reconciliation projects both birthday
 * tables into the derived "Birthdays" calendar.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getEnv } from '@/lib/env';
import { decryptField, encryptField, newId } from '@/server/crypto';
import { getDb } from '@/server/db';
import {
  googleContactAccounts,
  googleContactBirthdays,
  type GoogleContactAccountRow,
} from '@/server/db/schema';
import { withTransaction } from '@/server/db/transaction';
import { redactSecret } from '@/server/caldav/errors';
import {
  exchangeGoogleCode,
  fetchGoogleConnections,
  fetchGoogleProfile,
  GoogleApiError,
  GOOGLE_OAUTH_SCOPES,
  refreshGoogleAccessToken,
  revokeGoogleToken,
  type GoogleConnectionsResult,
  type GoogleProfile,
  type GoogleTokenResponse,
} from '@/server/birthdays/google';
import { reconcileBirthdayCalendar, type ContactsSyncOutcome } from '@/server/services/birthdays';

/** Refresh the access token this long before Google expires it. */
const TOKEN_SKEW_MS = 60_000;

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export type GoogleConnectStage = 'token_exchange' | 'profile' | 'no_refresh_token' | 'store';

const CONNECT_FAILURE_REASON: Record<GoogleConnectStage, string> = {
  token_exchange: 'token_exchange_failed',
  profile: 'profile_failed',
  no_refresh_token: 'no_refresh_token',
  store: 'store_failed',
};

const NO_REFRESH_TOKEN_MESSAGE =
  'Google did not return a refresh token. Remove TaskTick from your Google account permissions and connect again.';

/**
 * A failed connect attempt with the stage it failed at and a short detail safe
 * to show in the Settings toast. `cause` keeps the raw error for the server log.
 */
export class GoogleConnectError extends Error {
  constructor(
    readonly stage: GoogleConnectStage,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(detail, options);
    this.name = 'GoogleConnectError';
  }
}

/** Toast-sized, single-line text with the OAuth client secret stripped out. */
function publicConnectDetail(error: unknown): string {
  const e = getEnv();
  let text = describeError(error);
  for (const secret of [e.GOOGLE_CLIENT_SECRET, e.GOOGLE_CLIENT_SECRET?.trim()]) {
    if (secret) text = text.split(secret).join('***');
  }
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

export interface GoogleConnectFailure {
  reason: string;
  /** Extra explanation from Google; empty when the reason already says it all. */
  detail: string;
}

/**
 * Maps a `completeGoogleOAuth` throw to the `googleError` / `googleDetail`
 * query parameters the Settings page reports. Never echoes a DB error message:
 * it can carry the connection string.
 */
export function classifyGoogleConnectFailure(error: unknown): GoogleConnectFailure {
  if (error instanceof GoogleConnectError) {
    return {
      reason: CONNECT_FAILURE_REASON[error.stage],
      detail:
        error.stage === 'store' || error.stage === 'no_refresh_token'
          ? ''
          : publicConnectDetail(error.message),
    };
  }
  return { reason: 'exchange_failed', detail: '' };
}

function googleAccountLabel(email: string): string {
  return `Google Contacts (${email})`;
}

function emptyCounts() {
  return { contacts: 0, birthdays: 0, created: 0, updated: 0, removed: 0 };
}

/** Returns a usable access token, refreshing and persisting it when needed. */
async function obtainAccessToken(
  account: GoogleContactAccountRow,
  now: number,
  forceRefresh: boolean,
): Promise<string> {
  if (
    !forceRefresh &&
    account.accessTokenEncrypted &&
    account.accessTokenExpiresAtMs !== null &&
    account.accessTokenExpiresAtMs - TOKEN_SKEW_MS > now
  ) {
    return decryptField(account.accessTokenEncrypted);
  }
  const tokens = await refreshGoogleAccessToken(decryptField(account.refreshTokenEncrypted));
  await storeRefreshedTokens(account.id, tokens, now);
  return tokens.accessToken;
}

async function storeRefreshedTokens(
  accountId: string,
  tokens: GoogleTokenResponse,
  now: number,
): Promise<void> {
  const db = getDb();
  await db
    .update(googleContactAccounts)
    .set({
      accessTokenEncrypted: encryptField(tokens.accessToken),
      accessTokenExpiresAtMs: now + tokens.expiresInSeconds * 1000,
      ...(tokens.refreshToken
        ? { refreshTokenEncrypted: encryptField(tokens.refreshToken) }
        : {}),
      ...(tokens.scope ? { scope: tokens.scope } : {}),
      updatedAt: now,
    })
    .where(eq(googleContactAccounts.id, accountId));
}

/**
 * Completion of the OAuth callback: exchanges the code, identifies the Google
 * account, and upserts (or replaces) the user's single Google connection.
 */
export async function completeGoogleOAuth(params: {
  userId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  now?: number;
}): Promise<{ accountId: string; email: string }> {
  const now = params.now ?? Date.now();
  let tokens: GoogleTokenResponse;
  try {
    tokens = await exchangeGoogleCode({
      code: params.code,
      redirectUri: params.redirectUri,
      codeVerifier: params.codeVerifier,
    });
  } catch (error) {
    throw new GoogleConnectError('token_exchange', publicConnectDetail(error), { cause: error });
  }
  let profile: GoogleProfile;
  try {
    profile = await fetchGoogleProfile(tokens.accessToken);
  } catch (error) {
    throw new GoogleConnectError('profile', publicConnectDetail(error), { cause: error });
  }
  const db = getDb();
  try {
    return await storeGoogleConnection(db, params.userId, tokens, profile, now);
  } catch (error) {
    if (error instanceof GoogleConnectError) throw error;
    throw new GoogleConnectError('store', 'Server could not save the Google connection.', { cause: error });
  }
}

async function storeGoogleConnection(
  db: ReturnType<typeof getDb>,
  userId: string,
  tokens: GoogleTokenResponse,
  profile: GoogleProfile,
  now: number,
): Promise<{ accountId: string; email: string }> {
  const [existing] = await db
    .select()
    .from(googleContactAccounts)
    .where(eq(googleContactAccounts.userId, userId))
    .limit(1);

  let refreshToken = tokens.refreshToken;
  if (!refreshToken && existing) {
    try {
      refreshToken = decryptField(existing.refreshTokenEncrypted);
    } catch {
      refreshToken = null;
    }
  }
  if (!refreshToken) {
    throw new GoogleConnectError('no_refresh_token', NO_REFRESH_TOKEN_MESSAGE);
  }

  const scope = tokens.scope || GOOGLE_OAUTH_SCOPES;
  const expiresAtMs = now + tokens.expiresInSeconds * 1000;
  if (existing) {
    await db
      .update(googleContactAccounts)
      .set({
        googleSub: profile.sub,
        email: profile.email,
        name: profile.name,
        refreshTokenEncrypted: encryptField(refreshToken),
        accessTokenEncrypted: encryptField(tokens.accessToken),
        accessTokenExpiresAtMs: expiresAtMs,
        scope,
        enabled: true,
        contactsLastError: null,
        contactsConsecutiveFailures: 0,
        deletedAtMs: null,
        updatedAt: now,
      })
      .where(eq(googleContactAccounts.id, existing.id));
    return { accountId: existing.id, email: profile.email };
  }

  const accountId = newId();
  await db.insert(googleContactAccounts).values({
    id: accountId,
    userId,
    googleSub: profile.sub,
    email: profile.email,
    name: profile.name,
    refreshTokenEncrypted: encryptField(refreshToken),
    accessTokenEncrypted: encryptField(tokens.accessToken),
    accessTokenExpiresAtMs: expiresAtMs,
    scope,
    enabled: true,
    syncIntervalMinutes: 60,
    contactsLastSyncStatus: 'idle',
    contactsConsecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
    deletedAtMs: null,
  });
  return { accountId, email: profile.email };
}

async function recordGoogleFailure(accountId: string, now: number, message: string): Promise<void> {
  const db = getDb();
  await db
    .update(googleContactAccounts)
    .set({
      contactsLastSyncAtMs: now,
      contactsLastSyncStatus: 'error',
      contactsLastError: message,
      contactsConsecutiveFailures: sql`${googleContactAccounts.contactsConsecutiveFailures} + 1`,
      updatedAt: now,
    })
    .where(eq(googleContactAccounts.id, accountId));
}

async function fetchConnectionBirthdays(
  account: GoogleContactAccountRow,
  now: number,
): Promise<GoogleConnectionsResult> {
  const first = await obtainAccessToken(account, now, false);
  try {
    return await fetchGoogleConnections(first);
  } catch (error) {
    if (!(error instanceof GoogleApiError) || error.status !== 401) throw error;
    // The cached access token was revoked or expired before its recorded time:
    // refresh once and try again. A second 401 propagates as the sync failure.
    const retry = await obtainAccessToken(account, now, true);
    return fetchGoogleConnections(retry);
  }
}

/** Syncs one Google Contacts account: refresh token → People API → birthday rows. */
export async function syncGoogleAccount(
  accountId: string,
  now: number = Date.now(),
): Promise<ContactsSyncOutcome> {
  const db = getDb();
  const [account] = await db
    .select()
    .from(googleContactAccounts)
    .where(eq(googleContactAccounts.id, accountId))
    .limit(1);
  if (!account || account.deletedAtMs !== null) {
    return {
      accountId,
      userId: account?.userId ?? '',
      accountLabel: '',
      status: 'skipped',
      reason: 'account not found',
      ...emptyCounts(),
    };
  }
  const label = googleAccountLabel(account.email);
  if (!account.enabled) {
    return {
      accountId: account.id,
      userId: account.userId,
      accountLabel: label,
      status: 'skipped',
      reason: 'account disabled',
      ...emptyCounts(),
    };
  }

  let redactTarget: string | null = null;
  try {
    redactTarget = decryptField(account.refreshTokenEncrypted);
    const fetched = await fetchConnectionBirthdays(account, now);

    let created = 0;
    let updated = 0;
    let removed = 0;
    await withTransaction(async (tx) => {
      const existing = await tx
        .select()
        .from(googleContactBirthdays)
        .where(eq(googleContactBirthdays.googleAccountId, account.id));
      const byResource = new Map(existing.map((row) => [row.resourceName, row]));

      for (const item of fetched.birthdays) {
        const previous = byResource.get(item.resourceName);
        byResource.delete(item.resourceName);
        if (!previous) {
          await tx.insert(googleContactBirthdays).values({
            id: newId(),
            userId: account.userId,
            googleAccountId: account.id,
            resourceName: item.resourceName,
            displayName: item.displayName,
            birthYear: item.birthYear,
            birthMonth: item.birthMonth,
            birthDay: item.birthDay,
            createdAt: now,
            updatedAt: now,
          });
          created += 1;
          continue;
        }
        const changed =
          previous.displayName !== item.displayName ||
          previous.birthYear !== item.birthYear ||
          previous.birthMonth !== item.birthMonth ||
          previous.birthDay !== item.birthDay;
        if (!changed) continue;
        await tx
          .update(googleContactBirthdays)
          .set({
            displayName: item.displayName,
            birthYear: item.birthYear,
            birthMonth: item.birthMonth,
            birthDay: item.birthDay,
            updatedAt: now,
          })
          .where(eq(googleContactBirthdays.id, previous.id));
        updated += 1;
      }

      for (const stale of byResource.values()) {
        await tx
          .delete(googleContactBirthdays)
          .where(eq(googleContactBirthdays.id, stale.id));
        removed += 1;
      }

      await tx
        .update(googleContactAccounts)
        .set({
          contactsLastSyncAtMs: now,
          contactsLastSyncStatus: 'success',
          contactsLastError: null,
          contactsConsecutiveFailures: 0,
          updatedAt: now,
        })
        .where(eq(googleContactAccounts.id, account.id));
    });

    await reconcileBirthdayCalendar(account.userId, now);

    return {
      accountId: account.id,
      userId: account.userId,
      accountLabel: label,
      status: 'success',
      contacts: fetched.scanned,
      birthdays: fetched.birthdays.length,
      created,
      updated,
      removed,
    };
  } catch (error) {
    const message = redactTarget
      ? redactSecret(describeError(error), redactTarget)
      : describeError(error);
    await recordGoogleFailure(account.id, now, message);
    return {
      accountId: account.id,
      userId: account.userId,
      accountLabel: label,
      status: 'error',
      error: message,
      ...emptyCounts(),
    };
  }
}

/** User-triggered sync of every non-deleted Google Contacts account they own. */
export async function syncAllGoogleContactsForUser(
  userId: string,
  now: number = Date.now(),
): Promise<ContactsSyncOutcome[]> {
  const db = getDb();
  const accounts = await db
    .select()
    .from(googleContactAccounts)
    .where(
      and(
        eq(googleContactAccounts.userId, userId),
        isNull(googleContactAccounts.deletedAtMs),
      ),
    );
  const outcomes: ContactsSyncOutcome[] = [];
  for (const account of accounts) {
    outcomes.push(await syncGoogleAccount(account.id, now));
  }
  return outcomes;
}

/**
 * Removes the Google connection and its birthday rows, re-projects the
 * derived calendar, then best-effort revokes the refresh token at Google.
 */
export async function disconnectGoogleAccount(
  userId: string,
  now: number = Date.now(),
): Promise<{ disconnected: boolean }> {
  const db = getDb();
  const [account] = await db
    .select()
    .from(googleContactAccounts)
    .where(
      and(
        eq(googleContactAccounts.userId, userId),
        isNull(googleContactAccounts.deletedAtMs),
      ),
    )
    .limit(1);
  if (!account) return { disconnected: false };

  let refreshToken: string | null = null;
  try {
    refreshToken = decryptField(account.refreshTokenEncrypted);
  } catch {
    refreshToken = null;
  }

  await withTransaction(async (tx) => {
    await tx
      .delete(googleContactBirthdays)
      .where(eq(googleContactBirthdays.googleAccountId, account.id));
    await tx.delete(googleContactAccounts).where(eq(googleContactAccounts.id, account.id));
  });
  await reconcileBirthdayCalendar(userId, now);

  if (refreshToken) {
    try {
      await revokeGoogleToken(refreshToken);
    } catch (error) {
      console.warn(
        '[birthdays] could not revoke the Google token:',
        describeError(error),
      );
    }
  }
  return { disconnected: true };
}
