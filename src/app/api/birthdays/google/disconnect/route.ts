/**
 * Disconnects the signed-in user's Google Contacts connection: removes the
 * stored tokens and synced birthdays, re-projects the calendar, and revokes
 * the refresh token at Google on a best-effort basis.
 */
import { ok, route } from '@/server/http';
import { disconnectGoogleAccount } from '@/server/services/google-contacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = route(async ({ user }) => {
  const { disconnected } = await disconnectGoogleAccount(user.id);
  return ok({ disconnected });
});
