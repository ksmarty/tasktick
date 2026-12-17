/**
 * Birthdays from contacts.
 *
 * Two sources feed the same two outputs:
 *   - CardDAV contacts mirrored from a CalDAV account (`birthdays`), and
 *   - Google Contacts linked with OAuth (`google_contact_birthdays`).
 *
 * Both are read as one list in the overview and projected as yearly all-day
 * events in a derived, read-only local calendar named "Birthdays".
 *
 * The projection is deterministic: one calendar id per user, one event id per
 * birthday row. Every reconciliation rewrites only what changed, so the
 * calendar is always exactly a function of the two birthday tables.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { addDaysToDateOnly, todayIn } from '@/lib/dates';
import { googleContactsConfigured } from '@/lib/env';
import { decryptField, newId } from '@/server/crypto';
import { getDb } from '@/server/db';
import {
  birthdays,
  calendarEvents,
  calendars,
  caldavAccounts,
  googleContactAccounts,
  googleContactBirthdays,
} from '@/server/db/schema';
import { withTransaction } from '@/server/db/transaction';
import { redactSecret } from '@/server/caldav/errors';
import { getSettings } from '@/server/repos/settings';
import { fetchCardDavContacts } from '@/server/birthdays/carddav';
import { parseBirthdayContacts } from '@/server/birthdays/vcard';

export interface BirthdayDto {
  id: string;
  displayName: string;
  birthYear: number | null;
  birthMonth: number;
  birthDay: number;
  /** Next occurrence, YYYY-MM-DD in the user's timezone. */
  nextOccurrence: string;
  daysAway: number;
  /** Age the person turns on the next occurrence; null when the year is unknown. */
  turningAge: number | null;
}

export interface BirthdaySourceDto {
  accountId: string;
  /** The CardDAV username or the Google account email. */
  username: string;
  /** The CalDAV server URL, or `Google Contacts` for a Google source. */
  serverUrl: string;
  contactsLastSyncAtMs: number | null;
  contactsLastSyncStatus: string;
  contactsLastError: string | null;
  count: number;
  provider: 'caldav' | 'google';
}

export interface GoogleContactsStatusDto {
  /** True when GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set on the server. */
  configured: boolean;
  connected: boolean;
  email: string | null;
}

export interface BirthdaysOverview {
  birthdays: BirthdayDto[];
  accounts: BirthdaySourceDto[];
  google: GoogleContactsStatusDto;
  showBirthdaysInTasks: boolean;
}

export type ContactsSyncOutcome =
  | {
      accountId: string;
      userId: string;
      accountLabel: string;
      status: 'success';
      contacts: number;
      birthdays: number;
      created: number;
      updated: number;
      removed: number;
    }
  | {
      accountId: string;
      userId: string;
      accountLabel: string;
      status: 'error';
      error: string;
      contacts: number;
      birthdays: number;
      created: number;
      updated: number;
      removed: number;
    }
  | {
      accountId: string;
      userId: string;
      accountLabel: string;
      status: 'skipped';
      reason: string;
      contacts: number;
      birthdays: number;
      created: number;
      updated: number;
      removed: number;
    };

/** Deterministic id of the derived birthday calendar for a user. */
export function birthdayCalendarId(userId: string): string {
  return `birthdays:${userId}`;
}

/** Deterministic event id for one birthday row. */
export function birthdayEventId(birthdayId: string): string {
  return `bday:${birthdayId}`;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Next occurrence of a month/day on or after `today` (YYYY-MM-DD in `zone`).
 *
 * Feb 29 falls on Feb 28 in non-leap years, matching the
 * `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1` projection rule.
 */
export function nextBirthdayOccurrence(
  month: number,
  day: number,
  today: string,
  zone: string,
): { date: string; daysAway: number } {
  const todayYear = Number(today.slice(0, 4));
  const base = DateTime.fromFormat(today, 'yyyy-MM-dd', { zone }).startOf('day');
  let fallback: string | null = null;
  for (const year of [todayYear, todayYear + 1]) {
    const actualDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
    const candidate = DateTime.fromObject({ year, month, day: actualDay }, { zone });
    if (!candidate.isValid) continue;
    const dateStr = candidate.toFormat('yyyy-MM-dd');
    fallback = dateStr;
    if (dateStr >= today) {
      const daysAway = Math.round(candidate.startOf('day').diff(base, 'days').days);
      return { date: dateStr, daysAway };
    }
  }
  return { date: fallback ?? today, daysAway: 0 };
}

/** Recurrence rule for the yearly all-day birthday event. */
function birthdayRrule(month: number, day: number): string {
  return month === 2 && day === 29 ? 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1' : 'FREQ=YEARLY';
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Upcoming birthdays for the user, soonest first, with their sync sources. */
export async function getBirthdaysOverview(userId: string, now: number = Date.now()): Promise<BirthdaysOverview> {
  const db = getDb();
  const settings = await getSettings(userId);
  const zone = settings.timezone;
  const today = todayIn(zone);

  const rows = await db.select().from(birthdays).where(eq(birthdays.userId, userId));
  const accounts = await db
    .select()
    .from(caldavAccounts)
    .where(and(eq(caldavAccounts.userId, userId), isNull(caldavAccounts.deletedAtMs)));
  const googleRows = await db
    .select()
    .from(googleContactBirthdays)
    .where(eq(googleContactBirthdays.userId, userId));
  const googleAccounts = await db
    .select()
    .from(googleContactAccounts)
    .where(
      and(
        eq(googleContactAccounts.userId, userId),
        isNull(googleContactAccounts.deletedAtMs),
      ),
    );

  const counts = new Map<string, number>();
  const googleCounts = new Map<string, number>();

  const toDto = (row: {
    id: string;
    displayName: string;
    birthYear: number | null;
    birthMonth: number;
    birthDay: number;
  }): BirthdayDto => {
    const next = nextBirthdayOccurrence(row.birthMonth, row.birthDay, today, zone);
    const turningAge =
      row.birthYear === null ? null : Number(next.date.slice(0, 4)) - row.birthYear;
    return {
      id: row.id,
      displayName: row.displayName,
      birthYear: row.birthYear,
      birthMonth: row.birthMonth,
      birthDay: row.birthDay,
      nextOccurrence: next.date,
      daysAway: next.daysAway,
      turningAge,
    };
  };

  const items: BirthdayDto[] = rows.map((row) => {
    counts.set(row.accountId, (counts.get(row.accountId) ?? 0) + 1);
    return toDto(row);
  });
  for (const row of googleRows) {
    googleCounts.set(row.googleAccountId, (googleCounts.get(row.googleAccountId) ?? 0) + 1);
    items.push(toDto(row));
  }
  items.sort((a, b) => {
    if (a.daysAway !== b.daysAway) return a.daysAway - b.daysAway;
    return a.displayName.localeCompare(b.displayName);
  });

  const sources: BirthdaySourceDto[] = accounts.map((account) => ({
    accountId: account.id,
    username: account.username,
    serverUrl: account.serverUrl,
    contactsLastSyncAtMs: account.contactsLastSyncAtMs,
    contactsLastSyncStatus: account.contactsLastSyncStatus,
    contactsLastError: account.contactsLastError,
    count: counts.get(account.id) ?? 0,
    provider: 'caldav',
  }));
  for (const account of googleAccounts) {
    sources.push({
      accountId: account.id,
      username: account.email,
      serverUrl: 'Google Contacts',
      contactsLastSyncAtMs: account.contactsLastSyncAtMs,
      contactsLastSyncStatus: account.contactsLastSyncStatus,
      contactsLastError: account.contactsLastError,
      count: googleCounts.get(account.id) ?? 0,
      provider: 'google',
    });
  }

  return {
    birthdays: items,
    accounts: sources,
    google: {
      configured: googleContactsConfigured(),
      connected: googleAccounts.length > 0,
      email: googleAccounts[0]?.email ?? null,
    },
    showBirthdaysInTasks: settings.showBirthdaysInTasks,
  };
}

/* -------------------------------------------------------------------------- */
/* projection: birthdays → read-only "Birthdays" local calendar               */
/* -------------------------------------------------------------------------- */

interface DesiredEvent {
  id: string;
  uid: string;
  summary: string;
  description: string | null;
  startDate: string;
  endDate: string;
  rrule: string;
}

/** The fields the derived calendar needs from either birthday table. */
interface BirthdayFields {
  id: string;
  displayName: string;
  birthYear: number | null;
  birthMonth: number;
  birthDay: number;
}

function desiredEventFor(row: BirthdayFields, today: string, zone: string): DesiredEvent {
  const next = nextBirthdayOccurrence(row.birthMonth, row.birthDay, today, zone);
  return {
    id: birthdayEventId(row.id),
    uid: `birthday-${row.id}@tasktick`,
    summary: `${row.displayName}'s birthday`,
    description: row.birthYear === null ? null : `Born in ${row.birthYear}`,
    startDate: next.date,
    endDate: addDaysToDateOnly(next.date, 1, zone),
    rrule: birthdayRrule(row.birthMonth, row.birthDay),
  };
}

/**
 * Rewrites the derived birthday calendar so its events are exactly the
 * user's birthday rows from every source (and removes it when there are none).
 */
export async function reconcileBirthdayCalendar(userId: string, now: number = Date.now()): Promise<void> {
  const db = getDb();
  const settings = await getSettings(userId);
  const zone = settings.timezone;
  const showInTasks = settings.showBirthdaysInTasks;
  const today = todayIn(zone);
  const calendarId = birthdayCalendarId(userId);
  const caldavRows = await db.select().from(birthdays).where(eq(birthdays.userId, userId));
  const googleRows = await db
    .select()
    .from(googleContactBirthdays)
    .where(eq(googleContactBirthdays.userId, userId));
  const rows: BirthdayFields[] = [...caldavRows, ...googleRows];

  await withTransaction(async (tx) => {
    if (rows.length === 0) {
      await tx.delete(calendarEvents).where(eq(calendarEvents.calendarId, calendarId));
      await tx.delete(calendars).where(eq(calendars.id, calendarId));
      return;
    }

    const [existingCalendar] = await tx
      .select()
      .from(calendars)
      .where(eq(calendars.id, calendarId))
      .limit(1);
    if (!existingCalendar) {
      await tx.insert(calendars).values({
        id: calendarId,
        userId,
        name: 'Birthdays',
        description: 'Birthdays from your synced contacts',
        color: 'pink',
        timezone: zone,
        provider: 'local',
        isVisible: true,
        showInTasks,
        isDefault: false,
        readOnly: true,
        sortOrder: 'zz',
        defaultReminders: null,
        createdAt: now,
        updatedAt: now,
        deletedAtMs: null,
      });
    } else if (
      existingCalendar.deletedAtMs !== null ||
      !existingCalendar.readOnly ||
      existingCalendar.showInTasks !== showInTasks
    ) {
      await tx
        .update(calendars)
        .set({ deletedAtMs: null, readOnly: true, showInTasks, updatedAt: now })
        .where(eq(calendars.id, calendarId));
    }

    const desired = rows.map((row) => desiredEventFor(row, today, zone));
    const existing = await tx
      .select()
      .from(calendarEvents)
      .where(eq(calendarEvents.calendarId, calendarId));
    const existingById = new Map(existing.map((event) => [event.id, event]));
    const desiredIds = new Set(desired.map((event) => event.id));

    for (const event of desired) {
      const previous = existingById.get(event.id);
      if (!previous) {
        await tx.insert(calendarEvents).values({
          id: event.id,
          userId,
          calendarId,
          uid: event.uid,
          summary: event.summary,
          description: event.description,
          startDate: event.startDate,
          endDate: event.endDate,
          isAllDay: true,
          timezone: zone,
          rrule: event.rrule,
          status: 'confirmed',
          transparency: 'transparent',
          syncProvider: 'local',
          syncState: 'synced',
          externalUid: event.uid,
          createdAt: now,
          updatedAt: now,
          deletedAtMs: null,
        });
        continue;
      }
      const changed =
        previous.summary !== event.summary ||
        previous.description !== event.description ||
        previous.startDate !== event.startDate ||
        previous.endDate !== event.endDate ||
        previous.rrule !== event.rrule ||
        previous.isAllDay !== true ||
        previous.deletedAtMs !== null ||
        previous.timezone !== zone;
      if (changed) {
        await tx
          .update(calendarEvents)
          .set({
            summary: event.summary,
            description: event.description,
            startDate: event.startDate,
            endDate: event.endDate,
            rrule: event.rrule,
            isAllDay: true,
            timezone: zone,
            deletedAtMs: null,
            updatedAt: now,
          })
          .where(eq(calendarEvents.id, event.id));
      }
    }

    const staleIds = existing
      .filter((event) => !desiredIds.has(event.id))
      .map((event) => event.id);
    if (staleIds.length > 0) {
      await tx.delete(calendarEvents).where(inArray(calendarEvents.id, staleIds));
    }
  });
}

/* -------------------------------------------------------------------------- */
/* CardDAV sync                                                               */
/* -------------------------------------------------------------------------- */

function emptyCounts() {
  return { contacts: 0, birthdays: 0, created: 0, updated: 0, removed: 0 };
}

async function recordContactsFailure(
  accountId: string,
  now: number,
  message: string,
): Promise<void> {
  const db = getDb();
  await db
    .update(caldavAccounts)
    .set({
      contactsLastSyncAtMs: now,
      contactsLastSyncStatus: 'error',
      contactsLastError: message,
      contactsConsecutiveFailures: sql`${caldavAccounts.contactsConsecutiveFailures} + 1`,
    })
    .where(eq(caldavAccounts.id, accountId));
}

/** Prefixes `NAME` on plain-address labels so Apple's "Name ⏎ email" reads cleanly. */
function accountLabelOf(username: string, serverUrl: string): string {
  const label = username.trim() || serverUrl;
  return label.length > 80 ? `${label.slice(0, 77)}…` : label;
}

/**
 * Pulls one account's contacts over CardDAV and updates `birthdays` + the
 * derived calendar. Never throws for expected failures — they are recorded on
 * the account row and returned as `status: 'error'`.
 */
/**
 * Drops the birthdays synced from an account and rewrites the derived calendar.
 * Called when a CalDAV account is removed, since neither the soft-delete path
 * nor a stale projection would otherwise clear its birthdays.
 */
export async function removeBirthdaysForAccount(
  userId: string,
  accountId: string,
  now: number = Date.now(),
): Promise<void> {
  const db = getDb();
  await db
    .delete(birthdays)
    .where(and(eq(birthdays.userId, userId), eq(birthdays.accountId, accountId)));
  await reconcileBirthdayCalendar(userId, now);
}

export async function syncAccountContacts(
  accountId: string,
  now: number = Date.now(),
): Promise<ContactsSyncOutcome> {
  const db = getDb();
  const [account] = await db
    .select()
    .from(caldavAccounts)
    .where(eq(caldavAccounts.id, accountId))
    .limit(1);

  if (!account || account.deletedAtMs !== null) {
    return {
      accountId,
      userId: account?.userId ?? '',
      accountLabel: account ? accountLabelOf(account.username, account.serverUrl) : '',
      status: 'skipped',
      reason: 'account not found',
      ...emptyCounts(),
    };
  }
  const label = accountLabelOf(account.username, account.serverUrl);
  if (!account.enabled) {
    return {
      accountId,
      userId: account.userId,
      accountLabel: label,
      status: 'skipped',
      reason: 'account disabled',
      ...emptyCounts(),
    };
  }

  let password: string;
  try {
    password = decryptField(account.passwordEncrypted);
  } catch (error) {
    const message = `Could not decrypt the stored password: ${describeError(error)}`;
    await recordContactsFailure(account.id, now, message);
    return {
      accountId,
      userId: account.userId,
      accountLabel: label,
      status: 'error',
      error: message,
      ...emptyCounts(),
    };
  }

  try {
    const set = await fetchCardDavContacts({
      serverUrl: account.serverUrl,
      username: account.username,
      password,
    });

    const parsed: {
      addressbookHref: string;
      href: string;
      uid: string | null;
      displayName: string;
      birthYear: number | null;
      birthMonth: number;
      birthDay: number;
    }[] = [];
    const seen = new Set<string>();
    for (const resource of set.contacts) {
      if (seen.has(resource.href)) continue;
      const contacts = parseBirthdayContacts(resource.vcard);
      const birthday = contacts[0];
      if (!birthday) continue;
      seen.add(resource.href);
      parsed.push({
        addressbookHref: resource.addressbookHref,
        href: resource.href,
        uid: birthday.uid,
        displayName: birthday.displayName,
        birthYear: birthday.birthYear,
        birthMonth: birthday.birthMonth,
        birthDay: birthday.birthDay,
      });
    }

    let created = 0;
    let updated = 0;
    let removed = 0;

    await withTransaction(async (tx) => {
      const existing = await tx
        .select()
        .from(birthdays)
        .where(eq(birthdays.accountId, account.id));
      const byHref = new Map(existing.map((row) => [row.href, row]));

      for (const item of parsed) {
        const previous = byHref.get(item.href);
        byHref.delete(item.href);
        if (!previous) {
          await tx.insert(birthdays).values({
            id: newId(),
            userId: account.userId,
            accountId: account.id,
            addressbookHref: item.addressbookHref,
            href: item.href,
            uid: item.uid,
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
          previous.addressbookHref !== item.addressbookHref ||
          previous.uid !== item.uid ||
          previous.displayName !== item.displayName ||
          previous.birthYear !== item.birthYear ||
          previous.birthMonth !== item.birthMonth ||
          previous.birthDay !== item.birthDay;
        if (!changed) continue;
        await tx
          .update(birthdays)
          .set({
            addressbookHref: item.addressbookHref,
            uid: item.uid,
            displayName: item.displayName,
            birthYear: item.birthYear,
            birthMonth: item.birthMonth,
            birthDay: item.birthDay,
            updatedAt: now,
          })
          .where(eq(birthdays.id, previous.id));
        updated += 1;
      }

      for (const stale of byHref.values()) {
        await tx.delete(birthdays).where(eq(birthdays.id, stale.id));
        removed += 1;
      }

      await tx
        .update(caldavAccounts)
        .set({
          contactsLastSyncAtMs: now,
          contactsLastSyncStatus: 'success',
          contactsLastError: null,
          contactsConsecutiveFailures: 0,
          updatedAt: now,
        })
        .where(eq(caldavAccounts.id, account.id));
    });

    await reconcileBirthdayCalendar(account.userId, now);

    return {
      accountId: account.id,
      userId: account.userId,
      accountLabel: label,
      status: 'success',
      contacts: set.contacts.length,
      birthdays: parsed.length,
      created,
      updated,
      removed,
    };
  } catch (error) {
    const message = redactSecret(describeError(error), password);
    await recordContactsFailure(account.id, now, message);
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

/** User-triggered sync of every CalDAV account they own. */
export async function syncAllContactsForUser(
  userId: string,
  now: number = Date.now(),
): Promise<ContactsSyncOutcome[]> {
  const db = getDb();
  const accounts = await db
    .select()
    .from(caldavAccounts)
    .where(and(eq(caldavAccounts.userId, userId), isNull(caldavAccounts.deletedAtMs)));
  const outcomes: ContactsSyncOutcome[] = [];
  for (const account of accounts) {
    outcomes.push(await syncAccountContacts(account.id, now));
  }
  return outcomes;
}
