import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase4-'));
process.env.DATA_DIR = dataDir;
process.env.OWNER_ID = 'bot-owner';
const database = await import('../src/database.js');
const capsModule = await import('../src/capabilities.js');
const helpData = await import('../src/helpData.js');
const { deriveCaps, computeCapabilities, canUseGate } = capsModule;
const { HELP_CATEGORIES, resolveHelpTopic, resolveHelpTarget, visibleEntries } = helpData;

const G = 'guild-phase4';

function fakeMember(id, { roles = [], admin = false } = {}) {
  const cache = new Map(roles.map((roleId) => [roleId, { id: roleId }]));
  return {
    id,
    displayName: id,
    user: { id, username: id, bot: false },
    // Discord Administrator / Manage Server: must grant nothing.
    permissions: { has: () => admin },
    roles: { cache, highest: { position: 50 } },
  };
}

function fakeGuild(id = G, members = []) {
  const cache = new Map(members.map((member) => [member.id, member]));
  return {
    id, name: '/uhh', ownerId: 'server-owner',
    members: {
      cache,
      me: { id: 'bot-1', permissions: { has: () => true }, roles: { highest: { position: 90 } } },
      async fetch(userId) { return cache.get(userId) ?? null; },
    },
    roles: { cache: new Map() },
    channels: { cache: new Map() },
  };
}

function visibleKeys(caps, mode = 'slash') {
  return HELP_CATEGORIES.flatMap((category) =>
    visibleEntries(category, caps, mode).map((entry) => entry.key));
}

const PERSONAS = {
  plain: deriveCaps({}),
  discordAdmin: deriveCaps({}), // caps identical: Discord perms never feed in
  tagWearer: deriveCaps({ tagWearer: true }),
  vcEarner: deriveCaps({ vcPerm: true }),
  fgOwner: deriveCaps({ fgOwner: true, tagWearer: true }),
  sharedHolder: deriveCaps({ sharedHolder: true, tagWearer: true }),
  authed: deriveCaps({ authed: true, tagWearer: true }),
  whitelisted: deriveCaps({ allowlisted: true }),
  trustedRole: deriveCaps({ trustedRole: true }),
  staffAdmin: deriveCaps({ staffAdmin: true }),
  serverOwner: deriveCaps({ serverOwner: true }),
  botOwner: deriveCaps({ botOwner: true }),
};

test('permission matrix: gates per persona', () => {
  const matrix = {
    // gate: [plain, tagWearer, fgOwner, holder, authed, whitelisted, staffAdmin, serverOwner, botOwner]
    everyone: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    whitelisted: [0, 0, 0, 0, 0, 1, 1, 1, 1],
    owner: [0, 0, 0, 0, 0, 0, 1, 1, 1],
    staffAdmin: [0, 0, 0, 0, 0, 0, 1, 0, 0],
    botOwner: [0, 0, 0, 0, 0, 0, 0, 0, 1],
    fgOwner: [0, 0, 1, 0, 0, 0, 0, 0, 0],
    sharedHolder: [0, 0, 0, 1, 0, 0, 0, 0, 0],
    holdsFg: [0, 0, 1, 1, 0, 0, 0, 0, 0],
    canShare: [0, 0, 1, 0, 1, 0, 0, 0, 0],
    canAuth: [0, 0, 1, 0, 0, 0, 0, 0, 0],
    createFg: [0, 1, 0, 1, 1, 1, 1, 1, 1],
  };
  const order = ['plain', 'tagWearer', 'fgOwner', 'sharedHolder', 'authed',
    'whitelisted', 'staffAdmin', 'serverOwner', 'botOwner'];
  for (const [gate, expected] of Object.entries(matrix)) {
    order.forEach((persona, i) => {
      assert.equal(canUseGate(gate, PERSONAS[persona]), Boolean(expected[i]),
        `${persona} / ${gate}`);
    });
  }
  assert.equal(PERSONAS.trustedRole.whitelisted, true);
  assert.equal(PERSONAS.vcEarner.canCreateFg, true);
});

test('computeCapabilities: whitelist sources, Discord admin grants nothing', () => {
  const guild = fakeGuild('guild-caps');
  database.upsertGuardConfig(guild.id, { allowlist: ['wl-user'] });
  database.setGuildSetting(guild.id, 'guard', { trustedRoles: ['trusted-role'], staffAdminRoles: ['staff-role'] });

  const plain = computeCapabilities(guild, fakeMember('plain-1'));
  const admin = computeCapabilities(guild, fakeMember('admin-1', { admin: true }));
  assert.deepEqual(admin, plain);
  assert.equal(plain.whitelisted, false);

  assert.equal(computeCapabilities(guild, fakeMember('wl-user')).whitelisted, true);
  assert.equal(computeCapabilities(guild,
    fakeMember('role-user', { roles: ['trusted-role'] })).whitelisted, true);
  assert.equal(computeCapabilities(guild, fakeMember('server-owner')).owner, true);
  // Staff admin role: full bot admin like owner, but backup stays
  // OWNER_ID-only and Discord Administrator still grants nothing.
  const staff = computeCapabilities(guild, fakeMember('staff-1', { roles: ['staff-role'] }));
  assert.equal(staff.staffAdmin, true);
  assert.equal(staff.owner, true);
  assert.equal(staff.whitelisted, true);
  assert.equal(staff.botOwner, false);
  assert.equal(canUseGate('botOwner', staff), false);
  const botOwner = computeCapabilities(guild, fakeMember('bot-owner'));
  assert.equal(botOwner.botOwner, true);
  assert.equal(botOwner.whitelisted, true);

  // FG state from the database.
  database.upsertPersonalRole(guild.id, 'fg-owner', { role_id: 'role-fg', active: 1 });
  database.addPersonalShare(guild.id, 'fg-owner', 'holder-1');
  database.addPersonalAuth(guild.id, 'fg-owner', 'authed-1');
  assert.equal(computeCapabilities(guild, fakeMember('fg-owner')).fgOwner, true);
  assert.equal(computeCapabilities(guild, fakeMember('holder-1')).sharedHolder, true);
  assert.equal(computeCapabilities(guild, fakeMember('authed-1')).authed, true);

  // Eligibility: stored tag wearing, and earned (bot-granted) VC perm.
  database.upsertTagMember(guild.id, 'tag-1', { wearingState: 'wearing' });
  assert.equal(computeCapabilities(guild, fakeMember('tag-1')).tagWearer, true);
  database.setRepRoleGrant(guild.id, 'vc-1', 'top10',
    { roleId: 'role-vc', grantedByBot: true });
  const vcMember = fakeMember('vc-1', { roles: ['role-vc'] });
  assert.equal(computeCapabilities(guild, vcMember).vcPerm, true);
  database.setRepRoleGrant(guild.id, 'vc-2', 'top10',
    { roleId: 'role-vc', grantedByBot: false });
  assert.equal(computeCapabilities(guild,
    fakeMember('vc-2', { roles: ['role-vc'] })).vcPerm, false);
});

test('help visibility per persona', () => {
  const plain = visibleKeys(PERSONAS.plain);
  assert.deepEqual(plain.sort(), [
    'fg me', 'fg top', 'fg view', 'help', 'tag leaderboard', 'tag status',
    'jarvis ask', 'jarvis todo', 'jarvis remind', 'jarvis persona', 'jarvis help',
  ].sort());

  const tag = visibleKeys(PERSONAS.tagWearer);
  assert.ok(tag.includes('fg create'));
  assert.ok(!tag.includes('fg color'));
  assert.ok(!tag.includes('config'));

  const owner = visibleKeys(PERSONAS.fgOwner);
  for (const key of ['fg color', 'fg rename', 'fg icon', 'fg remove', 'fg share',
    'fg members', 'fg kick', 'fg auth add', 'fg auth list', 'fg main']) {
    assert.ok(owner.includes(key), key);
  }
  assert.ok(!owner.includes('fg drop'));
  assert.ok(!owner.includes('fg create'));
  assert.ok(!owner.includes('fg list'));

  const holder = visibleKeys(PERSONAS.sharedHolder);
  for (const key of ['fg drop', 'fg main', 'fg top', 'fg me', 'fg view']) {
    assert.ok(holder.includes(key), key);
  }
  assert.ok(!holder.includes('fg share'));
  assert.ok(!holder.includes('fg members'));

  const authed = visibleKeys(PERSONAS.authed);
  for (const key of ['fg share', 'fg members', 'fg kick', 'fg auth list']) {
    assert.ok(authed.includes(key), key);
  }
  assert.ok(!authed.includes('fg auth add'));
  assert.ok(!authed.includes('fg drop'));

  const whitelisted = visibleKeys(PERSONAS.whitelisted);
  for (const key of ['config', 'setup', 'doctor', 'logs view', 'guard status',
    'protect', 'blacklist add', 'blacklist remove', 'blacklist list',
    'tag config', 'rep setup', 'icon add', 'fg list', 'fg base', 'fg create']) {
    assert.ok(whitelisted.includes(key), key);
  }
  for (const key of ['guard setup', 'guard whitelist add', 'guard panic',
    'backup create', 'fg color']) {
    assert.ok(!whitelisted.includes(key), key);
  }

  const serverOwner = visibleKeys(PERSONAS.serverOwner);
  assert.ok(serverOwner.includes('guard setup'));
  assert.ok(serverOwner.includes('guard whitelist add'));
  assert.ok(!serverOwner.includes('backup create'));

  const staffAdmin = visibleKeys(PERSONAS.staffAdmin);
  assert.ok(staffAdmin.includes('guard setup'));
  assert.ok(staffAdmin.includes('guard whitelist add'));
  assert.ok(staffAdmin.includes('protect'));
  assert.ok(!staffAdmin.includes('backup create'));

  const botOwner = visibleKeys(PERSONAS.botOwner);
  assert.ok(botOwner.includes('backup create'));
  assert.ok(botOwner.includes('guard setup'));
});

test('main page: categories, counts, no-FG note; category pagination', () => {
  const main = resolveHelpTopic(null, PERSONAS.plain, 'slash').page;
  assert.equal(main.title, 'Help');
  assert.deepEqual(main.fields.map((f) => f.name), ['FG', 'Tag', 'Jarvis']);
  assert.ok(main.fields[0].value.includes("You don't have an FG role yet"));
  assert.ok(main.fields[0].value.includes('wear the server tag'.toLowerCase())
    || main.fields[0].value.includes('Wear the server tag'));
  assert.ok(main.fields[0].value.includes('3 commands'));
  assert.ok(main.fields[1].value.includes('2 commands'));
  assert.ok(main.fields[2].value.includes('5 commands'));
  assert.deepEqual(main.buttons.map((b) => b.label), ['FG', 'Tag', 'Jarvis']);

  const fgPage = resolveHelpTopic('fg', PERSONAS.plain, 'slash').page;
  assert.equal(fgPage.title, 'Help - FG');
  assert.ok(fgPage.description.includes("You don't have an FG role yet"));
  assert.equal(fgPage.fields.length, 3);
  assert.deepEqual(fgPage.buttons.map((b) => b.label), ['Back']);

  // Fully privileged FG list paginates 7 per page, Help - FG (1/N).
  const full = deriveCaps({ botOwner: true, fgOwner: true, tagWearer: true });
  const page1 = resolveHelpTopic('fg', full, 'slash').page;
  assert.match(page1.title, /^Help - FG \(1\/\d+\)$/);
  assert.equal(page1.fields.length, 7);
  assert.deepEqual(page1.buttons.map((b) => b.label), ['Next', 'Back']);
  const page2 = resolveHelpTarget('category:fg:2', full, 'slash').page;
  assert.deepEqual(page2.buttons.map((b) => b.label), ['Prev', 'Next', 'Back']);
  for (const button of [...page1.buttons, ...page2.buttons]) {
    assert.ok(!/[←→⬅➡]/.test(button.label));
  }
});

test('single command page and topic forms', () => {
  const page = resolveHelpTopic('fg create', PERSONAS.tagWearer, 'slash').page;
  assert.equal(page.title, 'fg create');
  assert.deepEqual(page.fields.map((f) => f.name), ['Syntax', 'What it does', 'Example']);
  assert.ok(page.fields[0].value.includes('/fg create'));
  assert.deepEqual(page.buttons.map((b) => b.label), ['Back']);

  assert.equal(resolveHelpTopic('guard whitelist add', PERSONAS.serverOwner).page.title,
    'guard whitelist add');
  assert.equal(resolveHelpTopic('admin config', PERSONAS.whitelisted).page.title, 'config');
  assert.equal(resolveHelpTopic('voice', PERSONAS.whitelisted).page.title, 'Help - Voice');
  assert.equal(resolveHelpTopic('rep', PERSONAS.whitelisted).page.title, 'Help - Voice');
  // Bare group points at the category page, no usage wall.
  assert.equal(resolveHelpTopic('fg auth', PERSONAS.fgOwner).page.kind, 'category');
});

test("can't-use and unknown leak no syntax", () => {
  for (const topic of ['guard setup', 'config', 'backup create', 'fg list',
    'nonsense command', 'guard whitelist add']) {
    const result = resolveHelpTopic(topic, PERSONAS.plain, 'slash');
    assert.equal(result.kind, 'error', topic);
    assert.equal(result.message, "You can't use that command.");
    assert.ok(!JSON.stringify(result).includes('/guard'));
    assert.ok(!JSON.stringify(result).includes('/config'));
  }
});

test('syntax-form isolation: slash help vs prefix help', () => {
  const whitelisted = PERSONAS.whitelisted;
  const slashPage = resolveHelpTopic('fg', whitelisted, 'slash').page;
  assert.ok(slashPage.fields.every((f) => f.name.startsWith('`/')));
  const prefixPage = resolveHelpTopic('fg', whitelisted, 'prefix').page;
  assert.ok(prefixPage.fields.every((f) => f.name.startsWith('`,') || f.name.startsWith('`,fg')));
  assert.ok(!JSON.stringify(prefixPage).includes('/fg'));

  // Slash-only commands are absent from prefix help; the Guard
  // category shows only ,guard (the /protect prefix form — Greed
  // owns ,protect) and Blacklist shows its ,blacklist forms.
  const prefixGuard = resolveHelpTopic('guard', whitelisted, 'prefix').page;
  assert.deepEqual(prefixGuard.fields.map((f) => f.name), ['`,guard @role`']);
  assert.ok(!JSON.stringify(prefixGuard).includes('/protect'));
  const prefixBlacklist = resolveHelpTopic('blacklist', whitelisted, 'prefix').page;
  assert.ok(prefixBlacklist.fields.every((f) => f.name.startsWith('`,blacklist')));
  assert.equal(resolveHelpTopic('fg board emotes', whitelisted, 'prefix').kind, 'error');
  assert.equal(resolveHelpTopic('fg repair', whitelisted, 'prefix').kind, 'error');
  const prefixMain = resolveHelpTopic(null, whitelisted, 'prefix').page;
  assert.deepEqual(prefixMain.fields.map((f) => f.name), ['FG', 'Guard', 'Blacklist', 'Jarvis', 'Roles']);
  const prefixCreate = resolveHelpTopic('fg create', PERSONAS.tagWearer, 'prefix').page;
  assert.ok(prefixCreate.fields[0].value.includes(',fg create'));
  assert.ok(!prefixCreate.fields[0].value.includes('/fg'));
});

test('catalogue covers every real command exactly once', () => {
  const keys = HELP_CATEGORIES.flatMap((c) => c.entries.map((entry) => entry.key));
  assert.equal(new Set(keys).size, keys.length);
  const expected = [
    'fg view', 'fg create', 'fg add', 'fg base', 'fg color', 'fg rename',
    'fg icon', 'fg hoist', 'fg mentionable', 'fg remove', 'fg drop',
    'fg members', 'fg list', 'fg cleanup', 'fg share', 'fg kick',
    'fg auth add', 'fg auth remove', 'fg auth list', 'fg top', 'fg me',
    'fg main', 'fg vc setup', 'fg vc rotate', 'fg vc off',
    'fg board setup', 'fg board off', 'fg board emotes', 'fg reset', 'fg repair',
    'tag config', 'tag status', 'tag leaderboard', 'tag sync',
    'rep setup', 'rep config', 'rep role rep', 'rep role vanity-vc',
    'rep role top10', 'rep status', 'rep refresh',
    'guard setup', 'guard disable', 'guard status', 'guard dry-run',
    'guard panic', 'guard panic-off', 'guard whitelist add',
    'guard whitelist remove', 'guard whitelist list', 'guard trusted add',
    'guard trusted remove', 'guard trusted list', 'protect',
    'blacklist add', 'blacklist remove', 'blacklist list',
    'icon add', 'icon list', 'icon remove', 'icon clear', 'icon interval',
    'icon start', 'icon stop', 'icon next', 'icon status',
    'config', 'setup', 'doctor', 'logs view',
    'backup create', 'backup list', 'backup restore', 'backup export',
    'backup import', 'help', 'roles deleted', 'roles restore',
    'jarvis ask', 'jarvis todo', 'jarvis remind', 'jarvis persona', 'jarvis help',
  ];
  assert.deepEqual([...keys].sort(), [...expected].sort());
  for (const category of HELP_CATEGORIES) {
    for (const entry of category.entries) {
      assert.ok(entry.slash.startsWith('/'), entry.key);
      assert.ok(entry.purpose.length > 3, entry.key);
      assert.ok(entry.example.startsWith('/'), entry.key);
      if (entry.prefix) {
        // Jarvis entries lead with the rnk wake word (no prefix);
        // everything else is a ,command.
        const wake = entry.key.startsWith('jarvis ');
        assert.ok(entry.prefix.startsWith(wake ? 'rnk ' : ','), entry.key);
        assert.ok(entry.examplePrefix.startsWith(wake ? 'rnk ' : ','), entry.key);
      }
    }
  }
});

function fakeInteraction(guild, member, extra = {}) {
  return {
    guild, guildId: guild.id, member,
    user: member.user,
    memberPermissions: { has: () => true }, // Discord admin: grants nothing
    replies: [], updates: [],
    async reply(payload) { this.replies.push(payload); },
    async update(payload) { this.updates.push(payload); },
    async deferReply() {},
    async editReply(payload) { this.replies.push(payload); },
    async fetchReply() { return null; },
    ...extra,
  };
}

test('execution gate rejects a non-whitelisted Discord admin', async () => {
  const guild = fakeGuild('guild-exec');
  const admin = fakeMember('discord-admin', { admin: true });
  const icon = await import('../src/commands/icon.js');
  const interaction = fakeInteraction(guild, admin, {
    options: { getSubcommand: () => 'status' },
  });
  await assert.rejects(() => icon.execute(interaction, null),
    /whitelisted member/);

  const config = await import('../src/commands/config.js');
  await assert.rejects(
    () => config.execute(fakeInteraction(guild, admin), null),
    /whitelisted member/);

  const doctor = await import('../src/commands/doctor.js');
  await assert.rejects(
    () => doctor.execute(fakeInteraction(guild, admin), null),
    /whitelisted member/);

  // Whitelisted member passes the icon gate.
  database.upsertGuardConfig(guild.id, { allowlist: ['wl-exec'] });
  const wlInteraction = fakeInteraction(guild, fakeMember('wl-exec'), {
    options: { getSubcommand: () => 'status' },
  });
  await icon.execute(wlInteraction, null);
  assert.equal(wlInteraction.replies.length, 1);
});

test('guard/backup stricter gates: owner and botOwner', async () => {
  const guild = fakeGuild('guild-guard-gate');
  database.upsertGuardConfig(guild.id, { allowlist: ['wl-guard'], enabled: true });
  const guard = await import('../src/commands/guard.js');
  const options = (group, sub) => ({
    getSubcommandGroup: () => group,
    getSubcommand: () => sub,
    getString: () => 'newperson',
  });
  // Whitelisted cannot manage the whitelist.
  await assert.rejects(() => guard.execute(fakeInteraction(guild,
    fakeMember('wl-guard'), { options: options('whitelist', 'add') }), null),
  /server owner, the configured bot owner, or a staff admin/);
  // Server owner can, by username (username recognition).
  const target = fakeMember('newperson');
  guild.members.cache.set(target.id, target);
  const ownerInteraction = fakeInteraction(guild, fakeMember('server-owner'),
    { options: options('whitelist', 'add') });
  await guard.execute(ownerInteraction, null);
  assert.ok(database.getGuardConfig(guild.id).allowlist.includes('newperson'));

  // Backup stays OWNER_ID-only: server owner and whitelisted are refused.
  const backup = await import('../src/commands/backup.js');
  const backupOptions = { getSubcommand: () => 'list' };
  await assert.rejects(() => backup.execute(fakeInteraction(guild,
    fakeMember('server-owner'), { options: backupOptions }), null),
  /configured bot owner/);
  const botOwnerInteraction = fakeInteraction(guild, fakeMember('bot-owner'),
    { options: backupOptions });
  await backup.execute(botOwnerInteraction, null);
  assert.equal(botOwnerInteraction.replies.length, 1);
});

test('help buttons re-check capability after whitelist removal', async () => {
  const guild = fakeGuild('guild-help-btn');
  database.upsertGuardConfig(guild.id, { allowlist: ['wl-btn'] });
  const { handleHelpComponent } = await import('../src/commands/help.js');
  const press = (member) => fakeInteraction(guild, member, {
    customId: `help:${guild.id}:${member.id}:slash:category:guard:1`,
  });

  const before = press(fakeMember('wl-btn'));
  await handleHelpComponent(before);
  assert.equal(before.updates.length, 1);
  assert.equal(before.updates[0].embeds[0].data.title, 'Help - Guard');
  // Colorless embed, plain buttons.
  assert.equal(before.updates[0].embeds[0].data.color, undefined);

  database.upsertGuardConfig(guild.id, { allowlist: [] });
  const after = press(fakeMember('wl-btn'));
  await handleHelpComponent(after);
  assert.equal(after.updates.length, 0);
  assert.equal(after.replies.length, 1);
  assert.ok(JSON.stringify(after.replies[0].embeds[0].data)
    .includes("You can't use that command."));

  // Someone else's menu.
  const stranger = fakeInteraction(guild, fakeMember('stranger'), {
    customId: `help:${guild.id}:wl-btn:slash:main`,
  });
  await handleHelpComponent(stranger);
  assert.equal(stranger.updates.length, 0);
  assert.ok(JSON.stringify(stranger.replies[0].embeds[0].data)
    .includes("isn't yours"));
});

test('bare ,fg and ,help point at help; ,help deletes the invoking message', async () => {
  const guild = fakeGuild('guild-prefix-help');
  const member = fakeMember('plain-prefix');
  guild.members.cache.set(member.id, member);
  const { handlePrefixMessage } = await import('../src/prefixCommands.js');
  const makeMessage = (content) => {
    const sent = [];
    return {
      guild, guildId: guild.id, member,
      author: member.user, content, deleted: false, sent,
      channel: {
        async send(payload) { sent.push(payload); return { ...payload }; },
      },
      async delete() { this.deleted = true; },
    };
  };

  const bare = makeMessage(',fg');
  await handlePrefixMessage(bare, null);
  assert.equal(bare.sent.length, 1);
  assert.equal(bare.sent[0].embeds[0].data.title, 'Help - FG');
  assert.ok(bare.sent[0].embeds[0].data.description
    .includes("You don't have an FG role yet"));

  const help = makeMessage(',help fg create');
  await handlePrefixMessage(help, null);
  assert.equal(help.deleted, true);
  assert.ok(JSON.stringify(help.sent[0].embeds[0].data)
    .includes("You can't use that command."));

  const bareGroup = makeMessage(',fg auth');
  await handlePrefixMessage(bareGroup, null);
  assert.equal(bareGroup.sent[0].embeds[0].data.title, 'Help - FG');
});
