'use client';

/**
 * Date and time preferences.
 *
 * The timezone follows the device automatically through
 * `useDeviceTimezoneSync`; this screen only reports which zone is in effect.
 * Every remaining choice saves immediately — single-choice rows with nothing
 * to confirm — and the preview line underneath shows the effect of the zone
 * and clock format together, so "12h in Tokyo" can be verified at a glance.
 *
 * The week-start picker stays a `Select`, and the clock format — a genuine
 * either/or pair — is the GodUI `SegmentedControl`.
 */
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SegmentedControl, type SegmentedOption } from '@/components/godui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api-client';
import { affectsFor } from '@/lib/offline-rules';
import { useMutation } from '@/lib/store';
import { formatTime, nowIn } from '@/lib/dates';
import { detectDeviceTimezone } from '@/lib/device-timezone';
import { useToast } from '@/components/app/Toast';
import { SettingsGroup, SettingsRow } from './SettingsGroup';
import type { UserSettings } from '@/lib/types';

const CLOCK_FORMAT_OPTIONS: SegmentedOption[] = [
  { value: '24h', label: '24-hour' },
  { value: '12h', label: '12-hour' },
];

export interface DateTimeSettingsProps {
  settings: UserSettings;
}

export function DateTimeSettings({ settings }: DateTimeSettingsProps) {
  const { toast } = useToast();

  const persist = useMutation(
    async (patch: { weekStartsOn?: 0 | 1; timeFormat?: '12h' | '24h'; compactTimes?: boolean }) =>
      api.patch<UserSettings>('/api/settings', patch),
    {
      invalidates: affectsFor('POST', '/api/settings'),
      onError: (message) => toast({ title: 'Could not save that preference', description: message, variant: 'error' }),
    },
  );

  const deviceZone = detectDeviceTimezone();

  const preview = formatTime(nowIn(settings.timezone).toMillis(), {
    zone: settings.timezone,
    timeFormat: settings.timeFormat,
    weekStartsOn: settings.weekStartsOn,
  });

  return (
    <SettingsGroup
      title="Date and time"
      footer={`Follows this device automatically. Times are shown in ${settings.timezone}; it is ${preview} there now.`}
    >
      <SettingsRow stacked>
        <Label htmlFor="settings-timezone">Time zone</Label>
        <span id="settings-timezone" className="text-sm font-medium">
          {settings.timezone}
        </span>
        <p className="pt-0.5 text-xs text-muted-foreground">
          {deviceZone && deviceZone !== settings.timezone
            ? `This device reports ${deviceZone}. Switching to it now.`
            : 'Matched to this device. Change the zone in your device settings and reopen the app to update it.'}
        </p>
      </SettingsRow>

      <SettingsRow stacked>
        <Label htmlFor="settings-week-start">Start of week</Label>
        <Select
          value={String(settings.weekStartsOn)}
          onValueChange={(value) => void persist.run({ weekStartsOn: value === '1' ? 1 : 0 })}
        >
          <SelectTrigger id="settings-week-start" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            <SelectItem value="1">Monday</SelectItem>
            <SelectItem value="0">Sunday</SelectItem>
          </SelectContent>
        </Select>
      </SettingsRow>

      <SettingsRow>
        <span id="clock-format-label" className="min-w-0 flex-1 text-sm font-medium">
          Clock format
        </span>
        <SegmentedControl
          aria-labelledby="clock-format-label"
          options={CLOCK_FORMAT_OPTIONS}
          value={settings.timeFormat}
          onChange={(value) => void persist.run({ timeFormat: value === '12h' ? '12h' : '24h' })}
        />
      </SettingsRow>

      <SettingsRow>
        <div className="min-w-0 flex-1">
          <Label htmlFor="settings-compact-times" className="block">
            Compact times
          </Label>
          <p className="pt-0.5 text-xs text-muted-foreground">
            Drops the minutes from a time that is on the hour on the task list — 9 rather than 09:00, 5 PM
            rather than 5:00 PM. A time with minutes keeps them, so 09:30 still reads 09:30.
          </p>
        </div>
        <Switch
          id="settings-compact-times"
          aria-label="Compact times on the task list"
          checked={settings.compactTimes}
          onCheckedChange={(next) => void persist.run({ compactTimes: next })}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
