import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase15-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const activity = await import('../src/fgActivity.js');
const voice = await import('../src/voiceAwards.js');

let roleSeq = 500;
function fakeRole(name, position = 5) {
  roleSeq += 1;
  return {
    id: `role-${roleSeq}`, name, position, managed: false, hexColor: '#112233',
    hoist: false, mentionable: false,
    permissions: { has: () => false, add: () => ({ equals: () => true }), equals: () => true },
    async setPosition(pos) { this.position = pos; },
    async edit(patch) { Object.assign(this, patch); return this; },
    async delete() { this.deleted = true; },
  };
}
function fakeMember(guild, id, username = id) {
  const member = {
    id, displayName: username, guild,
    user: { id, username, bot: false, tag: `${username}#0001` },
    permissions: { has: () => true },
    roles: {
      cache: new Map(), highest: { position: 50 },
      async add(role) { member.roles.cache.set(role.id, role); },
      async remove(role) { member.roles.cache.delete(role.id ?? role); },
    },
    displayAvatarURL: () => 'https://cdn.example/avatar.png',
    async send() {},
  };
  guild.members.cache.set(id, member);
  return member;
}
function fakeGuild(id) {
  const guild = {
    id, name: '/uhh', ownerId: 'owner-1', premiumTier: 2, afkChannelId: 'afk-1',
    available: true,
    roles: {
      cache: new Map(),
      async fetch(roleId) { return guild.roles.cache.get(roleId) ?? null; },
      async create(opts) {
        const role = fakeRole(opts.name, 1);
        Object.assign(role, opts);
        guild.roles.cache.set(role.id, role);
        return role;
      },
      async edit(roleId, patch) {
        const role = guild.roles.cache.get(roleId);
        Object.assign(role, patch);
        return role;
      },
    },
    channels: { cache: new Map(), async fetch() { return null; } },
    members: {
      cache: new Map(), me: null,
      async fetch(arg) {
        const userId = typeof arg === 'object' ? arg.user : arg;
        const member = guild.members.cache.get(userId);
        if (!member) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return member;
      },
    },
    voiceStates: { cache: new Map() },
    presences: { cache: new Map() },
    client: null,
  };
  const me = fakeMember(guild, 'bot-1', 'rnk');
  me.user.bot = true;
  guild.members.me = me;
  return guild;
}
function state(guild, member, channelId, extra = {}) {
  return {
    id: member.id, channelId, member, guild,
    selfMute: false, serverMute: false, selfDeaf: false, serverDeaf: false,
    streaming: false, selfVideo: false, ...extra,
  };
}
function giveFgRole(guild, member, name = 'Crew') {
  const role = fakeRole(name, 10);
  guild.roles.cache.set(role.id, role);
  member.roles.cache.set(role.id, role);
  database.upsertPersonalRole(guild.id, member.id, {
    role_id: role.id, name, color: '#123456', active: 1,
  });
  return role;
}

test('voice qualification: sub-second updates do not truncate away time', () => {
  const guildId = 'g-truncate';
  const t0 = 1_700_000_000_000;
  database.startVoiceSession(guildId, 'u1', 'vc-1', t0);
  database.updateVoiceQualification(guildId, 'u1', true, t0);
  // Busy VC: a voice event every 400ms re-syncs qualification.
  for (let i = 1; i <= 10; i++) {
    database.updateVoiceQualification(guildId, 'u1', true, t0 + i * 400);
  }
  const session = database.listActiveVoiceSessions(guildId)[0];
  assert.equal(session.fg_qualified_seconds, 4);
});

test('voice qualification: long gaps are not capped at 150s', () => {
  const guildId = 'g-cap';
  const t0 = 1_700_000_000_000;
  database.startVoiceSession(guildId, 'u1', 'vc-1', t0);
  database.updateVoiceQualification(guildId, 'u1', true, t0, { streaming: true });
  const updated = database.updateVoiceQualification(guildId, 'u1', true, t0 + 3600_000,
    { streaming: true });
  assert.equal(updated.fg_qualified_seconds, 3600);
  assert.equal(updated.fg_stream_seconds, 3600);
  const closed = database.closeVoiceSession(guildId, 'u1', t0 + 3660_000);
  assert.equal(closed.fg_qualified_seconds, 3660);
});

test('memberActivity: stream/video do not inflate voice seconds', () => {
  const guild = fakeGuild('g-stream');
  const member = fakeMember(guild, 'u-stream');
  const now = Date.now();
  const dayKey = activity.dayKeyFor(now);
  for (const [kind, amount] of [['voice', 3600], ['stream', 3600], ['video', 1800], ['message', 2]]) {
    database.insertFgActivityAggregated({
      guildId: guild.id, userId: member.id, ownerId: member.id, kind, amount, at: now,
      dedupeKey: `phase15-stream:${kind}`,
    }, dayKey);
  }
  const totals = activity.memberActivity(guild, member.id, 1, now);
  assert.equal(totals.voiceSeconds, 3600);
  assert.equal(totals.messages, 2);
});

test('leaderboard: provisional open session does not leak pre-window time into 1d', () => {
  const guild = fakeGuild('g-provisional');
  const member = fakeMember(guild, 'u-prov');
  giveFgRole(guild, member);
  // Noon Pacific on a fixed day; session started 2 days earlier with a
  // huge qualified total that was never checkpointed.
  const now = Date.UTC(2026, 0, 15, 20, 0); // noon PST
  const started = now - 2 * 86400_000;
  database.startVoiceSession(guild.id, member.id, 'vc-1', started);
  database.db.prepare(`UPDATE voice_sessions SET fg_qualified = 1,
    fg_qualified_seconds = 100000, fg_checked_at = ?, last_seen_at = ?
    WHERE guild_id = ? AND user_id = ?`).run(now, now, guild.id, member.id);
  const { crews, window } = activity.leaderboard(guild, 1, now);
  const maxToday = Math.floor((now - window.start) / 1000);
  assert.ok(crews[0].voiceSeconds <= maxToday,
    `1d voice ${crews[0].voiceSeconds} exceeds today elapsed ${maxToday}`);
});

test('sync: unavailable guild does not close every session', async () => {
  const guild = fakeGuild('g-unavailable');
  const member = fakeMember(guild, 'u-unavail');
  database.startVoiceSession(guild.id, member.id, 'vc-1', Date.now() - 600_000);
  guild.available = false;
  await voice.syncVoiceSessions(guild);
  assert.equal(database.listActiveVoiceSessions(guild.id).length, 1);
});

test('sync: channel move while bot was down closes old interval at last heartbeat', async () => {
  const guild = fakeGuild('g-moved-down');
  const member = fakeMember(guild, 'u-moved');
  const t0 = Date.now() - 3600_000;
  database.startVoiceSession(guild.id, member.id, 'vc-1', t0);
  database.heartbeatVoiceSession(guild.id, member.id, t0 + 600_000);
  guild.voiceStates.cache.set(member.id, state(guild, member, 'vc-2'));
  const now = Date.now();
  await voice.syncVoiceSessions(guild, now);
  const sessions = database.listActiveVoiceSessions(guild.id);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].channel_id, 'vc-2');
  assert.ok(sessions[0].started_at >= now - 1000, 'new session starts at reconciliation');
  const intervals = database.listVoiceIntervals(guild.id, 0, now + 1)
    .filter((i) => i.ended_at != null);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].channel_id, 'vc-1');
  assert.equal(intervals[0].ended_at, t0 + 600_000);
});

test('voice event updates only the affected member, not everyone in VC', () => {
  const guild = fakeGuild('g-event-scope');
  const a = fakeMember(guild, 'u-a');
  const b = fakeMember(guild, 'u-b');
  const sentinel = Date.now() - 123_456;
  database.startVoiceSession(guild.id, b.id, 'vc-1', sentinel - 600_000);
  database.db.prepare(`UPDATE voice_sessions SET fg_checked_at = ?, last_seen_at = ?
    WHERE guild_id = ? AND user_id = ?`).run(sentinel, sentinel, guild.id, b.id);
  guild.voiceStates.cache.set(a.id, state(guild, a, 'vc-1'));
  guild.voiceStates.cache.set(b.id, state(guild, b, 'vc-1'));
  voice.handleVoiceStateUpdate(state(guild, a, null), state(guild, a, 'vc-1'));
  const bSession = database.listActiveVoiceSessions(guild.id)
    .find((s) => s.user_id === b.id);
  assert.equal(bSession.fg_checked_at, sentinel, 'other member untouched by event');
});

test('checkpoint: FG voice flushes during session and survives role loss', async () => {
  const guild = fakeGuild('g-checkpoint');
  const member = fakeMember(guild, 'u-check');
  const role = giveFgRole(guild, member);
  const t0 = Date.now() - 3600_000;
  database.startVoiceSession(guild.id, member.id, 'vc-1', t0);
  database.updateVoiceQualification(guild.id, member.id, true, t0);
  guild.voiceStates.cache.set(member.id, state(guild, member, 'vc-1'));
  await voice.syncVoiceSessions(guild, t0 + 1800_000);
  let totals = activity.memberActivity(guild, member.id, 30, t0 + 1800_000);
  assert.ok(totals.voiceSeconds >= 1799, `checkpointed during session: ${totals.voiceSeconds}`);
  // Role lost mid-session: remaining time still credits the crew they
  // were in while earning it, instead of vanishing at close.
  member.roles.cache.delete(role.id);
  await voice.syncVoiceSessions(guild, t0 + 3600_000);
  voice.handleVoiceStateUpdate(state(guild, member, 'vc-1'), state(guild, member, null));
  totals = activity.memberActivity(guild, member.id, 30, Date.now());
  assert.ok(totals.voiceSeconds >= 3500, `full session credited: ${totals.voiceSeconds}`);
  const crews = activity.leaderboard(guild, 30, Date.now()).crews;
  assert.equal(crews[0].ownerId, member.id);
});

test('top10 scoring: overlapping intervals count once (union)', () => {
  const ranked = voice.scoreVoiceIntervals([
    { user_id: 'u1', started_at: 0, ended_at: 3600_000 },
    { user_id: 'u1', started_at: 1800_000, ended_at: 5400_000 },
    { user_id: 'u2', started_at: 0, ended_at: 3600_000 },
  ], 0, 7200_000);
  assert.equal(ranked.find((r) => r.userId === 'u1').seconds, 5400);
  assert.equal(ranked.find((r) => r.userId === 'u2').seconds, 3600);
});

test('top10 awards: history retained per period and missed periods catch up', () => {
  database.updateVoiceAward('g-awards', 'daily', '2026-01-01', [{ userId: 'u1', seconds: 10 }]);
  database.updateVoiceAward('g-awards', 'daily', '2026-01-02', [{ userId: 'u2', seconds: 20 }]);
  const awards = database.listVoiceAwards('g-awards');
  assert.equal(awards.length, 2, 'previous period awards retained');
  // Bot down for days: every completed period after the last processed
  // key is returned, oldest first.
  const now = new Date(Date.UTC(2026, 0, 15, 20, 0)); // noon PST Jan 15
  const periods = voice.completedVoicePeriods('daily', now, '2026-01-11');
  assert.deepEqual(periods.map((p) => p.key), ['2026-01-12', '2026-01-13', '2026-01-14']);
  const weekly = voice.completedVoicePeriods('weekly', now, null);
  assert.equal(weekly.length, 1);
  assert.equal(weekly[0].key, voice.getCompletedVoicePeriod('weekly', now).key);
});

test('repair/drift: pruning raw events does not make repair delete aggregates', () => {
  const guildId = 'g-prune';
  const old = Date.now() - 500 * 86400_000;
  database.insertFgActivityAggregated({
    guildId, userId: 'u-old', ownerId: 'u-old', kind: 'voice', amount: 7200, at: old,
    dedupeKey: 'phase15-old-voice',
  }, activity.dayKeyFor(old));
  database.pruneFgActivity(400 * 86400_000, Date.now());
  assert.deepEqual(database.fgAggregateDrift(guildId), [],
    'pruned history is not drift');
  database.rebuildFgDaily(guildId, (at) => activity.dayKeyFor(at));
  const rows = database.listFgDaily(guildId, '0000-01-01');
  assert.equal(rows.reduce((sum, r) => sum + r.amount, 0), 7200,
    'repair preserves aggregates older than raw retention');
});

test('drift: per-bucket mismatch detected even when kind totals match', () => {
  const guildId = 'g-drift-bucket';
  const now = Date.now();
  for (const userId of ['u-x', 'u-y']) {
    database.insertFgActivityAggregated({
      guildId, userId, ownerId: userId, kind: 'voice', amount: 100, at: now,
      dedupeKey: `phase15-drift:${userId}`,
    }, activity.dayKeyFor(now));
  }
  // Swap amounts between users: kind total unchanged, buckets wrong.
  database.db.prepare(`UPDATE fg_daily SET amount = 150
    WHERE guild_id = ? AND user_id = 'u-x'`).run(guildId);
  database.db.prepare(`UPDATE fg_daily SET amount = 50
    WHERE guild_id = ? AND user_id = 'u-y'`).run(guildId);
  assert.ok(database.fgAggregateDrift(guildId).length > 0);
});

test('database persist: continuous writes cannot starve the flush', async () => {
  const marker = `persist-marker-${Date.now()}`;
  database.setGuildSetting('g-persist', 'probe', marker);
  const started = Date.now();
  // Keep writing faster than the 250ms debounce for ~600ms.
  while (Date.now() - started < 600) {
    database.heartbeatVoiceSession('g-persist', 'nobody', Date.now());
    await new Promise((resolve) => setTimeout(resolve, 90));
    if (Date.now() - started >= 400) break;
  }
  const onDisk = fs.readFileSync(database.databaseFilePath);
  assert.ok(onDisk.includes(Buffer.from(marker)),
    'flush happened within max delay despite continuous writes');
});

test('uncached member in VC is still tracked (member object null)', async () => {
  const guild = fakeGuild('g-uncached');
  const member = fakeMember(guild, 'u-uncached');
  // Voice state present but member not in cache (large guild / boot).
  guild.voiceStates.cache.set(member.id, {
    id: member.id, channelId: 'vc-1', member: null, guild,
    streaming: false, selfVideo: false,
  });
  await voice.syncVoiceSessions(guild, Date.now());
  assert.equal(database.listActiveVoiceSessions(guild.id).length, 1);
  // Known bots are still excluded.
  const botState = {
    id: 'bot-9', channelId: 'vc-1', guild, streaming: false, selfVideo: false,
    member: { id: 'bot-9', user: { id: 'bot-9', bot: true } },
  };
  guild.voiceStates.cache.set('bot-9', botState);
  await voice.syncVoiceSessions(guild, Date.now());
  assert.equal(database.listActiveVoiceSessions(guild.id)
    .filter((s) => s.user_id === 'bot-9').length, 0);
});

test('guild delete closes open voice sessions at last heartbeat', () => {
  const guild = fakeGuild('g-guild-delete');
  const member = fakeMember(guild, 'u-gd');
  const t0 = Date.now() - 3600_000;
  database.startVoiceSession(guild.id, member.id, 'vc-1', t0);
  database.heartbeatVoiceSession(guild.id, member.id, t0 + 600_000);
  voice.closeGuildVoiceSessions(guild);
  assert.equal(database.listActiveVoiceSessions(guild.id).length, 0);
  const intervals = database.listVoiceIntervals(guild.id, 0, Date.now() + 1)
    .filter((i) => i.ended_at != null);
  assert.equal(intervals[0].ended_at, t0 + 600_000);
});
