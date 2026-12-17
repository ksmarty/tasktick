/**
 * Google OAuth redirect target (public: Google's redirect carries no session
 * cookie of ours). Verifies state against the encrypted cookie, exchanges the
 * code, stores the connection, syncs once, then returns to Settings.
 */
import { NextResponse } from 'next/server';
import { getEnv } from '@/lib/env';
import { useSecureCookiesFor } from '@/lib/auth-cookie';
import { safeEqual } from '@/server/crypto';
import {
  GOOGLE_OAUTH_COOKIE_PATH,
  GOOGLE_OAUTH_STATE_COOKIE,
  parseGoogleOAuthState,
} from '@/server/birthdays/google-oauth-state';
import { getSessionUser, publicBaseUrl, route } from '@/server/http';
import {
  classifyGoogleConnectFailure,
  completeGoogleOAuth,
  GoogleConnectError,
  syncGoogleAccount,
} from '@/server/services/google-contacts';
import { ensureSyncScheduler } from '@/server/services/scheduler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function finish(req: Parameters<typeof publicBaseUrl>[0], params: Record<string, string>, clearCookie = true): NextResponse {
  const url = new URL('/settings/integrations', publicBaseUrl(req));
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = NextResponse.redirect(url, 303);
  if (clearCookie) {
    res.cookies.set(GOOGLE_OAUTH_STATE_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: useSecureCookiesFor({
        url: req.url,
        forwardedProto: req.headers.get('x-forwarded-proto'),
        appUrl: getEnv().APP_URL,
      }),
      path: GOOGLE_OAUTH_COOKIE_PATH,
      maxAge: 0,
    });
  }
  return res;
}

export const GET = route(
  async ({ req }) => {
    const url = new URL(req.url);
    const googleError = url.searchParams.get('error');
    if (googleError) {
      // `access_denied` is the user pressing Cancel on Google's consent screen.
      return finish(req, {
        google: 'error',
        googleError: googleError === 'access_denied' ? 'cancelled' : 'denied',
      });
    }
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code || !state) {
      return finish(req, { google: 'error', googleError: 'missing_code' });
    }

    const payload = parseGoogleOAuthState(req.cookies.get(GOOGLE_OAUTH_STATE_COOKIE)?.value);
    if (!payload) {
      return finish(req, { google: 'error', googleError: 'state_expired' });
    }
    if (!safeEqual(state, payload.state)) {
      return finish(req, { google: 'error', googleError: 'state_mismatch' });
    }
    const sessionUser = await getSessionUser(req);
    if (!sessionUser || sessionUser.id !== payload.userId) {
      return finish(req, { google: 'error', googleError: 'session' });
    }

    let accountId: string;
    try {
      const connected = await completeGoogleOAuth({
        userId: payload.userId,
        code,
        redirectUri: payload.redirectUri,
        codeVerifier: payload.codeVerifier,
      });
      accountId = connected.accountId;
    } catch (error) {
      const failure = classifyGoogleConnectFailure(error);
      const cause = error instanceof GoogleConnectError ? (error.cause ?? error) : error;
      console.warn(
        '[birthdays] Google OAuth callback failed:',
        failure.reason,
        cause instanceof Error ? cause.message : cause,
      );
      return finish(
        req,
        failure.detail
          ? { google: 'error', googleError: failure.reason, googleDetail: failure.detail }
          : { google: 'error', googleError: failure.reason },
      );
    }

    // First sync right away so birthdays appear without another click; a
    // failure is recorded on the account and shown in Settings.
    try {
      await syncGoogleAccount(accountId);
    } catch (error) {
      console.warn('[birthdays] initial Google Contacts sync failed:', error);
    }
    try {
      await ensureSyncScheduler();
    } catch (error) {
      console.warn('[birthdays] could not start the sync scheduler:', error);
    }
    return finish(req, { google: 'connected' });
  },
  { auth: false },
);
