import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Phase 10: Guard config panel threw "Something went wrong" in /uhh.
// Root cause: the panel was 42 components (Tag was 44) — Discord caps a
// message at 40 components total, counting every nested component, and
// rejects the whole update. Long allowlist/exemption name lists could
// also blow the 4000-char TextDisplay budget, and the exemptions panel
// reused one customId for four buttons. These tests render every panel
// with max-size data and validate against Discord's limits.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase10-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const { configView, CATEGORIES } = await import('../src/commands/config.js');
const { GUARD_SUBTOGGLES, setGuardSettings } = await import('../src/vanityGuard.js');
const { logsView } = await import('../src/commands/logs.js');
const { setupView, guardConfirmView, resultView } = await import('../src/commands/setup.js');
const { helpPayload } = await import('../src/commands/help.js');
const { HELP_CATEGORIES, resolveHelpTarget } = await import('../src/helpData.js');
const { deriveCaps } = await import('../src/capabilities.js');
const { logEvent } = await import('../src/logs.js');
const { acknowledgeError } = await import('../src/errors.js');

const GUILD_ID = '111111111111111111';
const USER_ID = '999999999999999999';
const members = new Map();
const roles = new Map();
const channels = new Map();
for (let i = 0; i < 60; i += 1) {
  const id = String(200000000000000000n + BigInt(i));
  members.set(id, {
    id,
    displayName: `VeryLongDisplayName${i}${'x'.repeat(24)}`,
    user: { id, username: `username${i}${'y'.repeat(24)}`, bot: i % 3 === 0 },
  });
}
for (let i = 0; i < 60; i += 1) {
  const id = String(300000000000000000n + BigInt(i));
  roles.set(id, { id });
  channels.set(id, { id });
}
const guild = {
  id: GUILD_ID,
  name: `Guild ${'z'.repeat(90)}`,
  roles: { cache: roles },
  channels: { cache: channels },
  members: { cache: members },
};

// Realistic worst case, like Jiah's server: guard on, dry-run on,
// populated allowlist/trusted/exemptions.
database.upsertGuardConfig(GUILD_ID, {
  enabled: true,
  allowlist: [...members.keys()],
  channel_snapshot: { channels: Array.from({ length: 80 }) },
  snapshot: { roles: Array.from({ length: 80 }) },
});
setGuardSettings(GUILD_ID, {
  dryRun: true,
  preset: 'strict',
  trustedBots: [...members.keys()].slice(0, 30),
  ignoredChannels: [...channels.keys()],
  ignoredCategories: [...channels.keys()].slice(0, 30),
  ignoredRoles: [...roles.keys()],
  trustedRoles: [...roles.keys()].slice(0, 30),
  staffAdminRoles: [...roles.keys()].slice(0, 25),
});
// Phase 12 rows at max size: protected roles, blacklist, offenders,
// hierarchy warnings (no members.me -> warnings render).
for (const roleId of [...roles.keys()].slice(0, 30)) {
  database.addProtectedRole(GUILD_ID, roleId, USER_ID);
}
for (const userId of [...members.keys()].slice(0, 30)) {
  database.addRoleBlacklist(GUILD_ID, userId, [...roles.keys()][0], USER_ID);
}
for (const userId of [...members.keys()].slice(0, 10)) {
  database.recordGuardOffence(GUILD_ID, userId);
  database.recordGuardOffence(GUILD_ID, userId);
  database.recordGuardOffence(GUILD_ID, userId);
}
for (let i = 0; i < 15; i += 1) {
  logEvent(null, guild, 'guard', {
    title: 'Guard action',
    summary: `Something happened ${i} ${'detail '.repeat(40)}`,
    dbOnly: true,
  });
}

// Independent validator for Discord's component limits.
function validatePayload(payload, label) {
  const json = (payload.components ?? []).map((c) =>
    (typeof c?.toJSON === 'function' ? c.toJSON() : c));
  let count = 0;
  let textChars = 0;
  const ids = [];
  const walk = (c) => {
    if (!c || typeof c !== 'object') return;
    count += 1;
    if (c.type === 10) textChars += String(c.content ?? '').length;
    if (c.custom_id) {
      ids.push(c.custom_id);
      assert.ok(c.custom_id.length <= 100, `${label}: customId too long: ${c.custom_id}`);
    }
    if (c.type === 2 && c.label) {
      assert.ok(c.label.length <= 80, `${label}: button label too long`);
    }
    if (c.placeholder) {
      assert.ok(c.placeholder.length <= 150, `${label}: placeholder too long`);
    }
    if (Array.isArray(c.options)) {
      assert.ok(c.options.length <= 25, `${label}: ${c.options.length} select options > 25`);
      assert.ok(c.options.length >= 1, `${label}: empty select`);
      for (const option of c.options) {
        assert.ok(option.label.length <= 100, `${label}: option label too long`);
        assert.ok(String(option.value).length <= 100, `${label}: option value too long`);
        if (option.description) {
          assert.ok(option.description.length <= 100, `${label}: option description too long`);
        }
      }
    }
    if (c.type === 1) {
      const buttons = (c.components ?? []).filter((x) => x.type === 2);
      const selects = (c.components ?? []).filter((x) => [3, 5, 6, 7, 8].includes(x.type));
      assert.ok(buttons.length <= 5, `${label}: action row with ${buttons.length} buttons`);
      assert.ok(selects.length <= 1, `${label}: action row with ${selects.length} selects`);
      assert.ok(!(buttons.length && selects.length), `${label}: row mixes buttons and select`);
    }
    for (const child of c.components ?? []) walk(child);
    if (c.accessory) walk(c.accessory);
  };
  for (const component of json) walk(component);
  assert.ok(count <= 40, `${label}: ${count} components > Discord limit 40`);
  assert.ok(textChars <= 4000, `${label}: ${textChars} text chars > Discord limit 4000`);
  assert.equal(new Set(ids).size, ids.length,
    `${label}: duplicate customIds: ${ids.filter((id, i) => ids.indexOf(id) !== i)}`);
  return { count, textChars };
}

test('guard panel renders under Discord limits with dry-run on + populated lists', () => {
  const view = configView('guard', null, guild, USER_ID);
  const { count, textChars } = validatePayload(view, 'config:guard');
  assert.ok(count <= 40 && textChars <= 4000);
  const text = JSON.stringify(view.components[0].toJSON());
  assert.ok(text.includes('Antinuke'));
  assert.ok(text.includes('Dry Run'));
  assert.ok(text.includes('Whitelist: 30 bots, 60 members'));
  assert.ok(text.includes('+52 more'), 'allowlist names truncated with +N more');
  assert.ok(text.includes('Protected Roles'), 'phase 12 protected row renders');
  assert.ok(text.includes('Staff Admin Roles'), 'phase 12 staff row renders');
  assert.ok(text.includes('Blacklist'), 'phase 12 blacklist row renders');
  assert.ok(text.includes('Repeat Offenders'), 'phase 12 offender row renders');
});

test('every config panel passes Discord limit validation at max size', () => {
  const categories = [
    'home', ...CATEGORIES.map((c) => c.value), 'guard-exempt',
    ...Object.keys(GUARD_SUBTOGGLES).map((mod) => `guard-${mod}`),
  ];
  for (const category of categories) {
    validatePayload(configView(category, null, guild, USER_ID), `config:${category}`);
  }
});

test('setup, logs, and help panels pass Discord limit validation', () => {
  const state = {
    userId: USER_ID,
    toggles: { tag: true, rep: true, voice: true, guard: true, icon: true },
    channelId: [...channels.keys()][0],
    announcementChannelId: [...channels.keys()][1],
    createChannel: false,
  };
  validatePayload(setupView(null, guild, state), 'setup');
  validatePayload(guardConfirmView(guild, state,
    Array.from({ length: 12 }, (_, i) => ({ label: `Step ${i}`, value: 'x'.repeat(120) }))),
  'setup:guard-confirm');
  validatePayload(resultView(guild, USER_ID,
    Array.from({ length: 60 }, (_, i) => ({
      label: `Step ${i} ${'l'.repeat(60)}`, value: 'done', subtext: 's'.repeat(200),
    }))), 'setup:result');
  validatePayload(logsView(null, guild, USER_ID, { category: 'all', page: 0 }), 'logs');

  // Help: every page for a full-access owner, both syntax modes.
  const caps = deriveCaps({
    serverOwner: true, fgOwner: true, sharedHolder: true, authed: true, tagWearer: true,
  });
  for (const mode of ['slash', 'prefix']) {
    const targets = ['main'];
    for (const category of HELP_CATEGORIES) {
      for (let page = 1; page <= 6; page += 1) targets.push(`category:${category.key}:${page}`);
      for (const entry of category.entries) targets.push(`command:${entry.key.replace(/ /g, '_')}`);
    }
    for (const target of targets) {
      const result = resolveHelpTarget(target, caps, mode);
      if (result.kind !== 'embed') continue;
      const payload = helpPayload(result.page, GUILD_ID, USER_ID, mode);
      validatePayload(payload, `help:${mode}:${target}`);
      const embed = payload.embeds[0].toJSON();
      assert.ok((embed.fields ?? []).length <= 25, `help ${target}: too many fields`);
      for (const field of embed.fields ?? []) {
        assert.ok(field.name.length <= 256, `help ${target}: field name too long`);
        assert.ok(field.value.length <= 1024, `help ${target}: field value too long`);
      }
    }
  }
});

test('panel errors log panel name, code, raw Discord errors, and stack', async () => {
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  let reply = null;
  try {
    const error = new Error('Invalid Form Body');
    error.code = 50035;
    error.status = 400;
    error.rawError = { errors: { components: { 0: { _errors: [{ code: 'BASE_TYPE_MAX_LENGTH' }] } } } };
    await acknowledgeError({
      guildId: GUILD_ID,
      guild: { id: GUILD_ID, name: '/uhh' },
      user: { id: USER_ID, username: 'pretz' },
      member: null,
      customId: `cfg:${GUILD_ID}:${USER_ID}:guard:category`,
      commandName: null,
      deferred: false,
      replied: false,
      reply: async (payload) => { reply = payload; },
    }, null, error, { action: `cfg:${GUILD_ID}:${USER_ID}:guard:category` });
  } finally {
    console.error = originalError;
  }
  const entry = logged.find(([tag]) => tag === '[error]');
  assert.ok(entry, 'error logged to console');
  assert.equal(entry[1].panel, 'config:guard');
  assert.equal(entry[1].code, 50035);
  assert.ok(entry[1].rawErrors.includes('BASE_TYPE_MAX_LENGTH'));
  assert.ok(entry[1].stack.includes('Invalid Form Body'));
  // User-facing message stays clean: error ID only, no internals.
  const embed = reply.embeds[0].toJSON();
  assert.equal(embed.title, 'Something went wrong');
  assert.ok(embed.description.includes('Quote error ID'));
  assert.ok(!embed.description.includes('BASE_TYPE'));
});
