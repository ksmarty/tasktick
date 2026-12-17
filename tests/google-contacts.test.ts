/**
 * Google Contacts birthdays: People API parsing, OAuth URL/PKCE, token
 * exchange/refresh, sync into `google_contact_birthdays`, projection into the
 * derived "Birthdays" calendar, the scheduler's due check and disconnect —
 * against a real migrated SQLite file with `fetch` stubbed per test.
 */
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { googleClientCredentials, resetEnvCache } from '@/lib/env';
import { encryptField, newId } from '@/server/crypto';
import { GOOGLE_OAUTH_STATE_TTL_SECONDS, parseGoogleOAuthState } from '@/server/birthdays/google-oauth-state';
import { getDb } from '@/server/db';
import {
  calendarEvents,
  calendars,
  googleContactAccounts,
  googleContactBirthdays,
  user,
} from '@/server/db/schema';
import {
  exchangeGoogleCode,
  fetchGoogleConnections,
  GOOGLE_CONTACTS_SCOPE,
  GOOGLE_OAUTH_SCOPES,
  googleAuthorizeUrl,
  googlePkceChallenge,
  GoogleApiError,
  GoogleOAuthError,
  parseGoogleBirthdays,
  parsePeopleConnections,
} from '@/server/birthdays/google';
import {
  classifyGoogleConnectFailure,
  completeGoogleOAuth,
  disconnectGoogleAccount,
  GoogleConnectError,
  syncAllGoogleContactsForUser,
  syncGoogleAccount,
} from '@/server/services/google-contacts';
import {
  birthdayCalendarId,
  getBirthdaysOverview,
  nextBirthdayOccurrence,
} from '@/server/services/birthdays';
import { todayIn } from '@/lib/dates';
import { syncAllDueContacts } from '@/server/sync/scheduler';
import { disposeTempDatabase, useTempDatabase } from './sync-helpers';

/* -------------------------------------------------------------------------- */
/* fetch stub                                                                 */
/* -------------------------------------------------------------------------- */

interface StubCall {
  url: string;
  method: string;
  form: URLSearchParams | null;
  authorization: string | null;
}

type StubHandler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

function stubFetch(handler: StubHandler): StubCall[] {
  const calls: StubCall[] = [];
  vi.stubGlobal(
    'fetch',
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(raw);
      const reqInit = init as RequestInit | undefined;
      const headers = new Headers(reqInit?.headers);
      const body = reqInit?.body;
      calls.push({
        url: raw,
        method: (reqInit?.method ?? 'GET').toUpperCase(),
        form:
          body instanceof URLSearchParams
            ? body
            : typeof body === 'string'
              ? new URLSearchParams(body)
              : null,
        authorization: headers.get('authorization'),
      });
      return handler(url, reqInit);
    },
  );
  return calls;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const adaPerson = {
  resourceName: 'people/c1',
  names: [{ displayName: 'Ada Lovelace', metadata: { primary: true } }],
  birthdays: [{ date: { year: 1815, month: 12, day: 10 }, metadata: { primary: true } }],
};
const leapPerson = {
  resourceName: 'people/c2',
  names: [{ displayName: 'Leap Baby' }],
  birthdays: [{ date: { month: 2, day: 29 } }],
};
const noBirthdayPerson = {
  resourceName: 'people/c3',
  names: [{ displayName: 'No Birthday' }],
};

/* -------------------------------------------------------------------------- */
/* pure parsing                                                               */
/* -------------------------------------------------------------------------- */

describe('parseGoogleBirthdays', () => {
  it('extracts name and birthday, preferring primary entries', () => {
    expect(
      parseGoogleBirthdays({
        resourceName: 'people/c1',
        names: [
          { displayName: 'Nickname' },
          { displayName: 'Ada Lovelace', metadata: { primary: true } },
        ],
        birthdays: [
          { date: { month: 1, day: 1 }, metadata: {} },
          { date: { year: 1815, month: 12, day: 10 }, metadata: { primary: true } },
        ],
      }),
    ).toEqual({
      resourceName: 'people/c1',
      displayName: 'Ada Lovelace',
      birthYear: 1815,
      birthMonth: 12,
      birthDay: 10,
    });
  });

  it('keeps month and day when no birth year is given, including Feb 29', () => {
    expect(parseGoogleBirthdays(leapPerson)).toEqual({
      resourceName: 'people/c2',
      displayName: 'Leap Baby',
      birthYear: null,
      birthMonth: 2,
      birthDay: 29,
    });
  });

  it('falls through an invalid primary birthday to the next valid one', () => {
    const parsed = parseGoogleBirthdays({
      resourceName: 'people/c4',
      names: [{ displayName: 'Fallthrough' }],
      birthdays: [
        { date: { month: 2, day: 30 }, metadata: { primary: true } },
        { date: { month: 4, day: 31 } },
        { date: { month: 7, day: 4 } },
      ],
    });
    expect(parsed).toMatchObject({ birthMonth: 7, birthDay: 4, birthYear: null });
  });

  it('returns null for missing name, missing resourceName, or no valid date', () => {
    expect(parseGoogleBirthdays(noBirthdayPerson)).toBeNull();
    expect(parseGoogleBirthdays({ resourceName: '', names: [{ displayName: 'X' }] })).toBeNull();
    expect(
      parseGoogleBirthdays({ resourceName: 'people/c5', names: [], birthdays: [{ date: { month: 1, day: 1 } }] }),
    ).toBeNull();
    expect(
      parseGoogleBirthdays({ resourceName: 'people/c6', names: [{ displayName: 'X' }], birthdays: [{ date: { month: 13, day: 1 } }] }),
    ).toBeNull();
  });
});

describe('parsePeopleConnections', () => {
  it('dedupes by resourceName and returns the next page token', () => {
    const payload = {
      connections: [adaPerson, { ...adaPerson, dates: undefined }, leapPerson, noBirthdayPerson],
      nextPageToken: 'page-2',
    };
    const parsed = parsePeopleConnections(payload);
    expect(parsed.contacts.map((c) => c.resourceName)).toEqual(['people/c1', 'people/c2']);
    expect(parsed.nextPageToken).toBe('page-2');
  });

  it('returns empty results for a malformed payload', () => {
    expect(parsePeopleConnections(null)).toEqual({ contacts: [], nextPageToken: null });
    expect(parsePeopleConnections({ connections: 'nope' })).toEqual({ contacts: [], nextPageToken: null });
  });
});

/* -------------------------------------------------------------------------- */
/* OAuth URL / PKCE / HTTP layer                                              */
/* -------------------------------------------------------------------------- */

describe('Google OAuth protocol layer', () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'client-id.test';
    process.env.GOOGLE_CLIENT_SECRET = 'client-secret.test';
    resetEnvCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetEnvCache();
  });

  it('builds a consent URL with offline access, forced consent and S256 PKCE', () => {
    const verifier = 'verifier-123';
    const url = new URL(
      googleAuthorizeUrl({
        redirectUri: 'https://tasks.example.test/api/birthdays/google/callback',
        state: 'state-abc',
        codeChallenge: googlePkceChallenge(verifier),
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('client-id.test');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe(GOOGLE_OAUTH_SCOPES);
    expect(url.searchParams.get('scope')).toContain(GOOGLE_CONTACTS_SCOPE);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('include_granted_scopes')).toBe('true');
    expect(url.searchParams.get('state')).toBe('state-abc');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(googlePkceChallenge(verifier));
    expect(url.searchParams.get('code_challenge')).not.toBe(verifier);
  });

  it('rejects building a URL when client credentials are missing', () => {
    delete process.env.GOOGLE_CLIENT_ID;
    resetEnvCache();
    expect(() =>
      googleAuthorizeUrl({ redirectUri: 'http://x/cb', state: 's', codeChallenge: 'c' }),
    ).toThrow('GOOGLE_CLIENT_ID');
  });

  it('trims whitespace around client credentials', async () => {
    process.env.GOOGLE_CLIENT_ID = '  client-id.padded \n';
    process.env.GOOGLE_CLIENT_SECRET = ' client-secret.padded\n ';
    resetEnvCache();
    expect(googleClientCredentials()).toEqual({
      clientId: 'client-id.padded',
      clientSecret: 'client-secret.padded',
    });
    const url = new URL(
      googleAuthorizeUrl({ redirectUri: 'http://localhost/cb', state: 's', codeChallenge: 'c' }),
    );
    expect(url.searchParams.get('client_id')).toBe('client-id.padded');
    const calls = stubFetch(() => json({ access_token: 'a', expires_in: 3600 }));
    await exchangeGoogleCode({ code: 'c', redirectUri: 'http://localhost/cb', codeVerifier: 'v' });
    expect(calls[0]?.form?.get('client_secret')).toBe('client-secret.padded');
  });

  it('treats a blank credential as not configured', () => {
    process.env.GOOGLE_CLIENT_SECRET = '   ';
    resetEnvCache();
    expect(googleClientCredentials()).toBeNull();
    expect(() =>
      googleAuthorizeUrl({ redirectUri: 'http://x/cb', state: 's', codeChallenge: 'c' }),
    ).toThrow('GOOGLE_CLIENT_ID');
  });

  it('reports the OAuth error code and status when the token endpoint refuses', async () => {
    stubFetch(() => json({ error: 'invalid_client', error_description: 'Unauthorized' }, 401));
    const error = await exchangeGoogleCode({
      code: 'c',
      redirectUri: 'http://x/cb',
      codeVerifier: 'v',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleOAuthError);
    expect(error).toMatchObject({ status: 401, errorCode: 'invalid_client' });
    const message = (error as GoogleOAuthError).message;
    expect(message).toContain('401');
    expect(message).toContain('invalid_client');
    expect(message).toContain('Unauthorized');
  });

  it('paginates connections until nextPageToken is empty', async () => {
    const calls = stubFetch((url) => {
      const token = url.searchParams.get('pageToken');
      if (!token) {
        return json({ connections: [adaPerson, noBirthdayPerson], nextPageToken: 'p2' });
      }
      expect(token).toBe('p2');
      return json({ connections: [leapPerson, adaPerson] });
    });

    const result = await fetchGoogleConnections('access-1');
    expect(result.birthdays.map((c) => c.resourceName)).toEqual(['people/c1', 'people/c2']);
    expect(result.scanned).toBe(4);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.authorization).toBe('Bearer access-1');
    expect(new URL(calls[0]!.url).searchParams.get('personFields')).toBe('names,birthdays');
    expect(new URL(calls[0]!.url).searchParams.get('pageSize')).toBe('1000');
  });

  it('surfaces a People API error with its status', async () => {
    stubFetch(() => json({ error: { message: 'Quota exceeded' } }, 429));
    await expect(fetchGoogleConnections('access-1')).rejects.toMatchObject({
      name: 'GoogleApiError',
      status: 429,
      message: expect.stringContaining('Quota exceeded'),
    });
  });

  it('stops when Google keeps returning a next page token past the bound', async () => {
    let page = 0;
    stubFetch(() => {
      page += 1;
      return json({ connections: [], nextPageToken: `p${page}` });
    });
    await expect(fetchGoogleConnections('access-1')).rejects.toThrow('more than 50 pages');
    expect(page).toBe(50);
  });

  it('treats an access token response without access_token as an error', async () => {
    const calls = stubFetch(() => json({ token_type: 'Bearer' }));
    const { exchangeGoogleCode } = await import('@/server/birthdays/google');
    await expect(
      exchangeGoogleCode({ code: 'c', redirectUri: 'http://x/cb', codeVerifier: 'v' }),
    ).rejects.toThrow('did not include an access token');
    expect(calls[0]?.form?.get('code_verifier')).toBe('v');
    expect(calls[0]?.form?.get('client_id')).toBe('client-id.test');
    expect(calls[0]?.form?.get('client_secret')).toBe('client-secret.test');
    expect(calls[0]?.form?.get('grant_type')).toBe('authorization_code');
  });
});

/* -------------------------------------------------------------------------- */
/* service layer against a temp database                                      */
/* -------------------------------------------------------------------------- */

describe('Google OAuth state cookie', () => {
  const payload = {
    state: 'state-token',
    codeVerifier: 'verifier-token',
    userId: 'user-1',
    redirectUri: 'http://localhost:3000/api/birthdays/google/callback',
    expiresAtMs: 1_000_000_000_000,
  };

  it('round-trips a fresh encrypted payload', () => {
    const cookie = encryptField(JSON.stringify(payload));
    expect(parseGoogleOAuthState(cookie, payload.expiresAtMs - 1)).toEqual(payload);
  });

  it('rejects an expired payload at the boundary', () => {
    const cookie = encryptField(JSON.stringify(payload));
    expect(parseGoogleOAuthState(cookie, payload.expiresAtMs)).toBeNull();
  });

  it('rejects a missing, tampered, malformed or incomplete cookie', () => {
    expect(parseGoogleOAuthState(undefined, 0)).toBeNull();
    expect(parseGoogleOAuthState('0.abc.def.ghi', 0)).toBeNull();
    expect(parseGoogleOAuthState(encryptField('not json'), 0)).toBeNull();
    const { userId: _userId, ...missingUser } = payload;
    expect(parseGoogleOAuthState(encryptField(JSON.stringify(missingUser)), 0)).toBeNull();
  });

  it('keeps the state cookie lifetime short', () => {
    expect(GOOGLE_OAUTH_STATE_TTL_SECONDS).toBe(600);
  });
});

describe('Google Contacts sync and projection', () => {
  let file = '';
  let userId = '';
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const original = { ...process.env };

  beforeEach(async () => {
    file = await useTempDatabase();
    process.env.GOOGLE_CLIENT_ID = 'client-id.test';
    process.env.GOOGLE_CLIENT_SECRET = 'client-secret.test';
    resetEnvCache();
    userId = newId();
    const db = getDb();
    await db.insert(user).values({
      id: userId,
      name: 'Google Tester',
      email: `${userId}@example.test`,
      emailVerified: true,
      timezone: 'UTC',
      createdAt: new Date(now),
      updatedAt: new Date(now),
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetEnvCache();
    await disposeTempDatabase(file);
  });

  interface GoogleState {
    tokenCalls: number;
    refreshToken?: string | null;
    peoplePages?: (pageToken: string | null) => Response;
    revokeOk?: boolean;
    profile?: { sub: string; email: string; name?: string };
  }

  function googleBackend(state: GoogleState) {
    return stubFetch((url, init) => {
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
        state.tokenCalls += 1;
        const form = new URLSearchParams(String((init as RequestInit | undefined)?.body ?? ''));
        if (form.get('grant_type') === 'refresh_token') {
          return json({
            access_token: `refreshed-token-${state.tokenCalls}`,
            expires_in: 3600,
            token_type: 'Bearer',
            scope: GOOGLE_OAUTH_SCOPES,
          });
        }
        return json({
          access_token: `access-token-${state.tokenCalls}`,
          expires_in: 3600,
          token_type: 'Bearer',
          refresh_token:
            state.refreshToken === undefined || state.refreshToken === null
              ? undefined
              : state.refreshToken,
          scope: GOOGLE_OAUTH_SCOPES,
        });
      }
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/revoke') {
        return new Response(null, { status: state.revokeOk === false ? 500 : 200 });
      }
      if (url.hostname === 'openidconnect.googleapis.com') {
        return json(state.profile ?? { sub: 'google-sub-1', email: 'me@example.com', name: 'Me' });
      }
      if (url.hostname === 'people.googleapis.com') {
        return state.peoplePages
          ? state.peoplePages(url.searchParams.get('pageToken'))
          : json({ connections: [] });
      }
      throw new Error(`unexpected fetch ${url.toString()}`);
    });
  }

  async function connect(state?: Partial<GoogleState>) {
    const backend: GoogleState = {
      tokenCalls: 0,
      refreshToken: 'refresh-1',
      peoplePages: () => json({ connections: [adaPerson, leapPerson] }),
      ...state,
    };
    const calls = googleBackend(backend);
    const result = await completeGoogleOAuth({
      userId,
      code: 'auth-code',
      redirectUri: 'http://localhost:3000/api/birthdays/google/callback',
      codeVerifier: 'verifier',
      now,
    });
    return { result, backend, calls };
  }

  async function accountRows() {
    return getDb().select().from(googleContactAccounts).where(eq(googleContactAccounts.userId, userId));
  }

  async function birthdayRows() {
    return getDb().select().from(googleContactBirthdays).where(eq(googleContactBirthdays.userId, userId));
  }

  async function calendarRows() {
    return getDb().select().from(calendars).where(eq(calendars.id, birthdayCalendarId(userId)));
  }

  async function eventRows() {
    return getDb()
      .select()
      .from(calendarEvents)
      .where(eq(calendarEvents.calendarId, birthdayCalendarId(userId)));
  }

  it('completes OAuth, stores encrypted tokens and reports the connection', async () => {
    const { result, calls } = await connect();
    expect(result).toEqual({ accountId: expect.any(String), email: 'me@example.com' });

    const tokenCall = calls.find((c) => c.url.includes('/token'))!;
    expect(tokenCall.form?.get('code')).toBe('auth-code');
    expect(tokenCall.form?.get('code_verifier')).toBe('verifier');
    expect(tokenCall.form?.get('redirect_uri')).toBe('http://localhost:3000/api/birthdays/google/callback');

    const [row] = await accountRows();
    expect(row).toMatchObject({
      id: result.accountId,
      userId,
      googleSub: 'google-sub-1',
      email: 'me@example.com',
      enabled: true,
      contactsLastSyncStatus: 'idle',
      contactsConsecutiveFailures: 0,
      deletedAtMs: null,
    });
    expect(row!.refreshTokenEncrypted).not.toContain('refresh-1');
    expect(row!.accessTokenEncrypted).not.toContain('access-token-1');
    expect(row!.accessTokenExpiresAtMs).toBe(now + 3600_000);

    const overview = await getBirthdaysOverview(userId, now);
    expect(overview.google).toEqual({
      configured: true,
      connected: true,
      email: 'me@example.com',
    });
    expect(overview.accounts).toEqual([
      expect.objectContaining({
        accountId: result.accountId,
        provider: 'google',
        username: 'me@example.com',
        serverUrl: 'Google Contacts',
        count: 0,
      }),
    ]);
  });

  it('syncs birthdays, projects yearly events and diffs later changes', async () => {
    const { result, calls } = await connect();
    calls.length = 0;

    const first = await syncGoogleAccount(result.accountId, now);
    expect(first).toMatchObject({
      status: 'success',
      accountLabel: 'Google Contacts (me@example.com)',
      contacts: 2,
      birthdays: 2,
      created: 2,
      updated: 0,
      removed: 0,
    });
    // Valid cached access token: no token endpoint call during sync.
    expect(calls.filter((c) => c.url.includes('/token'))).toHaveLength(0);
    expect(calls.every((c) => c.authorization === 'Bearer access-token-1')).toBe(true);

    const rows = await birthdayRows();
    expect(rows.map((r) => ({ name: r.displayName, y: r.birthYear, m: r.birthMonth, d: r.birthDay })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'Ada Lovelace', y: 1815, m: 12, d: 10 },
      { name: 'Leap Baby', y: null, m: 2, d: 29 },
    ]);

    const [cal] = await calendarRows();
    expect(cal).toMatchObject(providerLocalCal());

    const events = await eventRows();
    expect(events).toHaveLength(2);
    const adaEvent = events.find((e) => e.summary === "Ada Lovelace's birthday")!;
    expect(adaEvent).toMatchObject({
      isAllDay: true,
      startDate: nextBirthdayOccurrence(12, 10, todayIn('UTC'), 'UTC').date,
      rrule: expect.stringContaining('FREQ=YEARLY'),
    });

    const overview = await getBirthdaysOverview(userId, now);
    expect(overview.birthdays).toHaveLength(2);
    expect(overview.birthdays.find((b) => b.displayName === 'Ada Lovelace')).toMatchObject({
      birthYear: 1815,
      birthMonth: 12,
      birthDay: 10,
    });
    expect(overview.accounts[0]?.count).toBe(2);
    expect(overview.accounts[0]?.contactsLastSyncStatus).toBe('success');

    // Second sync: Ada's name changes, Leap Baby disappears, a new birthday appears.
    vi.unstubAllGlobals();
    googleBackend({
      tokenCalls: 0,
      peoplePages: () =>
        json({
          connections: [
            {
              ...adaPerson,
              names: [{ displayName: 'Ada King', metadata: { primary: true } }],
            },
            {
              resourceName: 'people/c9',
              names: [{ displayName: 'Grace Hopper' }],
              birthdays: [{ date: { year: 1906, month: 12, day: 9 } }],
            },
          ],
        }),
    });
    const second = await syncGoogleAccount(result.accountId, now + 60_000);
    expect(second).toMatchObject({
      status: 'success',
      contacts: 2,
      birthdays: 2,
      created: 1,
      updated: 1,
      removed: 1,
    });
    const names = (await birthdayRows()).map((r) => r.displayName).sort();
    expect(names).toEqual(['Ada King', 'Grace Hopper']);
  });

  it('refreshes an expired access token and stores the new one', async () => {
    const { result, calls } = await connect();
    const db = getDb();
    await db
      .update(googleContactAccounts)
      .set({ accessTokenExpiresAtMs: now - 1 })
      .where(eq(googleContactAccounts.id, result.accountId));
    calls.length = 0;

    const outcome = await syncGoogleAccount(result.accountId, now);
    expect(outcome.status).toBe('success');
    const refreshCall = calls.find((c) => c.url.includes('/token'))!;
    expect(refreshCall.form?.get('grant_type')).toBe('refresh_token');
    expect(refreshCall.form?.get('refresh_token')).toBe('refresh-1');

    const [row] = await accountRows();
    expect(row?.accessTokenExpiresAtMs).toBe(now + 3600_000);
    expect(calls.find((c) => c.url.includes('people.googleapis.com'))?.authorization).toBe(
      'Bearer refreshed-token-2', // token call 1 was connect's code exchange
    );
  });

  it('retries once with a forced refresh when the People API answers 401', async () => {
    const { result } = await connect();
    let peopleCalls = 0;
    let tokenCalls = 0;
    vi.unstubAllGlobals();
    const calls = stubFetch((url, init) => {
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
        tokenCalls += 1;
        const form = new URLSearchParams(String((init as RequestInit | undefined)?.body ?? ''));
        expect(form.get('grant_type')).toBe('refresh_token');
        return json({ access_token: 'retry-token', expires_in: 3600, token_type: 'Bearer' });
      }
      if (url.hostname === 'people.googleapis.com') {
        peopleCalls += 1;
        if (peopleCalls === 1) return json({ error: { message: 'Invalid Credentials' } }, 401);
        return json({ connections: [adaPerson] });
      }
      throw new Error(`unexpected fetch ${url.toString()}`);
    });

    const outcome = await syncGoogleAccount(result.accountId, now + 10);
    expect(outcome).toMatchObject({ status: 'success', birthdays: 1 });
    expect(peopleCalls).toBe(2);
    expect(tokenCalls).toBe(1);
    const peopleRequests = calls.filter((c) => c.url.includes('people.googleapis.com'));
    expect(peopleRequests[0]?.authorization).toBe('Bearer access-token-1');
    expect(peopleRequests[1]?.authorization).toBe('Bearer retry-token');
  });

  it('records a failure with backoff counter, then resets on success', async () => {
    const { result } = await connect();
    vi.unstubAllGlobals();
    googleBackend({
      tokenCalls: 0,
      peoplePages: () => json({ error: { message: 'Quota exceeded' } }, 429),
    });

    const failed = await syncGoogleAccount(result.accountId, now + 30_000);
    expect(failed).toMatchObject({
      status: 'error',
      accountLabel: 'Google Contacts (me@example.com)',
      contacts: 0,
      birthdays: 0,
    });
    if (failed.status !== 'error') throw new Error('expected an error outcome');
    expect(failed.error).toContain('Quota exceeded');

    let [row] = await accountRows();
    expect(row).toMatchObject({
      contactsLastSyncStatus: 'error',
      contactsConsecutiveFailures: 1,
      contactsLastSyncAtMs: now + 30_000,
    });
    expect(row?.contactsLastError).toContain('Quota exceeded');

    // Backoff: the account is not due until the doubled interval passes.
    expect(await syncAllDueContacts(now + 30_000 + 30 * 60_000)).toEqual([]);
    // A failure summary never leaks the refresh token.
    expect(row?.contactsLastError).not.toContain('refresh-1');

    vi.unstubAllGlobals();
    googleBackend({ tokenCalls: 0, peoplePages: () => json({ connections: [adaPerson] }) });
    const recovered = await syncGoogleAccount(result.accountId, now + 31_000);
    expect(recovered.status).toBe('success');
    [row] = await accountRows();
    expect(row).toMatchObject({
      contactsLastSyncStatus: 'success',
      contactsLastError: null,
      contactsConsecutiveFailures: 0,
    });
  });

  it('runs from the scheduler only when due and supports the bulk sync', async () => {
    const { result } = await connect();
    vi.unstubAllGlobals();
    googleBackend({ tokenCalls: 0, peoplePages: () => json({ connections: [adaPerson] }) });

    // Never synced → due.
    const first = await syncAllDueContacts(now);
    expect(first).toEqual([
      expect.objectContaining({
        accountId: result.accountId,
        status: 'success',
        birthdays: 1,
      }),
    ]);
    // Default interval is 60 minutes: not due one minute later.
    expect(await syncAllDueContacts(now + 60_000)).toEqual([]);
    // 61 minutes later it is due again.
    const later = await syncAllDueContacts(now + 61 * 60_000);
    expect(later).toHaveLength(1);
    expect(later[0]).toMatchObject({ status: 'success', created: 0, removed: 0 });

    const bulk = await syncAllGoogleContactsForUser(userId, now + 130 * 60_000);
    expect(bulk).toHaveLength(1);
  });

  it('disconnect removes the account and birthdays, deletes the calendar and revokes the token', async () => {
    const { result } = await connect();
    vi.unstubAllGlobals();
    const calls = googleBackend({ tokenCalls: 0, peoplePages: () => json({ connections: [adaPerson] }) });
    await syncGoogleAccount(result.accountId, now);
    expect(await birthdayRows()).toHaveLength(1);
    expect(await calendarRows()).toHaveLength(1);
    calls.length = 0;

    const { disconnected } = await disconnectGoogleAccount(userId, now + 1000);
    expect(disconnected).toBe(true);
    expect(await accountRows()).toHaveLength(0);
    expect(await birthdayRows()).toHaveLength(0);
    expect(await calendarRows()).toHaveLength(0);
    const revoke = calls.find((c) => c.url.includes('/revoke'))!;
    expect(revoke.method).toBe('POST');
    expect(revoke.url).toContain('token=refresh-1');

    const overview = await getBirthdaysOverview(userId, now + 2000);
    expect(overview.google).toEqual({ configured: true, connected: false, email: null });
    expect(overview.accounts).toEqual([]);

    // Second disconnect is a no-op.
    expect(await disconnectGoogleAccount(userId, now + 3000)).toEqual({ disconnected: false });
  });

  it('reconnecting replaces the single connection and keeps a refresh token Google omits', async () => {
    const first = await connect();
    vi.unstubAllGlobals();
    googleBackend({
      tokenCalls: 0,
      refreshToken: null,
      profile: { sub: 'google-sub-2', email: 'second@example.com' },
    });
    const second = await completeGoogleOAuth({
      userId,
      code: 'auth-code-2',
      redirectUri: 'http://localhost:3000/api/birthdays/google/callback',
      codeVerifier: 'verifier-2',
      now: now + 5000,
    });
    expect(second).toEqual({ accountId: first.result.accountId, email: 'second@example.com' });
    const rows = await accountRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ googleSub: 'google-sub-2', email: 'second@example.com' });
    // Refresh token preserved from the first connect (decryptable, not empty).
    expect(rows[0]?.refreshTokenEncrypted).not.toBe('');
    expect(rows[0]?.refreshTokenEncrypted).not.toContain('refresh-1');
  });

  it('fails clearly when Google returns no refresh token on first connect', async () => {
    googleBackend({ tokenCalls: 0, refreshToken: null, peoplePages: () => json({ connections: [] }) });
    await expect(
      completeGoogleOAuth({
        userId,
        code: 'auth-code',
        redirectUri: 'http://localhost:3000/api/birthdays/google/callback',
        codeVerifier: 'verifier',
        now,
      }),
    ).rejects.toThrow('Google did not return a refresh token');
    expect(await accountRows()).toHaveLength(0);
  });

  it('does not fetch paginated data when the access token is invalid and refresh fails', async () => {
    const { result } = await connect();
    vi.unstubAllGlobals();
    stubFetch((url, init) => {
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
        const form = new URLSearchParams(String((init as RequestInit | undefined)?.body ?? ''));
        if (form.get('grant_type') === 'refresh_token') {
          return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
        }
        return json({ access_token: 'x', expires_in: 3600 });
      }
      return json({ error: { message: 'Invalid Credentials' } }, 401);
    });
    await getDb()
      .update(googleContactAccounts)
      .set({ accessTokenExpiresAtMs: now - 1 })
      .where(eq(googleContactAccounts.id, result.accountId));

    const outcome = await syncGoogleAccount(result.accountId, now);
    if (outcome.status !== 'error') throw new Error('expected an error outcome');
    expect(outcome.error).toContain('Token has been expired or revoked');
    expect(await calendarRows()).toHaveLength(0);
  });

  it('identifies a refused code exchange and carries Google’s reason', async () => {
    stubFetch(() => json({ error: 'invalid_client', error_description: 'Unauthorized' }, 401));
    const error = await completeGoogleOAuth({
      userId,
      code: 'auth-code',
      redirectUri: 'http://localhost:3000/api/birthdays/google/callback',
      codeVerifier: 'verifier',
      now,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleConnectError);
    expect((error as GoogleConnectError).stage).toBe('token_exchange');
    const failure = classifyGoogleConnectFailure(error);
    expect(failure.reason).toBe('token_exchange_failed');
    expect(failure.detail).toContain('401');
    expect(failure.detail).toContain('invalid_client');
    expect(failure.detail).toContain('Unauthorized');
    expect(failure.detail).not.toContain('client-secret.test');
    expect(await accountRows()).toHaveLength(0);
  });

  it('reports a profile lookup failure after the code was accepted', async () => {
    stubFetch((url) => {
      if (url.hostname === 'oauth2.googleapis.com') {
        return json({ access_token: 'a', expires_in: 3600, refresh_token: 'r' });
      }
      return json({ error: { message: 'Backend Error' } }, 503);
    });
    const error = await completeGoogleOAuth({
      userId,
      code: 'auth-code',
      redirectUri: 'http://localhost:3000/api/birthdays/google/callback',
      codeVerifier: 'verifier',
      now,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleConnectError);
    expect((error as GoogleConnectError).stage).toBe('profile');
    const failure = classifyGoogleConnectFailure(error);
    expect(failure.reason).toBe('profile_failed');
    expect(failure.detail).toContain('503');
    expect(failure.detail).toContain('Backend Error');
    expect(await accountRows()).toHaveLength(0);
  });

  it('classifies a missing refresh token without repeating the message', async () => {
    googleBackend({ tokenCalls: 0, refreshToken: null, peoplePages: () => json({ connections: [] }) });
    const error = await completeGoogleOAuth({
      userId,
      code: 'auth-code',
      redirectUri: 'http://localhost:3000/api/birthdays/google/callback',
      codeVerifier: 'verifier',
      now,
    }).catch((e: unknown) => e);
    expect(classifyGoogleConnectFailure(error)).toEqual({ reason: 'no_refresh_token', detail: '' });
  });

  it('scrubs the client secret, caps the detail, and hides storage errors', () => {
    process.env.GOOGLE_CLIENT_SECRET = '  client-secret.test  ';
    resetEnvCache();
    const error = new GoogleConnectError(
      'token_exchange',
      `Google token exchange failed (400): invalid_grant client-secret.test ${'x'.repeat(400)}`,
    );
    const failure = classifyGoogleConnectFailure(error);
    expect(failure.reason).toBe('token_exchange_failed');
    expect(failure.detail).not.toContain('client-secret.test');
    expect(failure.detail).toContain('***');
    expect(failure.detail.length).toBeLessThanOrEqual(200);
    expect(failure.detail.endsWith('…')).toBe(true);
    expect(
      classifyGoogleConnectFailure(new GoogleConnectError('store', 'sqlite: /data/tasktick.db locked')),
    ).toEqual({ reason: 'store_failed', detail: '' });
    expect(classifyGoogleConnectFailure(new Error('boom'))).toEqual({
      reason: 'exchange_failed',
      detail: '',
    });
  });
});

/** Field set for the derived calendar, kept in one place across assertions. */
function providerLocalCal() {
  return { name: 'Birthdays', provider: 'local', readOnly: true, isVisible: true, showInTasks: false, deletedAtMs: null };
}
