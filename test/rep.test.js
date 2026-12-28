import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-rewards-'));
process.env.DATA_DIR = dataDir;
const { getCompletedVoicePeriod, scoreVoiceIntervals } = await import('../src/voiceAwards.js');
const database = await import('../src/database.js');
const { addGuardAllowlistUser, removeGuardAllowlistUser } = await import('../src/vanityGuard.js');

test('daily and weekly award periods use Pacific calendar boundaries across DST', () => {
  const daily = getCompletedVoicePeriod('daily', new Date('2024-03-11T08:00:00.000Z'));
  assert.equal(daily.key, '2024-03-10');
  assert.equal(daily.start, Date.parse('2024-03-10T08:00:00.000Z'));
  assert.equal(daily.end, Date.parse('2024-03-11T07:00:00.000Z'));

  const weekly = getCompletedVoicePeriod('weekly', new Date('2024-03-13T18:00:00.000Z'));
  assert.equal(weekly.key, '2024-03-04');
  assert.equal(weekly.start, Date.parse('2024-03-04T08:00:00.000Z'));
  assert.equal(weekly.end, Date.parse('2024-03-11T07:00:00.000Z'));
});

test('voice ranking clips intervals to the period and returns only the top ten', () => {
  const intervals = Array.from({ length: 11 }, (_, index) => ({
    user_id: String(index).padStart(2, '0'),
    started_at: 0,
    ended_at: (21 - index) * 1000,
  }));
  const ranked = scoreVoiceIntervals(intervals, 2000, 9000);
  assert.equal(ranked.length, 10);
  assert.deepEqual(ranked.slice(0, 3), [
    { userId: '00', seconds: 7 },
    { userId: '01', seconds: 7 },
    { userId: '02', seconds: 7 },
  ]);
});

test('Rep configuration and Guard backup/allowlist are isolated by guild', () => {
  database.upsertRepConfig('guild-a', { top10_daily_enabled: true, abuse_threshold: 7 });
  database.upsertRepConfig('guild-b', { top10_weekly_enabled: true });
  assert.equal(database.getRepConfig('guild-a').abuse_threshold, 7);
  assert.equal(database.getRepConfig('guild-b').abuse_threshold, 5);
  assert.equal(database.getRepConfig('guild-a').top10_weekly_enabled, 0);

  database.upsertGuardConfig('guild-a', {
    enabled: true,
    server_name: 'Alpha',
    channel_snapshot: { channels: [{ id: 'channel-a', name: 'general' }], categoryMap: {} },
    allowlist: ['user-a'],
  });
  database.upsertGuardConfig('guild-b', {
    enabled: true,
    server_name: 'Beta',
    channel_snapshot: { channels: [{ id: 'channel-b', name: 'chat' }], categoryMap: {} },
    allowlist: ['user-b'],
  });
  assert.equal(database.getGuardConfig('guild-a').channel_snapshot.channels[0].id, 'channel-a');
  assert.deepEqual(database.getGuardConfig('guild-a').allowlist, ['user-a']);
  assert.deepEqual(database.getGuardConfig('guild-b').allowlist, ['user-b']);
  addGuardAllowlistUser('guild-a', 'user-extra');
  removeGuardAllowlistUser('guild-a', 'user-a');
  assert.deepEqual(database.getGuardConfig('guild-a').allowlist, ['user-extra']);
  assert.deepEqual(database.getGuardConfig('guild-b').allowlist, ['user-b']);
});

test('Rep role grant records the bot source and grace expiry per guild/member', () => {
  database.setRepRoleGrant('guild-a', 'user-a', 'rep', {
    roleId: 'role-a',
    grantedByBot: true,
    removeAfter: 5000,
  });
  database.setRepRoleGrant('guild-b', 'user-a', 'rep', {
    roleId: 'role-b',
    grantedByBot: false,
  });
  assert.equal(database.getRepRoleGrant('guild-a', 'user-a', 'rep').granted_by_bot, 1);
  assert.equal(database.getRepRoleGrant('guild-b', 'user-a', 'rep').granted_by_bot, 0);
  assert.equal(database.listExpiredRepRoleGrants(5000).length, 1);
});

test('abuse suspension is scoped to the guild and expires', () => {
  database.suspendRepRole('guild-a', 'user-a', 'top10', 5000);
  assert.equal(database.isRepRoleSuspended('guild-a', 'user-a', 'top10', 4999), true);
  assert.equal(database.isRepRoleSuspended('guild-a', 'user-a', 'top10', 5000), false);
  assert.equal(database.isRepRoleSuspended('guild-b', 'user-a', 'top10', 4999), false);
  assert.equal(database.listExpiredRepRoleSuspensions(4999).length, 0);
  assert.equal(database.listExpiredRepRoleSuspensions(5000).length, 1);
  database.deleteRepRoleSuspension('guild-a', 'user-a', 'top10');
  assert.equal(database.listExpiredRepRoleSuspensions(5000).length, 0);
});

test.after(() => {
  database.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
