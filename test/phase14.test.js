import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Phase 14: the JARVIS assistant module (phase 13/13.1) is removed
// completely — no slash command, no ,jarvis prefix, no rnk/jarvis wake
// word, no config panel, no help category, no log category — and the
// cleanup migration drops its tables and purges its guild setting and
// log rows from existing databases.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase14-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const { HELP_CATEGORIES } = await import('../src/helpData.js');
const { LOG_CATEGORIES } = await import('../src/logs.js');
const { parsePrefixCommand, handlePrefixMessage } =
  await import('../src/prefixCommands.js');

test('cleanup migration drops assistant tables, setting, and log rows', () => {
  const { db, purgeRemovedAssistantData } = database;
  // Recreate what a phase-13 database would contain.
  db.exec(`
    CREATE TABLE jarvis_todos (id INTEGER PRIMARY KEY, text TEXT);
    CREATE TABLE jarvis_reminders (id INTEGER PRIMARY KEY, text TEXT);
    CREATE TABLE jarvis_prefs (user_id TEXT PRIMARY KEY, persona TEXT);
  `);
  db.prepare(`INSERT INTO guild_settings (guild_id, key, value_json, updated_at)
    VALUES ('g1', 'jarvis', '{"enabled":true}', 1)`).run();
  db.prepare(`INSERT INTO guild_settings (guild_id, key, value_json, updated_at)
    VALUES ('g1', 'guard', '{"enabled":true}', 1)`).run();
  database.insertBotLog({
    guildId: 'g1', category: 'jarvis', action: 'jarvis:weather',
    summary: 'assistant ask',
  });
  database.insertBotLog({
    guildId: 'g1', category: 'guard', action: 'guard:test',
    summary: 'guard event',
  });

  purgeRemovedAssistantData();

  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map((row) => row.name);
  assert.ok(!tables.includes('jarvis_todos'));
  assert.ok(!tables.includes('jarvis_reminders'));
  assert.ok(!tables.includes('jarvis_prefs'));
  // Unrelated settings and logs survive the purge.
  assert.deepEqual(
    Object.keys(database.listGuildSettings('g1')), ['guard']);
  const logs = database.listBotLogs('g1', { limit: 50 }).rows;
  assert.deepEqual(logs.map((row) => row.category), ['guard']);
  // Idempotent: running it again on a clean database is a no-op.
  purgeRemovedAssistantData();
});

test('no assistant command, prefix, wake word, help, or log category', async () => {
  assert.ok(!fs.existsSync(new URL('../src/jarvis.js', import.meta.url)));
  assert.ok(!fs.existsSync(
    new URL('../src/commands/jarvis.js', import.meta.url)));
  const commandFiles = fs.readdirSync(
    new URL('../src/commands/', import.meta.url));
  assert.ok(!commandFiles.includes('jarvis.js'));

  assert.equal(parsePrefixCommand(',jarvis weather in Los Angeles'), null);
  assert.equal(parsePrefixCommand('rnk weather in Los Angeles'), null);

  // Saying the bot's name in chat does nothing again.
  let sent = 0;
  const message = {
    content: 'rnk weather in Los Angeles',
    author: { id: 'u1', bot: false },
    guild: { id: 'g1' },
    member: { id: 'u1' },
    channel: { send: async () => { sent += 1; } },
  };
  assert.equal(await handlePrefixMessage(message, {}), false);
  assert.equal(sent, 0);

  assert.ok(!HELP_CATEGORIES.some((category) => category.key === 'jarvis'));
  assert.ok(!LOG_CATEGORIES.includes('jarvis'));
});
