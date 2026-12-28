import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase6-'));
process.env.DATA_DIR = dataDir;
const database = await import('../src/database.js');
const thanks = await import('../src/repThanks.js');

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

function setupGuild(G) {
  database.upsertTagConfig(G, {
    enabled: 1, log_channel_id: 'log-chan', announcement_channel_id: 'ann-chan',
    adoption_message: 'Tag line for {user.mention} wearing {tag} in {server}',
  });
  database.upsertRepConfig(G, {
    rep_role_enabled: 1, rep_role_id: 'rep-role',
    vanity_vc_enabled: 1, vanity_code: 'uhh', vanity_vc_role_id: 'vc-role',
    vanity_announcement_channel_id: 'vanity-chan',
    vanity_message: 'Vanity line for {user.mention} repping {server}',
  });
  return fakeGuild(G, {
    'ann-chan': { id: 'ann-chan' },
    'log-chan': { id: 'log-chan' },
    'vanity-chan': { id: 'vanity-chan' },
  });
}

test('tag-wearer and vanity embeds are distinct in identity, copy, and perks', () => {
  const guild = fakeGuild('g-distinct');
  const member = fakeMember();
  const tagEmbed = thanks.buildRepThanksEmbed(null, {
    guild, member, kind: 'adopted', tag: 'uhh', badge: 'Sword',
    perks: ['<@&rep-role> role', 'Your own FG role — `,fg create`'],
  }).toJSON();
  const vanityEmbed = thanks.buildRepThanksEmbed(null, {
    guild, member, kind: 'vanity', tag: 'uhh',
    perks: ['<@&vc-role> voice perms (mute/deafen)'],
  }).toJSON();

  assert.equal(tagEmbed.title, 'Thanks for repping the tag, pretz');
  assert.ok(tagEmbed.description.includes('is now wearing the **uhh** tag for **/uhh** (Sword badge)'));
  assert.ok(tagEmbed.description.includes('**Tag wearer perks**'));
  assert.ok(!tagEmbed.description.includes('voice perms'), 'no vanity perks merged in');

  assert.equal(vanityEmbed.title, 'Thanks for repping the vanity, pretz');
  assert.ok(vanityEmbed.description.includes('repping **/uhh** in their status'));
  assert.ok(vanityEmbed.description.includes('**Your perks**'));
  assert.ok(!vanityEmbed.description.includes('Tag wearer perks'));
  assert.notEqual(tagEmbed.title, vanityEmbed.title);
});

test('legacy flat settings are inherited by both kinds, then diverge independently', () => {
  const G = 'guild-thanks-legacy';
  database.setGuildSetting(G, 'repThanks', {
    enabled: false, dmEnabled: true, showPerks: false, cooldownHours: 6,
  });
  const legacy = { enabled: false, dmEnabled: true, showPerks: false, cooldownHours: 6 };
  assert.deepEqual(thanks.repThanksSettings(G, 'tag'), legacy);
  assert.deepEqual(thanks.repThanksSettings(G, 'vanity'), legacy);
  assert.deepEqual(thanks.repThanksSettings(G, 'adopted'), legacy);
  assert.deepEqual(thanks.repThanksSettings(G, 'milestone'), legacy);

  thanks.setRepThanksSettings(G, { enabled: true, cooldownHours: 1 }, 'tag');
  assert.equal(thanks.repThanksSettings(G, 'tag').enabled, true);
  assert.equal(thanks.repThanksSettings(G, 'tag').cooldownHours, 1);
  assert.deepEqual(thanks.repThanksSettings(G, 'vanity'), legacy,
    'vanity keeps inherited values when tag changes');
});

test('independent toggles, templates, cooldowns, routing; both fire together', async () => {
  const G = 'guild-thanks-both';
  const guild = setupGuild(G);
  const member = fakeMember('222222222222222222');
  const now = Date.now();

  // Qualifying for both at once: two separate embeds, own channels,
  // own templates, own perks.
  const tagOutcome = await thanks.sendRepThanks(null, guild, member, { kind: 'adopted', tag: 'uhh', now });
  const vanityOutcome = await thanks.sendRepThanks(null, guild, member, { kind: 'vanity', tag: 'uhh', now });
  assert.equal(tagOutcome.sent, true);
  assert.equal(vanityOutcome.sent, true);
  assert.equal(guild.sent.length, 2);
  assert.equal(guild.sent[0].channel.id, 'ann-chan', 'tag -> announcement channel');
  assert.equal(guild.sent[1].channel.id, 'vanity-chan', 'vanity -> its own channel');
  const tagEmbed = guild.sent[0].payload.embeds[0].toJSON();
  const vanityEmbed = guild.sent[1].payload.embeds[0].toJSON();
  assert.equal(tagEmbed.title, 'Thanks for repping the tag, pretz');
  assert.ok(tagEmbed.description.includes('Tag line for <@222222222222222222> wearing uhh in /uhh'));
  assert.ok(tagEmbed.description.includes('Tag wearer perks'));
  assert.ok(!tagEmbed.description.includes('voice perms'));
  assert.equal(vanityEmbed.title, 'Thanks for repping the vanity, pretz');
  assert.ok(vanityEmbed.description.includes('Vanity line for <@222222222222222222> repping /uhh'));
  assert.ok(vanityEmbed.description.includes('voice perms'));

  // Cooldowns are independent: expiring only the tag cooldown lets
  // tag re-fire while vanity stays suppressed.
  thanks.setRepThanksSettings(G, { cooldownHours: 0 }, 'tag');
  const tagAgain = await thanks.sendRepThanks(null, guild, member, { kind: 'adopted', tag: 'uhh', now: now + 1000 });
  const vanityAgain = await thanks.sendRepThanks(null, guild, member, { kind: 'vanity', tag: 'uhh', now: now + 1000 });
  assert.equal(tagAgain.sent, true);
  assert.equal(vanityAgain.suppressed, true);
  assert.equal(vanityAgain.reason, 'cooldown');

  // Toggles are independent: disabling tag leaves vanity working
  // (after its own cooldown is turned off).
  thanks.setRepThanksSettings(G, { enabled: false }, 'tag');
  thanks.setRepThanksSettings(G, { cooldownHours: 0 }, 'vanity');
  const tagOff = await thanks.sendRepThanks(null, guild, fakeMember('user-9'), { kind: 'adopted', now });
  const vanityOn = await thanks.sendRepThanks(null, guild, fakeMember('user-9'), { kind: 'vanity', now });
  assert.equal(tagOff.suppressed, true);
  assert.equal(tagOff.reason, 'disabled');
  assert.equal(vanityOn.sent, true);

  // DM + show-perks toggles are independent too.
  thanks.setRepThanksSettings(G, { enabled: true, dmEnabled: true, showPerks: false }, 'vanity');
  const dmMember = fakeMember('user-dm');
  const vanityDm = await thanks.sendRepThanks(null, guild, dmMember, { kind: 'vanity', now });
  assert.equal(vanityDm.dm, true);
  assert.ok(!dmMember.dms[0].embeds[0].toJSON().description.includes('Your perks'));
  assert.equal(thanks.repThanksSettings(G, 'tag').dmEnabled, false);
  assert.equal(thanks.repThanksSettings(G, 'tag').showPerks, true);
});

test('separate previews and config controls for tag and vanity', async () => {
  const G = 'guild-thanks-panels';
  const guild = setupGuild(G);
  guild.roles.cache = new Map();
  const member = fakeMember();

  const tagPreview = thanks.repThanksPreview(null, guild, member, 'adopted').toJSON();
  const vanityPreview = thanks.repThanksPreview(null, guild, member, 'vanity').toJSON();
  assert.equal(tagPreview.title, 'Thanks for repping the tag, pretz');
  assert.ok(tagPreview.description.includes('Tag line for'));
  assert.ok(tagPreview.description.includes('Tag wearer perks'));
  assert.equal(vanityPreview.title, 'Thanks for repping the vanity, pretz');
  assert.ok(vanityPreview.description.includes('Vanity line for'));
  assert.ok(vanityPreview.description.includes('voice perms'));

  const { configView } = await import('../src/commands/config.js');
  const tagPanel = JSON.stringify(configView('tag', null, guild, 'user-1').components[0].toJSON());
  for (const label of [
    'Tag Thank-You', 'Tag Thank-You Message', 'Tag Thank-You Cooldown: 24h',
    'Preview Tag Thank-You',
  ]) assert.ok(tagPanel.includes(label), `tag panel missing ${label}`);
  assert.ok(!tagPanel.includes('Vanity Thank-You'), 'vanity controls not on tag panel');

  const voicePanel = JSON.stringify(configView('voice', null, guild, 'user-1').components[0].toJSON());
  for (const label of [
    'Vanity Thank-You', 'Vanity Thank-You Message', 'Vanity Thank-You Cooldown: 24h',
    'Preview Vanity Thank-You',
  ]) assert.ok(voicePanel.includes(label), `voice panel missing ${label}`);
});
