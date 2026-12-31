/**
 * View-model types shared between server responses and client components.
 *
 * These are the *wire* shapes: what an API route actually returns after it has
 * been assembled from repositories. They are declared separately from
 * `./types` so a change to a database column never silently changes a component
 * prop, and vice versa.
 */
import type {
  CaldavAccount,
  Calendar,
  CalendarItem,
  FocusSession,
  Habit,
  List,
  ProductivityStats,
  SessionUser,
  Tag,
  Task,
  UserSettings,
} from './types';
import type { AgendaBuckets } from './agenda-types';

export interface Capabilities {
  push: boolean;
  oidc: boolean;
  vapidPublicKey: string | null;
}

/** Response of `GET /api/bootstrap`. */
export interface BootstrapPayload {
  user: SessionUser;
  settings: UserSettings;
  lists: List[];
  tags: Tag[];
  calendars: Calendar[];
  inboxListId: string | null;
  agenda: AgendaBuckets;
  capabilities: Capabilities;
}

/** Response of `GET /api/settings`. */
export interface SettingsPayload {
  settings: UserSettings;
  capabilities: Capabilities;
  pushDevices: number;
  /** True once the Home Assistant integration has registered a delivery webhook. */
  homeAssistantConfigured: boolean;
}

/** Response of `GET /api/calendar/items`. */
export interface CalendarItemsPayload {
  items: CalendarItem[];
  calendars: Calendar[];
  /** Items bucketed by `YYYY-MM-DD`. */
  days: Record<string, CalendarItem[]>;
  /** Present only when `?layout=1` was requested. */
  layout?: { item: CalendarItem; column: number; columns: number }[];
}

/** Response of `GET /api/stats`. */
export type StatsPayload = ProductivityStats;

/** Response of `GET /api/focus`. */
export interface FocusPayload {
  sessions: FocusSession[];
  completedToday: number;
}

/** Response of `GET /api/search`. */
export interface SearchPayload {
  tasks: Task[];
  events: { id: string; summary: string; startMs: number | null; startDate: string | null; isAllDay: boolean }[];
  habits: Habit[];
}

/** Response of `GET /api/caldav/accounts`. */
export type AccountsPayload = CaldavAccount[];

/** Response of `POST /api/ical-tokens`. */
export interface IcalTokenPayload {
  id: string;
  name: string;
  url: string;
  includeTasks: boolean;
  includeEvents: boolean;
  lastUsedAtMs: number | null;
  createdAt: number;
}

/** Response of `POST /api/invites` and `GET /api/invites`. */
export interface InvitePayload {
  id: string;
  email: string;
  isAdmin: boolean;
  url: string | null;
  expiresAtMs: number;
  acceptedAtMs: number | null;
  createdAt: number;
}

/** Response of `GET /api/admin/users`. */
export interface AdminUserPayload {
  id: string;
  name: string;
  email: string;
  isAdmin: boolean;
  banned: boolean;
  timezone: string;
  /**
   * An ISO 8601 string, not a millisecond number like every other payload here.
   *
   * better-auth owns the `user` table and declares its timestamps with Drizzle's
   * `{ mode: 'timestamp_ms' }`, so the driver hands back a `Date` and JSON turns
   * it into a string. The app's own tables use a plain integer and stay numbers.
   * This said `number` until a render called `DateTime.fromMillis` on it and
   * threw `fromMillis requires a numerical input` — a client-side exception on
   * the whole admin page. The type now says what the wire actually carries, so
   * the compiler catches the next caller instead of the user.
   */
  createdAt: string;
}

/** Response of `POST /api/tasks/[id]/complete`. */
export interface CompleteTaskPayload {
  task: Task | null;
  /** True when a recurring task rolled forward instead of finishing. */
  recurred: boolean;
}

/** Response of `POST /api/habits/[id]/checkin`. */
export interface CheckInPayload {
  entries: Record<string, number>;
  doneToday: boolean;
}

/**
 * One CalDAV account's part of a refresh-all.
 *
 * The same counters a single-account run reports, kept per source rather than
 * summed by the server: a refresh that half-worked has to be able to say *which*
 * account went quiet, and only the client knows how to lay that out.
 */
export interface CalendarRefreshAccount {
  id: string;
  name: string;
  status: SyncRunPayload['status'];
  pulled: number;
  pushed: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  error: string | null;
}

/** One iCal feed's part of a refresh-all. */
export interface CalendarRefreshSubscription {
  id: string;
  name: string;
  created: number;
  updated: number;
  deleted: number;
  error: string | null;
}

/**
 * Response of `POST /api/calendars/sync`.
 *
 * Both lists hold only the sources that were actually contacted: a paused
 * account and a hidden feed are skipped the way the scheduler skips them, so an
 * empty pair means "nothing remote is connected", not "nothing changed".
 */
export interface CalendarRefreshResult {
  accounts: CalendarRefreshAccount[];
  subscriptions: CalendarRefreshSubscription[];
}

/** Response of `POST /api/caldav/accounts/[id]/sync` and `/discover`. */
export interface SyncRunPayload {
  kind: 'full' | 'incremental' | 'push' | 'discover';
  status: 'success' | 'error' | 'skipped';
  pulled: number;
  pushed: number;
  deletedRemote: number;
  deletedLocal: number;
  conflicts: number;
  error?: string;
  calendars?: { href: string; displayName: string; color: string | null; supportsVtodo: boolean; readOnly: boolean }[];
}

/** One birthday as the API returns it. */
export interface BirthdayItem {
  id: string;
  displayName: string;
  birthYear: number | null;
  birthMonth: number;
  birthDay: number;
  /** Next occurrence, YYYY-MM-DD in the user's timezone. */
  nextOccurrence: string;
  daysAway: number;
  turningAge: number | null;
}

/** One synced contact source's sync state: a CalDAV account or the Google connection. */
export interface BirthdaySource {
  accountId: string;
  provider: 'caldav' | 'google';
  username: string;
  serverUrl: string;
  contactsLastSyncAtMs: number | null;
  contactsLastSyncStatus: string;
  contactsLastError: string | null;
  count: number;
}

/** Google Contacts OAuth availability and connection state. */
export interface GoogleContactsStatus {
  /** True when the server has GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. */
  configured: boolean;
  connected: boolean;
  email: string | null;
}

/** Response of `GET /api/birthdays`. */
export interface BirthdaysPayload {
  birthdays: BirthdayItem[];
  accounts: BirthdaySource[];
  google: GoogleContactsStatus;
  showBirthdaysInTasks: boolean;
}

/** Response of `POST /api/birthdays/sync`. */
export interface BirthdaysSyncPayload extends BirthdaysPayload {
  outcomes: {
    accountId: string;
    userId: string;
    accountLabel: string;
    status: 'success' | 'error' | 'skipped';
    error?: string;
    reason?: string;
    contacts: number;
    birthdays: number;
    created: number;
    updated: number;
    removed: number;
  }[];
}
