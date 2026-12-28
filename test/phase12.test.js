import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLogEvent } from 'discord.js';

// Phase 12: protected-role guard layer ported from jonahxk8/guard
// ("Wild") alongside the antinuke baseline guard, staff admin roles,
// silent ignore, webhook logs, prefix hygiene, and the shared audit
// reader (src/auditLog.js) used by both guard layers.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase12-'));
process.env.DATA_DIR = dataDir;
process.env.OWNER_ID = '100000000000000099';
const database = await import('../src/database.js');
const protectedRoles = await import('../src/protectedRoles.js');
const auditLog = await import('../src/auditLog.js');
const { guardDecision, setGuardSettings } = await import('../src/vanityGuard.js');
const { computeCapabilities, canUseGate } = await import('../src/capabilities.js');
const { AuthorizationError, BotError, acknowledgeError, isSilentIgnore } =
  await import('../src/errors.js');
const logs = await import('../src/logs.js');
const prefix = await import('../src/prefixCommands.js');
const blacklistCmd = await import('../src/commands/blacklist.js');
const protectCmd = await import('../src/commands/protect.js');
const helpData = await import('../src/helpData.js');
const backups = await import('../src/backups.js');
const { evaluateDoctorChecks } = await import('../src/doctor.js');
const { configView } = await import('../src/commands/config.js');

const BOT = '100000000000000001';
const OWNER_ID = process.env.OWNER_ID;
const id = (n) => String(100000000000000000n + BigInt(n));
let guildCounter = 0;
let entryCounter = 0;

const client = {
  user: { id: BOT, username: 'rnk', displayAvatarURL: () => 'https://example.invalid/a.png' },
  users: { cache: new Map(), fetch: async () => null },
};

function makeMember(memberId, { username = null, bot = false, roles = [] } = {}) {
  const member = {
    id: memberId,
    displayName: username ?? `user${memberId.slice(-3)}`,
    user: { id: memberId, username: username ?? `user${memberId.slice(-3)}`, bot },
    permissions: { has: () => false },
    dms: [],
    removedRoles: [],
    async send(payload) { member.dms.push(payload); return payload; },
  };
  member.roles = {
    cache: new Map(roles.map((roleId) => [roleId, { id: roleId }])),
    highest: { position: 50 },
    async remove(roleIds) {
      for (const roleId of [].concat(roleIds)) {
        member.roles.cache.delete(roleId);
        member.removedRoles.push(roleId);
      }
      return member;
    },
    async add(role) {
      const roleId = typeof role === 'string' ? role : role.id;
      member.roles.cache.set(roleId, { id: roleId });
      return member;
    },
  };
  return member;
}

function makeRole(roleId, { name = 'pic', position = 10, admin = false, managed = false } = {}) {
  return {
    id: roleId, name, position, managed,
    permissions: { has: () => admin },
  };
}

// Fresh guild per scenario: DB state (allowlist, offences, blacklist)
// is per guild, and audit-entry dedupe is global, so entries get
// unique ids too.
function makeGuild({
  allowlist = [], trustedBots = [], staffAdminRoles = [], trustedRoles = [],
  panic = false, dryRun = false, auditEntries = [], fetchAuditLogs = null,
  mePermissions = () => true,
} = {}) {
  guildCounter += 1;
  const guildId = id(1000 + guildCounter);
  const role = makeRole(id(2000 + guildCounter), { name: 'pic' });
  const staffRole = makeRole(id(3000 + guildCounter), { name: 'staff', position: 40 });
  const members = new Map();
  const add = (member) => { members.set(member.id, member); return member; };
  const people = {
    owner: add(makeMember(id(11), { username: 'owner' })),
    staff: add(makeMember(id(12), { username: 'staffy', roles: [staffRole.id] })),
    wl: add(makeMember(id(13), { username: 'whitelisted' })),
    stranger: add(makeMember(id(14), { username: 'stranger' })),
    target: add(makeMember(id(15), { username: 'target', roles: [role.id] })),
    bleed: add(makeMember(id(16), { username: 'bleed', bot: true })),
    greed: add(makeMember(id(17), { username: 'greed', bot: true })),
    trustedBot: add(makeMember(id(18), { username: 'ticketbot', bot: true })),
    botOwner: add(makeMember(OWNER_ID, { username: 'botowner' })),
  };
  const guild = {
    id: guildId,
    name: '/uhh',
    ownerId: people.owner.id,
    roles: { cache: new Map([[role.id, role], [staffRole.id, staffRole]]) },
    channels: { cache: new Map(), fetch: async () => null },
    members: {
      cache: members,
      me: {
        id: BOT,
        user: client.user,
        permissions: { has: mePermissions },
        roles: { cache: new Map(), highest: { position: 90 } },
      },
      async fetch(arg) {
        const userId = typeof arg === 'object' ? arg.user : arg;
        return members.get(userId) ?? null;
      },
    },
    fetchAuditLogs: fetchAuditLogs
      ?? (async () => ({ entries: new Map(auditEntries.map((e) => [e.id, e])) })),
  };
  people.target.guild = guild;
  database.upsertGuardConfig(guildId, { allowlist, enabled: true });
  setGuardSettings(guildId, {
    trustedBots, trustedRoles,
    staffAdminRoles: staffAdminRoles.length ? staffAdminRoles : [staffRole.id],
    dryRun,
    panicUntil: panic ? Date.now() + 60_000 : null,
  });
  database.addProtectedRole(guildId, role.id, people.owner.id);
  return { guild, role, staffRole, people };
}

function makeEntry({ executorId, targetId, roleId, reason = null, added = null, time = Date.now() }) {
  entryCounter += 1;
  return {
    id: id(5000 + entryCounter),
    action: AuditLogEvent.MemberRoleUpdate,
    targetId,
    executorId,
    reason,
    changes: [
      { key: '$add', new: (added ?? [roleId]).map((rid) => ({ id: rid })) },
    ],
    createdTimestamp: time,
  };
}

async function grant(guild, role, people, entry, target = people.target) {
  return protectedRoles.processProtectedGrant(client, guild, {
    targetId: target.id,
    addedRoleIds: [role.id],
    entry,
    sleepFn: async () => {},
  });
}

// --- Protected grant matrix ---------------------------------------------

test('protected grants: owner/staff silent, whitelist logged, stranger reverted+DM+offence', async () => {
  { // server owner: silent keep
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({ executorId: people.owner.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.keptRoleIds, [role.id]);
    assert.deepEqual(result.logs, []);
    assert.equal(people.target.roles.cache.has(role.id), true);
  }
  { // staff admin: silent keep
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({ executorId: people.staff.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.keptRoleIds, [role.id]);
    assert.deepEqual(result.logs, []);
    assert.equal(people.staff.dms.length, 0);
  }
  { // whitelisted: keep + authorized log, no DM
    const { guild, role, people } = makeGuild({ allowlist: [id(13)] });
    const entry = makeEntry({ executorId: people.wl.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.keptRoleIds, [role.id]);
    assert.deepEqual(result.logs, ['Authorized role assignment']);
    assert.equal(people.wl.dms.length, 0);
    assert.equal(database.getGuardOffenceCount(guild.id, people.wl.id), 0);
  }
  { // stranger: removed immediately, minimal DM, offence counted
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({ executorId: people.stranger.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.removedRoleIds, [role.id]);
    assert.equal(people.target.roles.cache.has(role.id), false);
    assert.deepEqual(result.logs, ['Unauthorized role assignment']);
    assert.equal(result.offenceCount, 1);
    assert.equal(people.stranger.dms.length, 1);
    const dmText = JSON.stringify(people.stranger.dms[0]);
    assert.ok(dmText.includes('Role removed'));
    assert.ok(!dmText.includes('"footer"'), 'minimal DM: no footer');
  }
});

test('protected grants: unverifiable fails closed, giver-left named without DM/offence', async () => {
  { // no audit entry at all (member-update path, empty audit page)
    const { guild, role, people } = makeGuild({ auditEntries: [] });
    const result = await protectedRoles.processProtectedGrant(client, guild, {
      targetId: people.target.id, addedRoleIds: [role.id], sleepFn: async () => {},
    });
    assert.deepEqual(result.removedRoleIds, [role.id]);
    assert.equal(result.actorId, null);
    assert.equal(result.offenceCount, 0);
    assert.deepEqual(result.logs, ['Unauthorized role assignment']);
    const rows = logs.queryBotLogs(guild.id, { category: 'guard' }).rows;
    assert.ok(JSON.stringify(rows).includes('assigner unverified'));
  }
  { // giver left the server
    const { guild, role, people } = makeGuild();
    const leftId = id(777);
    const entry = makeEntry({ executorId: leftId, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.removedRoleIds, [role.id]);
    assert.equal(result.actorId, leftId);
    assert.equal(result.offenceCount, 0);
    assert.deepEqual(result.dms, []);
    const rows = logs.queryBotLogs(guild.id, { category: 'guard' }).rows;
    assert.ok(JSON.stringify(rows).includes('left the server'));
  }
});

test('blacklist: blocks target whoever gave it, owner/staff exempt', async () => {
  for (const [giverKey, allowlist, expectKept] of [
    ['wl', [id(13)], false],
    ['owner', [], true],
    ['staff', [], true],
    ['stranger', [], false],
  ]) {
    const { guild, role, people } = makeGuild({ allowlist });
    database.addRoleBlacklist(guild.id, people.target.id, role.id, people.owner.id);
    const giver = people[giverKey];
    const entry = makeEntry({ executorId: giver.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.equal(people.target.roles.cache.has(role.id), expectKept, giverKey);
    if (!expectKept && giverKey === 'wl') {
      assert.deepEqual(result.logs, ['Blacklisted role assignment']);
      assert.equal(result.offenceCount, 0, 'allowed giver, blocked target: no offence');
    }
  }
});

test('bot grants: own + trusted bot kept, blacklisted target still loses role', async () => {
  { // executor is this bot
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({ executorId: BOT, targetId: people.target.id, roleId: role.id });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.keptRoleIds, [role.id]);
    assert.deepEqual(result.logs, []);
  }
  { // trusted bot accepted as itself
    const { guild, role, people } = makeGuild({ trustedBots: [id(18)] });
    const entry = makeEntry({ executorId: people.trustedBot.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.keptRoleIds, [role.id]);
  }
  { // untrusted bot with no requester in reason: fail closed, bot never counted
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({ executorId: people.bleed.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.removedRoleIds, [role.id]);
    assert.equal(result.offenceCount, 0);
    assert.equal(people.bleed.dms.length, 0);
  }
  { // own grant to blacklisted member still removed
    const { guild, role, people } = makeGuild();
    database.addRoleBlacklist(guild.id, people.target.id, role.id, people.owner.id);
    const entry = makeEntry({ executorId: BOT, targetId: people.target.id, roleId: role.id });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.removedRoleIds, [role.id]);
    assert.deepEqual(result.logs, ['Blacklisted role assignment']);
  }
});

test('bleed/greed coexistence: audit-reason requester attribution', async () => {
  // Bleed reason naming a stranger -> stranger reverted/DM/offence.
  {
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({
      executorId: people.bleed.id, targetId: people.target.id, roleId: role.id,
      reason: 'added role by stranger',
    });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.equal(result.actorId, people.stranger.id);
    assert.deepEqual(result.removedRoleIds, [role.id]);
    assert.equal(result.offenceCount, 1);
    assert.equal(people.stranger.dms.length, 1);
    assert.equal(people.bleed.dms.length, 0);
  }
  // Bleed reason naming a whitelisted member -> kept + authorized log.
  {
    const { guild, role, people } = makeGuild({ allowlist: [id(13)] });
    const entry = makeEntry({
      executorId: people.bleed.id, targetId: people.target.id, roleId: role.id,
      reason: 'added role(s) by whitelisted',
    });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.equal(result.actorId, people.wl.id);
    assert.deepEqual(result.keptRoleIds, [role.id]);
    assert.deepEqual(result.logs, ['Authorized role assignment']);
  }
  // Greed reason with id -> id is authoritative.
  {
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({
      executorId: people.greed.id, targetId: people.target.id, roleId: role.id,
      reason: `Role update by whoever (${people.stranger.id})`,
    });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.equal(result.actorId, people.stranger.id);
    assert.deepEqual(result.removedRoleIds, [role.id]);
  }
  // Reason naming a bot attributes to nobody.
  {
    const { guild, role, people } = makeGuild();
    const entry = makeEntry({
      executorId: people.bleed.id, targetId: people.target.id, roleId: role.id,
      reason: 'added role by greed',
    });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.equal(result.actorId, null);
    assert.deepEqual(result.removedRoleIds, [role.id]);
    assert.equal(result.offenceCount, 0);
  }
  // Reason parser formats.
  assert.equal(protectedRoles.parseAuditReasonRequester('added role by alex').username, 'alex');
  assert.equal(protectedRoles.parseAuditReasonRequester('added role(s) by alex').username, 'alex');
  assert.equal(
    protectedRoles.parseAuditReasonRequester(`Role update by Alex (${id(42)})`).id, id(42));
  assert.equal(protectedRoles.parseAuditReasonRequester(
    `FG role added by ${id(42)} for ${id(43)}`).id, id(42));
  assert.equal(protectedRoles.parseAuditReasonRequester(
    `FG role accepted by ${id(42)}`), null);
});

test('repeat offender flagged at 3 and shown in status; bulk updates act on added only', async () => {
  const { guild, role, people } = makeGuild();
  for (let i = 1; i <= 3; i += 1) {
    people.target.roles.cache.set(role.id, { id: role.id });
    const entry = makeEntry({ executorId: people.stranger.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.equal(result.offenceCount, i);
    assert.equal(result.repeatOffender, i >= 3);
  }
  const status = protectedRoles.protectedGuardStatus(guild);
  assert.equal(status.repeatOffenders.length, 1);
  assert.equal(status.repeatOffenders[0].userId, people.stranger.id);
  assert.equal(status.repeatOffenders[0].count, 3);
  const rows = logs.queryBotLogs(guild.id, { category: 'guard' }).rows;
  assert.ok(JSON.stringify(rows).includes('Repeat offender'));

  // Bulk: $add has protected + unprotected, $remove has another role;
  // only the added protected role is acted on.
  const other = makeRole(id(4000 + guildCounter), { name: 'other' });
  guild.roles.cache.set(other.id, other);
  people.target.roles.cache.set(role.id, { id: role.id });
  people.target.roles.cache.set(other.id, { id: other.id });
  const entry = makeEntry({
    executorId: people.stranger.id, targetId: people.target.id, roleId: role.id,
    added: [role.id, other.id],
  });
  entry.changes.push({ key: '$remove', new: [{ id: other.id }] });
  guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
  const result = await protectedRoles.handleProtectedAuditEntry(client, entry, guild);
  assert.deepEqual(result.removedRoleIds, [role.id]);
  assert.equal(people.target.roles.cache.has(other.id), true);
});

test('protect toggle: Administrator roles refused, toggle on/off logs', () => {
  const { guild, role, people } = makeGuild();
  const adminRole = makeRole(id(6000 + guildCounter), { name: 'admin', admin: true });
  guild.roles.cache.set(adminRole.id, adminRole);
  assert.throws(() => protectedRoles.toggleProtectedRole(guild, adminRole, people.owner),
    (error) => error instanceof BotError && /Administrator/.test(error.message));
  assert.equal(database.isProtectedRole(guild.id, role.id), true);
  const off = protectedRoles.toggleProtectedRole(guild, role, people.owner);
  assert.equal(off.protected, false);
  const on = protectedRoles.toggleProtectedRole(guild, role, people.owner);
  assert.equal(on.protected, true);
});

test('panic suspends staff admins and whitelist; dry-run changes nothing', async () => {
  {
    const { guild, role, people } = makeGuild({ panic: true, allowlist: [id(13)] });
    const entry = makeEntry({ executorId: people.staff.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.removedRoleIds, [role.id], 'staff suspended in panic');
  }
  {
    const { guild, role, people } = makeGuild({ dryRun: true });
    const entry = makeEntry({ executorId: people.stranger.id, targetId: people.target.id, roleId: role.id });
    guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
    const result = await grant(guild, role, people, entry);
    assert.deepEqual(result.dryRunRoleIds, [role.id]);
    assert.equal(people.target.roles.cache.has(role.id), true);
    assert.equal(result.offenceCount, 0);
    assert.equal(people.stranger.dms.length, 0);
  }
});

// --- Blacklist CRUD / pagination ----------------------------------------

test('blacklist CRUD, protect-first, pagination, button gate re-check', async () => {
  const { guild, role, people } = makeGuild({ allowlist: [id(13)] });
  const unprotected = makeRole(id(7000 + guildCounter), { name: 'free' });
  guild.roles.cache.set(unprotected.id, unprotected);
  assert.throws(
    () => protectedRoles.addBlacklistEntry(guild, people.target, unprotected, people.owner),
    (error) => error.message === 'Protect that role first with /protect @role',
  );
  const added = protectedRoles.addBlacklistEntry(guild, people.target, role, people.owner);
  assert.equal(added.added, true);
  assert.equal(database.isRoleBlacklisted(guild.id, people.target.id, role.id), true);
  const removed = protectedRoles.removeBlacklistEntry(guild, people.target, role, people.owner);
  assert.equal(removed.removed, true);
  assert.equal(database.isRoleBlacklisted(guild.id, people.target.id, role.id), false);

  for (let i = 0; i < 25; i += 1) {
    database.addRoleBlacklist(guild.id, id(8000 + i), role.id, people.owner.id);
  }
  const page1 = blacklistCmd.blacklistListPayload(client, guild, people.wl.id, 1);
  assert.equal(page1.pages, 3);
  assert.equal(page1.total, 25);
  assert.ok(JSON.stringify(page1.embeds).includes('Blacklist (1/3)'));
  const buttons = page1.components[0].toJSON().components;
  assert.deepEqual(buttons.map((b) => b.label), ['Prev', 'Next']);
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].custom_id, `blacklist:${guild.id}:${people.wl.id}:2`);

  const press = (member) => ({
    guild, guildId: guild.id, member, user: member.user,
    customId: `blacklist:${guild.id}:${people.wl.id}:2`,
    updates: [],
    async update(payload) { this.updates.push(payload); },
  });
  // Non-invoker press: silent authorization failure.
  await assert.rejects(() => blacklistCmd.handleBlacklistComponent(press(people.owner), client),
    (error) => isSilentIgnore(error));
  // Invoker press works and shows page 2.
  const ok = press(people.wl);
  await blacklistCmd.handleBlacklistComponent(ok, client);
  assert.equal(ok.updates.length, 1);
  assert.ok(JSON.stringify(ok.updates[0].embeds).includes('Blacklist (2/3)'));
  // Gate re-checked: invoker removed from allowlist -> silent.
  database.upsertGuardConfig(guild.id, { allowlist: [] });
  await assert.rejects(() => blacklistCmd.handleBlacklistComponent(press(people.wl), client),
    (error) => isSilentIgnore(error));
});

// --- Silent ignore --------------------------------------------------------

function fakeInteraction(guild, member, extra = {}) {
  return {
    guild, guildId: guild.id, member, user: member.user,
    deferred: false, replied: false,
    replies: [], defers: 0, deletes: 0,
    async reply(payload) { this.replies.push(payload); this.replied = true; },
    async deferReply() { this.defers += 1; this.deferred = true; },
    async deleteReply() { this.deletes += 1; },
    async editReply(payload) { this.replies.push(payload); },
    ...extra,
  };
}

test('silent ignore: slash unauthorized defers+deletes, functional error still replies', async () => {
  const { guild, role, people } = makeGuild();
  const interaction = fakeInteraction(guild, people.stranger, {
    commandName: 'protect',
    options: { getRole: () => role },
  });
  const error = await protectCmd.execute(interaction, client).catch((e) => e);
  assert.ok(isSilentIgnore(error));
  await acknowledgeError(interaction, client, error, { action: 'protect' });
  assert.equal(interaction.defers, 1);
  assert.equal(interaction.deletes, 1);
  assert.equal(interaction.replies.length, 0);

  // Already-deferred unauthorized (FG create-for-other shape): delete only.
  const deferred = fakeInteraction(guild, people.stranger, { commandName: 'fg' });
  deferred.deferred = true;
  await acknowledgeError(deferred, client, new AuthorizationError('nope'), { action: 'fg' });
  assert.equal(deferred.defers, 0);
  assert.equal(deferred.deletes, 1);
  assert.equal(deferred.replies.length, 0);

  // Functional error (whitelisted, Administrator role): replies.
  const { guild: guild2, people: people2 } = makeGuild({ allowlist: [id(13)] });
  const adminRole = makeRole(id(6100 + guildCounter), { name: 'admin', admin: true });
  guild2.roles.cache.set(adminRole.id, adminRole);
  const functional = fakeInteraction(guild2, people2.wl, {
    commandName: 'protect',
    options: { getRole: () => adminRole },
  });
  const functionalError = await protectCmd.execute(functional, client).catch((e) => e);
  assert.ok(functionalError instanceof BotError);
  assert.equal(isSilentIgnore(functionalError), false);
  await acknowledgeError(functional, client, functionalError, { action: 'protect' });
  assert.equal(functional.replies.length, 1);
  assert.equal(functional.deletes, 0);
});

function fakeMessage(guild, member, content) {
  const message = {
    guild, guildId: guild.id, member, author: member.user, content,
    deleted: false, sent: [],
    channel: {
      async send(payload) {
        const sent = {
          payload, deleted: false,
          async delete() { sent.deleted = true; return sent; },
        };
        message.sent.push(sent);
        return sent;
      },
    },
    async delete() { message.deleted = true; return message; },
  };
  return message;
}

test('silent ignore + hygiene: prefix admin, unknown ,protect untouched, functional replies', async () => {
  const { guild, role, people } = makeGuild({ allowlist: [id(13)] });
  // Unauthorized ,guard: no reply, command message deleted.
  const unauth = fakeMessage(guild, people.stranger, `,guard <@&${role.id}>`);
  await prefix.handlePrefixMessage(unauth, client);
  assert.equal(unauth.sent.length, 0);
  assert.equal(unauth.deleted, true);
  // Unknown ,protect belongs to Greed: silent and NOT deleted.
  const greed = fakeMessage(guild, people.wl, `,protect <@&${role.id}>`);
  assert.equal(await prefix.handlePrefixMessage(greed, client), false);
  assert.equal(greed.sent.length, 0);
  assert.equal(greed.deleted, false);
  // Functional error for whitelisted member still replies.
  const functional = fakeMessage(guild, people.wl, ',guard');
  await prefix.handlePrefixMessage(functional, client);
  assert.equal(functional.sent.length, 1);
  assert.equal(functional.deleted, true);
  // Whitelisted ,guard toggles and replies.
  const ok = fakeMessage(guild, people.wl, `,guard <@&${role.id}>`);
  await prefix.handlePrefixMessage(ok, client);
  assert.equal(ok.sent.length, 1);
  assert.equal(database.isProtectedRole(guild.id, role.id), false);
  // ,blacklist prefix add/list for whitelisted member.
  protectedRoles.toggleProtectedRole(guild, role, people.owner);
  const addMsg = fakeMessage(guild, people.wl,
    `,blacklist add <@${people.target.id}> <@&${role.id}>`);
  await prefix.handlePrefixMessage(addMsg, client);
  assert.equal(database.isRoleBlacklisted(guild.id, people.target.id, role.id), true);
  const listMsg = fakeMessage(guild, people.wl, ',blacklist list');
  await prefix.handlePrefixMessage(listMsg, client);
  assert.equal(listMsg.sent.length, 1);

  assert.equal(prefix.PREFIX_ERROR_DELETE_MS, 10_000);
  assert.equal(prefix.PREFIX_REPLY_DELETE_MS, 90_000);
  const disposable = { deleted: false, async delete() { disposable.deleted = true; } };
  prefix.schedulePrefixDelete(disposable, 5);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(disposable.deleted, true);
  assert.equal(prefix.parsePrefixCommand(',protect @role'), null);
  assert.equal(prefix.parsePrefixCommand(',guard @role').command, 'guard');
});

// --- Staff admins ---------------------------------------------------------

test('staff admin bypass both layers; Discord Administrator alone grants nothing', () => {
  const { guild, staffRole, people } = makeGuild();
  const staffCaps = computeCapabilities(guild, people.staff);
  assert.equal(staffCaps.staffAdmin, true);
  assert.equal(staffCaps.owner, true);
  assert.equal(staffCaps.whitelisted, true);
  assert.equal(canUseGate('botOwner', staffCaps), false, 'backup stays OWNER_ID-only');

  const discordAdmin = makeMember(id(21), { username: 'dadmin' });
  discordAdmin.permissions = { has: () => true };
  guild.members.cache.set(discordAdmin.id, discordAdmin);
  const adminCaps = computeCapabilities(guild, discordAdmin);
  assert.equal(adminCaps.owner, false);
  assert.equal(adminCaps.whitelisted, false);
  assert.equal(adminCaps.staffAdmin, false);

  const decision = (panic) => guardDecision({
    actorId: people.staff.id, botId: BOT, guildOwnerId: people.owner.id,
    configuredOwnerId: OWNER_ID, staffAdminRoles: [staffRole.id],
    actorRoleIds: [staffRole.id], panic,
  });
  assert.equal(decision(false), 'allow');
  assert.equal(decision(true), 'revert', 'panic suspends staff admins');
});

// --- Webhook logs -----------------------------------------------------------

test('webhook logs: creates "<bot> Logs", caches, falls back, recreates when deleted', async () => {
  const { guild } = makeGuild();
  const created = [];
  const channel = {
    id: id(9001),
    sent: [],
    async fetchWebhooks() { return new Map(); },
    async createWebhook({ name }) {
      const hook = {
        id: id(9100 + created.length), token: `token-${created.length}`, name,
        owner: { id: BOT }, sent: [],
        async send(payload) { hook.sent.push(payload); return payload; },
      };
      created.push(hook);
      return hook;
    },
    async send(payload) { channel.sent.push(payload); return payload; },
  };
  assert.equal(logs.logWebhookName(client, guild), 'rnk Logs');
  const delivered = await logs.sendLogMessage(client, guild, channel, { content: 'alert' });
  assert.equal(delivered, 'webhook');
  assert.equal(created.length, 1);
  assert.equal(created[0].name, 'rnk Logs');
  assert.equal(created[0].sent[0].username, 'rnk Logs');
  const cached = database.getLogWebhookCache(guild.id);
  assert.equal(cached.webhook_id, created[0].id);
  assert.equal(cached.webhook_token, 'token-0');
  // Token never appears in a config export.
  assert.ok(!JSON.stringify(backups.exportConfig(guild)).includes('token-0'));

  // Cached webhook deleted: send via stale token fails, recreate wins.
  const staleFactory = ({ id: hookId }) => ({
    async send() { throw new Error('Unknown Webhook'); },
    destroy() {},
    hookId,
  });
  const recreated = await logs.sendViaLogWebhook(
    client, guild, channel, { content: 'again' }, { webhookFactory: staleFactory });
  assert.equal(recreated, true);
  assert.equal(created.length, 2);
  assert.equal(database.getLogWebhookCache(guild.id).webhook_id, created[1].id);

  // No Manage Webhooks and no cache: normal bot message fallback.
  const { guild: guild2 } = makeGuild({ mePermissions: () => false });
  const channel2 = {
    id: id(9002), sent: [],
    async fetchWebhooks() { return new Map(); },
    async createWebhook() { throw new Error('Missing Permissions'); },
    async send(payload) { channel2.sent.push(payload); return payload; },
  };
  const fallback = await logs.sendLogMessage(client, guild2, channel2, { content: 'x' });
  assert.equal(fallback, 'channel');
  assert.equal(channel2.sent.length, 1);
});

// --- Shared audit reader ----------------------------------------------------

test('audit reader: lag retries, correct executor among many, stale not matched', async () => {
  const now = Date.now();
  const { guild, role, people } = makeGuild();
  const entry = makeEntry({
    executorId: people.stranger.id, targetId: people.target.id, roleId: role.id, time: now,
  });
  // Audit lag: empty, empty, then the entry appears (antinuke ladder).
  let calls = 0;
  guild.fetchAuditLogs = async () => {
    calls += 1;
    return { entries: calls < 3 ? new Map() : new Map([[entry.id, entry]]) };
  };
  const actor = await auditLog.resolveAuditActor(
    guild, [AuditLogEvent.MemberRoleUpdate], people.target.id,
    { eventTime: now, delays: [0, 1, 1], sleepFn: async () => {} },
  );
  assert.equal(actor, people.stranger.id);
  assert.equal(calls, 3);

  // Correct executor among multiple entries: exact added-set + closest.
  const otherRole = id(9200);
  const candidates = [
    makeEntry({ executorId: people.wl.id, targetId: people.target.id, roleId: role.id, added: [role.id, otherRole], time: now }),
    makeEntry({ executorId: people.stranger.id, targetId: people.target.id, roleId: role.id, time: now }),
    makeEntry({ executorId: people.owner.id, targetId: id(999), roleId: role.id, time: now }),
  ];
  const matched = auditLog.matchAuditEntry(
    candidates, [AuditLogEvent.MemberRoleUpdate], people.target.id, now, now + 60_000,
    { windowBeforeMs: 60_000, addedRoleIds: [role.id] },
  );
  assert.equal(matched.executorId, people.stranger.id);

  // Stale entry (2 minutes old) never matches the ±60s fuzzy window,
  // and an antinuke-window entry older than event-10s never matches.
  const stale = makeEntry({
    executorId: people.stranger.id, targetId: people.target.id, roleId: role.id,
    time: now - 120_000,
  });
  assert.equal(auditLog.matchAuditEntry(
    [stale], [AuditLogEvent.MemberRoleUpdate], people.target.id, now, now + 60_000,
    { windowBeforeMs: 60_000, addedRoleIds: [role.id] },
  ), null);
  assert.equal(auditLog.matchAuditEntry(
    [stale], [AuditLogEvent.MemberRoleUpdate], people.target.id, now, now,
  ), null);

  // Tied matches naming different executors are ambiguous: no guess.
  const tied = [
    makeEntry({ executorId: people.wl.id, targetId: people.target.id, roleId: role.id, time: now }),
    makeEntry({ executorId: people.stranger.id, targetId: people.target.id, roleId: role.id, time: now }),
  ];
  const detailed = auditLog.matchAuditEntryDetailed(
    tied, [AuditLogEvent.MemberRoleUpdate], people.target.id, now, now + 60_000,
    { windowBeforeMs: 60_000, addedRoleIds: [role.id] },
  );
  assert.equal(detailed.ambiguous, true);
  assert.equal(detailed.entry, null);

  // Unverifiable: locate finds nothing -> fail closed upstream.
  const { guild: guild2, role: role2, people: people2 } = makeGuild({ auditEntries: [] });
  const found = await auditLog.findAuditEntry(guild2, {
    actions: [AuditLogEvent.MemberRoleUpdate], targetId: people2.target.id,
    addedRoleIds: [role2.id], botId: BOT, sleepFn: async () => {},
  });
  assert.equal(found.entry, null);
});

test('audit reader: dedupe of same entry, 429 backoff, corroboration fallback', async () => {
  // Same entry processed twice: second is a no-op, offence counted once.
  const { guild, role, people } = makeGuild();
  const entry = makeEntry({ executorId: people.stranger.id, targetId: people.target.id, roleId: role.id });
  guild.fetchAuditLogs = async () => ({ entries: new Map([[entry.id, entry]]) });
  const first = await grant(guild, role, people, entry);
  assert.equal(first.offenceCount, 1);
  people.target.roles.cache.set(role.id, { id: role.id });
  const second = await grant(guild, role, people, entry);
  assert.equal(second.skipped, true);
  assert.equal(database.getGuardOffenceCount(guild.id, people.stranger.id), 1);
  assert.equal(auditLog.markAuditEntryHandled(entry.id), true);

  // 429: back off for retry-after (capped) and retry the read.
  const waits = [];
  let attempts = 0;
  const { guild: guild2, role: role2, people: people2 } = makeGuild();
  const entry2 = makeEntry({ executorId: people2.wl.id, targetId: people2.target.id, roleId: role2.id });
  guild2.fetchAuditLogs = async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error('rate limited');
      error.status = 429;
      error.retryAfter = 0.25;
      throw error;
    }
    return { entries: new Map([[entry2.id, entry2]]) };
  };
  const page = await auditLog.readAuditPage(guild2, {
    type: AuditLogEvent.MemberRoleUpdate,
    sleepFn: async (ms) => { waits.push(ms); },
  });
  assert.equal(page.fetchFailed, false);
  assert.equal(page.rateLimited, true);
  assert.deepEqual(waits, [250]);
  assert.equal(page.entries[0].executorId, people2.wl.id);
  assert.equal(page.entries[0].addedRoleIds[0], role2.id);

  // Corroboration: fetch failure falls back to the entry executor and
  // says so; missing entry re-reads once after 500ms.
  const { guild: guild3, role: role3, people: people3 } = makeGuild();
  const entry3 = makeEntry({ executorId: people3.stranger.id, targetId: people3.target.id, roleId: role3.id });
  guild3.fetchAuditLogs = async () => { throw new Error('Missing Permissions'); };
  const failed = await auditLog.verifyExecutor(guild3, entry3, {
    botId: BOT, sleepFn: async () => {},
  });
  assert.equal(failed.fetchFailed, true);
  assert.equal(failed.executorId, people3.stranger.id);

  const rereadWaits = [];
  let reads = 0;
  guild3.fetchAuditLogs = async () => {
    reads += 1;
    return { entries: reads < 2 ? new Map() : new Map([[entry3.id, entry3]]) };
  };
  const verified = await auditLog.verifyExecutor(guild3, entry3, {
    botId: BOT, sleepFn: async (ms) => { rereadWaits.push(ms); },
  });
  assert.equal(verified.executorId, people3.stranger.id);
  assert.deepEqual(rereadWaits, [500]);
});

// --- Help, backups, doctor, panel -------------------------------------------

test('help catalogue: Guard/Blacklist categories and gates', () => {
  const categories = Object.fromEntries(helpData.HELP_CATEGORIES.map((c) => [c.key, c]));
  assert.ok(categories.guard);
  assert.ok(categories.blacklist);
  const byKey = Object.fromEntries(
    helpData.HELP_CATEGORIES.flatMap((c) => c.entries.map((e) => [e.key, e])));
  assert.equal(byKey.protect.gate, 'whitelisted');
  assert.equal(byKey.protect.slash, '/protect @role');
  assert.equal(byKey.protect.prefix, ',guard @role');
  assert.equal(byKey['blacklist add'].gate, 'whitelisted');
  assert.equal(byKey['blacklist list'].prefix, ',blacklist list');
  assert.equal(byKey['guard status'].gate, 'whitelisted');
  assert.equal(byKey['guard setup'].gate, 'owner');
  assert.equal(byKey['guard whitelist add'].gate, 'owner');
});

test('backups: config export/import carries protected/blacklist/staff, never token/offences', () => {
  const { guild, role, staffRole, people } = makeGuild();
  database.addRoleBlacklist(guild.id, people.target.id, role.id, people.owner.id);
  database.recordGuardOffence(guild.id, people.stranger.id);
  database.setLogWebhookCache(guild.id, {
    channelId: id(9001), webhookId: id(9100), webhookToken: 'secret-token', name: 'rnk Logs',
  });
  const exported = backups.exportConfig(guild);
  assert.deepEqual(exported.guard.protectedRoles, [role.id]);
  assert.deepEqual(exported.guard.blacklist, [{ userId: people.target.id, roleId: role.id }]);
  assert.ok(exported.settings.guard.staffAdminRoles.includes(staffRole.id));
  const json = JSON.stringify(exported);
  assert.ok(!json.includes('secret-token'));
  assert.ok(!json.includes('offence'));

  const { guild: guild2, role: role2, staffRole: staffRole2 } = makeGuild();
  // Reuse the same role ids in the target guild, as a restore would.
  guild2.roles.cache.set(role.id, role);
  guild2.roles.cache.set(staffRole.id, staffRole);
  database.removeProtectedRole(guild2.id, role2.id);
  const lines = backups.applyImport(guild2, exported);
  assert.equal(database.isProtectedRole(guild2.id, role.id), true);
  assert.equal(database.isRoleBlacklisted(guild2.id, people.target.id, role.id), true);
  assert.ok(lines.some((line) => /protected/i.test(line)));
  void staffRole2;
});

test('doctor: protected roles + log webhook checks', () => {
  const checks = evaluateDoctorChecks({
    protectedRoles: {
      protectedCount: 2, blacklistCount: 1, staffAdminCount: 1,
      repeatOffenders: 0, warnings: [],
    },
    logWebhook: { channelId: id(9001), cached: true, canManage: true, name: 'rnk Logs' },
  });
  const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
  assert.equal(byName['Protected roles'].status, 'pass');
  assert.equal(byName['Log webhook'].status, 'pass');
  const failing = evaluateDoctorChecks({
    protectedRoles: {
      protectedCount: 1, blacklistCount: 0, staffAdminCount: 0,
      repeatOffenders: 1, warnings: ['Role @pic is at or above the bot.'],
    },
    logWebhook: { channelId: id(9001), cached: false, canManage: false, name: 'rnk Logs' },
  });
  const failByName = Object.fromEntries(failing.map((c) => [c.name, c]));
  assert.equal(failByName['Protected roles'].status, 'fail');
  assert.equal(failByName['Log webhook'].status, 'warn');
});

test('guard config panel stays within component/text limits with phase 12 rows', () => {
  const { guild, role, people } = makeGuild({ allowlist: [id(13)] });
  for (let i = 0; i < 12; i += 1) {
    database.addRoleBlacklist(guild.id, id(8200 + i), role.id, people.owner.id);
    database.recordGuardOffence(guild.id, id(8300 + i));
    database.recordGuardOffence(guild.id, id(8300 + i));
    database.recordGuardOffence(guild.id, id(8300 + i));
  }
  const view = configView('guard', null, guild, people.owner.id);
  let count = 0;
  let textChars = 0;
  const walk = (component) => {
    if (!component || typeof component !== 'object') return;
    count += 1;
    if (component.type === 10) textChars += String(component.content ?? '').length;
    for (const child of component.components ?? []) walk(child);
    if (component.accessory) walk(component.accessory);
  };
  for (const component of view.components) {
    walk(typeof component.toJSON === 'function' ? component.toJSON() : component);
  }
  assert.ok(count <= 40, `${count} components`);
  assert.ok(textChars <= 4000, `${textChars} text chars`);
  const text = JSON.stringify(view.components[0].toJSON());
  assert.ok(text.includes('Protected Roles'));
  assert.ok(text.includes('Staff Admin Roles'));
});
