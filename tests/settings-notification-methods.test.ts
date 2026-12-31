/**
 * Per-method reminder routing.
 *
 * Each configured destination has its own switch, so one account can keep
 * Apprise while turning Home Assistant off (or the reverse). These cases pin
 * the defaults, persistence, and the settings UI's configured-only contract.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetEnvCache } from '@/lib/env';
import { resetDialectCache } from '@/server/db/dialect';
import { closeDb, getDb } from '@/server/db';
import { user } from '@/server/db/schema';
import { getSettings, updateSettings } from '@/server/repos/settings';

const USER_ID = 'user-notification-methods';

let tempDir = '';

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasktick-notification-methods-'));
  const file = path.join(tempDir, 'notification-methods.db');
  process.env.DATABASE_URL = `file:${file}`;
  process.env.BETTER_AUTH_SECRET = 'test-secret-test-secret-test-secret-0004';

  resetEnvCache();
  resetDialectCache();
  await closeDb();

  const handle = new Database(file);
  try {
    handle.pragma('journal_mode = WAL');
    handle.pragma('foreign_keys = ON');
    migrate(drizzle(handle), { migrationsFolder: path.join(process.cwd(), 'drizzle', 'sqlite') });
  } finally {
    handle.close();
  }

  await getDb().insert(user).values({
    id: USER_ID,
    name: 'Router',
    email: 'router@example.test',
    emailVerified: true,
    timezone: 'UTC',
  });
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('notification method switches', () => {
  it('defaults every destination on for an existing-style account', async () => {
    const settings = await getSettings(USER_ID);
    expect(settings.notifyPush).toBe(true);
    expect(settings.notifyApprise).toBe(true);
    expect(settings.notifyHomeAssistant).toBe(true);
  });

  it('persists each switch independently', async () => {
    await getSettings(USER_ID);
    await updateSettings(USER_ID, { notifyApprise: false, notifyHomeAssistant: false });
    let settings = await getSettings(USER_ID);
    expect(settings.notifyPush).toBe(true);
    expect(settings.notifyApprise).toBe(false);
    expect(settings.notifyHomeAssistant).toBe(false);

    await updateSettings(USER_ID, { notifyPush: false, notifyApprise: true });
    settings = await getSettings(USER_ID);
    expect(settings.notifyPush).toBe(false);
    expect(settings.notifyApprise).toBe(true);
    expect(settings.notifyHomeAssistant).toBe(false);
  });

  it('shows a toggle only for a configured method', () => {
    const ui = fs.readFileSync(path.join(process.cwd(), 'src/components/settings/NotificationMethods.tsx'), 'utf8');
    expect(ui).toContain("label: 'Push notifications'");
    expect(ui).toContain("configured: payload.capabilities.push && payload.pushDevices > 0");
    expect(ui).toContain("label: 'Apprise'");
    expect(ui).toContain("configured: (settings.appriseUrl ?? '').trim().length > 0 && settings.appriseKeyConfigured");
    expect(ui).toContain("label: 'Home Assistant'");
    expect(ui).toContain('configured: payload.homeAssistantConfigured');
    expect(ui).toContain('.filter((method) => method.configured)');

    const page = fs.readFileSync(path.join(process.cwd(), 'src/app/(app)/settings/notifications/page.tsx'), 'utf8');
    expect(page).toContain('<NotificationMethods payload={settings.data} onChanged={() => void settings.refresh()} />');

    const route = fs.readFileSync(path.join(process.cwd(), 'src/app/api/settings/route.ts'), 'utf8');
    expect(route).toContain('homeAssistantConfigured: haRegistration !== null');
  });
});
