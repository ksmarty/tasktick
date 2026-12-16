/**
 * Sync birthdays from contacts on demand.
 *
 * Pulls contacts for one CalDAV account (`{ accountId }`) or every synced
 * source the user owns (CalDAV accounts and the Google Contacts connection),
 * then projects the result into the derived "Birthdays" calendar.
 */
import { and, eq } from 'drizzle-orm';
import { fail, ok, route } from '@/server/http';
import { getDb } from '@/server/db';
import { caldavAccounts } from '@/server/db/schema';
import { ensureSyncScheduler } from '@/server/services/scheduler';
import {
  getBirthdaysOverview,
  syncAccountContacts,
  syncAllContactsForUser,
  type ContactsSyncOutcome,
} from '@/server/services/birthdays';
import { syncAllGoogleContactsForUser } from '@/server/services/google-contacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const POST = route(async ({ user, req }) => {
  let accountId: string | null = null;
  try {
    const body = (await req.json()) as { accountId?: unknown } | null;
    if (typeof body?.accountId === 'string' && body.accountId.trim()) {
      accountId = body.accountId.trim();
    }
  } catch {
    // Empty or non-JSON body means "sync every account".
  }

  let outcomes: ContactsSyncOutcome[];
  if (accountId) {
    const db = getDb();
    const [account] = await db
      .select({ id: caldavAccounts.id })
      .from(caldavAccounts)
      .where(
        and(
          eq(caldavAccounts.id, accountId),
          eq(caldavAccounts.userId, user.id),
        ),
      )
      .limit(1);
    if (!account) return fail('CalDAV account not found', 404, 'not_found');
    outcomes = [await syncAccountContacts(account.id)];
  } else {
    outcomes = [
      ...(await syncAllContactsForUser(user.id)),
      ...(await syncAllGoogleContactsForUser(user.id)),
    ];
  }

  try {
    await ensureSyncScheduler();
  } catch (error) {
    console.warn('[birthdays] could not start the sync scheduler:', error);
  }

  const overview = await getBirthdaysOverview(user.id);
  return ok({ outcomes, ...overview });
});
