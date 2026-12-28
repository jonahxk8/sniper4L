import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-announce-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const { upsertTagConfig, getTagConfig, tagAnnouncementChannelId, tagLogChannelId } = database;

test('announcement channel falls back to log channel until set separately', () => {
  const config = upsertTagConfig('guild-ann', { log_channel_id: '111' });
  assert.equal(config.announcement_channel_id, null);
  assert.equal(tagAnnouncementChannelId(config), '111');
  assert.equal(tagLogChannelId(config), '111');

  const split = upsertTagConfig('guild-ann', { announcement_channel_id: '222' });
  assert.equal(tagAnnouncementChannelId(split), '222');
  assert.equal(tagLogChannelId(split), '111');

  // Clearing each is independent: clearing announcement returns to the
  // log-channel fallback; clearing log leaves announcements untouched.
  const clearedAnn = upsertTagConfig('guild-ann', { announcement_channel_id: null });
  assert.equal(tagAnnouncementChannelId(clearedAnn), '111');
  upsertTagConfig('guild-ann', { announcement_channel_id: '222' });
  const clearedLog = upsertTagConfig('guild-ann', { log_channel_id: null });
  assert.equal(tagAnnouncementChannelId(clearedLog), '222');
  assert.equal(tagLogChannelId(clearedLog), null);
  assert.equal(tagAnnouncementChannelId(null), null);
  assert.equal(tagAnnouncementChannelId({}), null);
});

test('old-schema DB migrates: column added, log channel preserved, fallback applies', async () => {
  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-announce-old-'));
  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs();
  const old = new SQL.Database();
  old.exec(`CREATE TABLE guild_tag_config (
    guild_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
    reward_role_id TEXT, log_channel_id TEXT, adoption_message TEXT,
    remove_on_drop INTEGER NOT NULL DEFAULT 1,
    log_adopt_drop INTEGER NOT NULL DEFAULT 1, embed_color TEXT,
    observed_tag TEXT, observed_badge_hash TEXT, observed_badge_type INTEGER,
    observed_primary TEXT, observed_secondary TEXT, updated_at INTEGER NOT NULL);
    INSERT INTO guild_tag_config (guild_id, enabled, log_channel_id, updated_at)
    VALUES ('guild-old', 1, '999', 1);`);
  fs.writeFileSync(path.join(oldDir, 'bot.sqlite'), Buffer.from(old.export()));
  const script = `
    const db = await import('./src/database.js');
    const config = db.getTagConfig('guild-old');
    console.log(JSON.stringify({
      log: config.log_channel_id,
      announcement: config.announcement_channel_id,
      effective: db.tagAnnouncementChannelId(config),
    }));`;
  const out = execFileSync(process.execPath,
    ['--input-type=module', '-e', script],
    { cwd: process.cwd(), env: { ...process.env, DATA_DIR: oldDir }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)),
    { log: '999', announcement: null, effective: '999' });
});

test('both config surfaces render separate announcement and log pickers/rows', async () => {
  upsertTagConfig('guild-panel-ann', { log_channel_id: '111', announcement_channel_id: '222' });
  const guild = {
    id: 'guild-panel-ann', name: '/uhh',
    roles: { cache: new Map() }, channels: { cache: new Map() },
    members: { cache: new Map() },
  };
  const { configView } = await import('../src/commands/config.js');
  const panel = JSON.stringify(configView('tag', null, guild, 'user-1').components[0].toJSON());
  assert.ok(panel.includes('Pick the announcement channel'));
  assert.ok(panel.includes('Pick the log channel'));
  assert.ok(panel.includes('Announcement Channel:'));
  assert.ok(panel.includes('Log Channel:'));
  assert.ok(!panel.includes('announcement/log'));

  const { panelComponents } = await import('../src/commands/tag.js');
  const rows = JSON.stringify(panelComponents('guild-panel-ann', 'user-1', getTagConfig('guild-panel-ann'))
    .map((row) => row.toJSON()));
  assert.ok(rows.includes('Pick the announcement channel'));
  assert.ok(rows.includes('Pick the log channel'));
  assert.ok(!rows.includes('announcement/log'));
});

test('backup export/import carries announcement_channel_id', async () => {
  const { exportConfig, validateImport, applyImport } = await import('../src/backups.js');
  upsertTagConfig('guild-export-ann', { log_channel_id: '111111111111111111', announcement_channel_id: '222222222222222222' });
  const exported = exportConfig('guild-export-ann');
  assert.equal(exported.tag.announcement_channel_id, '222222222222222222');
  assert.equal(exported.tag.log_channel_id, '111111111111111111');
  validateImport(exported);
  assert.throws(() => validateImport({
    ...exported, tag: { ...exported.tag, announcement_channel_id: 'not-an-id' },
  }));
  const guild = {
    id: 'guild-import-ann',
    roles: { cache: new Map() },
    channels: { cache: new Map([['111111111111111111', {}], ['222222222222222222', {}]]) },
  };
  applyImport(guild, exported);
  const imported = getTagConfig('guild-import-ann');
  assert.equal(imported.announcement_channel_id, '222222222222222222');
  assert.equal(imported.log_channel_id, '111111111111111111');
});
