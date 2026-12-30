'use client';

import { useEffect, useRef } from 'react';
import { detectDeviceTimezone } from '@/lib/device-timezone';
import { api } from '@/lib/api-client';
import { affectsFor } from '@/lib/offline-rules';
import { invalidate } from '@/lib/store';
import type { UserSettings } from '@/lib/types';

/**
 * Keeps the account's timezone on the current device's zone without asking.
 *
 * The server uses the saved zone for reminders, date buckets and habit
 * periods, so detecting only in the browser would leave the backend on UTC.
 * The hook therefore patches the setting and invalidates bootstrap so every
 * reader switches in the same pass. It runs again when the app returns to the
 * foreground, which is when a journey or a daylight-saving change becomes
 * visible to the page.
 */
export function useDeviceTimezoneSync(serverZone: string | undefined): void {
  const pending = useRef<string | null>(null);

  useEffect(() => {
    if (!serverZone) return;
    let disposed = false;

    const sync = async () => {
      const deviceZone = detectDeviceTimezone();
      if (!deviceZone) return;
      if (deviceZone === serverZone) {
        pending.current = null;
        return;
      }

      const attempt = `${serverZone}->${deviceZone}`;
      if (pending.current === attempt) return;
      pending.current = attempt;

      try {
        await api.patch<UserSettings>('/api/settings', { timezone: deviceZone });
        if (!disposed) await invalidate(affectsFor('POST', '/api/settings'));
      } catch (error) {
        pending.current = null;
        console.warn('[timezone] could not follow this device:', error instanceof Error ? error.message : error);
      }
    };

    void sync();

    const onFocus = () => void sync();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      disposed = true;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [serverZone]);
}
