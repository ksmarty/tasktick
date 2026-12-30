/**
 * Reads the IANA zone the browser is currently using.
 *
 * This is the device's present zone, including a new zone after travel or a
 * daylight-saving change, rather than a stored preference. `resolvedOptions`
 * can throw in very old webviews and may return an empty string, so both are
 * treated as "no answer" and the caller leaves the server setting alone.
 */
export function detectDeviceTimezone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone) return null;
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}
