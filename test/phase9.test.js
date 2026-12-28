import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase9-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const personal = await import('../src/personalRoles.js');
const repRewards = await import('../src/repRewards.js');
const tagReconcile = await import('../src/tagReconcile.js');
const repping = await import('../src/repping.js');
const streaks = await import('../src/streaks.js');

let roleSeq = 900;
function fakeRole(guild, name, position = 5) {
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
      async create(opts) {
        return fakeRole(guild, opts.name, opts.position ?? 1);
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
function wear(guild, member, daysAgo = 8) {
  member.user.primaryGuild = {
    identityGuildId: guild.id, identityEnabled: true, tag: 'uhh', badge: '0_112233_445566',
  };
  database.db.prepare(`INSERT INTO guild_tag_member
    (guild_id, user_id, wearing_state, wearing_since, updated_at)
    VALUES (?, ?, 'wearing', ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET wearing_state='wearing',
      wearing_since=excluded.wearing_since`)
    .run(guild.id, member.id, Date.now() - daysAgo * 86400000, Date.now());
}
function dropTag(guild, member) {
  member.user.primaryGuild = {
    identityGuildId: guild.id, identityEnabled: false, tag: 'uhh', badge: null,
  };
}
async function setupRepper(guildId) {
  const guild = fakeGuild(guildId);
  const owner = fakeMember(guild, 'u-owner', 'pretz');
  const holder = fakeMember(guild, 'u-holder', 'holder');
  wear(guild, owner); wear(guild, holder);
  const repRole = fakeRole(guild, 'Rep', 10);
  const rewardRole = fakeRole(guild, 'Tag Reward', 11);
  const milestoneRole = fakeRole(guild, 'Rep 7d', 12);
  database.upsertTagConfig(guild.id, {
    enabled: 1, reward_role_id: rewardRole.id, remove_on_drop: 1, observed_tag: 'uhh',
  });
  database.upsertRepConfig(guild.id, { rep_role_enabled: 1, rep_role_id: repRole.id });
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
const revokeDms = (member) => member.dms.filter((d) => d.includes('You stopped repping the tag'));

test('tag drop with FG role: ONE minimal combined DM, perks lost + FG deadline', async () => {
  const { guild, owner, holder } = await setupRepper('guild-p9-combined');
  dropTag(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.equal(owner.dms.length, 1, 'exactly one DM to the owner');
  const dm = owner.dms[0];
  assert.ok(dm.includes('You stopped repping the tag'));
  assert.ok(dm.includes('**Perks lost**'));
  assert.ok(dm.includes('role with pic/link perms'), 'Rep + pic/link listed');
  assert.ok(dm.includes('reward role'), 'reward role listed');
  assert.ok(dm.includes('milestone role (7d)'), 'milestone listed');
  assert.ok(dm.includes('FG share slots'), 'share slots listed');
  assert.ok(dm.includes('**8d** streak'), 'streak listed');
  const row = database.getPersonalRole(guild.id, owner.id);
  assert.ok(row.remove_after > Date.now(), 'FG grace running');
  assert.ok(dm.includes('FG role **Crew**'), 'FG role named');
  assert.ok(dm.includes(`<t:${Math.floor(row.remove_after / 1000)}:R>`),
    'exact FG deadline in the same DM');
  assert.ok(dm.includes('Re-add the **uhh** tag'), 'restore line');
  // Minimal: no field stack, no empty Tag field, no footer.
  assert.ok(!dm.includes('**Server**'), 'no Server field');
  assert.ok(!dm.includes('**Rep role**'), 'no Rep role field');
  assert.ok(!dm.includes('**Tag**'), 'no Tag field');
  assert.ok(!dm.includes('-#'), 'no footer');
  assert.ok(dm.length < 900, `DM stays small (${dm.length} chars)`);
  // Holder still gets their own FG warning, also minimal.
  assert.equal(holder.dms.length, 1);
  assert.ok(holder.dms[0].includes('Your FG role drops soon'));
  assert.ok(!holder.dms[0].includes('**Server**'));
  assert.ok(!holder.dms[0].includes('-#'));
});

test('dedupe: tag flap / double-trigger sends the revoke DM once per window', async () => {
  const { guild, owner } = await setupRepper('guild-p9-dedupe');
  dropTag(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.equal(revokeDms(owner).length, 1);
  // Flap: re-add then drop again inside the window (the old exact-ms
  // guard re-armed on re-adopt and sent an identical second DM).
  wear(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  dropTag(guild, owner);
  await tagReconcile.reconcileGuildMember(null, guild, owner);
  assert.equal(revokeDms(owner).length, 1, 'flap does not re-DM');
  // Direct double-trigger of the DM sender also sends once; after the
  // window it may send again.
  const guild2 = fakeGuild('guild-p9-dedupe-direct');
  const member = fakeMember(guild2, 'u-m', 'm');
  const now = Date.now();
  assert.equal(await streaks.sendWelcomeBackDm(null, guild2, member, { tag: 'uhh', now }), true);
  assert.equal(await streaks.sendWelcomeBackDm(null, guild2, member, { tag: 'uhh', now: now + 1000 }), false);
  assert.equal(member.dms.length, 1);
  assert.equal(await streaks.sendWelcomeBackDm(null, guild2, member,
    { tag: 'uhh', now: now + repping.REVOKE_DM_WINDOW_MS + 1000 }), true);
  assert.equal(member.dms.length, 2);
});

test('FG already in grace / kept via VC: DM still mentions the FG role', async () => {
  // Already-in-grace: second qualification-loss report carries the
  // existing deadline instead of silently omitting FG.
  const { guild, owner } = await setupRepper('guild-p9-already-grace');
  const first = await personal.handleFgQualificationLoss(guild, owner,
    { tagDropped: true, warnSelf: false });
  assert.equal(first.scheduled, true);
  const second = await personal.handleFgQualificationLoss(guild, owner,
    { tagDropped: true, warnSelf: false });
  assert.equal(second.scheduled, false);
  assert.equal(second.alreadyInGrace, true);
  assert.equal(second.fg.deadline, first.fg.deadline);
  assert.ok(repping.fgPerkLine(second.fg).includes('FG role **Crew**'));

  // Kept via VC perms: combined DM says so instead of omitting FG.
  const s2 = await setupRepper('guild-p9-vc-kept');
  const top10 = fakeRole(s2.guild, 'Top 10 VC', 30);
  await s2.owner.roles.add(top10);
  database.setRepRoleGrant(s2.guild.id, s2.owner.id, 'top10',
    { roleId: top10.id, grantedByBot: true, removeAfter: null });
  dropTag(s2.guild, s2.owner);
  await tagReconcile.reconcileGuildMember(null, s2.guild, s2.owner);
  assert.equal(s2.owner.dms.length, 1);
  assert.ok(s2.owner.dms[0].includes('FG role **Crew** — kept, your VC perms still qualify you'));
  assert.equal(database.getPersonalRole(s2.guild.id, s2.owner.id).remove_after, null);
});

test('vanity drop: one minimal DM with voice/pic-link perks + FG deadline', async () => {
  const { guild, owner } = await setupRepper('guild-p9-vanity');
  const vanityRole = fakeRole(guild, 'Vanity VC', 20);
  database.upsertRepConfig(guild.id, {
    rep_role_enabled: 1, vanity_vc_enabled: 1, vanity_code: 'uhh',
    vanity_vc_role_id: vanityRole.id,
  });
  await owner.roles.add(vanityRole);
  database.setRepRoleGrant(guild.id, owner.id, 'vanity_vc',
    { roleId: vanityRole.id, grantedByBot: true, removeAfter: null });
  // Confirmed not repping the tag either, so losing vanity ends FG
  // qualification and starts grace.
  database.db.prepare(`UPDATE guild_tag_member SET wearing_state='removed',
    wearing_since=NULL WHERE guild_id=? AND user_id=?`).run(guild.id, owner.id);
  guild.presences.cache.set(owner.id, {
    guild, member: owner, status: 'online', activities: [{ type: 4, state: 'hello' }],
  });
  await repRewards.reconcileVanityRep(null, guild, owner, false, {});
  assert.ok(!owner.roles.cache.has(vanityRole.id));
  assert.equal(owner.dms.length, 1, 'one combined DM, no separate FG warning');
  const dm = owner.dms[0];
  assert.ok(dm.includes('You stopped repping the vanity'));
  assert.ok(dm.includes('**Perks lost**'));
  assert.ok(dm.includes('voice perms (mute/deafen) + pic/link perms'));
  const row = database.getPersonalRole(guild.id, owner.id);
  assert.ok(row.remove_after > Date.now());
  assert.ok(dm.includes(`<t:${Math.floor(row.remove_after / 1000)}:R>`), 'FG deadline included');
  assert.ok(!dm.includes('**Server**') && !dm.includes('-#'), 'minimal');
});

test('offline vanity removal: silent, no DM, cap untouched (phase 11)', async () => {
  const guild = fakeGuild('guild-p9-offline');
  const member = fakeMember(guild, 'u-m', 'm');
  const vanityRole = fakeRole(guild, 'Vanity VC', 20);
  database.upsertRepConfig(guild.id, {
    vanity_vc_enabled: 1, vanity_code: 'uhh', vanity_vc_role_id: vanityRole.id,
  });
  const now = Date.now();
  guild.presences.cache.set(member.id, {
    guild, member, status: 'offline', activities: [],
  });
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', reason: 'offline', now }), false);
  assert.equal(member.dms.length, 0, 'offline never DMs');
  // Cap untouched: a confirmed online removal right after still DMs.
  guild.presences.cache.set(member.id, {
    guild, member, status: 'online', activities: [{ type: 4, state: 'hello' }],
  });
  assert.equal(await repping.sendRevokeDm(null, guild, member,
    { kind: 'vanity', tag: 'uhh', now: now + 5000 }), true);
  assert.equal(member.dms.length, 1);
  assert.ok(member.dms[0].includes('You stopped repping the vanity'));
  assert.ok(member.dms[0].includes('voice perms (mute/deafen) + pic/link perms'));
  assert.ok(!member.dms[0].includes('**Server**') && !member.dms[0].includes('-#'));
});

test('FG warning/dropped/safe DMs: minimal + deduped per deadline', async () => {
  const guild = fakeGuild('guild-p9-fg-dms');
  const member = fakeMember(guild, 'u-m', 'm');
  const deadline = Date.now() + 3 * 3600_000;
  assert.equal(await repping.sendFgGraceWarningDm(null, guild, member,
    { deadline, roleName: 'Crew' }), true);
  assert.equal(await repping.sendFgGraceWarningDm(null, guild, member,
    { deadline, roleName: 'Crew' }), false, 'same deadline warned once');
  assert.equal(member.dms.length, 1);
  assert.ok(member.dms[0].includes('**Perks lost**'));
  assert.ok(!member.dms[0].includes('**Deadline**'), 'no field stack');
  assert.ok(!member.dms[0].includes('-#'), 'no footer');

  assert.equal(await repping.sendFgDroppedDm(null, guild, member, { roleName: 'Crew' }), true);
  assert.equal(await repping.sendFgDroppedDm(null, guild, member, { roleName: 'Crew' }), false);
  const dropped = member.dms.at(-1);
  assert.ok(dropped.includes('Your FG role dropped'));
  assert.ok(dropped.includes('**Perks lost**'));
  assert.ok(!dropped.includes('-#'));

  assert.equal(await repping.sendFgSavedDm(null, guild, member, { roleName: 'Crew' }), true);
  assert.equal(await repping.sendFgSavedDm(null, guild, member, { roleName: 'Crew' }), false);
  const safe = member.dms.at(-1);
  assert.ok(safe.includes('Your FG role is safe'));
  assert.ok(!safe.includes('**Server**') && !safe.includes('-#'));
});

test('pure builders: perks list, FG line states, minimal summary', () => {
  assert.deepEqual(repping.cleanPerksLost([' a ', '', 'a', null, 'b']), ['a', 'b']);
  assert.equal(repping.fgPerkLine(null), null);
  assert.ok(repping.fgPerkLine({ roleName: 'Crew', deadline: 1893456000000 })
    .includes('<t:1893456000:R>'));
  assert.ok(repping.fgPerkLine({ roleName: 'Crew', keptViaVc: true }).includes('kept'));
  assert.ok(repping.fgPerkLine({ roleName: 'Crew', dropped: true }).includes('removed'));
  assert.ok(repping.fgPerkLine({ roleName: 'Crew', holder: true, dropped: true })
    .includes('(shared)'));
  const summary = repping.minimalDmSummary({
    line: 'You dropped it.', perksLost: ['One', 'Two'], restoreLine: 'Rep again.',
  });
  assert.equal(summary, 'You dropped it.\n\n**Perks lost**\n• One\n• Two\n\nRep again.');
  assert.equal(repping.minimalDmSummary({ line: 'Only this.' }), 'Only this.');
});

test.after(() => {
  database.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
