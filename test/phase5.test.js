import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase5-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const thanks = await import('../src/repThanks.js');
const streaks = await import('../src/streaks.js');

const DAY = 24 * 60 * 60 * 1000;

function fakeGuild(id, channels = {}) {
  const sent = [];
  const guild = {
    id, name: '/uhh',
    roles: { cache: new Map() },
    members: { cache: new Map() },
    channels: {
      cache: new Map(Object.entries(channels)),
      async fetch(channelId) { return channels[channelId] ?? null; },
    },
    sent,
  };
  for (const channel of Object.values(channels)) {
    channel.isTextBased = () => true;
    channel.send = async (payload) => { sent.push({ channel, payload }); return payload; };
  }
  return guild;
}

function fakeMember(id = 'user-1', displayName = 'pretz') {
  const dms = [];
  return {
    id, displayName, dms,
    user: {
      id, username: '1umk', bot: false,
      async send(payload) { dms.push(payload); return payload; },
    },
  };
}

test('perks are computed live per tier and config, never hardcoded', () => {
  const bronze = streaks.tierForDays(0);
  const gold = streaks.tierForDays(30);
  const base = {
    tagConfig: { reward_role_id: null },
    repConfig: { rep_role_enabled: 1, rep_role_id: 'rep-role', rep_role_name: 'Rep' },
    personalConfig: { enabled: 1, allow_hoist: 1, allow_icon: 1, allow_mentionable: 0 },
    milestonesEnabled: true,
  };
  const bronzePerks = thanks.computeRepPerks({ ...base, tier: bronze, streak: 0 });
  assert.ok(bronzePerks.some((p) => p.includes('<@&rep-role>')));
  assert.ok(bronzePerks.some((p) => p.includes(',fg create')));
  assert.ok(bronzePerks.some((p) => p.includes('**3** members (Bronze tier)')));
  assert.ok(!bronzePerks.some((p) => p.includes('FG unlocks')), 'bronze has no unlocks');
  assert.ok(bronzePerks.some((p) => p.includes('Next milestone: **7d**')));
  assert.ok(bronzePerks.some((p) => p.includes('7 days to go')));

  const goldPerks = thanks.computeRepPerks({ ...base, tier: gold, streak: 30 });
  assert.ok(goldPerks.some((p) => p.includes('**25** members (Gold tier)')));
  assert.ok(goldPerks.some((p) => p.includes('FG unlocks: hoist · role icon')));
  assert.ok(!goldPerks.some((p) => p.includes('mentionable')), 'admin-disabled perk not promised');
  assert.ok(goldPerks.some((p) => p.includes('Next milestone: **90d**')));

  // Disabled features are never promised.
  const offPerks = thanks.computeRepPerks({
    tagConfig: {}, repConfig: { rep_role_enabled: 0 },
    personalConfig: { enabled: 0 }, tier: gold, streak: 95,
    milestonesEnabled: false,
  });
  assert.ok(!offPerks.some((p) => p.includes('Rep')));
  assert.ok(!offPerks.some((p) => p.includes(',fg create')));
  assert.ok(!offPerks.some((p) => p.includes('milestone')));

  const vanityPerks = thanks.computeRepPerks({
    kind: 'vanity',
    repConfig: { vanity_vc_enabled: 1, vanity_vc_role_id: 'vc-role', vanity_vc_role_name: 'Vanity VC' },
    personalConfig: { enabled: 1 },
  });
  assert.ok(vanityPerks.some((p) => p.includes('<@&vc-role>')));
  assert.ok(vanityPerks.some((p) => p.includes(',fg create')));
});

test('thank-you embed is minimal guard style with a tidy perks list', () => {
  const guild = fakeGuild('g-embed');
  const member = fakeMember();
  const embed = thanks.buildRepThanksEmbed(null, {
    guild, member, kind: 'adopted', tag: 'uhh', badge: 'Sword',
    perks: ['<@&rep-role> role', 'Your own FG role — `,fg create`'],
  });
  const data = embed.toJSON();
  assert.equal(data.title, 'Thanks for repping the tag, pretz');
  assert.equal(data.color, undefined);
  assert.equal(data.author, undefined);
  assert.equal(data.footer, undefined);
  assert.equal(data.timestamp, undefined);
  assert.ok(data.description.includes('**pretz** (@1umk) is now wearing the **uhh** tag for **/uhh** (Sword badge)'));
  assert.ok(data.description.includes('**Tag wearer perks**\n• <@&rep-role> role'));
  assert.ok(!data.description.includes('----'));

  const noPerks = thanks.buildRepThanksEmbed(null, {
    guild, member, kind: 'tier', perks: ['x'], showPerks: false,
    tier: { name: 'Gold' }, previousTier: 'Silver',
  }).toJSON();
  assert.equal(noPerks.title, 'Gold tier — thanks, pretz');
  assert.ok(!noPerks.description.includes('Your perks'));
});

test('custom adoption template placeholders are preserved', () => {
  const line = thanks.renderThanksTemplate(
    'Welcome {user.mention}, repping {tag} for {server} ({badge}) as {user.name}',
    { userMention: '<@42>', userName: 'pretz', tag: 'uhh', badge: 'Sword', server: '/uhh' },
  );
  assert.equal(line, 'Welcome <@42>, repping uhh for /uhh (Sword) as pretz');
});

test('announcement routing, DM toggle, and cooldown dedupe', async () => {
  const G = 'guild-thanks-route';
  database.upsertTagConfig(G, {
    enabled: 1, log_channel_id: 'log-chan', announcement_channel_id: 'ann-chan',
    adoption_message: 'Yo {user.mention}, {tag} looks good on you in {server}',
  });
  database.upsertRepConfig(G, { rep_role_enabled: 1, rep_role_id: 'rep-role' });
  const guild = fakeGuild(G, { 'ann-chan': { id: 'ann-chan' }, 'log-chan': { id: 'log-chan' } });
  const member = fakeMember('111111111111111111');
  const now = Date.now();

  // Defaults: announcements on, DM off, perks on, 24h cooldown.
  assert.deepEqual(thanks.repThanksSettings(G), {
    enabled: true, dmEnabled: false, showPerks: true, cooldownHours: 24,
  });

  const first = await thanks.sendRepThanks(null, guild, member, { kind: 'adopted', tag: 'uhh', now });
  assert.equal(first.sent, true);
  assert.equal(first.dm, false);
  assert.equal(guild.sent.length, 1);
  assert.equal(guild.sent[0].channel.id, 'ann-chan', 'announcement channel, not log channel');
  const embed = guild.sent[0].payload.embeds[0].toJSON();
  assert.ok(embed.description.includes('Yo <@111111111111111111>, uhh looks good on you in /uhh'));
  assert.ok(embed.description.includes('Tag wearer perks'));
  assert.equal(member.dms.length, 0);

  // Drop/re-adopt farming inside the cooldown: suppressed, no spam.
  const again = await thanks.sendRepThanks(null, guild, member, { kind: 'adopted', tag: 'uhh', now: now + 60_000 });
  assert.equal(again.suppressed, true);
  assert.equal(again.reason, 'cooldown');
  assert.equal(guild.sent.length, 1);

  // After the cooldown it thanks again; DM toggle adds the DM copy.
  thanks.setRepThanksSettings(G, { dmEnabled: true });
  const later = await thanks.sendRepThanks(null, guild, member, {
    kind: 'adopted', tag: 'uhh', now: now + 25 * 60 * 60 * 1000,
  });
  assert.equal(later.sent, true);
  assert.equal(later.dm, true);
  assert.equal(member.dms.length, 1);

  // Disabled announcements send nothing.
  thanks.setRepThanksSettings(G, { enabled: false });
  const off = await thanks.sendRepThanks(null, guild, fakeMember('user-2'), { kind: 'adopted', now });
  assert.equal(off.suppressed, true);
  assert.equal(off.reason, 'disabled');
});

test('vanity thank-you uses the same minimal embed and routing fallback', async () => {
  const G = 'guild-thanks-vanity';
  database.upsertTagConfig(G, { enabled: 1, log_channel_id: 'log-chan' });
  database.upsertRepConfig(G, {
    vanity_vc_enabled: 1, vanity_code: 'uhh', vanity_vc_role_id: 'vc-role',
    vanity_message: 'Thanks for repping {server}, {user.mention}!',
  });
  const guild = fakeGuild(G, { 'log-chan': { id: 'log-chan' } });
  const member = fakeMember();
  const outcome = await thanks.sendRepThanks(null, guild, member, { kind: 'vanity', tag: 'uhh' });
  assert.equal(outcome.sent, true, 'falls back to log channel when no announcement channel');
  const embed = guild.sent[0].payload.embeds[0].toJSON();
  assert.equal(embed.title, 'Thanks for repping the vanity, pretz');
  assert.ok(embed.description.includes('<@&vc-role>'));
  assert.equal(embed.color, undefined);
});

test('milestone sweep thanks once with new perks and baselines tier silently', async () => {
  const G = 'guild-thanks-sweep';
  database.upsertTagConfig(G, { enabled: 1, announcement_channel_id: 'ann-chan' });
  database.upsertRepConfig(G, { rep_role_enabled: 1, rep_role_id: 'rep-role' });
  const now = Date.now();
  const member = fakeMember('user-sweep', 'starna');
  member.roles = {
    cache: new Map(),
    async add(role) { member.roles.cache.set(role.id, role); },
    async remove(role) { member.roles.cache.delete(role.id ?? role); },
  };
  const guild = fakeGuild(G, { 'ann-chan': { id: 'ann-chan' } });
  guild.members.cache.set(member.id, member);
  guild.members.fetch = async () => member;
  guild.members.me = {
    permissions: { has: () => true },
    roles: { highest: { position: 50 } },
  };
  let seq = 0;
  guild.roles.fetch = async (id) => guild.roles.cache.get(id) ?? null;
  guild.roles.create = async (opts) => {
    seq += 1;
    const role = {
      id: `milestone-${seq}`, name: opts.name, position: 10, managed: false,
      async setPosition(pos) { this.position = pos; },
    };
    guild.roles.cache.set(role.id, role);
    return role;
  };
  database.upsertTagMember(G, member.id, {
    wearingState: 'wearing', wearingSince: now - 8 * DAY,
  });

  const result = await streaks.sweepMilestones(null, guild, { now });
  assert.equal(result.granted, 1, '7d milestone role granted');
  assert.equal(result.thanked, 1);
  assert.equal(guild.sent.length, 1);
  const embed = guild.sent[0].payload.embeds[0].toJSON();
  assert.equal(embed.title, '7 days wearing the tag — thanks, starna');
  assert.ok(embed.description.includes('Tag wearer perks'));
  assert.ok(embed.description.includes('Silver tier'), 'new tier perks listed');

  // Second sweep: no repeat milestone, no repeat thank-you.
  const again = await streaks.sweepMilestones(null, guild, { now: now + 60_000 });
  assert.equal(again.granted, 0);
  assert.equal(again.thanked, 0);
  assert.equal(guild.sent.length, 1);
});

test('config Tag panel shows thank-you toggles, cooldown, and preview', async () => {
  const G = 'guild-thanks-panel';
  database.upsertTagConfig(G, { log_channel_id: '111' });
  const guild = {
    id: G, name: '/uhh',
    roles: { cache: new Map() }, channels: { cache: new Map() },
    members: { cache: new Map() },
  };
  const { configView } = await import('../src/commands/config.js');
  const panel = JSON.stringify(configView('tag', null, guild, 'user-1').components[0].toJSON());
  for (const label of [
    'Tag Thank-You', 'Tag Thank-You DM', 'Tag Show Perks',
    'Tag Thank-You Cooldown: 24h', 'Preview Tag Thank-You',
  ]) assert.ok(panel.includes(label), `panel missing ${label}`);

  const preview = thanks.repThanksPreview(null, guild, fakeMember()).toJSON();
  assert.equal(preview.title, 'Thanks for repping the tag, pretz');
  assert.ok(preview.description.includes('Tag wearer perks'));
});
