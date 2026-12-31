/**
 * Reminder dispatch.
 *
 * These run against a real migrated SQLite file rather than a mocked store,
 * because the interesting part is the *claim*: whether a second sweep over the
 * same due reminder sends again. A fake store would only be asserting itself.
 *
 * The instant every test works from is a fixed midday in UTC, so a habit
 * reminder of "720 minutes past local midnight" lands exactly on it and the
 * midnight-rollover path is exercised by moving `now` instead of by luck.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@/server/crypto';
import { getDb } from '@/server/db';
import { reminderDispatches, taskReminders, user } from '@/server/db/schema';
import { createCalendar, createEvent, updateCalendar } from '@/server/repos/calendars';
import { createHabit, checkIn } from '@/server/repos/habits';
import { getSettings, savePushSubscription, updateSettings } from '@/server/repos/settings';
import { createTask } from '@/server/repos/tasks';
import type { NotificationDeliveryOptions, NotificationPayload } from '@/server/services/notifications';
import {
  REMINDER_GRACE_MS,
  isDue,
  runReminderSweep,
} from '@/server/services/reminders';
import { HA_DELIVERY_FRESH_MS, registerHaDelivery } from '@/server/services/ha-delivery';
import { REMINDER_LINK_PATH, verifyReminderLink } from '@/server/reminder-link';
import { disposeTempDatabase, useTempDatabase } from './sync-helpers';

const ZONE = 'UTC';

/** 2026-05-12T12:00:00Z — a Tuesday, and the instant every case is measured from. */
const NOON = Date.UTC(2026, 4, 12, 12, 0, 0);
const NOON_MINUTE = 12 * 60;

let databaseFile: string;
let userId: string;

/** Records what a sweep would have delivered, in order. */
function recorder() {
  const sent: NotificationPayload[] = [];
  const options: (NotificationDeliveryOptions | undefined)[] = [];
  return {
    sent,
    options,
    deliver: async (_userId: string, payload: NotificationPayload, opts?: NotificationDeliveryOptions) => {
      sent.push(payload);
      options.push(opts);
    },
  };
}

/** A user with a settings row and a configured Apprise destination. */
async function seedUser(): Promise<string> {
  const db = getDb();
  const id = newId();
  await db.insert(user).values({
    id,
    name: 'Reminder Tester',
    email: `${id}@example.test`,
    emailVerified: true,
    timezone: ZONE,
  });
  // `getSettings` creates the row on demand; the destination is then configured,
  // because an account with no channel is deliberately left unclaimed.
  await getSettings(id);
  await updateSettings(id, { appriseUrl: 'https://apprise.example.test', appriseKey: 'gateway-key' });
  return id;
}

beforeEach(async () => {
  databaseFile = await useTempDatabase();
  userId = await seedUser();
});

afterEach(async () => {
  await disposeTempDatabase(databaseFile);
});

describe('the due window', () => {
  it('is due at exactly now and one millisecond earlier', () => {
    expect(isDue(NOON, NOON)).toBe(true);
    expect(isDue(NOON - 1, NOON)).toBe(true);
  });

  it('is not due in the future', () => {
    expect(isDue(NOON + 1, NOON)).toBe(false);
  });

  it('is stale at exactly one grace window old, and due one millisecond inside it', () => {
    expect(isDue(NOON - REMINDER_GRACE_MS, NOON)).toBe(false);
    expect(isDue(NOON - REMINDER_GRACE_MS + 1, NOON)).toBe(true);
  });
});

describe('all-day events', () => {
  it('bases a reminder on local midnight, so a 540-minute offset means 09:00', async () => {
    const calendar = await createCalendar(userId, { name: 'Holidays' }, ZONE);
    await createEvent(
      userId,
      { calendarId: calendar.id, summary: 'Provincial holiday', startDate: '2026-05-12', isAllDay: true, reminders: [540] },
      ZONE,
    );
    const rec = recorder();

    await runReminderSweep(Date.UTC(2026, 4, 12, 9, 0, 0), { deliver: rec.deliver });

    expect(rec.sent.map((payload) => payload.title)).toEqual(['Provincial holiday']);
  });

  it('opens the day and the event card, with no button to press', async () => {
    const calendar = await createCalendar(userId, { name: 'Holidays' }, ZONE);
    const event = await createEvent(
      userId,
      { calendarId: calendar.id, summary: 'Provincial holiday', startDate: '2026-05-12', isAllDay: true, reminders: [540] },
      ZONE,
    );
    const rec = recorder();

    await runReminderSweep(Date.UTC(2026, 4, 12, 9, 0, 0), { deliver: rec.deliver });

    expect(rec.sent).toHaveLength(1);
    expect(rec.sent[0]).toMatchObject({
      // The day comes through the link, so the card opens on the day the event is
      // actually on — an all-day event is not a "now" thing.
      url: `/calendar?date=2026-05-12&event=${event.id}`,
      actions: [],
      data: { source: 'event', sourceId: event.id },
    });
  });
});

describe('habits', () => {
  it('sends once, then reports the reminder as already claimed', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();

    const first = await runReminderSweep(NOON, { deliver: rec.deliver });
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
    expect(first.sent).toBe(1);

    const second = await runReminderSweep(NOON, { deliver: rec.deliver });
    expect(rec.sent).toHaveLength(1);
    expect(second.sent).toBe(0);
    expect(second.skipped).toBe(1);
  });

  it('opens the editor for the day the reminder belongs to, not the day it is read', async () => {
    const habit = await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toHaveLength(1);
    expect(rec.sent[0]).toMatchObject({
      url: `/habits?habit=${habit.id}`,
      tag: `habit-${habit.id}-2026-05-12`,
      actions: [{ action: 'complete', title: 'Check in' }],
      data: { source: 'habit', sourceId: habit.id, occurrenceKey: `2026-05-12:${NOON_MINUTE}` },
    });
  });

  it('does not remind on a day the schedule does not cover', async () => {
    // 2026-05-12 is a Tuesday (2); this habit only runs on Mondays.
    await createHabit(userId, { name: 'Monday only', frequency: 'custom', weekDays: [1], reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toEqual([]);
  });

  it('still sends a late-evening reminder whose tick lands after midnight', async () => {
    // 23:59 on the 12th, swept 30 seconds into the 13th: the reminder belongs to
    // yesterday's date, and a "today only" sweep would drop it every night.
    await createHabit(userId, { name: 'Wind down', frequency: 'daily', reminders: [23 * 60 + 59] }, ZONE);
    const rec = recorder();

    await runReminderSweep(Date.UTC(2026, 4, 13, 0, 0, 30), { deliver: rec.deliver });

    expect(rec.sent.map((payload) => payload.title)).toEqual(['Wind down']);
  });

  it('drops a reminder older than the grace window', async () => {
    await createHabit(userId, { name: 'Stale', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON + REMINDER_GRACE_MS + 1, { deliver: rec.deliver });

    expect(rec.sent).toEqual([]);
  });

  it('goes quiet for the day once the habit is checked in, and comes back the next day', async () => {
    const habit = await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();

    // Ticked off in the morning: the midday reminder has nothing left to ask for.
    await checkIn(userId, habit.id, { count: 1, date: '2026-05-12' }, ZONE);
    await runReminderSweep(NOON, { deliver: rec.deliver });
    expect(rec.sent).toEqual([]);

    // A new day is a new period, so the reminder is back.
    await runReminderSweep(NOON + 24 * 60 * 60 * 1000, { deliver: rec.deliver });
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
  });

  it('keeps reminding a count habit until its goal is met, not until anything is logged', async () => {
    const habit = await createHabit(
      userId,
      {
        name: 'Water',
        frequency: 'daily',
        goalType: 'count',
        goalTarget: 3,
        reminders: [NOON_MINUTE, NOON_MINUTE + 1, NOON_MINUTE + 2],
      },
      ZONE,
    );
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });
    expect(rec.sent).toHaveLength(1);

    // One of three: the day is not settled, so the next reminder still goes.
    await checkIn(userId, habit.id, { count: 1, date: '2026-05-12' }, ZONE);
    await runReminderSweep(NOON + 60_000, { deliver: rec.deliver });
    expect(rec.sent).toHaveLength(2);

    // Goal met: the day's last reminder has nothing left to ask for.
    await checkIn(userId, habit.id, { count: 3, date: '2026-05-12' }, ZONE);
    await runReminderSweep(NOON + 120_000, { deliver: rec.deliver });
    expect(rec.sent).toHaveLength(2);
  });

  it('stays quiet for the rest of the week once a weekly habit is done', async () => {
    // Two check-ins in the same Monday-started week (the 11th and the 12th) meet
    // a goal of two, so there is nothing left to remind about on the Tuesday.
    const habit = await createHabit(
      userId,
      { name: 'Long run', frequency: 'weekly', timesPerPeriod: 2, reminders: [NOON_MINUTE] },
      ZONE,
    );
    await checkIn(userId, habit.id, { count: 1, date: '2026-05-11' }, ZONE);
    await checkIn(userId, habit.id, { count: 1, date: '2026-05-12' }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });
    expect(rec.sent).toEqual([]);

    // The following week is a fresh period, so it reminds again.
    await runReminderSweep(NOON + 7 * 24 * 60 * 60 * 1000, { deliver: rec.deliver });
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Long run']);
  });
});

describe('events', () => {
  it('derives the fire time from the offset', async () => {
    const calendar = await createCalendar(userId, { name: 'Work' }, ZONE);
    await createEvent(
      userId,
      {
        calendarId: calendar.id,
        summary: 'Standup',
        startMs: NOON + 10 * 60_000,
        endMs: NOON + 40 * 60_000,
        reminders: [-10],
      },
      ZONE,
    );
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent.map((payload) => payload.title)).toEqual(['Standup']);
  });

  it('announces each occurrence of a recurring event, not just the first', async () => {
    const calendar = await createCalendar(userId, { name: 'Work' }, ZONE);
    await createEvent(
      userId,
      {
        calendarId: calendar.id,
        summary: 'Daily standup',
        startMs: NOON,
        endMs: NOON + 15 * 60_000,
        rrule: 'FREQ=DAILY',
        reminders: [0],
      },
      ZONE,
    );
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });
    await runReminderSweep(NOON + 24 * 60 * 60 * 1000, { deliver: rec.deliver });

    // The claim key is the occurrence start, so tomorrow is a fresh claim rather
    // than a duplicate of today's.
    expect(rec.sent).toHaveLength(2);
  });

  it('does not remind for an event the calendar has deduped away', async () => {
    const federal = await createCalendar(userId, { name: 'Federal' }, ZONE);
    const provincial = await createCalendar(userId, { name: 'Provincial' }, ZONE);
    await updateCalendar(userId, provincial.id, { dedupeEvents: true });

    const span = { startMs: NOON, endMs: NOON + 60 * 60_000, reminders: [0] };
    await createEvent(userId, { calendarId: federal.id, summary: 'Holiday', ...span }, ZONE);
    await createEvent(userId, { calendarId: provincial.id, summary: 'Holiday', ...span }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toHaveLength(1);
  });

  it('reminds for both when neither calendar defers', async () => {
    // The control for the test above: the same two events, one flag apart.
    const federal = await createCalendar(userId, { name: 'Federal' }, ZONE);
    const provincial = await createCalendar(userId, { name: 'Provincial' }, ZONE);

    const span = { startMs: NOON, endMs: NOON + 60 * 60_000, reminders: [0] };
    await createEvent(userId, { calendarId: federal.id, summary: 'Holiday', ...span }, ZONE);
    await createEvent(userId, { calendarId: provincial.id, summary: 'Holiday', ...span }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toHaveLength(2);
  });
});

describe('tasks', () => {
  it('sends the reminder and flips its sent flag', async () => {
    await createTask(
      userId,
      { title: 'Pay rent', dueDate: '2026-05-12', dueTime: '12:00', reminders: [{ offsetMinutes: 0 }] },
      ZONE,
    );
    const rec = recorder();

    const counts = await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent.map((payload) => payload.title)).toEqual(['Pay rent']);
    expect(counts.sent).toBe(1);

    const rows = await getDb().select().from(taskReminders).where(eq(taskReminders.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].sent).toBe(true);
  });

  it('carries the link that opens the task and the button that completes it', async () => {
    const task = await createTask(
      userId,
      { title: 'Pay rent', dueDate: '2026-05-12', dueTime: '12:00', reminders: [{ offsetMinutes: 0 }] },
      ZONE,
    );
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toHaveLength(1);
    expect(rec.sent[0]).toMatchObject({
      url: `/tasks?task=${task.id}`,
      tag: `task-${task.id}`,
      actions: [{ action: 'complete', title: 'Complete' }],
      data: { source: 'task', sourceId: task.id },
    });
    // The occurrence is the task_reminders row, which is what the button's
    // acknowledgement has to name for the claim to be the same one.
    expect(rec.sent[0].data?.occurrenceKey).toBeTruthy();
  });

  it('sends only once across two sweeps', async () => {
    await createTask(
      userId,
      { title: 'Pay rent', dueDate: '2026-05-12', dueTime: '12:00', reminders: [{ offsetMinutes: 0 }] },
      ZONE,
    );
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });
    const second = await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toHaveLength(1);
    expect(second.sent).toBe(0);
  });
});

describe('accounts with nowhere to send', () => {
  it('leaves the reminder unclaimed rather than throwing it away', async () => {
    const bare = newId();
    await getDb().insert(user).values({
      id: bare,
      name: 'No Destination',
      email: `${bare}@example.test`,
      emailVerified: true,
      timezone: ZONE,
    });
    await getSettings(bare);
    await createHabit(bare, { name: 'Bare', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toEqual([]);
    const claims = await getDb().select().from(reminderDispatches).where(eq(reminderDispatches.userId, bare));
    expect(claims).toEqual([]);

    // Configuring a destination while the reminder is still inside the grace
    // window delivers it, which is the whole point of not claiming it above.
    await updateSettings(bare, { appriseUrl: 'https://apprise.example.test', appriseKey: 'gateway-key' });
    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent.map((payload) => payload.title)).toEqual(['Bare']);
  });

  it('sends nothing when notifications are muted', async () => {
    await updateSettings(userId, { notificationsEnabled: false });
    await createHabit(userId, { name: 'Muted', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();

    await runReminderSweep(NOON, { deliver: rec.deliver });

    expect(rec.sent).toEqual([]);
  });
});

describe('the real transport', () => {
  it('posts to the configured gateway with the reminder title', async () => {
    const received: { url: string; body: string }[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        received.push({ url: request.url ?? '', body });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      await updateSettings(userId, { appriseUrl: `http://127.0.0.1:${port}`, appriseKey: 'gateway-key' });
      await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);

      // No `deliver` override, so this is the real fan-out: the settings row is
      // decrypted, Apprise is POSTed to over a real socket, and Web Push finds no
      // subscription. That wiring is the part a mocked deliverer cannot check.
      await runReminderSweep(NOON);

      expect(received).toHaveLength(1);
      expect(received[0].url).toBe('/notify/gateway-key');
      expect(JSON.parse(received[0].body).title).toBe('Stretch');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('delivery through Home Assistant', () => {
  /** A stand-in for the POST, so no test opens a socket. */
  function haRecorder(result: { delivered: boolean; error?: string } = { delivered: true }) {
    const posted: { url: string; payload: NotificationPayload }[] = [];
    return {
      posted,
      push: async (url: string, payload: NotificationPayload) => {
        posted.push({ url, payload });
        return result;
      },
    };
  }

  it('posts to the registered webhook and still sends configured Apprise, without the app’s own push', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    const rec = recorder();
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    // Home Assistant owns the phone notification once it accepts, so the app's
    // own Web Push stays out of it. A separately configured Apprise endpoint is
    // still delivered: the two destinations are additive settings.
    expect(ha.posted.map((entry) => entry.url)).toEqual(['https://ha.example.test/api/webhook/secret']);
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
    expect(rec.options).toEqual([{ apprise: true, webPush: false }]);
  });

  it('includes an account whose only destination is Home Assistant', async () => {
    await updateSettings(userId, { appriseUrl: null, appriseKey: '' });
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    const rec = recorder();
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(ha.posted.map((entry) => entry.payload.title)).toEqual(['Stretch']);
    expect(rec.options).toEqual([{ apprise: false, webPush: false }]);
  });

  it('sends the app’s own payload, so both transports say the same thing', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: recorder().deliver, pushToHomeAssistant: ha.push });

    const payload = ha.posted[0].payload;
    expect(payload.title).toBe('Stretch');
    expect(payload.tag).toMatch(/^habit-.+-2026-05-12$/);
    expect(payload.actions).toEqual([{ action: 'complete', title: 'Check in' }]);
    expect(payload.data).toMatchObject({ source: 'habit', sourceId: expect.any(String) });
  });

  it('signs the tap target, because this is the route whose tap opens a browser', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: recorder().deliver, pushToHomeAssistant: ha.push });

    const payload = ha.posted[0]!.payload;
    const url = payload.url ?? '';
    const data = payload.data!;
    expect(url.startsWith(`${REMINDER_LINK_PATH}?`)).toBe(true);

    // The link still says where it opens, and the token names the account the
    // reminder was sent to — so a browser with no session lands on the item
    // instead of stopping at the sign-in page.
    const href = new URL(url, 'http://127.0.0.1:3000');
    expect(href.searchParams.get('next')).toBe(`/habits?habit=${data.sourceId}`);
    expect(verifyReminderLink(href.searchParams.get('token') ?? '')?.userId).toBe(userId);
  });

  it('delivers a task reminder too, not the sources a mirror used to name', async () => {
    const task = await createTask(
      userId,
      { title: 'Water plants', dueDate: '2026-05-12', dueTime: '12:00', reminders: [{ offsetMinutes: 0 }] },
      ZONE,
    );
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: recorder().deliver, pushToHomeAssistant: ha.push });

    expect(ha.posted.map((entry) => entry.payload.title)).toEqual(['Water plants']);
    const [row] = await getDb().select().from(taskReminders).where(eq(taskReminders.taskId, task.id));
    expect(row.sent).toBe(true);
  });

  it('falls back to configured app delivery when Home Assistant will not take it', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    const rec = recorder();
    const ha = haRecorder({ delivered: false, error: 'Home Assistant responded 404' });

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    // A webhook the integration has since removed must cost a slower
    // notification, never a lost one: the account's enabled app methods run.
    expect(ha.posted).toHaveLength(1);
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
    expect(rec.options).toEqual([{ apprise: true, webPush: false }]);

    // Apprise opens from outside the app, so it keeps the signed link; the
    // signed-in app's own Web Push would keep the plain path.
    const sent = rec.sent[0]!;
    expect(sent.url?.startsWith(REMINDER_LINK_PATH) ?? false).toBe(false);
    expect(sent.url).toMatch(/^\/habits\?habit=/);
  });

  it('keeps to the app’s own push once the registration has gone stale', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON - HA_DELIVERY_FRESH_MS - 1);
    const rec = recorder();
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(ha.posted).toEqual([]);
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
  });

  it('does not post to an account that never registered', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    const rec = recorder();
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(ha.posted).toEqual([]);
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
  });

  it('turns Home Assistant off and leaves Apprise as the destination', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    await updateSettings(userId, { notifyHomeAssistant: false });
    const rec = recorder();
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(ha.posted).toEqual([]);
    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
    expect(rec.options).toEqual([{ apprise: true, webPush: false }]);
  });

  it('turns Apprise off while Home Assistant still delivers', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    await updateSettings(userId, { notifyApprise: false });
    const rec = recorder();
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(ha.posted).toHaveLength(1);
    expect(rec.options).toEqual([{ apprise: false, webPush: false }]);
  });

  it('leaves an account alone when every configured method is switched off', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    await updateSettings(userId, { appriseUrl: null, appriseKey: '', notifyHomeAssistant: false });
    const rec = recorder();
    const ha = haRecorder();

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(ha.posted).toEqual([]);
    expect(rec.sent).toEqual([]);
    // Switching a method back on must deliver the still-pending reminder: a
    // switched-off account is not swept, so it must not have claimed it either.
    await updateSettings(userId, { notifyHomeAssistant: true });
    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });
    expect(ha.posted).toHaveLength(1);
  });

  it('uses Web Push only when its switch is on and Home Assistant cannot deliver', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    await updateSettings(userId, { appriseUrl: null, appriseKey: '' });
    await savePushSubscription(userId, {
      endpoint: 'https://push.example.test/sub',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    const rec = recorder();
    const ha = haRecorder({ delivered: false, error: 'Home Assistant responded 404' });

    await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(rec.sent.map((payload) => payload.title)).toEqual(['Stretch']);
    expect(rec.options).toEqual([{ apprise: false, webPush: true }]);
  });

  it('fails the delivery instead of calling a switched-off method', async () => {
    await createHabit(userId, { name: 'Stretch', frequency: 'daily', reminders: [NOON_MINUTE] }, ZONE);
    await registerHaDelivery(userId, 'https://ha.example.test/api/webhook/secret', NOON);
    await updateSettings(userId, { appriseUrl: null, appriseKey: '', notifyPush: false });
    await savePushSubscription(userId, {
      endpoint: 'https://push.example.test/sub',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    const rec = recorder();
    const ha = haRecorder({ delivered: false, error: 'Home Assistant responded 404' });

    const counts = await runReminderSweep(NOON, { deliver: rec.deliver, pushToHomeAssistant: ha.push });

    expect(counts.failed).toBe(1);
    expect(rec.sent).toEqual([]);
  });
});
