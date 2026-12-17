/**
 * Birthdays from contacts: vCard parsing, CardDAV fetch, and the projection into
 * the derived read-only "Birthdays" calendar, against a real migrated SQLite file.
 */
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { todayIn } from '@/lib/dates';
import { getDb } from '@/server/db';
import { birthdays, caldavAccounts, calendarEvents, calendars } from '@/server/db/schema';
import { parseBirthdayContacts, parseBday } from '@/server/birthdays/vcard';
import {
  cardDavCandidates,
  contactsServerUrl,
  fetchCardDavContacts,
} from '@/server/birthdays/carddav';
import {
  birthdayCalendarId,
  getBirthdaysOverview,
  nextBirthdayOccurrence,
  reconcileBirthdayCalendar,
  removeBirthdaysForAccount,
  syncAccountContacts,
} from '@/server/services/birthdays';
import { updateSettings } from '@/server/repos/settings';
import { syncAllDueContacts } from '@/server/sync/scheduler';
import { disposeTempDatabase, seedAccount, useTempDatabase, type SeededAccount } from './sync-helpers';

/* -------------------------------------------------------------------------- */
/* CardDAV XML stubs                                                          */
/* -------------------------------------------------------------------------- */

function multistatus(responses: string): Response {
  return new Response(
    `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
${responses}
</D:multistatus>`,
    { status: 207, headers: { 'content-type': 'application/xml; charset=utf-8' } },
  );
}

function principalResponse(): Response {
  return multistatus(`
  <D:response>
    <D:href>/123/principal/</D:href>
    <D:propstat>
      <D:prop>
        <D:current-user-principal><D:href>/123/principal/</D:href></D:current-user-principal>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`);
}

function homeResponse(): Response {
  return multistatus(`
  <D:response>
    <D:href>/123/principal/</D:href>
    <D:propstat>
      <D:prop>
        <C:addressbook-home-set><D:href>/123/</D:href></C:addressbook-home-set>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`);
}

function addressbooksResponse(): Response {
  return multistatus(`
  <D:response>
    <D:href>/123/</D:href>
    <D:propstat>
      <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/123/card/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>
        <D:displayname>Contacts</D:displayname>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`);
}

function vcardResponse(href: string, vcard: string, etag = '"1"'): string {
  return `
  <D:response>
    <D:href>${href}</D:href>
    <D:propstat>
      <D:prop>
        <D:getetag>${etag}</D:getetag>
        <C:address-data>${vcard}</C:address-data>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

function reportResponse(contactPaths: { path: string; vcard: string }[]): Response {
  return multistatus(contactPaths.map((c) => vcardResponse(c.path, c.vcard)).join('\n'));
}

interface ContactFixture {
  path: string;
  vcard: string;
}

function vcardFor(name: string, extra: string[] = []): string {
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `FN:${name}`,
    ...extra,
    'END:VCARD',
  ].join('\n');
}

/** A fetch stub routing CardDAV discovery and REPORT requests. */
function cardDavFetch(contacts: ContactFixture[], opts: { failStatus?: number } = {}) {
  const calls: { method: string; url: string }[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    calls.push({ method, url });
    if (opts.failStatus) {
      return new Response('nope', { status: opts.failStatus });
    }
    const path = new URL(url).pathname;
    if (method === 'PROPFIND') {
      if (path === '/.well-known/carddav') return principalResponse();
      if (path === '/123/principal/') return homeResponse();
      if (path === '/123/') return addressbooksResponse();
      return new Response('not found', { status: 404 });
    }
    if (method === 'REPORT' && path === '/123/card/') {
      return reportResponse(contacts);
    }
    return new Response('unexpected', { status: 500 });
  };
  return { impl: impl as unknown as typeof fetch, calls };
}

/* -------------------------------------------------------------------------- */
/* vCard parsing                                                              */
/* -------------------------------------------------------------------------- */

describe('parseBirthdayContacts', () => {
  it('reads FN and BDAY from a plain vCard 3.0 card', () => {
    const contacts = parseBirthdayContacts(
      ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Ada Lovelace', 'UID:ada-1', 'BDAY:1815-12-10', 'END:VCARD'].join('\r\n'),
    );
    expect(contacts).toEqual([
      { uid: 'ada-1', displayName: 'Ada Lovelace', birthYear: 1815, birthMonth: 12, birthDay: 10 },
    ]);
  });

  it('treats Apple --MM-DD with X-APPLE-OMIT-YEAR as a yearless birthday', () => {
    const contacts = parseBirthdayContacts(
      [
        'BEGIN:VCARD',
        'VERSION:4.0',
        'FN:Grace Hopper',
        'BDAY;X-APPLE-OMIT-YEAR=1604:--12-09',
        'END:VCARD',
      ].join('\r\n'),
    );
    expect(contacts[0]).toMatchObject({ displayName: 'Grace Hopper', birthYear: null, birthMonth: 12, birthDay: 9 });
  });

  it('drops a 1604 year even when BDAY is written in full', () => {
    const contacts = parseBirthdayContacts(
      ['BEGIN:VCARD', 'VERSION:3.0', 'FN:No Year', 'BDAY:1604-02-29', 'END:VCARD'].join('\r\n'),
    );
    expect(contacts[0]).toMatchObject({ birthYear: null, birthMonth: 2, birthDay: 29 });
  });

  it('unfolds continuation lines and falls back to N when FN is missing', () => {
    const folded = ['BEGIN:VCARD', 'FN:Ada Love', ' lace', 'BDAY:1815-12-10', 'END:VCARD'].join('\r\n');
    expect(parseBirthdayContacts(folded)[0]).toMatchObject({
      displayName: 'Ada Lovelace',
      birthYear: 1815,
      birthMonth: 12,
      birthDay: 10,
    });

    const fromN = ['BEGIN:VCARD', 'N:Lovelace;Ada;;;', 'BDAY:1815-12-10', 'END:VCARD'].join('\r\n');
    expect(parseBirthdayContacts(fromN)[0]).toMatchObject({ displayName: 'Ada Lovelace' });
  });

  it('skips cards with no usable BDAY and skips invalid dates', () => {
    expect(parseBday('garbage')).toBeNull();
    expect(parseBday('1999-02-30')).toBeNull();
    const contacts = parseBirthdayContacts(
      ['BEGIN:VCARD', 'FN:No Birthday', 'END:VCARD'].join('\r\n'),
    );
    expect(contacts).toEqual([]);
  });

  it('parses multiple vCards in one payload', () => {
    const text = [
      vcardFor('One', ['BDAY:1990-01-01']),
      vcardFor('Two', ['BDAY:1991-02-02']),
    ].join('\n');
    expect(parseBirthdayContacts(text).map((c) => c.displayName)).toEqual(['One', 'Two']);
  });
});

/* -------------------------------------------------------------------------- */
/* Dates                                                                      */
/* -------------------------------------------------------------------------- */

describe('nextBirthdayOccurrence', () => {
  it('returns today with zero days away when the birthday is today', () => {
    expect(nextBirthdayOccurrence(12, 16, '2026-12-16', 'UTC')).toEqual({ date: '2026-12-16', daysAway: 0 });
  });

  it('counts days into next year across the year boundary', () => {
    expect(nextBirthdayOccurrence(1, 2, '2026-12-30', 'UTC')).toEqual({ date: '2027-01-02', daysAway: 3 });
  });

  it('maps Feb 29 to Feb 28 in a non-leap year and to Feb 29 in a leap year', () => {
    expect(nextBirthdayOccurrence(2, 29, '2026-02-27', 'UTC')).toEqual({ date: '2026-02-28', daysAway: 1 });
    expect(nextBirthdayOccurrence(2, 29, '2027-03-01', 'UTC')).toEqual({ date: '2028-02-29', daysAway: 365 });
  });
});

/* -------------------------------------------------------------------------- */
/* CardDAV                                                                     */
/* -------------------------------------------------------------------------- */

describe('contactsServerUrl', () => {
  it('maps iCloud calendar hosts to the contacts host, keeping everything else', () => {
    expect(contactsServerUrl('https://caldav.icloud.com')).toBe('https://contacts.icloud.com');
    expect(contactsServerUrl('https://p07-caldav.icloud.com')).toBe('https://contacts.icloud.com');
    expect(contactsServerUrl('https://caldav.example.test')).toBe('https://caldav.example.test');
  });

  it('offers a carddav.* sibling only for caldav.* hosts', () => {
    expect(cardDavCandidates('https://caldav.icloud.com')).toEqual(['https://contacts.icloud.com']);
    expect(cardDavCandidates('https://caldav.example.test')).toEqual([
      'https://caldav.example.test',
      'https://carddav.example.test',
    ]);
  });
});

describe('fetchCardDavContacts', () => {
  it('discovers the addressbook and pulls every vCard over REPORT', async () => {
    const contacts = [
      { path: '/123/card/ada.vcf', vcard: vcardFor('Ada Lovelace', ['BDAY:1815-12-10']) },
      { path: '/123/card/grace.vcf', vcard: vcardFor('Grace Hopper', ['BDAY:--12-09']) },
    ];
    const { impl, calls } = cardDavFetch(contacts);
    const set = await fetchCardDavContacts(
      { serverUrl: 'https://caldav.example.test', username: 'u', password: 'p' },
      { fetchImpl: impl },
    );
    expect(set.addressbooks).toEqual([{ href: 'https://caldav.example.test/123/card/', displayName: 'Contacts' }]);
    expect(set.contacts).toHaveLength(2);
    expect(set.contacts.map((c) => c.href)).toEqual([
      'https://caldav.example.test/123/card/ada.vcf',
      'https://caldav.example.test/123/card/grace.vcf',
    ]);
    expect(calls.some((c) => c.method === 'REPORT' && c.url.endsWith('/123/card/'))).toBe(true);
  });

  it('does not retry another host after 401', async () => {
    const { impl, calls } = cardDavFetch([], { failStatus: 401 });
    await expect(
      fetchCardDavContacts(
        { serverUrl: 'https://caldav.example.test', username: 'u', password: 'p' },
        { fetchImpl: impl },
      ),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Service + projection                                                       */
/* -------------------------------------------------------------------------- */

describe('birthday sync and projection', () => {
  let file = '';
  let account: SeededAccount;

  beforeEach(async () => {
    file = await useTempDatabase();
    account = await seedAccount({ username: 'kyle@example.test' });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await disposeTempDatabase(file);
  });

  async function calendarRows() {
    return getDb().select().from(calendars).where(eq(calendars.id, birthdayCalendarId(account.userId)));
  }

  async function eventRows() {
    return getDb()
      .select()
      .from(calendarEvents)
      .where(eq(calendarEvents.calendarId, birthdayCalendarId(account.userId)));
  }

  async function accountRow() {
    const [row] = await getDb()
      .select()
      .from(caldavAccounts)
      .where(eq(caldavAccounts.id, account.accountId));
    return row;
  }

  const ada = { path: '/123/card/ada.vcf', vcard: vcardFor('Ada Lovelace', ['UID:ada', 'BDAY:1815-12-10']) };
  const leap = { path: '/123/card/leap.vcf', vcard: vcardFor('Leap Baby', ['UID:leap', 'BDAY:--02-29']) };

  it('syncs contacts, stores birthdays and projects a read-only yearly calendar', async () => {
    const { impl } = cardDavFetch([ada, leap]);
    vi.stubGlobal('fetch', impl);

    const outcome = await syncAccountContacts(account.accountId, Date.UTC(2026, 11, 16));
    expect(outcome).toMatchObject({ status: 'success', contacts: 2, birthdays: 2, created: 2, updated: 0, removed: 0 });

    const rows = await getDb().select().from(birthdays).where(eq(birthdays.userId, account.userId));
    expect(rows).toHaveLength(2);

    const [cal] = await calendarRows();
    expect(cal).toMatchObject({ name: 'Birthdays', provider: 'local', readOnly: true, isVisible: true, showInTasks: false, deletedAtMs: null });

    const events = await eventRows();
    expect(events).toHaveLength(2);
    const adaEvent = events.find((e) => e.summary === "Ada Lovelace's birthday")!;
    const leapEvent = events.find((e) => e.summary === "Leap Baby's birthday")!;
    const expectedStart = nextBirthdayOccurrence(12, 10, todayIn('UTC'), 'UTC').date;
    expect(adaEvent).toMatchObject({
      isAllDay: true,
      transparency: 'transparent',
      rrule: 'FREQ=YEARLY',
      description: 'Born in 1815',
      startDate: expectedStart,
    });
    expect(leapEvent).toMatchObject({
      isAllDay: true,
      transparency: 'transparent',
      rrule: 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1',
      description: null,
    });
    expect(adaEvent.endDate! > adaEvent.startDate!).toBe(true);

    const row = await accountRow();
    expect(row.contactsLastSyncStatus).toBe('success');
    expect(row.contactsLastSyncAtMs).toBe(Date.UTC(2026, 11, 16));
  });

  it('is idempotent on re-sync, then updates and removes changed contacts', async () => {
    vi.stubGlobal('fetch', cardDavFetch([ada, leap]).impl);
    await syncAccountContacts(account.accountId, 1000);

    const again = await syncAccountContacts(account.accountId, 2000);
    expect(again).toMatchObject({ status: 'success', created: 0, updated: 0, removed: 0 });
    expect(await eventRows()).toHaveLength(2);

    const renamed = { ...ada, vcard: vcardFor('Ada Byron', ['UID:ada', 'BDAY:1815-12-10']) };
    vi.stubGlobal('fetch', cardDavFetch([renamed]).impl);
    const third = await syncAccountContacts(account.accountId, 3000);
    expect(third).toMatchObject({ status: 'success', contacts: 1, birthdays: 1, created: 0, updated: 1, removed: 1 });

    const events = await eventRows();
    expect(events).toHaveLength(1);
    expect(events[0]!.summary).toBe("Ada Byron's birthday");
  });

  it('records a failed fetch on the account without touching existing birthdays', async () => {
    vi.stubGlobal('fetch', cardDavFetch([ada]).impl);
    await syncAccountContacts(account.accountId, 1000);

    vi.stubGlobal('fetch', cardDavFetch([], { failStatus: 403 }).impl);
    const failed = await syncAccountContacts(account.accountId, 2000);
    expect(failed.status).toBe('error');
    expect(failed.status === 'error' ? failed.error : '').toMatch(/403|HTTP/i);

    const row = await accountRow();
    expect(row.contactsLastSyncStatus).toBe('error');
    expect(row.contactsLastError).toBeTruthy();
    expect(row.contactsConsecutiveFailures).toBe(1);

    const rows = await getDb().select().from(birthdays).where(eq(birthdays.userId, account.userId));
    expect(rows).toHaveLength(1);
    expect(await eventRows()).toHaveLength(1);
  });

  it('skips disabled accounts', async () => {
    await getDb()
      .update(caldavAccounts)
      .set({ enabled: false })
      .where(eq(caldavAccounts.id, account.accountId));
    const outcome = await syncAccountContacts(account.accountId, 1000);
    expect(outcome.status).toBe('skipped');
  });

  it('removes a user-calendar row and derived events when no birthdays remain', async () => {
    vi.stubGlobal('fetch', cardDavFetch([ada]).impl);
    await syncAccountContacts(account.accountId, 1000);
    expect(await calendarRows()).toHaveLength(1);

    // Fetch returns no birthday cards at all.
    vi.stubGlobal('fetch', cardDavFetch([{ path: '/123/card/x.vcf', vcard: vcardFor('No Birthday') }]).impl);
    const cleared = await syncAccountContacts(account.accountId, 2000);
    expect(cleared).toMatchObject({ status: 'success', birthdays: 0, removed: 1 });
    expect(await calendarRows()).toHaveLength(0);
    expect(await eventRows()).toHaveLength(0);
  });

  it('removes only the deleted account\'s birthdays and repairs the projection', async () => {
    vi.stubGlobal('fetch', cardDavFetch([ada]).impl);
    await syncAccountContacts(account.accountId, 1000);

    await removeBirthdaysForAccount(account.userId, account.accountId, 2000);
    const rows = await getDb().select().from(birthdays).where(eq(birthdays.userId, account.userId));
    expect(rows).toHaveLength(0);
    expect(await calendarRows()).toHaveLength(0);
    expect(await eventRows()).toHaveLength(0);
  });

  it('lists upcoming birthdays sorted soonest-first with turning age and days away', async () => {
    const { impl } = cardDavFetch([ada, leap]);
    vi.stubGlobal('fetch', impl);
    await syncAccountContacts(account.accountId, 1000);

    // The overview computes "today" from the clock in the user's timezone.
    const today = todayIn('UTC');
    const overview = await getBirthdaysOverview(account.userId);
    const adaView = overview.birthdays.find((b) => b.displayName === 'Ada Lovelace')!;
    const leapView = overview.birthdays.find((b) => b.displayName === 'Leap Baby')!;

    const expectedAda = nextBirthdayOccurrence(12, 10, today, 'UTC');
    expect(adaView.nextOccurrence).toBe(expectedAda.date);
    expect(adaView.daysAway).toBe(expectedAda.daysAway);
    expect(adaView.turningAge).toBe(Number(expectedAda.date.slice(0, 4)) - 1815);
    expect(leapView.turningAge).toBeNull();

    const days = overview.birthdays.map((b) => b.daysAway);
    expect(days).toEqual([...days].sort((a, b) => a - b));
    expect(overview.accounts).toEqual([
      expect.objectContaining({ accountId: account.accountId, username: 'kyle@example.test', count: 2 }),
    ]);
  });

  it('runs from the scheduler tick only when the account is due', async () => {
    vi.stubGlobal('fetch', cardDavFetch([ada]).impl);
    const t0 = Date.UTC(2026, 11, 16);
    const first = await syncAllDueContacts(t0);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ status: 'success', birthdays: 1 });

    // Interval is 15 minutes by default: one minute later the account is not due.
    expect(await syncAllDueContacts(t0 + 60_000)).toEqual([]);
    // Twenty minutes later it is due again.
    const later = await syncAllDueContacts(t0 + 20 * 60_000);
    expect(later).toHaveLength(1);
    expect(later[0]).toMatchObject({ status: 'success', removed: 0, created: 0 });
  });

  it('reconcile on an empty table removes a stale calendar', async () => {
    vi.stubGlobal('fetch', cardDavFetch([ada]).impl);
    await syncAccountContacts(account.accountId, 1000);
    expect(await calendarRows()).toHaveLength(1);
    await getDb().delete(birthdays).where(and(eq(birthdays.userId, account.userId), eq(birthdays.accountId, account.accountId)));
    await reconcileBirthdayCalendar(account.userId, 2000);
    expect(await calendarRows()).toHaveLength(0);
  });

  it('reflects the showBirthdaysInTasks setting on the Birthdays calendar and keeps it across syncs', async () => {
    vi.stubGlobal('fetch', cardDavFetch([ada]).impl);
    await syncAccountContacts(account.accountId, 1000);
    expect((await calendarRows())[0]!.showInTasks).toBe(false);
    expect((await getBirthdaysOverview(account.userId)).showBirthdaysInTasks).toBe(false);

    await updateSettings(account.userId, { showBirthdaysInTasks: true });
    expect((await getBirthdaysOverview(account.userId)).showBirthdaysInTasks).toBe(true);
    expect((await calendarRows())[0]!.showInTasks).toBe(true);

    // A later sync keeps the user's choice rather than resetting it to the default.
    await syncAccountContacts(account.accountId, 2000);
    expect((await calendarRows())[0]!.showInTasks).toBe(true);

    await updateSettings(account.userId, { showBirthdaysInTasks: false });
    expect((await calendarRows())[0]!.showInTasks).toBe(false);
  });

  it('applies the setting when the Birthdays calendar is created after the toggle', async () => {
    await updateSettings(account.userId, { showBirthdaysInTasks: true });
    vi.stubGlobal('fetch', cardDavFetch([ada]).impl);
    await syncAccountContacts(account.accountId, 1000);
    expect((await calendarRows())[0]!.showInTasks).toBe(true);
  });
});
