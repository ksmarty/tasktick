'use client';

/**
 * Birthdays pulled from the contacts in connected CalDAV accounts and an
 * optional Google Contacts connection (OAuth, People API).
 *
 * The sync itself is server-side (scheduler tick + the "Sync now" button here);
 * this card is the read side: per source whether the contact pull succeeded or
 * why it did not, the Google connect/disconnect controls, and the switch that
 * decides whether the derived Birthdays calendar appears on the task list.
 */
import { useEffect } from 'react';
import { ReloadIcon } from '@svg-animated-icons/react/reload';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/app/Toast';
import { api } from '@/lib/api-client';
import { affectsFor } from '@/lib/offline-rules';
import { useMutation, useResource } from '@/lib/store';
import { SettingsGroup, SettingsRow } from './SettingsGroup';
import type {
  BirthdaysPayload,
  BirthdaysSyncPayload,
  BirthdaySource,
  GoogleContactsStatus,
} from '@/lib/view-types';
import type { UserSettings } from '@/lib/types';

const BIRTHDAYS_SYNC_AFFECTS: string[] = affectsFor('POST', '/api/birthdays/sync');
const GOOGLE_DISCONNECT_AFFECTS: string[] = affectsFor('POST', '/api/birthdays/google/disconnect');
/** A settings write can move the Birthdays calendar row, so the task list has to refetch too. */
const BIRTHDAYS_TASKS_SETTING_AFFECTS: string[] = [
  ...new Set([
    ...affectsFor('PATCH', '/api/settings'),
    '/api/birthdays',
    '/api/calendars',
    '/api/calendar/items',
  ]),
];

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

  const persist = useMutation(
    async (patch: Partial<Pick<UserSettings, 'showBirthdaysInTasks'>>) =>
      api.patch<UserSettings>('/api/settings', patch),
    {
      invalidates: BIRTHDAYS_TASKS_SETTING_AFFECTS,
      onError: (message) =>
        toast({ title: 'Could not update birthday visibility', description: message, variant: 'error' }),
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
  const accounts = data?.accounts ?? [];
  const google = data?.google;
  const hasSources = accounts.length > 0;
  const showBirthdaysInTasks = data?.showBirthdaysInTasks ?? false;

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
      ) : (
        <>
          {accounts.length === 0 ? (
            <SettingsRow stacked>
              <span className="block text-sm">No contact sources yet</span>
              <span className="block text-xs text-muted-foreground">
                {google?.configured
                  ? 'Connect Google Contacts above or a CalDAV account to pull birthdays from your contacts.'
                  : 'Connect a CalDAV account above to pull birthdays from your contacts.'}
              </span>
            </SettingsRow>
          ) : (
            accounts.map((source) => (
              <SourceRow
                key={source.accountId}
                source={source}
                onDisconnectGoogle={source.provider === 'google' ? () => void disconnect.run() : undefined}
                disconnecting={disconnect.isPending}
              />
            ))
          )}
          <SettingsRow>
            <div className="min-w-0 flex-1">
              <Label htmlFor="settings-birthdays-in-tasks" className="block">
                Show birthdays on the task list
              </Label>
              <p className="pt-0.5 text-xs text-muted-foreground">
                Adds upcoming birthdays from the Birthdays calendar to the task list alongside your
                tasks.
              </p>
            </div>
            <Switch
              id="settings-birthdays-in-tasks"
              aria-label="Show birthdays on the task list"
              checked={showBirthdaysInTasks}
              disabled={persist.isPending}
              onCheckedChange={(next) => void persist.run({ showBirthdaysInTasks: next })}
            />
          </SettingsRow>
        </>
      )}
    </SettingsGroup>
  );
}
