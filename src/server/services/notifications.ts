/**
 * Outbound notification transport: Apprise.
 *
 * ## Why Apprise
 *
 * Web Push in an installed iOS PWA is unreliable once the app is closed — the
 * push service can drop a delivery and iOS gives no background wake-up — so a
 * self-hosted reminder is best fanned out through a gateway the user already
 * runs. [Apprise](https://github.com/caronc/apprise-api) is that gateway: it
 * accepts one HTTP POST and fans it out to ~100 services.
 *
 * ## The shape
 *
 * The Apprise API endpoint is `POST {base}/notify/{key}` with a JSON body of
 * `{ "title", "body", "type" }` (plus an optional `tag`). This is a plain
 * `fetch` — deliberately no dependency.
 *
 * ## Failure is never fatal
 *
 * Every function here resolves; none throws. A gateway that is down, a URL that
 * is malformed, a DNS failure or a timeout all come back as
 * `{ delivered: false, error }` and are logged by the caller. The reminder
 * pipeline must never break because a notification could not be sent.
 *
 * ## Where this sits in the delivery path
 *
 * `deliverUserNotification` is the single fan-out seam: it reads the user's
 * Apprise config and their Web Push subscriptions, and sends through whichever
 * are configured so that a user with both gets both. Its caller is the reminder
 * dispatcher (`src/server/services/reminders.ts`), which owns the claim that
 * makes each reminder at-most-once.
 */
import { getAppriseConfig, type AppriseConfig } from '@/server/repos/settings';
import { sendWebPush, type WebPushDelivery } from './web-push';

/** The notification types Apprise documents. */
export type AppriseNotificationType = 'info' | 'success' | 'warning' | 'failure';

/** One button a notification can carry. Only the web push transport renders it. */
export interface NotificationAction {
  /** The id `notificationclick` reports back to `/api/reminders/ack`. */
  action: string;
  title: string;
}

export interface NotificationPayload {
  title: string;
  body: string;
  type?: AppriseNotificationType;
  /**
   * The app path a tap opens, such as `/tasks?task=<id>` (see `reminderLink`).
   *
   * Apprise has no equivalent — it posts a title and a body to a service and
   * nothing else — so this field and the four below are read by the web push
   * transport alone, and `buildAppriseBody` deliberately ignores them.
   */
  url?: string;
  /** Collapses a later notification with the same tag onto this one. */
  tag?: string;
  /** The buttons a notification offers, where the platform supports them. */
  actions?: readonly NotificationAction[];
  /** What a button tap reports back: the item's source, id and occurrence. */
  data?: Record<string, string>;
  /** An app path for the notification's icon; the worker defaults to the app icon. */
  icon?: string;
  /**
   * Take notifications away instead of showing one.
   *
   * A reminder that has been dealt with is noise still sitting in the shade, so
   * the app asks its own service worker to close it rather than leaving the user
   * to swipe it away. The worker removes every notification whose tag is in
   * {@link tags}, which is the only handle a push payload has on something it
   * already displayed. Apprise has no equivalent and ignores this.
   */
  clear?: boolean;
  /** The tags a clear closes; falls back to `tag` when there is only one. */
  tags?: readonly string[];
}

/** The result of one Apprise attempt. Never thrown — always returned. */
export interface AppriseDelivery {
  /** False when Apprise is not configured, so nothing was sent. */
  attempted: boolean;
  delivered: boolean;
  status?: number;
  error?: string;
}

/** A hung gateway must not hold the reminder loop open. */
export const APPRISE_TIMEOUT_MS = 10_000;

/** Only http(s) is usable, because the transport is `fetch`. */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** `https://gateway.example.com` + `abc` -> `https://gateway.example.com/notify/abc`. */
export function buildAppriseEndpoint(baseUrl: string, key: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/notify/${encodeURIComponent(key.trim())}`;
}

/**
 * The documented Apprise body. `tag` is only present when the user targets
 * specific tags, and is a comma-separated list, which is the shape the Apprise
 * API documents.
 */
export function buildAppriseBody(payload: NotificationPayload, tags: readonly string[] | null | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: payload.title,
    body: payload.body,
    type: payload.type ?? 'info',
  };
  const cleanTags = (tags ?? []).map((tag) => tag.trim()).filter(Boolean);
  if (cleanTags.length > 0) body.tag = cleanTags.join(',');
  return body;
}

/**
 * Sends one notification through Apprise. Resolves on every outcome; the caller
 * decides whether a failure is worth surfacing. `fetchImpl` is injectable so the
 * transport is testable without a network.
 */
export async function sendApprise(
  config: AppriseConfig,
  payload: NotificationPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<AppriseDelivery> {
  const base = config.url?.trim() ?? '';
  const key = config.key?.trim() ?? '';

  if (!base || !key) return { attempted: false, delivered: false, error: 'not-configured' };
  if (!isHttpUrl(base)) return { attempted: true, delivered: false, error: 'invalid-url' };

  try {
    const response = await fetchImpl(buildAppriseEndpoint(base, key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(buildAppriseBody(payload, config.tags)),
      signal: AbortSignal.timeout(APPRISE_TIMEOUT_MS),
    });

    if (!response.ok) {
      return {
        attempted: true,
        delivered: false,
        status: response.status,
        error: `Apprise responded ${response.status}`,
      };
    }
    return { attempted: true, delivered: true, status: response.status };
  } catch (error) {
    return {
      attempted: true,
      delivered: false,
      error: error instanceof Error ? error.message : 'Apprise request failed',
    };
  }
}

/**
 * The fan-out seam for a real notification: Apprise and Web Push, whichever the
 * account has configured, so the two are additive rather than exclusive.
 *
 * Neither transport throws — both report per-channel — and this adds a catch on
 * each anyway, because it is called from a reminder sweep whose remaining
 * reminders must not be lost to one bad transport. The return value is the full
 * per-channel outcome, so a caller can log what actually happened rather than
 * guessing from "it did not throw".
 */
/** Choices for one fan-out that has already handled a leg elsewhere. */
export interface NotificationDeliveryOptions {
  /** False when the user turned Apprise delivery off for reminders. */
  apprise?: boolean;
  /**
   * False when the user switched Push reminders off, or the Home Assistant leg
   * accepted the notification and already owns the installed app's notification.
   * Apprise still runs when enabled, because Matrix and the other gateway targets
   * are separate destinations, not duplicates of the phone notification Home
   * Assistant just posted.
   */
  webPush?: boolean;
}

export async function deliverUserNotification(
  userId: string,
  payload: NotificationPayload,
  deps: {
    fetchImpl?: typeof fetch;
    getConfig?: (userId: string) => Promise<AppriseConfig | null>;
    sendPush?: typeof sendWebPush;
  } = {},
  options: NotificationDeliveryOptions = {},
): Promise<{ apprise: AppriseDelivery; push: WebPushDelivery }> {
  const config = options.apprise === false ? null : await (deps.getConfig ?? getAppriseConfig)(userId).catch(() => null);
  const apprise =
    options.apprise === false
      ? ({ attempted: false, delivered: false, error: 'disabled' } as AppriseDelivery)
      : config
        ? await sendApprise(config, payload, deps.fetchImpl)
        : ({ attempted: false, delivered: false, error: 'not-configured' } as AppriseDelivery);

  if (apprise.attempted && !apprise.delivered) {
    console.warn(`[notify] Apprise delivery failed for user ${userId}: ${apprise.error ?? 'unknown error'}`);
  }

  const push =
    options.webPush === false
      ? { attempted: false, delivered: 0, pruned: 0, failed: 0, error: 'skipped' }
      : await (deps.sendPush ?? sendWebPush)(userId, payload).catch(
          (error: unknown): WebPushDelivery => ({
            attempted: false,
            delivered: 0,
            pruned: 0,
            failed: 0,
            error: error instanceof Error ? error.message : 'push transport threw',
          }),
        );

  return { apprise, push };
}

/** The body of the Settings "Send test notification" action. */
export const APPRISE_TEST_PAYLOAD: NotificationPayload = {
  title: 'TaskTick test notification',
  body: 'If you can read this, Apprise is configured correctly for this account.',
  type: 'info',
};
