import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase3-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const { bleedEmbed, bleedPayload } = await import('../src/bleed.js');
const { messageEmbed } = await import('../src/ui.js');
const guard = await import('../src/vanityGuard.js');
const personal = await import('../src/personalRoles.js');
const activity = await import('../src/fgActivity.js');
const streaks = await import('../src/streaks.js');

const G = 'guild-phase3';
let roleSeq = 100;
function fakeRole(name, position = 5) {
  roleSeq += 1;
  return {
    id: `role-${roleSeq}`, name, position, managed: false,
    hexColor: '#112233',
    permissions: { has: () => false },
    async setPosition(pos) { this.position = pos; },
    async edit(patch) { Object.assign(this, patch); if (patch.name) this.name = patch.name; return this; },
    async delete() { this.deleted = true; },
  };
}
function fakeMember(guild, id, username = id) {
  const member = {
    id, displayName: username,
    user: { id, username, bot: false, tag: `${username}#0001` },
    permissions: { has: () => false },
    roles: {
      cache: new Map(),
      highest: { position: 50 },
      async add(role) { member.roles.cache.set(role.id, role); },
      async remove(role) { member.roles.cache.delete(role.id ?? role); },
    },
    displayAvatarURL: () => 'https://cdn.example/avatar.png',
    async send() {},
  };
  member.roles.cache.has = Map.prototype.has.bind(member.roles.cache);
  guild.members.cache.set(id, member);
  return member;
}
function fakeGuild(id = G) {
  const guild = {
    id, name: '/uhh', ownerId: 'owner-1', premiumTier: 2, afkChannelId: 'afk-1',
    roles: {
      cache: new Map(),
      async fetch(roleId) { return guild.roles.cache.get(roleId) ?? null; },
      async create(opts) {
        const role = fakeRole(opts.name, 1);
        Object.assign(role, opts);
        guild.roles.cache.set(role.id, role);
        return role;
      },
    },
    channels: { cache: new Map(), async fetch() { return null; } },
    members: {
      cache: new Map(),
      me: null,
      async fetch(arg) {
        const userId = typeof arg === 'object' ? arg.user : arg;
        const member = guild.members.cache.get(userId);
        if (!member) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return member;
      },
    },
    voiceStates: { cache: new Map() },
    client: null,
  };
  const me = fakeMember(guild, 'bot-1', 'rnk');
  me.permissions = { has: () => true };
  me.roles.highest = { position: 50 };
  guild.members.me = me;
  return guild;
}
function wearTag(guildId, userId) {
  database.db.prepare(`INSERT INTO guild_tag_member
    (guild_id, user_id, wearing_state, wearing_since, updated_at)
    VALUES (?, ?, 'wearing', ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET wearing_state='wearing',
      wearing_since=excluded.wearing_since`)
    .run(guildId, userId, Date.now() - 86400000, Date.now());
}
function dropTag(guildId, userId) {
  database.db.prepare(`UPDATE guild_tag_member SET wearing_state='removed',
    wearing_since=NULL WHERE guild_id=? AND user_id=?`).run(guildId, userId);
}

test('guard-style embeds: no color/author/footer/timestamp/dashed divider', () => {
  const json = bleedEmbed(null, {
    title: 'FG roles', summary: 'One line.',
    fields: [{ name: 'Owner', value: 'Sam' }], footer: '/uhh',
  }).toJSON();
  assert.equal(json.title, 'FG roles');
  assert.equal(json.color, undefined);
  assert.equal(json.author, undefined);
  assert.equal(json.footer, undefined);
  assert.equal(json.timestamp, undefined);
  assert.ok(!JSON.stringify(json).includes('----'));
  const small = messageEmbed('Done.').toJSON();
  assert.equal(small.title, undefined);
  assert.equal(small.description, 'Done.');
  const payload = bleedPayload(null, { title: 'T', summary: 'S' });
  const container = payload.components[0].toJSON();
  assert.equal(container.accent_color, undefined);
  // No embed builder in src sets a color (guard rule).
  for (const file of fs.readdirSync('src', { recursive: true })) {
    if (!String(file).endsWith('.js')) continue;
    const source = fs.readFileSync(path.join('src', file), 'utf8');
    assert.doesNotMatch(source, /\.setColor\(/, `${file} must not set embed color`);
    assert.doesNotMatch(source, /\.setTimestamp\(/, `${file} must not set timestamp`);
  }
});

test('rr is not registered or handled; fg is', async () => {
  const files = fs.readdirSync('src/commands').filter((f) => f.endsWith('.js'));
  const names = [];
  for (const file of files) {
    const mod = await import(`../src/commands/${file}`);
    names.push(mod.data.name);
  }
  assert.ok(names.includes('fg'));
  assert.ok(!names.includes('rr'));
  const { parsePrefixCommand } = await import('../src/prefixCommands.js');
  assert.equal(parsePrefixCommand(',rr create'), null);
  assert.equal(parsePrefixCommand(',fg create').command, 'fg');
  const fg = await import('../src/commands/fg.js');
  const subs = fg.data.toJSON().options.map((o) => o.name);
  for (const sub of ['create', 'add', 'base', 'color', 'rename', 'icon', 'remove',
    'drop', 'members', 'list', 'cleanup', 'share', 'kick', 'auth', 'top', 'me',
    'main', 'vc', 'board']) assert.ok(subs.includes(sub), sub);
});

test('guard defaults preserve behavior; presets and scope matrix', () => {
  const fresh = guard.guardSettings('guild-guard-fresh');
  assert.equal(fresh.preset, 'strict');
  assert.ok(Object.values(fresh.modules).every(Boolean));
  for (const subs of Object.values(fresh.sub)) assert.ok(Object.values(subs).every(Boolean));
  assert.deepEqual(fresh.ignoredChannels, []);
  assert.equal(fresh.logUnguarded, false);

  const light = guard.applyGuardPreset('guild-guard-preset', 'light');
  assert.equal(light.preset, 'light');
  assert.equal(light.sub.channels.create, false);
  assert.equal(light.sub.channels.delete, true);
  assert.equal(light.sub.guild.vanity, true);
  assert.equal(light.sub.guild.icon, false);
  const standard = guard.applyGuardPreset('guild-guard-preset', 'standard');
  assert.equal(standard.preset, 'standard');
  assert.equal(standard.sub.emojis.update, false);
  assert.equal(standard.sub.channels.create, true);
  guard.setGuardSubEnabled('guild-guard-preset', 'channels', 'create', false);
  assert.equal(guard.guardSettings('guild-guard-preset').preset, 'custom');

  const settings = {
    modules: { channels: true, roles: true },
    sub: { channels: { create: false, delete: true }, roles: { update: true } },
    ignoredChannels: ['c1'], ignoredCategories: ['cat1'], ignoredRoles: ['r1'],
    trustedRoles: ['tr1'],
  };
  assert.equal(guard.guardScope({ settings, module: 'channels', sub: 'create' }).guarded, false);
  assert.equal(guard.guardScope({ settings, module: 'channels', sub: 'delete' }).guarded, true);
  assert.equal(guard.guardScope({ settings, module: 'channels', sub: 'delete', channelId: 'c1' }).reason, 'ignored channel');
  assert.equal(guard.guardScope({ settings, module: 'channels', sub: 'delete', parentId: 'cat1' }).reason, 'ignored category');
  assert.equal(guard.guardScope({ settings, module: 'roles', sub: 'update', roleId: 'r1' }).reason, 'ignored role');
  assert.equal(guard.guardScope({
    settings: { ...settings, modules: { channels: false } }, module: 'channels', sub: 'delete',
  }).guarded, false);

  // Trusted role counts as allowlisted; panic suspends it.
  const base = { botId: 'bot', guildOwnerId: 'owner', configuredOwnerId: 'cfg', allowlist: [] };
  assert.equal(guard.guardDecision({
    ...base, actorId: 'someone', trustedRoles: ['tr1'], actorRoleIds: ['tr1'],
  }), 'allow');
  assert.equal(guard.guardDecision({
    ...base, actorId: 'someone', trustedRoles: ['tr1'], actorRoleIds: ['other'],
  }), 'revert');
  assert.equal(guard.guardDecision({
    ...base, actorId: 'someone', trustedRoles: ['tr1'], actorRoleIds: ['tr1'], panic: true,
  }), 'revert');
});

test('guard config renders presets, sub-toggles, exemptions', async () => {
  const { configView } = await import('../src/commands/config.js');
  const guild = fakeGuild('guild-guard-panel');
  const main = JSON.stringify(configView('guard', null, guild, 'u1').components[0].toJSON());
  assert.ok(main.includes('Preset'));
  assert.ok(main.includes('Exemptions'));
  const sub = JSON.stringify(configView('guard-channels', null, guild, 'u1').components[0].toJSON());
  assert.ok(sub.includes('Channel creates'));
  assert.ok(sub.includes('Permission overwrites'));
  const exempt = JSON.stringify(configView('guard-exempt', null, guild, 'u1').components[0].toJSON());
  assert.ok(exempt.includes('Ignored Categories'));
  assert.ok(exempt.includes('Trusted Roles'));
  const fgPanel = JSON.stringify(configView('rep', null, guild, 'u1').components[0].toJSON());
  assert.ok(fgPanel.includes('FG Base Role'));
  assert.ok(fgPanel.includes('VC Perms Qualify'));
});

test('fg color parsing: solid, gradient, holographic, random, dominant, errors', () => {
  assert.deepEqual(personal.parseFgColorSpec('#ff0000'),
    { kind: 'solid', primary: '#ff0000', secondary: null });
  assert.deepEqual(personal.parseFgColorSpec('f00, 00f'),
    { kind: 'gradient', primary: '#ff0000', secondary: '#0000ff' });
  assert.equal(personal.parseFgColorSpec('0xFF0000 #00FF00').kind, 'gradient');
  assert.equal(personal.parseFgColorSpec('holo').kind, 'holographic');
  assert.equal(personal.parseFgColorSpec('dominant').kind, 'dominant');
  assert.match(personal.parseFgColorSpec('random').primary, /^#[0-9a-f]{6}$/);
  assert.equal(personal.parseFgColorSpec('blue'), null);
  assert.equal(personal.parseFgColorSpec('#fff #000 #123'), null);
  assert.equal(personal.parseFgColorSpec('#fff dominant'), null);
});

test('fg slot + auth decisions', () => {
  assert.equal(personal.fgSlotDecision({ existing: null, targetIsSelf: true }).ok, true);
  assert.equal(personal.fgSlotDecision({
    existing: { role_id: 'r', active: 1 }, targetIsSelf: true,
  }).ok, false);
  const auth = (over) => personal.authAddDecision({
    ownerId: 'o', targetId: 't', targetOwnsFg: false,
    currentAuth: [], existingAuthOwnerId: null, ...over,
  });
  assert.equal(auth({}).ok, true);
  assert.equal(auth({ targetId: 'o' }).reason, 'already-owner');
  assert.equal(auth({ targetOwnsFg: true }).reason, 'owns-fg');
  assert.equal(auth({ currentAuth: Array(5).fill({ user_id: 'x' }) }).reason, 'full');
  assert.equal(auth({ existingAuthOwnerId: 'other' }).reason, 'needs-move');
  assert.deepEqual(personal.resolveShareOwner({ ownOwnerId: 'me', authOwnerIds: ['a'] }),
    { ownerId: 'me' });
  assert.equal(personal.resolveShareOwner({ ownOwnerId: null, authOwnerIds: ['a', 'b'] }).error, 'multiple');
});

test('fg create under base, share offer accept/decline path, kick, drop', async () => {
  const guild = fakeGuild('guild-fg-flow');
  const owner = fakeMember(guild, 'u-owner', 'owner');
  const friend = fakeMember(guild, 'u-friend', 'friend');
  wearTag(guild.id, owner.id);
  wearTag(guild.id, friend.id);
  const base = fakeRole('Base', 20);
  guild.roles.cache.set(base.id, base);
  database.upsertPersonalRoleConfig(guild.id, { anchor_role_id: base.id });

  const { role } = await personal.createFgRoleFor(guild, owner, owner, 'Crew');
  assert.equal(role.position, 19, 'FG role sits just under base');
  assert.ok(owner.roles.cache.has(role.id));
  await assert.rejects(personal.createFgRoleFor(guild, owner, owner, 'Second'),
    /already own an FG role/);

  const offer = personal.prepareShareOffer(guild, owner, friend);
  assert.equal(offer.role.id, role.id);
  const accepted = await personal.acceptShareOffer(guild, owner.id, friend, owner.id);
  assert.ok(friend.roles.cache.has(role.id));
  assert.equal(database.listPersonalShares(guild.id, owner.id).length, 1);
  assert.equal(accepted.hadMain, null);

  const kicked = await personal.kickFromFgRole(guild, owner, friend);
  assert.equal(kicked.role.id, role.id);
  assert.ok(!friend.roles.cache.has(role.id));

  await personal.acceptShareOffer(guild, owner.id, friend, owner.id);
  const dropped = await personal.dropFgRole(guild, friend);
  assert.equal(dropped.ownerId, owner.id);
  assert.ok(!friend.roles.cache.has(role.id));
  await assert.rejects(personal.dropFgRole(guild, owner), /own FG role/);
});

test('eligibility: neither refused, tag qualifies, earned VC perm qualifies, manual does not', async () => {
  const guild = fakeGuild('guild-fg-elig');
  const nobody = fakeMember(guild, 'u-nobody', 'nobody');
  const tagger = fakeMember(guild, 'u-tagger', 'tagger');
  const vc = fakeMember(guild, 'u-vc', 'vc');
  const manual = fakeMember(guild, 'u-manual', 'manual');
  wearTag(guild.id, tagger.id);
  const top10 = fakeRole('Top 10 VC', 30);
  guild.roles.cache.set(top10.id, top10);
  vc.roles.cache.set(top10.id, top10);
  manual.roles.cache.set(top10.id, top10);
  database.setRepRoleGrant(guild.id, vc.id, 'top10',
    { roleId: top10.id, grantedByBot: true, removeAfter: null });
  database.setRepRoleGrant(guild.id, manual.id, 'top10',
    { roleId: top10.id, grantedByBot: false, removeAfter: null });

  await assert.rejects(personal.createFgRoleFor(guild, nobody, nobody, 'Nope'),
    /VC perm/);
  const tagRole = await personal.createFgRoleFor(guild, tagger, tagger, 'TagCrew');
  assert.ok(tagRole.role);
  const vcRole = await personal.createFgRoleFor(guild, vc, vc, 'VcCrew');
  assert.ok(vcRole.role);
  await assert.rejects(personal.createFgRoleFor(guild, manual, manual, 'Manual'),
    /VC perm/);

  // Share accept + auth refuse the unqualified.
  assert.throws(() => personal.prepareShareOffer(guild, tagger, nobody), /can't hold an FG role/);
  await assert.rejects(
    personal.acceptShareOffer(guild, tagger.id, nobody, tagger.id), /VC perm/);
  assert.throws(() => personal.prepareAuthAdd(guild, tagger, nobody), /can't be authorised/);

  // Toggle off: VC perm no longer qualifies.
  activity.setFgSettings(guild.id, { vcPermQualifies: false });
  assert.equal(personal.hasEarnedVcPerm(guild.id, vc.id, vc), false);
  activity.setFgSettings(guild.id, { vcPermQualifies: true });
  assert.equal(personal.hasEarnedVcPerm(guild.id, vc.id, vc), true);
});

test('losing both qualifications enters grace; VC perm prevents it', async () => {
  const guild = fakeGuild('guild-fg-grace');
  const owner = fakeMember(guild, 'u-grace', 'grace');
  wearTag(guild.id, owner.id);
  await personal.createFgRoleFor(guild, owner, owner, 'GraceCrew');
  dropTag(guild.id, owner.id);
  const client = { guilds: { cache: new Map([[guild.id, guild]]) } };
  await personal.expirePersonalRoles(client);
  let row = database.getPersonalRole(guild.id, owner.id);
  assert.ok(row.remove_after > Date.now(), 'grace scheduled after losing both');
  // Earn VC perm: grace cancels.
  const top10 = fakeRole('Top 10 VC', 30);
  guild.roles.cache.set(top10.id, top10);
  owner.roles.cache.set(top10.id, top10);
  database.setRepRoleGrant(guild.id, owner.id, 'top10',
    { roleId: top10.id, grantedByBot: true, removeAfter: null });
  await personal.expirePersonalRoles(client);
  row = database.getPersonalRole(guild.id, owner.id);
  assert.equal(row.remove_after, null);
});

test('activity: spam counts, dedupe, delete decrement, scoring, main credit', async () => {
  const guild = fakeGuild('guild-fg-activity');
  const owner = fakeMember(guild, 'u-act-owner', 'actowner');
  const member = fakeMember(guild, 'u-act', 'act');
  wearTag(guild.id, owner.id);
  wearTag(guild.id, member.id);
  const { role } = await personal.createFgRoleFor(guild, owner, owner, 'ActCrew');
  await personal.acceptShareOffer(guild, owner.id, member, owner.id);
  assert.equal(activity.creditOwnerFor(guild, member), owner.id);
  assert.equal(activity.resolveCreditOwner({
    mainOwnerId: 'm', ownOwnerId: 'o', heldOwnerIds: ['o', 'm'],
  }), 'm');

  const message = (id, content) => ({
    id, guild, guildId: guild.id, author: member.user, member,
    content, channelId: 'c1', channel: { id: 'c1', parentId: null },
    createdTimestamp: Date.now(),
  });
  // Spam burst counts fully (same text, instant, short).
  for (let i = 0; i < 5; i++) {
    assert.equal(activity.handleFgMessage(message(`m${i}`, 'x')), true);
  }
  // Duplicate gateway event counted once.
  assert.equal(activity.handleFgMessage(message('m0', 'x')), false);
  let totals = activity.memberActivity(guild, member.id, 1);
  assert.equal(totals.messages, 5);
  // Delete decrements only counted messages.
  assert.equal(activity.handleFgMessageDelete({ id: 'm1', guildId: guild.id }), true);
  assert.equal(activity.handleFgMessageDelete({ id: 'm1', guildId: guild.id }), false);
  assert.equal(activity.handleFgMessageDelete({ id: 'never', guildId: guild.id }), false);
  totals = activity.memberActivity(guild, member.id, 1);
  assert.equal(totals.messages, 4);

  // Scoring: 1 pt/message, 2 pts/VC minute.
  const crews = activity.scoreActivity([
    { owner_id: 'a', user_id: 'u1', kind: 'message', amount: 10 },
    { owner_id: 'a', user_id: 'u1', kind: 'voice', amount: 3600 },
    { owner_id: 'b', user_id: 'u2', kind: 'message', amount: 50 },
  ]);
  assert.equal(crews[0].ownerId, 'a');
  assert.equal(crews[0].score, 130);
  assert.equal(activity.formatVoiceHours(45000), '12.5h');
  assert.equal(activity.formatVoiceHours(7200), '2h');
  void role;
});

test('windows: 1/7/14/30d pages, aliases, timezone + DST boundaries', () => {
  assert.equal(activity.parsePageDays('daily'), 1);
  assert.equal(activity.parsePageDays('weekly'), 7);
  assert.equal(activity.parsePageDays('monthly'), 30);
  assert.equal(activity.parsePageDays('14d'), 14);
  assert.equal(activity.parsePageDays('bogus', null), null);
  // 2026-03-09 is the Monday after US spring-forward (Mar 8).
  const now = Date.UTC(2026, 2, 9, 19, 0); // noon PDT
  const one = activity.pageWindow(1, now, 'America/Los_Angeles');
  assert.equal(activity.dayKeyFor(one.start, 'America/Los_Angeles'), '2026-03-09');
  const seven = activity.pageWindow(7, now, 'America/Los_Angeles');
  assert.equal(activity.dayKeyFor(seven.start, 'America/Los_Angeles'), '2026-03-03');
  const thirty = activity.pageWindow(30, now, 'America/Los_Angeles');
  assert.equal(activity.dayKeyFor(thirty.start, 'America/Los_Angeles'), '2026-02-08');
  // Same instant in UTC is a different calendar day boundary.
  assert.equal(activity.dayKeyFor(Date.UTC(2026, 0, 1, 4, 0), 'America/Los_Angeles'), '2025-12-31');
  assert.equal(activity.dayKeyFor(Date.UTC(2026, 0, 1, 4, 0), 'UTC'), '2026-01-01');
  const buttons = activity.pageButtons('fg:top', 'user-1', 7).toJSON();
  assert.deepEqual(buttons.components.map((c) => c.label), ['1d', '7d', '14d', '30d']);
  assert.equal(buttons.components[1].disabled, true);
});

test('board render/refresh decision + rank emotes', () => {
  const guild = fakeGuild('guild-fg-board');
  const embed = activity.leaderboardEmbed(null, guild, 7).toJSON();
  assert.equal(embed.title, 'FG Leaderboard');
  assert.equal(embed.description, 'No activity yet.');
  assert.equal(embed.footer.text, 'Last 7 days');
  assert.equal(embed.color, undefined);
  assert.deepEqual(activity.boardRefreshDecision({
    enabled: true, hash: 'a', lastHash: 'a',
  }), { action: 'skip', reason: 'unchanged' });
  assert.equal(activity.boardRefreshDecision({
    enabled: true, hash: 'b', lastHash: 'a', backoffUntil: Date.now() + 10000,
  }).reason, 'backoff');
  assert.equal(activity.boardRefreshDecision({
    enabled: true, hash: 'b', lastHash: 'a',
  }).action, 'edit');
  assert.ok(activity.parseRankEmotes('🔥\n\n<:crew:123456789012345678>').emotes);
  assert.ok(activity.parseRankEmotes('not emoji').error);
  assert.ok(activity.parseRankEmotes(Array(11).fill('🔥').join('\n')).error);
});

test('vc rotation plan + schedule', () => {
  const crews = Array.from({ length: 9 }, (_, i) => ({ ownerId: `o${i}` }));
  const plan = activity.vcRotationPlan(crews, { o0: 'c0', o8: 'c8', gone: 'cg' });
  assert.equal(plan.winners.length, 7);
  assert.deepEqual(plan.remove.sort(), ['gone', 'o8']);
  assert.equal(activity.vcRotationDue({ enabled: true, lastRotationAt: null }), true);
  assert.equal(activity.vcRotationDue({
    enabled: true, lastRotationAt: Date.now(),
  }), false);
  assert.equal(activity.vcRotationDue({
    enabled: true, lastRotationAt: Date.now() - 8 * 86400000,
  }), true);
  assert.equal(activity.vcRotationDue({ enabled: false, lastRotationAt: null }), false);
});

test('voice: AFK/muted/solo counts, move splits, restart recovery', async () => {
  const { isFgQualifiedVoiceState, syncVoiceSessions, handleVoiceStateUpdate } =
    await import('../src/voiceAwards.js');
  const guild = fakeGuild('guild-voice');
  const member = fakeMember(guild, 'u-voice', 'voice');
  const afkState = {
    channelId: 'afk-1', member, selfMute: true, serverMute: true,
    selfDeaf: true, serverDeaf: true, guild,
  };
  assert.equal(isFgQualifiedVoiceState(afkState, guild), true, 'AFK+muted counts');
  assert.equal(isFgQualifiedVoiceState({ ...afkState, member: { user: { bot: true } } }, guild), false);

  // Restart recovery: stale open session reconciles against voice states.
  database.startVoiceSession(guild.id, member.id, 'vc-1', Date.now() - 3600000);
  database.heartbeatVoiceSession(guild.id, member.id, Date.now() - 3500000);
  await syncVoiceSessions(guild);
  assert.equal(database.listActiveVoiceSessions(guild.id).length, 0);
  const intervals = database.listVoiceIntervals(guild.id, 0, Date.now() + 1);
  assert.equal(intervals.length, 1);
  assert.ok(intervals[0].ended_at - intervals[0].started_at <= 200000,
    'closed at last heartbeat, no phantom time');

  // Channel move splits intervals.
  const state = (channelId) => ({
    channelId, member, guild, selfMute: false, serverMute: false,
    selfDeaf: false, serverDeaf: false, streaming: false, selfVideo: false, id: member.id,
  });
  guild.voiceStates.cache.set(member.id, state('vc-1'));
  handleVoiceStateUpdate(state(null), state('vc-1'));
  guild.voiceStates.cache.set(member.id, state('vc-2'));
  handleVoiceStateUpdate(state('vc-1'), state('vc-2'));
  const sessions = database.listActiveVoiceSessions(guild.id);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].channel_id, 'vc-2');
});

test('tracking: aggregates recompute from event log; tag events recompute', async () => {
  const guild = fakeGuild('guild-tracking');
  const owner = fakeMember(guild, 'u-track', 'track');
  wearTag(guild.id, owner.id);
  await personal.createFgRoleFor(guild, owner, owner, 'TrackCrew');
  for (let i = 0; i < 3; i++) {
    activity.handleFgMessage({
      id: `t${i}`, guild, guildId: guild.id, author: owner.user, member: owner,
      content: 'hello crew', channelId: 'c1', channel: { id: 'c1', parentId: null },
      createdTimestamp: Date.now(),
    });
  }
  assert.deepEqual(database.fgAggregateDrift(guild.id), []);
  // Corrupt aggregate, repair from log.
  database.db.prepare('UPDATE fg_daily SET amount = amount + 99 WHERE guild_id = ?')
    .run(guild.id);
  assert.ok(database.fgAggregateDrift(guild.id).length > 0);
  const repaired = activity.repairTracking(guild);
  assert.deepEqual(repaired.drift, []);
  assert.equal(activity.memberActivity(guild, owner.id, 1).messages, 3);

  // Tag event log: backfill + recompute; unknown never breaks streak.
  streaks.backfillTagEvents(guild.id);
  const events = database.listTagEvents(guild.id, owner.id);
  assert.ok(events.some((e) => e.event === 'adopted'));
  const recomputed = streaks.recomputeTagState(events);
  assert.ok(recomputed.wearingSince);
  const synthetic = streaks.recomputeTagState([
    { event: 'adopted', at: 0, id: 1 },
    { event: 'dropped', at: 2 * 86400000, id: 2 },
    { event: 'adopted', at: 3 * 86400000, id: 3 },
  ], 5 * 86400000);
  assert.equal(synthetic.streakDays, 2);
  assert.equal(synthetic.totalDays, 4);
});

test('migration: existing personal roles/shares survive additive schema', () => {
  const guildId = 'guild-migrate';
  database.upsertPersonalRole(guildId, 'u-old', {
    role_id: 'role-old', name: 'Old Crew', color: '#123456', active: 1,
  });
  database.addPersonalShare(guildId, 'u-old', 'u-holder');
  const row = database.getPersonalRole(guildId, 'u-old');
  assert.equal(row.name, 'Old Crew');
  assert.equal(row.color2, null);
  assert.equal(database.listPersonalShares(guildId, 'u-old').length, 1);
  const tables = database.db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const table of ['personal_role_auth', 'fg_mains', 'fg_activity', 'fg_daily', 'tag_events']) {
    assert.ok(tables.includes(table), table);
  }
});
