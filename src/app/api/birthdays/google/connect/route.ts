/**
 * Starts the Google Contacts OAuth flow.
 *
 * Binds a single-use state cookie (encrypted payload holding the PKCE verifier
 * and the requesting user) to the browser, then redirects to Google's consent
 * screen. The callback route reads and clears this cookie.
 */
import { NextResponse } from 'next/server';
import { getEnv, googleContactsConfigured } from '@/lib/env';
import { useSecureCookiesFor } from '@/lib/auth-cookie';
import {
  googleAuthorizeUrl,
  googlePkceChallenge,
} from '@/server/birthdays/google';
import {
  GOOGLE_OAUTH_COOKIE_PATH,
  GOOGLE_OAUTH_STATE_COOKIE,
  GOOGLE_OAUTH_STATE_TTL_SECONDS,
  type GoogleOAuthStatePayload,
} from '@/server/birthdays/google-oauth-state';
import { encryptField, randomToken } from '@/server/crypto';
import { publicBaseUrl, route } from '@/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function settingsErrorUrl(req: Parameters<typeof publicBaseUrl>[0], reason: string): URL {
  const url = new URL('/settings/integrations', publicBaseUrl(req));
  url.searchParams.set('google', 'error');
  url.searchParams.set('googleError', reason);
  return url;
}

export const GET = route(async ({ user, req }) => {
  if (!googleContactsConfigured()) {
    return NextResponse.redirect(settingsErrorUrl(req, 'not_configured'), 303);
  }

  const state = randomToken(24);
  const codeVerifier = randomToken(48);
  const redirectUri = new URL('/api/birthdays/google/callback', publicBaseUrl(req)).toString();
  const payload: GoogleOAuthStatePayload = {
    state,
    codeVerifier,
    userId: user.id,
    redirectUri,
    expiresAtMs: Date.now() + GOOGLE_OAUTH_STATE_TTL_SECONDS * 1000,
  };

  const authorizeUrl = googleAuthorizeUrl({
    redirectUri,
    state,
    codeChallenge: googlePkceChallenge(codeVerifier),
  });
  const res = NextResponse.redirect(authorizeUrl, 303);
  res.cookies.set(GOOGLE_OAUTH_STATE_COOKIE, encryptField(JSON.stringify(payload)), {
    httpOnly: true,
    sameSite: 'lax',
    secure: useSecureCookiesFor({
      url: req.url,
      forwardedProto: req.headers.get('x-forwarded-proto'),
      appUrl: getEnv().APP_URL,
    }),
    path: GOOGLE_OAUTH_COOKIE_PATH,
    maxAge: GOOGLE_OAUTH_STATE_TTL_SECONDS,
  });
  return res;
});
