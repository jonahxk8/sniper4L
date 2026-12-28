import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase7-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const personal = await import('../src/personalRoles.js');
const repRewards = await import('../src/repRewards.js');
const tagReconcile = await import('../src/tagReconcile.js');
const repping = await import('../src/repping.js');
const deleted = await import('../src/deletedRoles.js');

let roleSeq = 500;
function fakeRole(guild, name, position = 5, extra = {}) {
  roleSeq += 1;
  const role = {
    id: `role-${roleSeq}`, name, position, managed: false,
    hexColor: '#112233', color: 0x112233, hoist: false, mentionable: false,
    permissions: { bitfield: 0n, has: () => false },
    unicodeEmoji: null, icon: null, members: new Map(),
    async setPosition(pos) { this.position = pos; },
    async edit(patch) { Object.assign(this, patch); return this; },
    async delete() { this.deleted = true; guild.roles.cache.delete(this.id); },
    ...extra,
  };
  guild.roles.cache.set(role.id, role);
  return role;
}
function fakeMember(guild, id, username = id) {
  const member = {
    id, displayName: username, dms: [],
    user: {
      id, username, bot: false, tag: `${username}#0001`,
      primaryGuild: null,
      async send(payload) { member.dms.push(JSON.stringify(payload)); },
    },
    permissions: { has: () => false },
    roles: {
      cache: new Map(), highest: { position: 50 },
      async add(role) {
        member.roles.cache.set(role.id, role);
        role.members?.set?.(id, member);
      },
      async remove(role) {
        member.roles.cache.delete(role.id ?? role);
        role.members?.delete?.(id);
      },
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
        const role = fakeRole(guild, opts.name, opts.position ?? 1, {
          hoist: Boolean(opts.hoist), mentionable: Boolean(opts.mentionable),
          hexColor: opts.color ?? opts.colors?.primaryColor ?? '#000000',
          colors: opts.colors ?? null,
          unicodeEmoji: opts.unicodeEmoji ?? null,
          permissions: {
            bitfield: BigInt(opts.permissions ?? 0),
            has: () => false,
          },
        });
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
function wear(guild, member) {
  member.user.primaryGuild = {
    identityGuildId: guild.id, identityEnabled: true, tag: 'uhh', badge: '0_112233_445566',
  };
  database.db.prepare(`INSERT INTO guild_tag_member
    (guild_id, user_id, wearing_state, wearing_since, updated_at)
    VALUES (?, ?, 'wearing', ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET wearing_state='wearing',
      wearing_since=excluded.wearing_since`)
    .run(guild.id, member.id, Date.now() - 86400000, Date.now());
}
function drop(guild, member) {
  member.user.primaryGuild = {
    identityGuildId: guild.id, identityEnabled: false, tag: 'uhh', badge: null,
  };
}
async function setupRepper(guildId) {
  const guild = fakeGuild(guildId);
  const owner = fakeMember(guild, 'u-owner', 'owner');
  const holder = fakeMember(guild, 'u-holder', 'holder');
  wear(guild, owner); wear(guild, holder);
  const repRole = fakeRole(guild, 'Rep', 10);
  const rewardRole = fakeRole(guild, 'Tag Reward', 11);
  const milestoneRole = fakeRole(guild, 'Rep 7d', 12);
  database.upsertTagConfig(guild.id, {
    enabled: 1, reward_role_id: rewardRole.id, remove_on_drop: 1,
  });
  database.upsertRepConfig(guild.id, {
    rep_role_enabled: 1, rep_role_id: repRole.id,
  });
  await owner.roles.add(repRole);
  await owner.roles.add(rewardRole);
  await owner.roles.add(milestoneRole);
  database.setRepRoleGrant(guild.id, owner.id, 'rep',
    { roleId: repRole.id, grantedByBot: true, removeAfter: null });
  database.db.prepare(`UPDATE guild_tag_member SET reward_granted_by_bot=1
    WHERE guild_id=? AND user_id=?`).run(guild.id, owner.id);
  database.setMilestoneGrant(guild.id, owner.id, 7, milestoneRole.id);
  const { role: fgRole } = await personal.createFgRoleFor(guild, owner, owner, 'Crew');
  await personal.acceptShareOffer(guild, owner.id, holder, owner.id);
  return { guild, owner, holder, repRole, rewardRole, milestoneRole, fgRole };
}

test('confirmed tag drop: Rep/reward/milestone instant, FG 3h grace + warning DMs', async () => {
  const { guild, owner, holder, repRole, rewardRole, milestoneRole, fgRole } =
    await setupRepper('guild-p7-instant');
  const before = Date.now();
  drop(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.ok(!owner.roles.cache.has(repRole.id), 'Rep removed instantly');
  assert.ok(!owner.roles.cache.has(rewardRole.id), 'reward removed instantly');
  assert.ok(!owner.roles.cache.has(milestoneRole.id), 'milestone removed instantly');
  assert.ok(owner.roles.cache.has(fgRole.id), 'FG kept during grace');
  assert.ok(holder.roles.cache.has(fgRole.id), 'holder kept during grace');
  const row = database.getPersonalRole(guild.id, owner.id);
  assert.ok(row.remove_after >= before + 3 * 3600_000 - 5000);
  assert.ok(row.remove_after <= Date.now() + 3 * 3600_000 + 5000);
  // Phase 9: owner gets ONE combined minimal DM (perks lost + FG
  // deadline); the holder still gets their own FG warning.
  assert.equal(owner.dms.length, 1, 'one combined DM for the owner');
  assert.ok(owner.dms[0].includes('Perks lost'), 'perks lost listed');
  assert.ok(owner.dms[0].includes('FG role'), 'FG mentioned');
  assert.ok(owner.dms[0].includes('<t:'), 'FG deadline in DM');
  assert.ok(holder.dms.some((d) => d.includes('FG role drops soon')), 'holder warned');
});

test('re-repping within FG grace cancels drop and DMs saved', async () => {
  const { guild, owner, fgRole, repRole } = await setupRepper('guild-p7-saved');
  drop(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.ok(database.getPersonalRole(guild.id, owner.id).remove_after);
  wear(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.equal(database.getPersonalRole(guild.id, owner.id).remove_after, null);
  assert.ok(owner.roles.cache.has(fgRole.id));
  assert.ok(owner.roles.cache.has(repRole.id), 'Rep restored');
  assert.ok(owner.dms.some((d) => d.includes('FG role is safe')), 'saved DM');
});

test('FG grace expiry drops owner+holders, retains shares, re-rep restores', async () => {
  const { guild, owner, holder, fgRole } = await setupRepper('guild-p7-expiry');
  drop(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  const client = { guilds: { cache: new Map([[guild.id, guild]]) } };
  await personal.expirePersonalRoles(client, Date.now() + 4 * 3600_000);
  assert.ok(!owner.roles.cache.has(fgRole.id));
  assert.ok(!holder.roles.cache.has(fgRole.id));
  const row = database.getPersonalRole(guild.id, owner.id);
  assert.equal(row.active, 0);
  assert.ok(row.retained_until > Date.now(), 'retained for restore');
  assert.equal(database.listPersonalShares(guild.id, owner.id).length, 1, 'shares retained');
  assert.ok(owner.dms.some((d) => d.includes('FG role dropped')), 'dropped DM owner');
  assert.ok(holder.dms.some((d) => d.includes('FG role dropped')), 'dropped DM holder');
  wear(guild, owner);
  const restored = await personal.restorePersonalRole(guild, owner);
  assert.equal(restored.id, fgRole.id);
  assert.ok(owner.roles.cache.has(fgRole.id));
  assert.ok(holder.roles.cache.has(fgRole.id), 'qualified holder restored');
});

test('unknown tag data never revokes; confirmed drop after unknown does', async () => {
  const { guild, owner, repRole, fgRole } = await setupRepper('guild-p7-unknown');
  owner.user.primaryGuild = null; // unknown
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.ok(owner.roles.cache.has(repRole.id));
  assert.ok(owner.roles.cache.has(fgRole.id));
  assert.equal(database.getPersonalRole(guild.id, owner.id).remove_after, null);
  drop(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.ok(!owner.roles.cache.has(repRole.id), 'drift enforcement revokes Rep');
  assert.ok(database.getPersonalRole(guild.id, owner.id).remove_after, 'FG grace starts');
});

test('VC-qualified owner keeps FG on tag drop; holder drop only affects holder', async () => {
  const { guild, owner, holder, fgRole } = await setupRepper('guild-p7-vc');
  const top10 = fakeRole(guild, 'Top 10 VC', 30);
  await owner.roles.add(top10);
  database.setRepRoleGrant(guild.id, owner.id, 'top10',
    { roleId: top10.id, grantedByBot: true, removeAfter: null });
  drop(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.equal(database.getPersonalRole(guild.id, owner.id).remove_after, null);
  assert.ok(owner.roles.cache.has(fgRole.id));

  const s2 = await setupRepper('guild-p7-holder');
  drop(s2.guild, s2.holder);
  await tagReconcile.reconcileGuildMember(null, s2.guild, s2.holder);
  assert.ok(s2.holder.roles.cache.has(s2.fgRole.id), 'holder grace');
  const share = database.listPersonalShares(s2.guild.id, s2.owner.id)[0];
  assert.ok(share.remove_after > Date.now());
  const client = { guilds: { cache: new Map([[s2.guild.id, s2.guild]]) } };
  await personal.expirePersonalRoles(client, Date.now() + 4 * 3600_000);
  assert.ok(!s2.holder.roles.cache.has(s2.fgRole.id), 'holder stripped after grace');
  assert.ok(s2.owner.roles.cache.has(s2.fgRole.id), 'owner unaffected');
  assert.equal(database.listPersonalShares(s2.guild.id, s2.owner.id).length, 1,
    'share retained for restore');
});

test('vanity drop revokes Vanity VC instantly; offline removal is debounced (phase 8)', async () => {
  const guild = fakeGuild('guild-p7-vanity');
  const member = fakeMember(guild, 'u-vanity', 'vanity');
  database.db.prepare(`INSERT INTO guild_tag_member
    (guild_id, user_id, wearing_state, updated_at) VALUES (?, ?, 'removed', ?)`)
    .run(guild.id, member.id, Date.now());
  const vanityRole = fakeRole(guild, 'Vanity VC', 20);
  database.upsertRepConfig(guild.id, {
    vanity_vc_enabled: 1, vanity_code: 'uhh', vanity_vc_role_id: vanityRole.id,
  });
  const presence = (status, state) => ({
    guild, member, status,
    activities: state ? [{ type: 4, state }] : [],
  });
  await repRewards.reconcileVanityPresence(null, presence('online', 'rep /uhh'));
  assert.ok(member.roles.cache.has(vanityRole.id));
  await repRewards.reconcileVanityPresence(null, presence('offline', null));
  assert.ok(member.roles.cache.has(vanityRole.id), 'offline removal waits out the debounce');
  await repRewards.reconcileVanityPresence(null, presence('online', 'hello'));
  assert.ok(!member.roles.cache.has(vanityRole.id), 'confirmed status removal revokes instantly');
  assert.ok(member.dms.some((d) => d.includes('You stopped repping the vanity')));
});

test('FG grace config respected: 0 = instant FG drop, custom hours', async () => {
  const { guild, owner, fgRole } = await setupRepper('guild-p7-grace0');
  repping.setReppingSettings(guild.id, { fgGraceMinutes: 0 });
  drop(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.ok(!owner.roles.cache.has(fgRole.id), 'FG instant when grace 0');
  assert.ok(database.getPersonalRole(guild.id, owner.id).retained_until);
  assert.equal(repping.reppingSettings('guild-fresh').fgGraceMinutes, 180);
  assert.equal(repping.reppingSettings('guild-fresh').fgWarningDmEnabled, true);
});

test('fast sweep catches missed drop event', async () => {
  const { guild, owner, repRole } = await setupRepper('guild-p7-sweep');
  drop(guild, owner); // no event delivered
  const stats = await tagReconcile.reconcileKnownReppers(null, guild);
  assert.ok(stats.checked >= 1);
  assert.ok(!owner.roles.cache.has(repRole.id));
  assert.ok(database.getPersonalRole(guild.id, owner.id).remove_after);
  assert.ok(repping.reppingSweepHealth(guild.id));
});

test('deleted-role cache: snapshot, restore fidelity, members, mappings, FG re-link', async () => {
  const { guild, owner, holder, fgRole, repRole } = await setupRepper('guild-p7-cache');
  // FG role deletion snapshot (before personal handler clears shares)
  const entry = await deleted.snapshotDeletedRole(guild, fgRole, { deletedBy: 'u-mod' });
  assert.equal(entry.snapshot.fg.ownerId, owner.id);
  assert.deepEqual(entry.snapshot.fg.shares, [holder.id]);
  assert.ok(entry.snapshot.memberIds.includes(owner.id));
  await personal.handlePersonalRoleDeleted(guild, fgRole.id);
  guild.roles.cache.delete(fgRole.id);
  owner.roles.cache.delete(fgRole.id);
  holder.roles.cache.delete(fgRole.id);
  const result = await deleted.restoreDeletedRole(guild, String(entry.id), { actor: owner });
  assert.equal(result.fgRelinked, true);
  assert.ok(owner.roles.cache.has(result.role.id));
  assert.ok(holder.roles.cache.has(result.role.id));
  assert.equal(database.getPersonalRole(guild.id, owner.id).role_id, result.role.id);
  assert.equal(database.listPersonalShares(guild.id, owner.id).length, 1);
  await assert.rejects(deleted.restoreDeletedRole(guild, String(entry.id)), /already restored/);

  // Configured-role mapping re-link
  const repEntry = await deleted.snapshotDeletedRole(guild, repRole);
  assert.ok(repEntry.snapshot.mappings.includes('rep'));
  guild.roles.cache.delete(repRole.id);
  const repResult = await deleted.restoreDeletedRole(guild, 'Rep', { actor: owner });
  assert.equal(database.getRepConfig(guild.id).rep_role_id, repResult.role.id);
  assert.ok(repResult.relinked.includes('Rep role'));
});

test('deleted cache: guard interplay, retention expiry, intentional no auto-restore', async () => {
  const guild = fakeGuild('guild-p7-guard-cache');
  const member = fakeMember(guild, 'u-m', 'm');
  const role = fakeRole(guild, 'Guarded', 8);
  await member.roles.add(role);
  const entry = await deleted.snapshotDeletedRole(guild, role);
  assert.equal(deleted.markRestoredByGuard(guild.id, role.id, 'role-new'), true);
  await assert.rejects(deleted.restoreDeletedRole(guild, String(entry.id)),
    /already restored by the guard/);

  const old = await deleted.snapshotDeletedRole(guild, fakeRole(guild, 'Old', 3),
    { now: Date.now() - 100 * 86400000 });
  const health = deleted.deletedRoleCacheHealth(guild.id);
  assert.ok(health.pruned >= 1);
  assert.equal(database.getDeletedRole(guild.id, old.id), null);

  // Intentional FG delete: cached but never auto-restored.
  const s = await setupRepper('guild-p7-intentional');
  deleted.markIntentionalRoleDeletion(s.guild.id, s.fgRole.id);
  const intentional = await deleted.snapshotDeletedRole(s.guild, s.fgRole);
  assert.equal(intentional.snapshot.intentional, true);
  assert.equal(deleted.findAutoRestoreFgEntry(s.guild.id, s.owner.id), null);
  // Non-intentional FG deletion auto-restores on re-rep.
  const s2 = await setupRepper('guild-p7-autorestore');
  await deleted.snapshotDeletedRole(s2.guild, s2.fgRole);
  await personal.handlePersonalRoleDeleted(s2.guild, s2.fgRole.id);
  s2.guild.roles.cache.delete(s2.fgRole.id);
  s2.owner.roles.cache.delete(s2.fgRole.id);
  s2.holder.roles.cache.delete(s2.fgRole.id);
  const restored = await personal.restorePersonalRole(s2.guild, s2.owner);
  assert.ok(restored && restored.id !== s2.fgRole.id);
  assert.ok(s2.owner.roles.cache.has(restored.id));
  assert.equal(database.getPersonalRole(s2.guild.id, s2.owner.id).role_id, restored.id);
});

test('/roles gating: whitelisted only, list + restore work', async () => {
  const guild = fakeGuild('guild-p7-roles-cmd');
  const admin = fakeMember(guild, 'owner-1', 'boss'); // server owner
  const plain = fakeMember(guild, 'u-plain', 'plain');
  plain.permissions = { has: () => true }; // Discord admin grants nothing
  const role = fakeRole(guild, 'Cached', 6);
  const entry = await deleted.snapshotDeletedRole(guild, role);
  guild.roles.cache.delete(role.id);
  const rolesCmd = await import('../src/commands/roles.js');
  const interaction = (member, sub, value) => ({
    guild, guildId: guild.id, member, user: member.user,
    options: {
      getSubcommand: () => sub,
      getInteger: () => 1,
      getString: () => value,
    },
    replies: [],
    async reply(payload) { this.replies.push(payload); },
    async deferReply() {},
    async editReply(payload) { this.replies.push(payload); },
  });
  await assert.rejects(rolesCmd.execute(interaction(plain, 'deleted'), null),
    /whitelisted/);
  const listIx = interaction(admin, 'deleted');
  await rolesCmd.execute(listIx, null);
  assert.ok(JSON.stringify(listIx.replies[0]).includes('Cached'));
  const restoreIx = interaction(admin, 'restore', String(entry.id));
  await rolesCmd.execute(restoreIx, null);
  assert.ok(JSON.stringify(restoreIx.replies[0]).includes('Role restored'));
  const { parsePrefixCommand } = await import('../src/prefixCommands.js');
  assert.equal(parsePrefixCommand(',roles deleted').command, 'roles');
  assert.equal(parsePrefixCommand(',roles restore 3').sub, 'restore');
});

test('doctor repping + cache checks; backups carry cache metadata without icon bytes', async () => {
  const { evaluateDoctorChecks } = await import('../src/doctor.js');
  const checks = evaluateDoctorChecks({
    repping: {
      fgGraceMinutes: 180, fgWarningDmEnabled: true, drift: [],
      presenceIntent: true, sweepAgeMs: 1000, sweepChecked: 3,
    },
    deletedRoleCache: {
      enabled: true, unrestored: 2, total: 5, retentionDays: 90,
      cap: 200, autoRestoreFg: true,
    },
  });
  assert.equal(checks.find((c) => c.name === 'Repping system').status, 'pass');
  assert.equal(checks.find((c) => c.name === 'Deleted role cache').status, 'pass');
  const driftChecks = evaluateDoctorChecks({
    repping: {
      fgGraceMinutes: 180, fgWarningDmEnabled: true,
      drift: ['x holds the Rep role while not repping'],
      presenceIntent: false, sweepAgeMs: 999999, sweepChecked: 0,
    },
    deletedRoleCache: { enabled: false },
  });
  assert.equal(driftChecks.find((c) => c.name === 'Repping system').status, 'warn');

  const guild = fakeGuild('guild-p7-backup');
  const role = fakeRole(guild, 'IconRole', 4, {
    icon: 'abc', iconBytes: Buffer.from([1, 2, 3]),
    iconURL: () => 'https://cdn.example/icon.png',
  });
  await deleted.snapshotDeletedRole(guild, role);
  const backups = await import('../src/backups.js');
  const exported = backups.exportConfig(guild);
  assert.equal(exported.deletedRoles.length, 1);
  assert.equal(exported.deletedRoles[0].snapshot.iconBase64, null,
    'icon bytes only in full DB backup');
  assert.ok(exported.settings.repping === undefined || typeof exported.settings === 'object');
  const guild2 = fakeGuild('guild-p7-backup-2');
  const lines = backups.applyImport(guild2, exported);
  assert.ok(lines.some((l) => l.includes('deleted-role cache')));
  assert.equal(database.listDeletedRoles(guild2.id).length, 1);
});

test.after(() => {
  database.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
