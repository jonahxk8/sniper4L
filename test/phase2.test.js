import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase2-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const { bleedEmbed, bleedDescription, matchMembers, personLabel, DIVIDER } = await import('../src/bleed.js');
const { EventAggregator, summarizeEvents } = await import('../src/logs.js');
const { guardDecision } = await import('../src/vanityGuard.js');

const member = (id, username, displayName, nickname = null, bot = false) => ({
  id, nickname, displayName, user: { id, username, globalName: displayName, bot },
});

test('guard-style embed: plain title, fields, no color/author/footer/timestamp', () => {
  const embed = bleedEmbed(null, {
    title: 'Dangerous Role Antinuke',
    summary: 'A dangerous role was added in your server **/uhh**.',
    alert: true,
    fields: [{ name: 'Actor', value: '**s2drk** (@s2drk)' }],
    footer: '/uhh',
  });
  const json = embed.toJSON();
  assert.equal(json.title, 'Dangerous Role Antinuke');
  assert.equal(json.description, 'A dangerous role was added in your server **/uhh**.');
  assert.equal(json.color, undefined);
  assert.equal(json.author, undefined);
  assert.equal(json.footer, undefined);
  assert.equal(json.timestamp, undefined);
  assert.equal(json.fields.length, 1);
  assert.equal(bleedDescription('x'.repeat(9000)).length, 4096);
  const plain = bleedEmbed(null, { title: 'Top 10 VC', summary: 'ok' }).toJSON();
  assert.equal(plain.title, 'Top 10 VC');
});

test('personLabel shows display name + username, never raw ID alone', () => {
  assert.equal(personLabel(member('1', 's2drk', 'S2')), '**S2** (@s2drk)');
  assert.equal(personLabel({ id: '2', username: 'rnk' }), '**@rnk**');
  assert.equal(personLabel(null), 'an unverified actor');
});

test('resolver: mention, ID, username, nickname, case-insensitive, ambiguous, none', () => {
  const members = [
    member('111111111111111111', 's2drk', 'S2', 'dark'),
    member('222222222222222222', 'rnk', 'Rank'),
    member('333333333333333333', 'rank2', 'Rank'),
    member('444444444444444444', 'ticketbot', 'Ticket Tool', null, true),
  ];
  assert.equal(matchMembers(members, '<@111111111111111111>').member.user.username, 's2drk');
  assert.equal(matchMembers(members, '222222222222222222').member.user.username, 'rnk');
  assert.equal(matchMembers(members, 'S2DRK').member.id, '111111111111111111');
  assert.equal(matchMembers(members, '@rnk').member.id, '222222222222222222');
  assert.equal(matchMembers(members, 'dark').member.id, '111111111111111111');
  assert.equal(matchMembers(members, 'Rank').status, 'ambiguous');
  assert.equal(matchMembers(members, 'nobody').status, 'none');
  assert.equal(matchMembers(members, 'ticket tool').member.user.bot, true);
});

test('aggregator dedupes and summarizes bursts', () => {
  const flushed = [];
  const agg = new EventAggregator({ windowMs: 60_000, onFlush: (k, p) => flushed.push(p) });
  agg.add('g:guard', { title: 'Channel Antinuke', summary: 'Removed **ticket-32** in **/uhh**.', guildName: '/uhh', alert: true });
  agg.add('g:guard', { title: 'Channel Antinuke', summary: 'Removed **ticket-32** in **/uhh**.', guildName: '/uhh', alert: true });
  agg.add('g:guard', { title: 'Channel Antinuke', summary: 'Restored **selfies** in **/uhh**.', guildName: '/uhh', alert: true });
  const payload = agg.flush('g:guard');
  assert.equal(payload.total, 3);
  assert.ok(payload.summary.includes('3 events'));
  assert.ok(payload.summary.includes('(×2)'));
  assert.equal(flushed.length, 1);
  const single = summarizeEvents([{ title: 'T', summary: 'one', count: 1 }]);
  assert.equal(single.summary, 'one');
});

test('guard decision: trusted bots allowed, unverified reverts', () => {
  const base = { botId: 'bot', guildOwnerId: 'owner', configuredOwnerId: 'cfg', allowlist: ['a'] };
  assert.equal(guardDecision({ ...base, actorId: 'ticketbot', trustedBots: ['ticketbot'] }), 'allow');
  assert.equal(guardDecision({ ...base, actorId: null, trustedBots: ['ticketbot'] }), 'revert-unverified');
  assert.equal(guardDecision({ ...base, actorId: 'stranger', trustedBots: [] }), 'revert');
  assert.equal(guardDecision({ ...base, actorId: 'owner' }), 'allow');
});

test('guild settings round-trip and token tables are gone', () => {
  database.setGuildSetting('g1', 'logs', { channelId: '123', categories: { guard: false } });
  assert.equal(database.getGuildSetting('g1', 'logs').channelId, '123');
  assert.equal(database.getGuildSetting('g1', 'missing', 'fb'), 'fb');
  const tables = database.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  assert.ok(!tables.includes('user_token'));
  assert.ok(tables.includes('guild_settings'));
});

test('doctor checks evaluate pass/warn/fail with fixes', async () => {
  const { evaluateDoctorChecks } = await import('../src/doctor.js');
  const checks = evaluateDoctorChecks({
    missingPermissions: ['View Audit Log'],
    hierarchyProblems: [],
    auditLogOk: false,
    dbWritable: true,
    persistent: false,
    categories: { tag: true, rep: true, voice: false, guard: false, icon: true, logs: false },
    iconFilesOk: true,
    guardBaseline: false,
  });
  assert.ok(checks.length >= 6);
  assert.ok(checks.some((c) => c.status === 'fail'));
  assert.ok(checks.every((c) => c.name && c.detail));
  assert.ok(checks.filter((c) => c.status !== 'pass').every((c) => c.fix));
});

test('backup export validation rejects bad schema and secrets', async () => {
  const { validateImport } = await import('../src/backups.js');
  assert.throws(() => validateImport(null));
  assert.throws(() => validateImport({ version: 99 }));
  assert.throws(() => validateImport({ version: 1, token: 'secret' }));
  const ok = validateImport({ version: 1, tag: { enabled: 1 }, settings: {} });
  assert.equal(ok.version, 1);
});

test('streak and tier math', async () => {
  const { streakDays, totalDays, tierForDays, milestoneDue } = await import('../src/streaks.js');
  const now = Date.now();
  const row = { wearing_state: 'wearing', wearing_since: now - 8 * 86400000, total_wearing_ms: 2 * 86400000 };
  assert.equal(Math.floor(streakDays(row, now)), 8);
  assert.equal(Math.floor(totalDays(row, now)), 10);
  assert.equal(tierForDays(0).name.toLowerCase().includes('bronze'), true);
  assert.notEqual(tierForDays(8).name, tierForDays(0).name);
  assert.ok(milestoneDue(8).includes(7));
  assert.ok(!milestoneDue(8).includes(30));
});

test('personal role anti-abuse: blocked names and cooldowns', async () => {
  const { isBlockedRoleName, cooldownRemaining } = await import('../src/personalRoles.js');
  assert.equal(isBlockedRoleName('Admin'), true);
  assert.equal(isBlockedRoleName('server owner'), true);
  assert.equal(isBlockedRoleName('cool role'), false);
  assert.equal(isBlockedRoleName('custombad', ['custombad']), true);
  assert.ok(cooldownRemaining(Date.now(), Date.now(), 30) > 0);
  assert.equal(cooldownRemaining(Date.now() - 60_000, Date.now(), 30), 0);
});

test('cleanup eligibility never touches untracked/active roles', async () => {
  const { cleanupEligibility } = await import('../src/cleanup.js');
  const now = Date.now();
  assert.equal(cleanupEligibility(
    { role_id: 'r', active: 1, remove_after: null },
    { ownerInGuild: true, roleExists: true, now },
  ).eligible, false);
  // Grace-expired FG roles are revoked + retained by the repping
  // sweep, not deleted by orphan cleanup.
  assert.equal(cleanupEligibility(
    { role_id: 'r', active: 1, remove_after: now - 1000 },
    { ownerInGuild: true, roleExists: true, now },
  ).eligible, false);
  // Retention expiry is what deletes the retained role object.
  assert.equal(cleanupEligibility(
    { role_id: 'r', active: 0, remove_after: null, retained_until: now - 1000 },
    { ownerInGuild: true, roleExists: true, now },
  ).eligible, true);
  assert.equal(cleanupEligibility(
    { role_id: 'r', active: 0, remove_after: null, retained_until: now + 1000 },
    { ownerInGuild: true, roleExists: true, now },
  ).eligible, false);
  assert.equal(cleanupEligibility(
    { role_id: 'r', active: 1, remove_after: null },
    { ownerInGuild: false, roleExists: true, now },
  ).eligible, true);
});

test('help categories cover the bot and hide admin from members', async () => {
  const { HELP_CATEGORIES, visibleHelpCategories } = await import('../src/helpData.js');
  const { deriveCaps } = await import('../src/capabilities.js');
  const values = HELP_CATEGORIES.map((c) => c.key);
  for (const v of ['tag', 'fg', 'voice', 'guard', 'icon', 'jarvis', 'admin']) assert.ok(values.includes(v), v);
  const memberCategories = visibleHelpCategories(deriveCaps({})).map((c) => c.key);
  assert.deepEqual(memberCategories, ['fg', 'tag', 'jarvis']);
  const all = HELP_CATEGORIES.flatMap((c) => c.entries.map((x) => `${x.slash} ${x.prefix ?? ''}`)).join(' ');
  assert.ok(all.includes(',fg'));
  assert.ok(!all.includes(',rr'));
  assert.ok(!all.includes('/token'));
});

test('config panels render as Components V2 containers for every category', async () => {
  const { configView, CATEGORIES } = await import('../src/commands/config.js');
  const { MessageFlags } = await import('discord.js');
  const guild = {
    id: 'guild-panel', name: '/uhh',
    roles: { cache: new Map() }, channels: { cache: new Map() },
    members: { cache: new Map() },
  };
  for (const category of ['home', ...CATEGORIES.map((c) => c.value)]) {
    const view = configView(category, null, guild, 'user-1');
    assert.equal(view.flags, MessageFlags.IsComponentsV2, category);
    const json = view.components[0].toJSON();
    assert.equal(json.type, 17, category);
    const text = JSON.stringify(json);
    assert.ok(text.includes('Modules') || category === 'home', category);
    assert.ok(!text.includes('bleed'), category);
  }
  const guard = JSON.stringify(configView('guard', null, guild, 'user-1').components[0].toJSON());
  assert.ok(guard.includes('Antinuke'));
  assert.ok(guard.includes('Edit a module'));
  assert.ok(guard.includes('Whitelist:'));
  assert.ok(guard.includes('Mod Log:'));
  assert.ok(guard.includes('🟢') || guard.includes('⚪'));
});

test('guard module toggles persist in settings', async () => {
  const { guardSettings, setGuardSettings, isGuardModuleEnabled } = await import('../src/vanityGuard.js');
  assert.equal(isGuardModuleEnabled('guild-mod', 'channels'), true);
  setGuardSettings('guild-mod', { modules: { channels: false } });
  assert.equal(isGuardModuleEnabled('guild-mod', 'channels'), false);
  assert.equal(isGuardModuleEnabled('guild-mod', 'roles'), true);
  assert.equal(guardSettings('guild-mod').modules.channels, false);
  setGuardSettings('guild-mod', { modules: { channels: true } });
  assert.equal(isGuardModuleEnabled('guild-mod', 'channels'), true);
});

test('central logger writes DB audit trail, redacts secrets, respects channel toggle', async () => {
  const { logEvent, queryBotLogs, redactSecrets, logSettings, setLogSettings, LOG_CATEGORIES } =
    await import('../src/logs.js');
  assert.ok(LOG_CATEGORIES.includes('config') && LOG_CATEGORIES.includes('system'));
  const guild = { id: 'guild-log', name: '/uhh', channels: { fetch: async () => null } };
  // No log channel set: DB record still stored.
  logEvent(null, guild, 'guard', {
    title: 'Channel Antinuke', action: 'channel-create-revert',
    summary: 'Removed **ticket-32** in **/uhh**; actor was unverified.',
    actorId: '111', details: { token: 'supersecret', note: 'Bearer abc.def.ghi' },
  });
  const { rows, total } = queryBotLogs('guild-log', { category: 'guard' });
  assert.equal(total, 1);
  assert.equal(rows[0].action, 'channel-create-revert');
  assert.ok(!rows[0].details_json.includes('supersecret'));
  assert.ok(rows[0].details_json.includes('[redacted]'));
  assert.equal(redactSecrets({ password: 'x', ok: 'y' }).password, '[redacted]');
  // Category toggle off: channel posting skipped, DB still records.
  setLogSettings('guild-log', { channelId: 'chan-1', categories: { guard: false } });
  assert.equal(logSettings('guild-log').categories.guard, false);
  assert.equal(logSettings('guild-log').categories.roles, true);
  logEvent(null, guild, 'guard', { title: 'T', summary: 'second event in **/uhh**.' });
  assert.equal(queryBotLogs('guild-log', { category: 'guard' }).total, 2);
  setLogSettings('guild-log', { channelId: null, categories: { guard: true } });
});

test('log pagination and category filter', async () => {
  const { logEvent, queryBotLogs } = await import('../src/logs.js');
  const guild = { id: 'guild-page', name: 'Page Guild', channels: { fetch: async () => null } };
  for (let i = 0; i < 15; i++) {
    logEvent(null, guild, i % 2 ? 'roles' : 'icon', { title: 'E', summary: `event ${i} in **Page Guild**.` });
  }
  const page0 = queryBotLogs('guild-page', { page: 0, pageSize: 10 });
  assert.equal(page0.total, 15);
  assert.equal(page0.rows.length, 10);
  assert.equal(page0.pages, 2);
  const page1 = queryBotLogs('guild-page', { page: 1, pageSize: 10 });
  assert.equal(page1.rows.length, 5);
  const icons = queryBotLogs('guild-page', { category: 'icon' });
  assert.equal(icons.total, 8);
  assert.ok(icons.rows.every((r) => r.category === 'icon'));
});
