/**
 * The timezone follows the device without the user choosing it.
 *
 * The pure half reads what the runtime reports; the rest is wiring — mounted
 * once in the shell, patched into settings, invalidated so every screen sees
 * the new zone, and refreshed when the tab returns to the foreground. Those
 * pieces live in React hooks and are pinned as source.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectDeviceTimezone } from '@/lib/device-timezone';

const ROOT = new URL('..', import.meta.url);
const source = (relative: string): string => readFileSync(new URL(relative, ROOT), 'utf8');

const HELPER = source('src/lib/device-timezone.ts');
const HOOK = source('src/components/app/useDeviceTimezoneSync.ts');
const SHELL = source('src/components/app/AppShell.tsx');
const SETTINGS_UI = source('src/components/settings/DateTimeSettings.tsx');
const SETTINGS_INDEX = source('src/components/settings/index.ts');

describe('detectDeviceTimezone', () => {
  it('returns the runtime’s current IANA zone', () => {
    const detected = detectDeviceTimezone();
    expect(detected).toBeTruthy();
    expect(() => new Intl.DateTimeFormat('en-US', { timeZone: detected ?? undefined })).not.toThrow();
  });

  it('treats an unusable runtime answer as no answer', () => {
    expect(HELPER).toContain('resolvedOptions().timeZone');
    expect(HELPER).toContain("new Intl.DateTimeFormat('en-US', { timeZone: zone })");
    expect(HELPER).toContain('return null');
  });
});

describe('automatic device timezone sync', () => {
  it('patches the setting and invalidates every reader', () => {
    expect(HOOK).toContain("api.patch<UserSettings>('/api/settings', { timezone: deviceZone })");
    expect(HOOK).toContain("await invalidate(affectsFor('POST', '/api/settings'))");
  });

  it('dedupes a failed or in-flight zone pair and retries on the next focus', () => {
    expect(HOOK).toContain('const attempt = `${serverZone}->${deviceZone}`');
    expect(HOOK).toContain("window.addEventListener('focus', onFocus)");
    expect(HOOK).toContain("document.addEventListener('visibilitychange', onVisibility)");
    expect(HOOK).toContain("if (document.visibilityState === 'visible') void sync()");
    expect(HOOK).toContain('pending.current = null');
  });

  it('is mounted once by the app shell with the bootstrap zone', () => {
    expect(SHELL).toContain("import { useDeviceTimezoneSync } from '@/components/app/useDeviceTimezoneSync'");
    expect(SHELL).toContain('useDeviceTimezoneSync(data?.settings.timezone)');
  });

  it('leaves the settings screen reporting the zone instead of asking for one', () => {
    expect(SETTINGS_UI).toContain('settings.timezone');
    expect(SETTINGS_UI).toContain('Matched to this device');
    expect(SETTINGS_UI).toContain('Change the zone in your device settings');
    expect(SETTINGS_UI).not.toContain('Use this device');
    expect(SETTINGS_UI).not.toContain('listTimeZones');
    expect(SETTINGS_INDEX).not.toContain('listTimeZones');
  });
});
