import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase8-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const repRewards = await import('../src/repRewards.js');
const repping = await import('../src/repping.js');
const thanks = await import('../src/repThanks.js');
const deleted = await import('../src/deletedRoles.js');

let roleSeq = 900;
function fakeRole(guild, name, position = 5, permissions = 0n) {
  roleSeq += 1;
  const role = {
    id: `role-${roleSeq}`, name, position, managed: false,
    hexColor: '#112233', color: 0x112233, hoist: false, mentionable: false,
    permissions: new PermissionsBitField(permissions),
    unicodeEmoji: null, icon: null, members: new Map(),
    async setPosition(pos) { this.position = pos; },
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
      async create(opts) {
        const role = fakeRole(guild, opts.name, opts.position ?? 1,
          Array.isArray(opts.permissions)
            ? opts.permissions.reduce((bits, flag) => bits | flag, 0n)
            : BigInt(opts.permissions ?? 0));
        role.hoist = Boolean(opts.hoist);
        role.mentionable = Boolean(opts.mentionable);
        role.hexColor = opts.color ?? '#000000';
        return role;
      },
      async edit(roleId, patch) {
        const role = guild.roles.cache.get(roleId);
        if (patch.permissions !== undefined) {
          role.permissions = patch.permissions instanceof PermissionsBitField
            ? patch.permissions : new PermissionsBitField(patch.permissions);
        }
        for (const key of ['name', 'hoist', 'mentionable']) {
          if (patch[key] !== undefined) role[key] = patch[key];
        }
        if (patch.color) role.hexColor = patch.color;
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

// Deterministic timers for the offline debounce.
function fakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    setTimeoutFn(fn, ms) {
      seq += 1;
      const timer = { id: seq, fn, ms, unref() {} };
      pending.set(seq, timer);
      return timer;
    },
    clearTimeoutFn(timer) { pending.delete(timer?.id); },
    async fireAll() {
      for (const timer of [...pending.values()]) {
        pending.delete(timer.id);
        await timer.fn();
      }
    },
    get size() { return pending.size; },
  };
}

async function setupVanity(guildId) {
  const guild = fakeGuild(guildId);
  const member = fakeMember(guild, 'u-vanity', 'vanity');
  database.db.prepare(`INSERT INTO guild_tag_member
    (guild_id, user_id, wearing_state, updated_at) VALUES (?, ?, 'removed', ?)`)
    .run(guild.id, member.id, Date.now());
  const vanityRole = fakeRole(guild, 'Vanity VC', 20,
    PermissionFlagsBits.MuteMembers | PermissionFlagsBits.DeafenMembers);
  database.upsertRepConfig(guild.id, {
    vanity_vc_enabled: 1, vanity_code: 'uhh', vanity_vc_role_id: vanityRole.id,
  });
  const presence = (status, state) => ({
    guild, member, status,
    activities: state ? [{ type: 4, state }] : [],
  });
  await repRewards.reconcileVanityPresence(null, presence('online', 'rep /uhh'));
  assert.ok(member.roles.cache.has(vanityRole.id));
  return { guild, member, vanityRole, presence };
}

test('defaults: offline removal on, 25s debounce, pic/link on for both roles', () => {
  const settings = repping.reppingSettings('guild-p8-fresh');
  assert.equal(settings.vanityOfflineRemoveEnabled, true);
  assert.equal(settings.vanityOfflineDebounceSeconds, 25);
  assert.equal(settings.repPicLinkPermsEnabled, true);
  assert.equal(settings.vanityPicLinkPermsEnabled, true);
});

test('offline revokes Vanity VC after debounce; online with status restores', async () => {
  const { guild, member, vanityRole, presence } = await setupVanity('guild-p8-offline');
  const timers = fakeTimers();
  guild.presences.cache.set(member.id, presence('offline', null));
  const scheduled = await repRewards.reconcileVanityPresence(
    null, presence('offline', null), timers);
  assert.equal(scheduled.scheduled, true);
  assert.ok(member.roles.cache.has(vanityRole.id), 'kept during debounce');
  await timers.fireAll();
  assert.ok(!member.roles.cache.has(vanityRole.id), 'removed once debounce elapsed offline');
  assert.equal(member.dms.length, 0, 'offline removal never DMs (phase 11)');
  // Back online with the vanity still in status: re-granted silently.
  guild.presences.cache.set(member.id, presence('online', 'rep /uhh'));
  await repRewards.reconcileVanityPresence(null, presence('online', 'rep /uhh'), timers);
  assert.ok(member.roles.cache.has(vanityRole.id), 'restored on return');
  assert.equal(member.dms.length, 0, 'no offline/online DM pair');
  // Offline again, then back online WITHOUT the vanity: stays removed.
  guild.presences.cache.set(member.id, presence('offline', null));
  await repRewards.reconcileVanityPresence(null, presence('offline', null), timers);
  await timers.fireAll();
  assert.ok(!member.roles.cache.has(vanityRole.id));
  await repRewards.reconcileVanityPresence(null, presence('online', 'hello'), timers);
  assert.ok(!member.roles.cache.has(vanityRole.id), 'no status, no role');
});

test('flap within debounce is a no-op (no removal, no DM)', async () => {
  const { guild, member, vanityRole, presence } = await setupVanity('guild-p8-flap');
  const timers = fakeTimers();
  const dmsBefore = member.dms.length;
  guild.presences.cache.set(member.id, presence('offline', null));
  await repRewards.reconcileVanityPresence(null, presence('offline', null), timers);
  assert.equal(timers.size, 1);
  guild.presences.cache.set(member.id, presence('online', 'rep /uhh'));
  await repRewards.reconcileVanityPresence(null, presence('online', 'rep /uhh'), timers);
  assert.equal(timers.size, 0, 'pending removal cancelled');
  await timers.fireAll();
  assert.ok(member.roles.cache.has(vanityRole.id));
  assert.equal(member.dms.length, dmsBefore, 'no revoke DM on flap');
});

test('restart sweep: offline/no-presence grant holders scheduled, online kept', async () => {
  const { guild, member, vanityRole, presence } = await setupVanity('guild-p8-boot');
  const timers = fakeTimers();
  // No cached presence at all (offline at boot).
  guild.presences.cache.clear();
  await repRewards.reconcileCachedVanityPresences(null, guild, timers);
  assert.equal(timers.size, 1, 'offline-at-boot holder scheduled');
  await timers.fireAll();
  assert.ok(!member.roles.cache.has(vanityRole.id));

  const s2 = await setupVanity('guild-p8-boot-online');
  const timers2 = fakeTimers();
  s2.guild.presences.cache.set(s2.member.id, s2.presence('online', 'rep /uhh'));
  await repRewards.reconcileCachedVanityPresences(null, s2.guild, timers2);
  assert.equal(timers2.size, 0);
  assert.ok(s2.member.roles.cache.has(s2.vanityRole.id));
  void presence;
});

test('toggle off preserves old behavior (offline never revokes)', async () => {
  const { guild, member, vanityRole, presence } = await setupVanity('guild-p8-off');
  repping.setReppingSettings(guild.id, { vanityOfflineRemoveEnabled: false });
  const timers = fakeTimers();
  guild.presences.cache.set(member.id, presence('offline', null));
  const result = await repRewards.reconcileVanityPresence(
    null, presence('offline', null), timers);
  assert.equal(result.scheduled, false);
  await repRewards.reconcileCachedVanityPresences(null, guild, timers);
  await timers.fireAll();
  assert.ok(member.roles.cache.has(vanityRole.id), 'kept while offline, toggle off');
  // Confirmed status removal still revokes instantly.
  await repRewards.reconcileVanityPresence(null, presence('online', 'hello'), timers);
  assert.ok(!member.roles.cache.has(vanityRole.id));
});

test('offline removal never touches Rep/FG roles', async () => {
  const { guild, member, vanityRole, presence } = await setupVanity('guild-p8-fg-safe');
  const repRole = fakeRole(guild, 'Rep', 10);
  await member.roles.add(repRole);
  database.setRepRoleGrant(guild.id, member.id, 'rep',
    { roleId: repRole.id, grantedByBot: true, removeAfter: null });
  const timers = fakeTimers();
  guild.presences.cache.set(member.id, presence('offline', null));
  await repRewards.reconcileVanityPresence(null, presence('offline', null), timers);
  await timers.fireAll();
  assert.ok(!member.roles.cache.has(vanityRole.id), 'vanity removed');
  assert.ok(member.roles.cache.has(repRole.id), 'Rep untouched by offline');
  assert.equal(database.getPersonalRole?.(guild.id, member.id) ?? null, null);
});

test('pic/link perms added additively to existing Rep + Vanity roles', async () => {
  const guild = fakeGuild('guild-p8-piclink');
  const repRole = fakeRole(guild, 'Rep', 10, PermissionFlagsBits.SendMessages);
  const vanityRole = fakeRole(guild, 'Vanity VC', 20,
    PermissionFlagsBits.MuteMembers | PermissionFlagsBits.DeafenMembers
    | PermissionFlagsBits.PrioritySpeaker);
  database.upsertRepConfig(guild.id, {
    rep_role_id: repRole.id, vanity_vc_role_id: vanityRole.id,
  });
  const results = await repRewards.ensurePicLinkPerms(null, guild);
  assert.deepEqual(results.map((r) => r.status), ['added', 'added']);
  for (const role of [repRole, vanityRole]) {
    assert.ok(role.permissions.has(PermissionFlagsBits.AttachFiles));
    assert.ok(role.permissions.has(PermissionFlagsBits.EmbedLinks));
  }
  assert.ok(repRole.permissions.has(PermissionFlagsBits.SendMessages), 'other perms preserved');
  assert.ok(vanityRole.permissions.has(PermissionFlagsBits.PrioritySpeaker), 'other perms preserved');
  assert.ok(vanityRole.permissions.has(PermissionFlagsBits.MuteMembers));
  const again = await repRewards.ensurePicLinkPerms(null, guild);
  assert.deepEqual(again.map((r) => r.status), ['ok', 'ok'], 'idempotent');
});

test('pic/link: new roles created with them; toggle off adds nothing, strips nothing', async () => {
  const guild = fakeGuild('guild-p8-piclink-new');
  database.upsertRepConfig(guild.id, {});
  const repRole = await repRewards.ensureRepRole(guild, 'rep', database.getRepConfig(guild.id));
  assert.ok(repRole.permissions.has(PermissionFlagsBits.AttachFiles));
  assert.ok(repRole.permissions.has(PermissionFlagsBits.EmbedLinks));
  const vanityRole = await repRewards.ensureRepRole(
    guild, 'vanity_vc', database.getRepConfig(guild.id));
  assert.ok(vanityRole.permissions.has(PermissionFlagsBits.AttachFiles));
  assert.ok(vanityRole.permissions.has(PermissionFlagsBits.MuteMembers));

  const guild2 = fakeGuild('guild-p8-piclink-off');
  repping.setReppingSettings(guild2.id, {
    repPicLinkPermsEnabled: false, vanityPicLinkPermsEnabled: false,
  });
  const rep2 = fakeRole(guild2, 'Rep', 10, PermissionFlagsBits.AttachFiles);
  const vanity2 = fakeRole(guild2, 'Vanity VC', 20);
  database.upsertRepConfig(guild2.id, {
    rep_role_id: rep2.id, vanity_vc_role_id: vanity2.id,
  });
  const results = await repRewards.ensurePicLinkPerms(null, guild2);
  assert.deepEqual(results.map((r) => r.status), ['disabled', 'disabled']);
  assert.ok(rep2.permissions.has(PermissionFlagsBits.AttachFiles), 'never stripped');
  assert.ok(!vanity2.permissions.has(PermissionFlagsBits.AttachFiles));
});

test('pic/link hierarchy failure is reported, not thrown, and does not loop-log', async () => {
  const guild = fakeGuild('guild-p8-piclink-hier');
  const repRole = fakeRole(guild, 'Rep', 99); // above bot (50)
  database.upsertRepConfig(guild.id, { rep_role_id: repRole.id });
  const results = await repRewards.ensurePicLinkPerms(null, guild);
  assert.equal(results[0].status, 'blocked');
  assert.match(results[0].reason, /hierarchy/i);
  const again = await repRewards.ensurePicLinkPerms(null, guild);
  assert.equal(again[0].status, 'blocked');
});

test('perks mention pic/link when enabled, omit when disabled', () => {
  const repConfig = {
    rep_role_enabled: 1, rep_role_id: 'r1', rep_role_name: 'Rep',
    vanity_vc_enabled: 1, vanity_vc_role_id: 'r2', vanity_vc_role_name: 'Vanity VC',
  };
  const tagPerks = thanks.computeRepPerks({ repConfig, kind: 'adopted' });
  assert.ok(tagPerks.some((p) => p.includes('pic/link')));
  const vanityPerks = thanks.computeRepPerks({ repConfig, kind: 'vanity' });
  assert.ok(vanityPerks.some((p) => p.includes('pic/link')));
  const offTag = thanks.computeRepPerks({ repConfig, kind: 'adopted', repPicLink: false });
  assert.ok(!offTag.some((p) => p.includes('pic/link')));
  const offVanity = thanks.computeRepPerks({ repConfig, kind: 'vanity', vanityPicLink: false });
  assert.ok(!offVanity.some((p) => p.includes('pic/link')));
});

test('deleted-role restore preserves pic/link perms for Rep/Vanity mappings', async () => {
  const guild = fakeGuild('guild-p8-restore');
  const member = fakeMember(guild, 'u-m', 'm');
  const repRole = fakeRole(guild, 'Rep', 10,
    PermissionFlagsBits.AttachFiles | PermissionFlagsBits.EmbedLinks);
  database.upsertRepConfig(guild.id, { rep_role_id: repRole.id });
  await member.roles.add(repRole);
  const entry = await deleted.snapshotDeletedRole(guild, repRole);
  assert.ok(entry.snapshot.mappings.includes('rep'));
  guild.roles.cache.delete(repRole.id);
  member.roles.cache.delete(repRole.id);
  const result = await deleted.restoreDeletedRole(guild, String(entry.id), { actor: member });
  assert.ok(result.role.permissions.has(PermissionFlagsBits.AttachFiles));
  assert.ok(result.role.permissions.has(PermissionFlagsBits.EmbedLinks));
});

test('doctor: offline holders + missing pic/link warn with fixes', async () => {
  const { evaluateDoctorChecks } = await import('../src/doctor.js');
  const checks = evaluateDoctorChecks({
    repping: {
      fgGraceMinutes: 180, fgWarningDmEnabled: true, drift: [],
      presenceIntent: true, sweepAgeMs: 1000, sweepChecked: 3,
      vanityOfflineHolders: 2, vanityOfflineRemoveEnabled: true,
      vanityOfflineDebounceSeconds: 25,
    },
    picLinkPerms: {
      roles: [
        { label: 'Rep role', enabled: true, exists: true, missing: ['Attach Files'] },
        { label: 'Vanity VC role', enabled: true, exists: true, missing: [] },
      ],
    },
  });
  const reppingCheck = checks.find((c) => c.name === 'Repping system');
  assert.equal(reppingCheck.status, 'warn');
  assert.match(reppingCheck.detail, /2 offline member/);
  const picLink = checks.find((c) => c.name === 'Pic/link perms');
  assert.equal(picLink.status, 'warn');
  assert.match(picLink.fix, /Manage Roles/);
  const okChecks = evaluateDoctorChecks({
    picLinkPerms: {
      roles: [
        { label: 'Rep role', enabled: true, exists: true, missing: [] },
        { label: 'Vanity VC role', enabled: false, exists: true, missing: ['Attach Files'] },
      ],
    },
  });
  assert.equal(okChecks.find((c) => c.name === 'Pic/link perms').status, 'pass');
});

test.after(() => {
  database.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
