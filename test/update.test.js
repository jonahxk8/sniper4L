import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-update-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const { parsePrefixCommand } = await import('../src/prefixCommands.js');
const { isEligibleState, shareDecision } = await import('../src/personalRoles.js');
const { nextIndex, sniffImageType, validateIconBytes, validateInterval } = await import('../src/iconCycler.js');
const { guardDecision } = await import('../src/vanityGuard.js');
const { ownsConfigPanel, parsePanelCustomId } = await import('../src/panel.js');
const { ensureRepRole } = await import('../src/repRewards.js');
const { CATEGORIES } = await import('../src/commands/config.js');

test('prefix parser handles ,fg commands and ignores others (no rr)', () => {
  assert.deepEqual(parsePrefixCommand(',fg rename Cool Role'),
    { command: 'fg', sub: 'rename', rest: 'Cool Role', args: ['Cool', 'Role'] });
  assert.equal(parsePrefixCommand(',fg').sub, null); // bare ,fg points at help
  assert.equal(parsePrefixCommand(',fg view').sub, 'view');
  assert.equal(parsePrefixCommand(',help fg create').topic, 'fg create');
  assert.equal(parsePrefixCommand(',main Cool Role').sub, 'main');
  assert.equal(parsePrefixCommand(',rr create'), null);
  assert.equal(parsePrefixCommand(',reprole share'), null);
  assert.equal(parsePrefixCommand(',ban @x'), null);
  assert.equal(parsePrefixCommand('fg share'), null);
  assert.equal(parsePrefixCommand(',fg color #FF66AA').rest, '#FF66AA');
});

test('personal role eligibility requires wearing the tag', () => {
  assert.equal(isEligibleState('wearing', null), true);
  assert.equal(isEligibleState('removed', 'wearing'), false);
  assert.equal(isEligibleState('other-guild', 'wearing'), false);
  assert.equal(isEligibleState('unknown', 'wearing'), true);
  assert.equal(isEligibleState('unknown', null), false);
});

test('share rules enforce owner, open state, grace, and max shares', () => {
  const base = {
    ownerId: '1', claimerId: '2', shareOpen: true, active: true,
    removeAfter: null, holderCount: 0, maxShares: 2, alreadyHolder: false,
  };
  assert.equal(shareDecision(base).ok, true);
  assert.equal(shareDecision({ ...base, claimerId: '1' }).ok, false);
  assert.equal(shareDecision({ ...base, shareOpen: false }).ok, false);
  assert.equal(shareDecision({ ...base, removeAfter: Date.now() + 1000 }).ok, false);
  assert.equal(shareDecision({ ...base, holderCount: 2 }).ok, false);
  assert.equal(shareDecision({ ...base, alreadyHolder: true }).ok, false);
});

test('icon interval minimum is 5 minutes and types are sniffed from bytes', () => {
  assert.throws(() => validateInterval(4), /at least 5/);
  assert.equal(validateInterval(5), 5);
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]);
  assert.equal(sniffImageType(gif).mime, 'image/gif');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  assert.equal(sniffImageType(png).ext, 'png');
  assert.throws(() => validateIconBytes(Buffer.from('not an image at all')), /PNG, JPG, GIF, or WebP/);
  assert.equal(nextIndex(-1, 3), 0);
  assert.equal(nextIndex(2, 3), 0);
  assert.equal(nextIndex(0, 0), -1);
  // DB layer also floors the interval
  assert.equal(database.upsertIconConfig('g-icon', { interval_minutes: 1 }).interval_minutes, 5);
});

test('guard decision: owner/allowlist/bot pass, others and unverified revert', () => {
  const base = { botId: 'bot', guildOwnerId: 'owner', configuredOwnerId: 'cfg', allowlist: ['ok'] };
  assert.equal(guardDecision({ ...base, actorId: 'bot' }), 'bot');
  assert.equal(guardDecision({ ...base, actorId: 'anyone', selfAction: true }), 'bot');
  assert.equal(guardDecision({ ...base, actorId: 'owner' }), 'allow');
  assert.equal(guardDecision({ ...base, actorId: 'cfg' }), 'allow');
  assert.equal(guardDecision({ ...base, actorId: 'ok' }), 'allow');
  assert.equal(guardDecision({ ...base, actorId: 'random-admin' }), 'revert');
  assert.equal(guardDecision({ ...base, actorId: null }), 'revert-unverified');
});

test('config panels are invoker-owned and cover every category', () => {
  assert.equal(ownsConfigPanel('cfg:g1:u1:tag:toggle-system', 'g1', 'u1'), true);
  assert.equal(ownsConfigPanel('cfg:g1:u1:tag:toggle-system', 'g1', 'u2'), false);
  assert.equal(ownsConfigPanel('cfg-modal:g1:u1:icon:interval', 'g1', 'u1'), true);
  assert.deepEqual(parsePanelCustomId('cfg:g1:u1:voice:setup', 'cfg'),
    { guildId: 'g1', userId: 'u1', category: 'voice', action: 'setup' });
  assert.deepEqual(CATEGORIES.map((c) => c.value), ['tag', 'rep', 'voice', 'guard', 'icon', 'jarvis', 'logs']);
});

test('personal role config and shares are isolated by guild', () => {
  database.upsertPersonalRoleConfig('g-a', { max_shares: 3 });
  assert.equal(database.getPersonalRoleConfig('g-a').max_shares, 3);
  database.upsertPersonalRole('g-a', 'u1', { name: 'Alpha', active: 1, share_open: 1 });
  database.addPersonalShare('g-a', 'u1', 'u2');
  assert.equal(database.listPersonalShares('g-a', 'u1').length, 1);
  assert.equal(database.listPersonalShares('g-b', 'u1').length, 0);
  database.removePersonalShare('g-a', 'u1', 'u2');
  assert.equal(database.listPersonalShares('g-a', 'u1').length, 0);
});

test('Top 10 VC and Vanity VC setup creates two separate roles', async () => {
  const created = [];
  let n = 0;
  const guild = {
    id: 'g-voice',
    members: { me: { permissions: { has: () => true }, roles: { highest: { position: 50 } } } },
    channels: { cache: new Map() },
    roles: {
      cache: new Map(),
      fetch: async () => null,
      create: async (options) => {
        n += 1;
        const role = { id: `role-${n}`, ...options };
        created.push(role);
        return role;
      },
    },
  };
  database.upsertRepConfig('g-voice', {});
  const vanity = await ensureRepRole(guild, 'vanity_vc', database.getRepConfig('g-voice'));
  const top10 = await ensureRepRole(guild, 'top10', database.getRepConfig('g-voice'));
  assert.notEqual(vanity.id, top10.id);
  assert.equal(vanity.name, 'Vanity VC');
  assert.equal(top10.name, 'Top 10 VC');
  const config = database.getRepConfig('g-voice');
  assert.equal(config.vanity_vc_role_id, vanity.id);
  assert.equal(config.top10_role_id, top10.id);
  // Distinct permission sets: Top 10 can connect/move, Vanity VC cannot.
  assert.ok(top10.permissions.length > vanity.permissions.length);
});

test.after(() => {
  database.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
