/**
 * Shared constants for the Google Contacts OAuth handshake (state cookie).
 */
import { AUTH_COOKIE_PREFIX } from '@/lib/auth-cookie';
import { decryptField } from '@/server/crypto';

export const GOOGLE_OAUTH_STATE_COOKIE = `${AUTH_COOKIE_PREFIX}.google-oauth-state`;
export const GOOGLE_OAUTH_COOKIE_PATH = '/api/birthdays/google';
export const GOOGLE_OAUTH_STATE_TTL_SECONDS = 600;

export interface GoogleOAuthStatePayload {
  state: string;
  codeVerifier: string;
  userId: string;
  redirectUri: string;
  expiresAtMs: number;
}

/**
 * Decrypts and validates the state cookie set by the connect route. Returns
 * null for a missing, tampered, malformed, or expired cookie; every failure
 * maps to the same `state_expired` callback result so a caller learns nothing
 * about which check failed.
 */
export function parseGoogleOAuthState(
  value: string | undefined,
  now: number = Date.now(),
): GoogleOAuthStatePayload | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(decryptField(value)) as Partial<GoogleOAuthStatePayload>;
    if (
      typeof parsed.state !== 'string' ||
      typeof parsed.codeVerifier !== 'string' ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.redirectUri !== 'string' ||
      typeof parsed.expiresAtMs !== 'number'
    ) {
      return null;
    }
    if (parsed.expiresAtMs <= now) return null;
    return parsed as GoogleOAuthStatePayload;
  } catch {
    return null;
  }
}
