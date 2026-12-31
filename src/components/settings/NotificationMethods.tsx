'use client';

/**
 * Delivery routing for reminders.
 *
 * Only methods that are actually configured appear here: an enabled switch
 * that cannot deliver anything is a promise the server cannot keep. The
 * toggles are separate from the configuration cards above and from the master
 * reminder switch, so a method can stay configured while reminders stop using
 * it.
 */
import { useEffect, useState } from 'react';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/app/Toast';
import { api, errorMessage } from '@/lib/api-client';
import { affectsFor } from '@/lib/offline-rules';
import { invalidate } from '@/lib/store';
import { SettingsGroup, SettingsRow } from './SettingsGroup';
import type { SettingsPayload } from '@/lib/view-types';
import type { UserSettings } from '@/lib/types';

const SETTINGS_WRITE_PREFIXES: string[] = affectsFor('POST', '/api/settings');

type MethodKey = 'notifyPush' | 'notifyApprise' | 'notifyHomeAssistant';

export interface NotificationMethodsProps {
  payload: SettingsPayload;
  /** Called after a successful save so the page's payload refreshes. */
  onChanged?: () => void;
}

export function NotificationMethods({ payload, onChanged }: NotificationMethodsProps) {
  const { toast } = useToast();
  const { settings } = payload;

  const [values, setValues] = useState({
    notifyPush: settings.notifyPush,
    notifyApprise: settings.notifyApprise,
    notifyHomeAssistant: settings.notifyHomeAssistant,
  });
  const [saving, setSaving] = useState<MethodKey | null>(null);

  useEffect(() => {
    setValues({
      notifyPush: settings.notifyPush,
      notifyApprise: settings.notifyApprise,
      notifyHomeAssistant: settings.notifyHomeAssistant,
    });
  }, [settings.notifyPush, settings.notifyApprise, settings.notifyHomeAssistant]);

  useEffect(() => {
    if (window.location.hash === '#notification-methods') {
      document.getElementById('notification-methods')?.scrollIntoView({ block: 'start' });
    }
  }, []);

  const methods = [
    {
      key: 'notifyPush' as const,
      id: 'notify-push',
      label: 'Push notifications',
      description: 'TaskTick Web Push to your registered devices.',
      configured: payload.capabilities.push && payload.pushDevices > 0,
    },
    {
      key: 'notifyApprise' as const,
      id: 'notify-apprise',
      label: 'Apprise',
      description: 'Your Apprise gateway — Matrix and any other services it forwards to.',
      configured: (settings.appriseUrl ?? '').trim().length > 0 && settings.appriseKeyConfigured,
    },
    {
      key: 'notifyHomeAssistant' as const,
      id: 'notify-home-assistant',
      label: 'Home Assistant',
      description: 'Your TaskTick integration in Home Assistant.',
      configured: payload.homeAssistantConfigured,
    },
  ].filter((method) => method.configured);

  async function toggle(key: MethodKey, next: boolean) {
    setValues((current) => ({ ...current, [key]: next }));
    setSaving(key);
    try {
      await api.patch<UserSettings>('/api/settings', { [key]: next });
      await invalidate(SETTINGS_WRITE_PREFIXES);
      onChanged?.();
    } catch (error) {
      setValues((current) => ({ ...current, [key]: !next }));
      toast({ title: 'Could not save that preference', description: errorMessage(error), variant: 'error' });
    } finally {
      setSaving(null);
    }
  }

  return (
    <div id="notification-methods">
      <SettingsGroup
        title="Where reminders go"
        footer="Reminders are sent to every method that is on. Test buttons still send on demand, even when a method is off here."
      >
        {methods.length === 0 ? (
          <SettingsRow>
            <span className="text-sm text-muted-foreground">
              No delivery methods configured yet. Turn on Push above, connect Apprise, or install the Home Assistant
              integration.
            </span>
          </SettingsRow>
        ) : (
          methods.map((method) => (
            <SettingsRow key={method.key}>
              <div className="min-w-0 flex-1">
                <Label htmlFor={method.id} className="block">
                  {method.label}
                </Label>
                <p className="pt-0.5 text-xs text-muted-foreground">{method.description}</p>
              </div>
              <Switch
                id={method.id}
                aria-label={method.label}
                checked={values[method.key]}
                disabled={saving !== null}
                onCheckedChange={(next) => void toggle(method.key, next)}
              />
            </SettingsRow>
          ))
        )}
      </SettingsGroup>
    </div>
  );
}
