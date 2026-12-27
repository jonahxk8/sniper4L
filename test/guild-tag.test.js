import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BADGE_NAMES,
  badgeName,
  buildAdoptionMessage,
  parseBadgeHash,
  primaryGuildState,
  readPrimaryGuild,
  renderTemplate,
  tagTransition,
} from '../src/guildTag.js';
import { normalizeHex, makeEmbed } from '../src/ui.js';
import { mapError, BotError } from '../src/errors.js';
import { ownsTagPanel } from '../src/panel.js';
import { ApiError, getRetryAfterMs, UserRest } from '../src/rest.js';
import { updateVanityOnce } from '../src/sniper.js';

test('badge table covers types 0 through 40 and unknowns degrade', () => {
  assert.equal(Object.keys(BADGE_NAMES).length, 41);
  for (let type = 0; type <= 40; type++) assert.equal(badgeName(type), BADGE_NAMES[type]);
  assert.equal(badgeName(41), 'Unknown badge (type 41)');
  assert.equal(badgeName(null), 'Unknown');
});

test('badge hash parsing is strict and opaque fallback is safe', () => {
  assert.deepEqual(parseBadgeHash('23_ff0000_5865f2'), {
    badgeType: 23,
    primary: '#FF0000',
    secondary: '#5865F2',
    opaque: '23_ff0000_5865f2',
  });
  assert.equal(parseBadgeHash('unexpected/hash').badgeType, null);
  assert.equal(parseBadgeHash('41_ffffff_000000').badgeType, null);
  assert.equal(parseBadgeHash(null).opaque, null);
});

test('hex colors are validated and normalized', () => {
  assert.equal(normalizeHex('#aa12fF'), '#AA12FF');
  assert.equal(normalizeHex('AA12FF'), null);
  assert.equal(normalizeHex('#123'), null);
});

test('primary guild state machine distinguishes unknown, removed, wearing and switch', () => {
  const guildId = '100';
  assert.equal(primaryGuildState(null, guildId), 'unknown');
  assert.equal(primaryGuildState({ state: 'present', identityGuildId: guildId, identityEnabled: true }, guildId), 'wearing');
  assert.equal(primaryGuildState({ state: 'present', identityGuildId: guildId, identityEnabled: false }, guildId), 'removed');
  assert.equal(primaryGuildState({ state: 'present', identityGuildId: '200', identityEnabled: true }, guildId), 'other-guild');
  assert.equal(primaryGuildState({ state: 'present', identityGuildId: guildId, identityEnabled: null }, guildId), 'unknown');
  assert.equal(readPrimaryGuild({}).state, 'missing');
});

test('adoption and drop transitions are confirmed only on boolean state changes', () => {
  assert.equal(tagTransition(undefined, 'wearing'), 'adopted');
  assert.equal(tagTransition('wearing', 'removed'), 'dropped');
  assert.equal(tagTransition('wearing', 'other-guild'), 'dropped');
  assert.equal(tagTransition('wearing', 'unknown'), 'unchanged');
  assert.equal(tagTransition('wearing', 'wearing'), 'unchanged');
});

test('adoption templates render placeholders and bad input safely', () => {
  const context = {
    user: { toString: () => '<@123456789012345678>' },
    userMention: '<@123456789012345678>',
    userName: 'Alice',
    tag: 'SPC',
    badge: 'Sword',
    server: 'Example',
  };
  assert.equal(
    renderTemplate('{user} / {user.mention} / {user.name} joined {server} with {tag} {badge}', context),
    '<@123456789012345678> / <@123456789012345678> / Alice joined Example with SPC Sword',
  );
  assert.equal(renderTemplate(null, context), '');
  assert.equal(renderTemplate('ok\nbad', context), 'ok bad');
  assert.equal(
    buildAdoptionMessage('thx for wearing {tag}, {user.mention}', context),
    'Thanks for repping Example! thx for wearing SPC, <@123456789012345678>',
  );
  assert.equal(
    buildAdoptionMessage('Thanks for repping {server}, {user.mention}!', context),
    'Thanks for repping Example, <@123456789012345678>!',
  );
});

test('error mapping covers known and unknown errors', () => {
  assert.equal(mapError({ code: 10062 })?.title, 'Interaction expired');
  assert.equal(mapError({ code: 40060 })?.title, 'Interaction already answered');
  assert.equal(mapError(new BotError('BAD_INPUT', 'Bad input'))?.title, 'Unable to complete');
  assert.equal(mapError(new Error('secret'))?.title, undefined);
});

test('tag panels enforce invoker ownership', () => {
  assert.equal(ownsTagPanel('tag:100:200:role', '100', '200'), true);
  assert.equal(ownsTagPanel('tag:100:300:role', '100', '200'), false);
  assert.equal(ownsTagPanel('other:100:200:role', '100', '200'), false);
});

test('embed construction stays within Discord field and description limits', () => {
  const fields = Array.from({ length: 30 }, (_, index) => ({
    name: `N${index}`.repeat(100),
    value: 'V'.repeat(2000),
  }));
  const embed = makeEmbed(null, {
    title: 'T'.repeat(300),
    description: 'D'.repeat(5000),
    fields,
  }).toJSON();
  assert.equal(embed.fields.length, 25);
  assert.ok(embed.title.length <= 256);
  assert.ok(embed.description.length <= 4096);
  assert.ok(embed.fields.every((field) => field.name.length <= 256 && field.value.length <= 1024));
});

test('tag member database tracks bot grant source', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-bot-'));
  process.env.DATA_DIR = dir;
  const database = await import('../src/database.js');
  database.upsertTagMember('100', '200', {
    identityGuildId: '100',
    tag: 'TAG',
    badgeHash: null,
    badgeType: null,
    primaryColor: null,
    secondaryColor: null,
    wearingState: 'wearing',
    wearingSince: 123,
    rewardGrantedByBot: true,
  });

  test('vanity REST honors retry delays and rejects mutations', async () => {
    const headers = new Headers({ 'retry-after': '0.5', 'x-ratelimit-reset-after': '0.75' });
    assert.equal(getRetryAfterMs(headers, { retry_after: 0.25 }), 750);
    assert.equal(getRetryAfterMs(new Headers({ 'retry-after': '0' }), {}), 0);

    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls > 1) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ retry_after: 0.01, global: true }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0.01' },
      });

      test('vanity changes use one official bot REST update', async () => {
        const calls = [];
        const client = {
          rest: {
            async patch(route, options) {
              calls.push({ route, options });
            },
          },
        };
        await updateVanityOnce(client, '123456789012345678', 'wild');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].route, '/guilds/123456789012345678/vanity-url');
        assert.deepEqual(calls[0].options.body, { code: 'wild' });
      });
    };
    try {
      const rest = new UserRest(() => 'test-token');
      assert.equal(typeof rest.setVanity, 'undefined');
      await rest.getInvite('sample');
      assert.equal(calls, 2);
      await assert.rejects(rest.request('PATCH', '/guilds/100/vanity-url', { body: { code: 'sample' } }), (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 405);
        return true;
      });
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  assert.equal(database.getTagMember('100', '200').reward_granted_by_bot, 1);
  database.upsertTagMember('100', '200', {
    wearingState: 'removed',
    wearingSince: null,
    rewardGrantedByBot: false,
  });
  assert.equal(database.getTagMember('100', '200').reward_granted_by_bot, 0);
  database.db.close();
  assert.ok(fs.statSync(path.join(dir, 'bot.sqlite')).size > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
