'use client';

/**
 * Birthdays pulled from the contacts in connected CalDAV accounts.
 *
 * The sync itself is server-side (scheduler tick + the "Sync now" button here);
 * this card is the read side: upcoming birthdays soonest first, and per account
 * whether the contact pull succeeded or why it did not.
 */
import { ReloadIcon } from '@svg-animated-icons/react/reload';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/app/Toast';
import { api } from '@/lib/api-client';
import { affectsFor } from '@/lib/offline-rules';
import { useMutation, useResource } from '@/lib/store';
import { SettingsGroup, SettingsRow } from './SettingsGroup';
import type { BirthdayItem, BirthdaysPayload, BirthdaysSyncPayload, BirthdaySource } from '@/lib/view-types';

const BIRTHDAYS_SYNC_AFFECTS: string[] = affectsFor('POST', '/api/birthdays/sync');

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

function SourceRow({ source }: { source: BirthdaySource }) {
  const failed = source.contactsLastSyncStatus === 'error';
  return (
    <SettingsRow stacked>
      <div className="flex w-full items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">{source.username}</span>
          <span className="truncate text-xs text-muted-foreground">
            {source.count} birthday{source.count === 1 ? '' : 's'} · {sinceLabel(source.contactsLastSyncAtMs)}
          </span>
        </div>
        <Badge variant={failed ? 'destructive' : 'secondary'}>{failed ? 'Failed' : 'Contacts'}</Badge>
      </div>
      {failed && source.contactsLastError ? (
        <span className="block text-xs text-destructive">{source.contactsLastError}</span>
      ) : null}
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
        toast({ title: 'Nothing to sync', description: 'No connected CalDAV accounts.', variant: 'info' });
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

  const data = resource.data;
  const birthdays = data?.birthdays ?? [];
  const accounts = data?.accounts ?? [];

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
      footer="Pulled from contact cards in your connected accounts. Birthdays appear as yearly events in a read-only Birthdays calendar."
    >
      {resource.isInitialLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : birthdays.length === 0 ? (
        <SettingsRow stacked>
          <span className="block text-sm">No birthdays yet</span>
          <span className="block text-xs text-muted-foreground">
            {accounts.length === 0
              ? 'Connect a CalDAV account above; its contacts are read with the same sign-in.'
              : 'None of the contacts in your connected accounts have a birthday in their contact card.'}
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
        <SourceRow key={source.accountId} source={source} />
      ))}
    </SettingsGroup>
  );
}
