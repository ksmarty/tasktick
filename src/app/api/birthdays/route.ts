/**
 * Birthdays from contacts: list upcoming birthdays and their sync sources.
 */
import { ok, route } from '@/server/http';
import { getBirthdaysOverview } from '@/server/services/birthdays';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = route(async ({ user }) => ok(await getBirthdaysOverview(user.id)));
