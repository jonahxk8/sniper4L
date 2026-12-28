import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Phase 11: vanity DMs capped at 1 per 24h (all vanity kinds
// combined), offline vanity removal never DMs, and the bot tells
// "took the vanity off while online" apart from "offline without
// the vanity" — presence is re-checked at DM decision time, and
// ambiguous/unknown presence defaults to silent.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase11-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const repRewards = await import('../src/repRewards.js');
const repping = await import('../src/repping.js');
const thanks = await import('../src/repThanks.js');

let roleSeq = 1100;
function fakeRole(guild, name, position = 20) {
  roleSeq += 1;
  const role = {
    id: `role-${roleSeq}`, name, position, managed: false,
    hexColor: '#112233', color: 0x112233, hoist: false, mentionable: false,
    permissions: { bitfield: 0n, has: () => false },
    unicodeEmoji: null, icon: null, members: new Map(),
    async setPosition(pos) { this.position = pos; },
    async edit(patch) { Object.assign(this, patch); return this; },
    async delete() { guild.roles.cache.delete(this.id); },
  };
  guild.roles.cache.set(role.id, role);
  return role;
}
function fakeMember(guild, id, username = id) {
  const member = {
    id, displayName: username, dms: [],
    user: {
      id, username, bot: false, tag: `${username}#0001`, primaryGuild: null,
      async send(payload) { member.dms.push(JSON.stringify(payload)); },
    },
    permissions: { has: () => false },
    roles: {
      cache: new Map(), highest: { position: 50 },
      async add(role) { member.roles.cache.set(role.id, role); role.members?.set?.(id, member); },
      async remove(role) { member.roles.cache.delete(role.id ?? role); role.members?.delete?.(id); },
    },
    displayAvatarURL: () => 'https://cdn.example/avatar.png',
  };
  guild.members.cache.set(id, member);
  return member;
}
function fakeGuild(id) {
  const guild = {
    id, name: '/uhh', ownerId: 'owner-1', premiumTier: 2,
    roles: {
      cache: new Map(),
      async fetch(roleId) { return guild.roles.cache.get(roleId) ?? null; },
      async create(opts) { return fakeRole(guild, opts.name, opts.position ?? 1); },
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
    presences: { cache: new Map() },
    voiceStates: { cache: new Map() },
    client: null,
    async fetchAuditLogs() { return { entries: new Map() }; },
  };
  const me = fakeMember(guild, 'bot-1', 'rnk');
  me.permissions = { has: () => true };
  guild.members.me = me;
  return guild;
}
const presence = (guild, member, status, state = null) => ({
  guild, member, status,
  activities: state ? [{ type: 4, state }] : [],
});
async function setupVanity(guildId, { dmEnabled = false } = {}) {
  const guild = fakeGuild(guildId);
  const member = fakeMember(guild, 'u-vanity', 'vanity');
  const vanityRole = fakeRole(guild, 'Vanity VC');
  database.upsertRepConfig(guild.id, {
    vanity_vc_enabled: 1, vanity_code: 'uhh', vanity_vc_role_id: vanityRole.id,
  });
  thanks.setRepThanksSettings(guild.id,
    { enabled: true, dmEnabled, cooldownHours: 0 }, 'vanity');
  await member.roles.add(vanityRole);
  database.setRepRoleGrant(guild.id, member.id, 'vanity_vc',
    { roleId: vanityRole.id, grantedByBot: true, removeAfter: null });
  return { guild, member, vanityRole };
}
const H = 60 * 60_000;

test('defaults: vanity DM cap 24h; classifier branches', () => {
  assert.equal(repping.reppingSettings('guild-p11-fresh').vanityDmCapHours, 24);
  const guild = fakeGuild('guild-p11-classify');
  const member = fakeMember(guild, 'u-m', 'm');
  const c = repping.classifyVanityPresence;
  assert.equal(c(presence(guild, member, 'online', 'rep /uhh'), 'uhh'), 'online-repping');
  assert.equal(c(presence(guild, member, 'idle', 'hello'), 'uhh'), 'online-removed');
  assert.equal(c(presence(guild, member, 'dnd', null), 'uhh'), 'online-removed');
  assert.equal(c(presence(guild, member, 'offline', null), 'uhh'), 'offline');
  assert.equal(c(null, 'uhh'), 'offline', 'no cached presence = offline/unknowable');
  assert.equal(c({ status: 'online', activities: null }, 'uhh'), 'unknown');
  assert.equal(c({ status: 'invisible-ish', activities: [] }, 'uhh'), 'unknown');
});

test('cap: first vanity DM sends, other vanity kind suppressed, tag unaffected, after 24h sends', async () => {
  const { guild, member } = await setupVanity('guild-p11-cap', { dmEnabled: true });
  const t = Date.now();
  guild.presences.cache.set(member.id, presence(guild, member, 'online', 'hello'));
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: t }), true, 'online removal DMs');
  const thankYou = await thanks.sendRepThanks(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: t + H });
  assert.equal(thankYou.dm, false, 'thank-you DM suppressed by cap');
  assert.equal(thankYou.dmSuppressed, true);
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'tag', now: t + H + 60_000 }), true, 'tag DM unaffected by vanity cap');
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: t + 2 * H }), false, 'still capped inside 24h');
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: t + 25 * H }), true, 'sends again after window');
});

test('cap reverse order: thank-you first, revoke suppressed; cap=0 disables', async () => {
  const { guild, member } = await setupVanity('guild-p11-cap2', { dmEnabled: true });
  const t = Date.now();
  const first = await thanks.sendRepThanks(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: t });
  assert.equal(first.dm, true);
  guild.presences.cache.set(member.id, presence(guild, member, 'online', 'hello'));
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: t + H }), false, 'revoke suppressed by thank-you claim');

  const s2 = await setupVanity('guild-p11-cap0');
  repping.setReppingSettings(s2.guild.id, { vanityDmCapHours: 0 });
  s2.guild.presences.cache.set(s2.member.id,
    presence(s2.guild, s2.member, 'online', 'hello'));
  assert.equal(await repping.sendRevokeDm(null, s2.guild, s2.member,
    { kind: 'vanity', tag: 'uhh', now: t }), true);
  assert.equal(await repping.sendRevokeDm(null, s2.guild, s2.member,
    { kind: 'vanity', tag: 'uhh', now: t + H }), true, 'cap 0 = no cap');
});

test('offline removal: silent, cap untouched, silent restore on return with vanity', async () => {
  const { guild, member, vanityRole } = await setupVanity('guild-p11-offline', { dmEnabled: true });
  const t = Date.now();
  guild.presences.cache.set(member.id, presence(guild, member, 'offline'));
  const removed = await repRewards.reconcileVanityRep(null, guild, member, false,
    { reason: 'offline', fgEffects: false, now: t });
  assert.equal(removed.removed, true);
  assert.ok(!member.roles.cache.has(vanityRole.id), 'role removed offline');
  assert.equal(member.dms.length, 0, 'no offline DM');
  // Back online WITH the vanity: silent restore, no thank-you DM.
  guild.presences.cache.set(member.id, presence(guild, member, 'online', 'rep /uhh'));
  await repRewards.reconcileVanityPresence(null,
    presence(guild, member, 'online', 'rep /uhh'));
  assert.ok(member.roles.cache.has(vanityRole.id), 'restored on return');
  assert.equal(member.dms.length, 0, 'no offline/online DM pair');
  // Cap was never consumed: a later online removal still DMs.
  guild.presences.cache.set(member.id, presence(guild, member, 'online', 'hello'));
  await repRewards.reconcileVanityPresence(null,
    presence(guild, member, 'online', 'hello'));
  assert.ok(!member.roles.cache.has(vanityRole.id));
  assert.equal(member.dms.length, 1, 'online removal DMs (cap untouched by offline)');
  assert.ok(member.dms[0].includes('You stopped repping the vanity'));
});

test('offline -> online WITHOUT vanity: confirmed removal, DM once subject to cap', async () => {
  const { guild, member, vanityRole } = await setupVanity('guild-p11-return', { dmEnabled: true });
  guild.presences.cache.set(member.id, presence(guild, member, 'offline'));
  await repRewards.reconcileVanityRep(null, guild, member, false,
    { reason: 'offline', fgEffects: false });
  assert.ok(!member.roles.cache.has(vanityRole.id));
  assert.equal(member.dms.length, 0, 'silent while offline');
  // Returns online without the vanity: they took it off.
  guild.presences.cache.set(member.id, presence(guild, member, 'online', 'hello'));
  const confirmed = await repRewards.reconcileVanityPresence(null,
    presence(guild, member, 'online', 'hello'));
  assert.equal(confirmed?.confirmedOnReturn, true);
  assert.equal(member.dms.length, 1, 'one DM on confirmed return');
  assert.ok(member.dms[0].includes('You stopped repping the vanity'));
  // Repeat online-without events: no second DM.
  await repRewards.reconcileVanityPresence(null,
    presence(guild, member, 'online', 'hello'));
  assert.equal(member.dms.length, 1, 'marker consumed, cap also holds');
});

test('stale event / unknown presence: never DM, silent default', async () => {
  const { guild, member, vanityRole } = await setupVanity('guild-p11-stale');
  // Event says online-without, cache says actually offline: silent.
  guild.presences.cache.set(member.id, presence(guild, member, 'offline'));
  const stale = await repRewards.reconcileVanityRep(null, guild, member, false,
    { presence: presence(guild, member, 'online', 'hello') });
  assert.equal(stale.reason, 'offline', 'cache wins over stale event');
  assert.ok(!member.roles.cache.has(vanityRole.id), 'silent removal still happens');
  assert.equal(member.dms.length, 0, 'no DM for someone actually offline');
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh' }), false, 'DM-time recheck: offline = silent');
  // Unknown presence: silent too.
  guild.presences.cache.set(member.id, { status: 'online', activities: null });
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: Date.now() + H }), false, 'unknown = silent');
  guild.presences.cache.delete(member.id);
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: Date.now() + 2 * H }), false, 'no presence = silent');
  // Stale removal while actually repping: role kept, no DM.
  const s2 = await setupVanity('guild-p11-stale2');
  s2.guild.presences.cache.set(s2.member.id,
    presence(s2.guild, s2.member, 'online', 'rep /uhh'));
  const kept = await repRewards.reconcileVanityRep(null, s2.guild, s2.member, false,
    { presence: presence(s2.guild, s2.member, 'online', 'hello') });
  assert.equal(kept.stale, true);
  assert.ok(s2.member.roles.cache.has(s2.vanityRole.id), 'still repping, role kept');
  assert.equal(s2.member.dms.length, 0);
});
