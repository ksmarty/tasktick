'use client';

/**
 * Birthdays pulled from the contacts in connected CalDAV accounts and an
 * optional Google Contacts connection (OAuth, People API).
 *
 * The sync itself is server-side (scheduler tick + the "Sync now" button here);
 * this card is the read side: upcoming birthdays soonest first, per source
 * whether the contact pull succeeded or why it did not, and the Google
 * connect/disconnect controls.
 */
import { useEffect } from 'react';
import { ReloadIcon } from '@svg-animated-icons/react/reload';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/app/Toast';
import { api } from '@/lib/api-client';
import { affectsFor } from '@/lib/offline-rules';
import { useMutation, useResource } from '@/lib/store';
import { SettingsGroup, SettingsRow } from './SettingsGroup';
import type {
  BirthdayItem,
  BirthdaysPayload,
  BirthdaysSyncPayload,
  BirthdaySource,
  GoogleContactsStatus,
} from '@/lib/view-types';

const BIRTHDAYS_SYNC_AFFECTS: string[] = affectsFor('POST', '/api/birthdays/sync');
const GOOGLE_DISCONNECT_AFFECTS: string[] = affectsFor('POST', '/api/birthdays/google/disconnect');

const GOOGLE_CALLBACK_ERRORS: Record<string, string> = {
  not_configured: 'Google Contacts is not configured on this server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).',
  cancelled: 'Google sign-in was cancelled.',
  denied: 'Google did not grant access to your contacts.',
  missing_code: 'Google returned no authorization code. Try connecting again.',
  state_expired: 'The sign-in attempt expired. Try connecting again.',
  state_mismatch: 'The sign-in response did not match this browser. Try connecting again.',
  session: 'Your TaskTick session ended during sign-in. Sign in and try again.',
  exchange_failed: 'Google sign-in failed while exchanging the authorization code. Try again.',
  token_exchange_failed: 'Google rejected the authorization code exchange.',
  profile_failed: 'Google did not return your account profile.',
  no_refresh_token:
    'Google did not return a refresh token. Remove TaskTick from your Google account permissions and connect again.',
  store_failed: 'The server could not save the Google connection. Check the server logs.',
};

/** "Mar 11" — built from the YYYY-MM-DD parts so no timezone can shift it. */
function dateLabel(item: Pick<BirthdayItem, 'nextOccurrence'>): string {
  const [year, month, day] = item.nextOccurrence.split('-').map(Number);
  if (!year || !month || !day) return item.nextOccurrence;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function awayLabel(daysAway: number): string {
  if (daysAway <= 0) return 'Today';
  if (daysAway === 1) return 'Tomorrow';
  return `In ${daysAway} days`;
}

function sinceLabel(ms: number | null): string {
  if (!ms) return 'Never synced';
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return 'Synced just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `Synced ${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Synced ${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `Synced ${days} day${days === 1 ? '' : 's'} ago`;
}

function SourceRow({
  source,
  onDisconnectGoogle,
  disconnecting,
}: {
  source: BirthdaySource;
  onDisconnectGoogle?: () => void;
  disconnecting?: boolean;
}) {
  const failed = source.contactsLastSyncStatus === 'error';
  const isGoogle = source.provider === 'google';
  return (
    <SettingsRow stacked>
      <div className="flex w-full items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">{source.username}</span>
          <span className="truncate text-xs text-muted-foreground">
            {source.count} birthday{source.count === 1 ? '' : 's'} · {sinceLabel(source.contactsLastSyncAtMs)}
          </span>
        </div>
        <Badge variant={failed ? 'destructive' : 'secondary'}>
          {failed ? 'Failed' : isGoogle ? 'Google' : 'Contacts'}
        </Badge>
        {isGoogle && onDisconnectGoogle ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={onDisconnectGoogle}
            disabled={disconnecting}
          >
            {disconnecting ? 'Disconnecting…' : 'Disconnect'}
          </Button>
        ) : null}
      </div>
      {failed && source.contactsLastError ? (
        <span className="block text-xs text-destructive">{source.contactsLastError}</span>
      ) : null}
    </SettingsRow>
  );
}

function GoogleConnectRow({ google }: { google: GoogleContactsStatus }) {
  return (
    <SettingsRow stacked>
      <div className="flex w-full items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">Google Contacts</span>
          <span className="text-xs text-muted-foreground">
            {google.connected
              ? `Connected as ${google.email ?? 'your Google account'}.`
              : google.configured
                ? 'Sign in with Google to pull birthdays from your Google contacts.'
                : 'Google Contacts is not configured on this server yet (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).'}
          </span>
        </div>
        {google.configured && !google.connected ? (
          <Button size="sm" asChild>
            <a href="/api/birthdays/google/connect">Connect</a>
          </Button>
        ) : null}
      </div>
    </SettingsRow>
  );
}

export function BirthdaysSection() {
  const resource = useResource<BirthdaysPayload>('/api/birthdays');
  const { toast } = useToast();

  const sync = useMutation(async () => api.post<BirthdaysSyncPayload>('/api/birthdays/sync', {}), {
    invalidates: BIRTHDAYS_SYNC_AFFECTS,
    onSuccess: (result) => {
      if (!result) return;
      const failed = result.outcomes.filter((outcome) => outcome.status === 'error');
      const ok = result.outcomes.filter((outcome) => outcome.status === 'success');
      if (failed.length > 0) {
        toast({
          title: 'Could not sync all contacts',
          description: failed[0]?.error,
          variant: 'error',
        });
        return;
      }
      if (ok.length === 0) {
        toast({ title: 'Nothing to sync', description: 'No connected contact sources.', variant: 'info' });
        return;
      }
      const names = ok.reduce((sum, outcome) => sum + outcome.birthdays, 0);
      toast({
        title: 'Birthdays synced',
        description: `${names} birthday${names === 1 ? '' : 's'} from ${ok.length} account${ok.length === 1 ? '' : 's'}.`,
        variant: 'success',
      });
    },
    onError: (message) => toast({ title: 'Could not sync birthdays', description: message, variant: 'error' }),
  });

  const disconnect = useMutation(
    async () => api.post<{ disconnected: boolean }>('/api/birthdays/google/disconnect', {}),
    {
      invalidates: GOOGLE_DISCONNECT_AFFECTS,
      onSuccess: () =>
        toast({
          title: 'Google Contacts disconnected',
          description: 'Stored access was removed and Google was asked to revoke the token.',
          variant: 'success',
        }),
      onError: (message) =>
        toast({ title: 'Could not disconnect Google Contacts', description: message, variant: 'error' }),
    },
  );

  // Result of the OAuth round-trip lands back here as ?google=connected or
  // ?google=error&googleError=..., report it once and clean the URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('google');
    if (!status) return;
    if (status === 'connected') {
      toast({
        title: 'Google Contacts connected',
        description: 'Birthdays from your Google contacts are being synced.',
        variant: 'success',
      });
    } else {
      const reason = params.get('googleError') ?? '';
      const detail = params.get('googleDetail');
      const base = GOOGLE_CALLBACK_ERRORS[reason] ?? 'Try connecting again.';
      toast({
        title: 'Could not connect Google Contacts',
        description: detail ? `${base} ${detail}` : base,
        variant: 'error',
      });
    }
    params.delete('google');
    params.delete('googleError');
    params.delete('googleDetail');
    const query = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const data = resource.data;
  const birthdays = data?.birthdays ?? [];
  const accounts = data?.accounts ?? [];
  const google = data?.google;
  const hasSources = accounts.length > 0;

  return (
    <SettingsGroup
      title="Birthdays"
      action={
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void sync.run()}
          disabled={sync.isPending}
          aria-label="Sync birthdays from contacts"
        >
          <ReloadIcon />
          {sync.isPending ? 'Syncing…' : 'Sync now'}
        </Button>
      }
      footer="Pulled from contact cards in your connected CalDAV accounts and Google Contacts. Birthdays appear as yearly events in a read-only Birthdays calendar."
    >
      {google && !google.connected ? <GoogleConnectRow google={google} /> : null}
      {resource.isInitialLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : birthdays.length === 0 ? (
        <SettingsRow stacked>
          <span className="block text-sm">No birthdays yet</span>
          <span className="block text-xs text-muted-foreground">
            {!hasSources
              ? 'Connect Google Contacts above or a CalDAV account; birthdays are read from your contacts.'
              : 'None of the contacts in your connected sources have a birthday in their contact card.'}
          </span>
        </SettingsRow>
      ) : (
        birthdays.map((birthday) => (
          <SettingsRow key={birthday.id}>
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm">{birthday.displayName}</span>
              <span className="text-xs text-muted-foreground">
                {dateLabel(birthday)}
                {birthday.turningAge !== null ? ` · Turns ${birthday.turningAge}` : ''}
              </span>
            </div>
            <Badge variant={birthday.daysAway <= 0 ? 'default' : 'secondary'}>
              {awayLabel(birthday.daysAway)}
            </Badge>
          </SettingsRow>
        ))
      )}
      {accounts.map((source) => (
        <SourceRow
          key={source.accountId}
          source={source}
          onDisconnectGoogle={source.provider === 'google' ? () => void disconnect.run() : undefined}
          disconnecting={disconnect.isPending}
        />
      ))}
    </SettingsGroup>
  );
}
