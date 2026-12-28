import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Phase 13: JARVIS module — intent router, keyless API handlers with
// injected fetch, todo/reminders/persona in DB, config toggle, help,
// prefix + slash surfaces. No network: every fetch is a fake.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniper-phase13-'));
process.env.DATA_DIR = dataDir;
process.env.OWNER_ID = '100000000000000099';
const database = await import('../src/database.js');
const jarvis = await import('../src/jarvis.js');
const jarvisCmd = await import('../src/commands/jarvis.js');
const { configView, CATEGORIES, handleConfigComponent } =
  await import('../src/commands/config.js');
const { payloadComponentCount, payloadTextChars } =
  await import('../src/configStyle.js');
const prefix = await import('../src/prefixCommands.js');
const helpData = await import('../src/helpData.js');
const { deriveCaps } = await import('../src/capabilities.js');
const { LOG_CATEGORIES } = await import('../src/logs.js');

const id = (n) => String(100000000000000000n + BigInt(n));
let guildCounter = 0;
const freshGuild = () => {
  guildCounter += 1;
  return {
    id: id(5000 + guildCounter), name: '/uhh',
    ownerId: id(11),
    roles: { cache: new Map() },
    channels: { cache: new Map(), fetch: async () => null },
    members: { cache: new Map() },
  };
};
const ctxFor = (guild, userId, extra = {}) => ({
  guildId: guild.id, userId, channelId: id(7001), guild,
  client: null, rateLimit: false, ...extra,
});

// Fake fetch: routes = [[urlSubstring, status, body], ...]
function fakeFetch(routes, calls = []) {
  return async (url) => {
    calls.push(String(url));
    const route = routes.find(([needle]) => String(url).includes(needle));
    const [status, body] = route ? [route[1], route[2]] : [404, {}];
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
}

test('intent matrix routes every capability', () => {
  const cases = [
    ['help', 'help'], ['', 'help'], ['what can you do', 'help'],
    ['hello', 'greeting'], ['good morning', 'greeting'],
    ['switch to friday', 'persona'], ['be jarvis', 'persona'],
    ['what time is it', 'time'], ['what time is it in London', 'time'],
    ['time in Europe/Paris', 'time'], ['current time', 'time'],
    ['weather in Los Angeles', 'weather'], ["what's the weather in Tokyo", 'weather'],
    ['weather', 'weather'],
    ['who is Ada Lovelace', 'wikipedia'], ['wikipedia Alan Turing', 'wikipedia'],
    ['tell me about black holes', 'wikipedia'],
    ['define serendipity', 'define'], ['what does ephemeral mean', 'define'],
    ['how do you spell recieve', 'define'],
    ['news', 'news'], ['latest headlines', 'news'], ['news about space', 'news'],
    ['tell me a joke', 'joke'], ['joke', 'joke'],
    ['remember to buy milk', 'todo-add'], ['todo add call mom', 'todo-add'],
    ['add eggs to my todo list', 'todo-add'],
    ['todo list', 'todo-list'], ['my todos', 'todo-list'], ['todo list 2', 'todo-list'],
    ['todo done 3', 'todo-done'], ['mark todo 3 as done', 'todo-done'],
    ['todo remove 3', 'todo-remove'], ['todo clear', 'todo-clear'],
    ['todo clear all', 'todo-clear'],
    ['remind me in 10m to stretch', 'remind'],
    ['remind me to stretch in 2h', 'remind'],
    ['remind me tomorrow to call mom', 'remind'],
    ['my reminders', 'remind-list'], ['cancel reminder 2', 'remind-cancel'],
    ['youtube lofi beats', 'youtube'], ['search youtube for cats', 'youtube'],
    ['play lofi on youtube', 'youtube'],
    ['maps Eiffel Tower', 'maps'], ['directions to the airport', 'maps'],
    ['open example.com', 'open'], ['go to https://example.com/x', 'open'],
    ['search for discord bots', 'search'],
    ['jarvis, weather in LA', 'weather'], ['hey friday what time is it', 'time'],
    ['flibberty gibbet', 'unknown'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(jarvis.parseJarvisIntent(text).intent, expected, text);
  }
  assert.equal(jarvis.parseJarvisIntent('switch to friday').persona, 'friday');
  assert.equal(jarvis.parseJarvisIntent('todo list 2').page, 2);
  assert.equal(jarvis.parseJarvisIntent('todo clear').scope, 'done');
  assert.equal(jarvis.parseJarvisIntent('todo clear all').scope, 'all');
  const remind = jarvis.parseJarvisIntent('remind me in 10m to stretch');
  assert.equal(remind.durationMs, 600_000);
  assert.equal(remind.text, 'stretch');
  const remind2 = jarvis.parseJarvisIntent('remind me to stretch in 2h');
  assert.equal(remind2.durationMs, 7_200_000);
  assert.equal(remind2.text, 'stretch');
});

test('duration parsing accepts units and rejects junk', () => {
  assert.equal(jarvis.parseDurationMs('10m'), 600_000);
  assert.equal(jarvis.parseDurationMs('2h'), 7_200_000);
  assert.equal(jarvis.parseDurationMs('1d'), 86_400_000);
  assert.equal(jarvis.parseDurationMs('1h30m'), 5_400_000);
  assert.equal(jarvis.parseDurationMs('10 minutes'), 600_000);
  assert.equal(jarvis.parseDurationMs('in 5 min'), 300_000);
  assert.equal(jarvis.parseDurationMs('tomorrow'), 86_400_000);
  assert.equal(jarvis.parseDurationMs('5'), null);
  assert.equal(jarvis.parseDurationMs('10 bananas'), null);
  assert.equal(jarvis.parseDurationMs('1s'), null); // under the 10s floor
  assert.equal(jarvis.parseDurationMs('400d'), null); // over a year
  assert.equal(jarvis.parseDurationMs(''), null);
});

test('open-url validation: http/https only, bare domains get https', () => {
  assert.equal(jarvis.validateOpenUrl('example.com'), 'https://example.com/');
  assert.equal(jarvis.validateOpenUrl('www.example.com/path?q=1'),
    'https://www.example.com/path?q=1');
  assert.equal(jarvis.validateOpenUrl('http://example.com'), 'http://example.com/');
  for (const bad of [
    'javascript:alert(1)', 'data:text/html;base64,SGVsbG8=', 'file:///etc/passwd',
    'ftp://example.com', 'https://user:pass@example.com', 'not a domain',
    'localhost', '', 'example', 'https://exa mple.com',
  ]) {
    assert.equal(jarvis.validateOpenUrl(bad), null, bad);
  }
});

test('time: default zone, alias, IANA, geocode fallback, unknown place', async () => {
  const guild = freshGuild();
  const now = new Date('2026-12-28T12:00:00Z');
  const base = ctxFor(guild, id(21), { now, fetchFn: fakeFetch([]) });
  const def = await jarvis.handleJarvisAsk('what time is it', base);
  assert.match(def.spec.description, /December 28, 2026/);
  assert.ok(def.spec.fields[0].value.includes('America/Los_Angeles'));
  const london = await jarvis.handleJarvisAsk('what time is it in London', base);
  assert.ok(london.spec.fields[0].value.includes('Europe/London'));
  const paris = await jarvis.handleJarvisAsk('time in Europe/Paris', base);
  assert.ok(paris.spec.fields[0].value.includes('Europe/Paris'));
  jarvis.clearJarvisCache();
  const geo = await jarvis.handleJarvisAsk('time in Reykjavik', {
    ...base,
    fetchFn: fakeFetch([['geocoding-api', 200, {
      results: [{
        name: 'Reykjavik', country: 'Iceland', latitude: 64.1,
        longitude: -21.9, timezone: 'Atlantic/Reykjavik',
      }],
    }]]),
  });
  assert.ok(geo.spec.fields[0].value.includes('Atlantic/Reykjavik'));
  const unknown = await jarvis.handleJarvisAsk('time in Nowhereville', base);
  assert.match(unknown.spec.description, /don't know the timezone/);
});

test('weather: geocode + forecast shaping, cache, missing place', async () => {
  const guild = freshGuild();
  jarvis.clearJarvisCache();
  const calls = [];
  const fetchFn = fakeFetch([
    ['geocoding-api', 200, {
      results: [{
        name: 'Los Angeles', admin1: 'California', country: 'United States',
        latitude: 34.05, longitude: -118.24, timezone: 'America/Los_Angeles',
      }],
    }],
    ['api.open-meteo.com', 200, {
      current: {
        temperature_2m: 20, apparent_temperature: 19,
        relative_humidity_2m: 40, weather_code: 1, wind_speed_10m: 8,
      },
      daily: { temperature_2m_max: [24], temperature_2m_min: [12] },
    }],
  ], calls);
  const ctx = ctxFor(guild, id(22), { fetchFn });
  const first = await jarvis.handleJarvisAsk('weather in Los Angeles', ctx);
  assert.equal(first.spec.title, 'Weather — Los Angeles, California, United States');
  assert.ok(first.spec.fields[0].value.includes('20°C (68°F)'));
  assert.ok(first.spec.fields[0].value.includes('Mainly clear'));
  assert.ok(JSON.stringify(first.spec).includes('Open-Meteo'));
  const callsAfterFirst = calls.length;
  await jarvis.handleJarvisAsk('weather in Los Angeles', ctx);
  assert.equal(calls.length, callsAfterFirst, 'second ask served from cache');
  const noPlace = await jarvis.handleJarvisAsk('weather', ctx);
  assert.match(noPlace.spec.description, /Which city/);
  jarvis.clearJarvisCache();
  const missing = await jarvis.handleJarvisAsk('weather in Nowhereville', {
    ...ctx, fetchFn: fakeFetch([['geocoding-api', 200, { results: [] }]]),
  });
  assert.match(missing.spec.description, /couldn't find/);
});

test('wikipedia summary, search fallback, not found', async () => {
  const guild = freshGuild();
  jarvis.clearJarvisCache();
  const summary = {
    title: 'Ada Lovelace', extract: 'English mathematician and writer.',
    content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Ada_Lovelace' } },
  };
  const direct = await jarvis.handleJarvisAsk('who is Ada Lovelace', {
    ...ctxFor(guild, id(23)),
    fetchFn: fakeFetch([['page/summary', 200, summary]]),
  });
  assert.equal(direct.spec.title, 'Ada Lovelace');
  assert.ok(direct.spec.fields[0].value.includes('en.wikipedia.org/wiki/Ada_Lovelace'));
  jarvis.clearJarvisCache();
  const calls = [];
  const fallback = await jarvis.handleJarvisAsk('who is ada lovelace the mathematician', {
    ...ctxFor(guild, id(23)),
    fetchFn: fakeFetch([
      ['opensearch', 200, ['q', ['Ada Lovelace'], [], []]],
      ['page/summary/Ada_Lovelace', 200, summary],
      ['page/summary', 404, {}],
    ], calls),
  });
  assert.equal(fallback.spec.title, 'Ada Lovelace');
  assert.ok(calls.some((u) => u.includes('opensearch')));
  jarvis.clearJarvisCache();
  const missing = await jarvis.handleJarvisAsk('who is Zqxjkvb', {
    ...ctxFor(guild, id(23)),
    fetchFn: fakeFetch([['page/summary', 404, {}], ['opensearch', 200, ['q', [], [], []]]]),
  });
  assert.match(missing.spec.description, /No Wikipedia article/);
});

test('define: entry shaping and spell suggestion on 404', async () => {
  const guild = freshGuild();
  jarvis.clearJarvisCache();
  const entry = [{
    word: 'serendipity', phonetic: '/ser-uhn-dip-i-tee/',
    meanings: [{
      partOfSpeech: 'noun',
      definitions: [{ definition: 'Happy accidental discovery.', example: 'Pure serendipity.' }],
    }],
  }];
  const found = await jarvis.handleJarvisAsk('define serendipity', {
    ...ctxFor(guild, id(24)),
    fetchFn: fakeFetch([['dictionaryapi', 200, entry]]),
  });
  assert.equal(found.spec.title, 'serendipity');
  assert.ok(found.spec.fields[0].value.includes('Happy accidental discovery'));
  jarvis.clearJarvisCache();
  const receive = [{
    word: 'receive',
    meanings: [{ partOfSpeech: 'verb', definitions: [{ definition: 'To be given something.' }] }],
  }];
  const suggested = await jarvis.handleJarvisAsk('define recieve', {
    ...ctxFor(guild, id(24)),
    fetchFn: fakeFetch([
      ['entries/en/recieve', 404, {}],
      ['datamuse', 200, [{ word: 'receive', score: 100 }]],
      ['entries/en/receive', 200, receive],
    ]),
  });
  assert.equal(suggested.spec.title, 'receive');
  assert.match(suggested.spec.description, /Did you mean \*\*receive\*\*/);
});

test('news RSS parsing, topic feed, joke + local fallback', async () => {
  const guild = freshGuild();
  jarvis.clearJarvisCache();
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title><![CDATA[Big &amp; bold headline]]></title>
    <link>https://example.com/a</link><pubDate>Mon, 28 Dec 2026</pubDate></item>
    <item><title>Second story</title><link>https://example.com/b</link></item>
    <item><title>No link</title></item>
  </channel></rss>`;
  assert.equal(jarvis.parseRssItems(rss).length, 2);
  assert.equal(jarvis.parseRssItems(rss)[0].title, 'Big & bold headline');
  const news = await jarvis.handleJarvisAsk('news', {
    ...ctxFor(guild, id(25)),
    fetchFn: fakeFetch([['bbci.co.uk', 200, rss]]),
  });
  assert.equal(news.spec.title, 'Top headlines');
  assert.ok(news.spec.fields[0].value.includes('https://example.com/a'));
  jarvis.clearJarvisCache();
  const calls = [];
  const topic = await jarvis.handleJarvisAsk('news about space', {
    ...ctxFor(guild, id(25)),
    fetchFn: fakeFetch([['news.google.com', 200, rss]], calls),
  });
  assert.equal(topic.spec.title, 'News — space');
  assert.ok(calls[0].includes('q=space'));
  const joke = await jarvis.handleJarvisAsk('tell me a joke', {
    ...ctxFor(guild, id(25)),
    fetchFn: fakeFetch([['official-joke-api', 200, { setup: 'S?', punchline: 'P.' }]]),
  });
  assert.equal(joke.spec.description, 'S?\n\nP.');
  const fallback = await jarvis.handleJarvisAsk('joke', {
    ...ctxFor(guild, id(25)), rng: () => 0,
    fetchFn: fakeFetch([['official-joke-api', 500, {}]]),
  });
  assert.match(fallback.spec.description, /dark mode/);
});

test('link intents build search/maps/open URLs and reject bad opens', async () => {
  const guild = freshGuild();
  const ctx = ctxFor(guild, id(26), { fetchFn: fakeFetch([]) });
  const yt = await jarvis.handleJarvisAsk('youtube lofi beats', ctx);
  assert.ok(yt.spec.fields[0].value.includes('youtube.com/results?search_query=lofi%20beats'));
  const maps = await jarvis.handleJarvisAsk('maps Eiffel Tower', ctx);
  assert.ok(maps.spec.fields[0].value.includes('google.com/maps/search'));
  assert.ok(maps.spec.fields[0].value.includes('Eiffel%20Tower'));
  const open = await jarvis.handleJarvisAsk('open example.com', ctx);
  assert.equal(open.spec.fields[0].value, 'https://example.com/');
  const bad = await jarvis.handleJarvisAsk('open javascript:alert(1)', ctx);
  assert.match(bad.spec.description, /isn't a website/);
});

test('todo CRUD, isolation, paging, clear scopes', async () => {
  const guild = freshGuild();
  const other = freshGuild();
  const user = id(27);
  const ctx = ctxFor(guild, user, { fetchFn: fakeFetch([]) });
  const added = await jarvis.handleJarvisAsk('remember to buy milk', ctx);
  const firstId = Number(added.spec.description.match(/#(\d+)/)[1]);
  await jarvis.handleJarvisAsk('todo add call mom', ctx);
  for (let i = 0; i < 9; i += 1) {
    await jarvis.handleJarvisAsk(`todo add task ${i}`, ctx);
  }
  const page1 = await jarvis.handleJarvisAsk('todo list', ctx);
  assert.equal(page1.spec.fields.length, 10);
  assert.match(page1.spec.title, /\(1\/2\)/);
  const page2 = await jarvis.handleJarvisAsk('todo list 2', ctx);
  assert.equal(page2.spec.fields.length, 1);
  // Isolation: another user and another guild see nothing, and
  // cannot complete someone else's todo by id.
  const stranger = await jarvis.handleJarvisAsk('todo list',
    ctxFor(guild, id(28), { fetchFn: fakeFetch([]) }));
  assert.match(stranger.spec.description, /Nothing saved/);
  const crossGuild = await jarvis.handleJarvisAsk(`todo done ${firstId}`,
    ctxFor(other, user, { fetchFn: fakeFetch([]) }));
  assert.match(crossGuild.spec.description, /No todo/);
  const done = await jarvis.handleJarvisAsk(`todo done ${firstId}`, ctx);
  assert.match(done.spec.title, /Todo done/);
  const cleared = await jarvis.handleJarvisAsk('todo clear', ctx);
  assert.match(cleared.spec.description, /Cleared 1 completed todo/);
  const removed = await jarvis.handleJarvisAsk('todo list', ctx);
  const someId = Number(removed.spec.fields[0].name.match(/#(\d+)/)[1]);
  await jarvis.handleJarvisAsk(`todo remove ${someId}`, ctx);
  assert.equal(database.countJarvisTodos(guild.id, user), 9);
  await jarvis.handleJarvisAsk('todo clear all', ctx);
  assert.equal(database.countJarvisTodos(guild.id, user), 0);
});

test('reminders: set, list, cancel, bad duration; delivery DM + channel fallback', async () => {
  const guild = freshGuild();
  const user = id(29);
  const now = new Date('2026-12-28T12:00:00Z');
  const ctx = ctxFor(guild, user, { now, fetchFn: fakeFetch([]) });
  const set = await jarvis.handleJarvisAsk('remind me in 10m to stretch', ctx);
  assert.match(set.spec.title, /Reminder set/);
  assert.ok(set.spec.description.includes(`<t:${now.getTime() / 1000 + 600}:R>`));
  const listed = await jarvis.handleJarvisAsk('my reminders', ctx);
  assert.equal(listed.spec.fields.length, 1);
  const bad = await jarvis.handleJarvisAsk('remind me in 10 bananas to stretch', ctx);
  assert.match(bad.spec.description, /Try/);
  const reminderId = database.listJarvisReminders(guild.id, user)[0].id;
  const cancelled = await jarvis.handleJarvisAsk(`cancel reminder ${reminderId}`, ctx);
  assert.match(cancelled.spec.description, /Cancelled/);
  assert.equal(database.listJarvisReminders(guild.id, user).length, 0);

  // Due delivery by DM.
  const due = database.addJarvisReminder(guild.id, user, id(7001), 'stretch now',
    now.getTime() - 1000);
  database.addJarvisReminder(guild.id, user, id(7001), 'later',
    now.getTime() + 3_600_000);
  const dms = [];
  const client = {
    users: {
      fetch: async (userId) => ({
        id: userId,
        send: async (payload) => { dms.push(payload); },
      }),
    },
    guilds: { cache: new Map([[guild.id, guild]]) },
  };
  const result = await jarvis.deliverDueReminders(client, now.getTime());
  assert.deepEqual(result, { due: 1, delivered: 1 });
  assert.equal(dms.length, 1);
  assert.ok(JSON.stringify(dms[0].embeds[0].toJSON()).includes('stretch now'));
  assert.equal(database.listDueJarvisReminders(now.getTime()).length, 0);
  assert.ok(database.db.prepare('SELECT delivered_at FROM jarvis_reminders WHERE id = ?')
    .get(due.id).delivered_at);

  // DM closed -> channel ping fallback.
  database.addJarvisReminder(guild.id, user, id(7001), 'ping me', now.getTime() - 500);
  const sent = [];
  guild.channels.cache.set(id(7001), {
    id: id(7001), send: async (payload) => { sent.push(payload); },
  });
  const closedDmClient = {
    users: {
      fetch: async () => ({ send: async () => { throw new Error('DMs closed'); } }),
    },
    guilds: { cache: new Map([[guild.id, guild]]) },
  };
  const fallback = await jarvis.deliverDueReminders(closedDmClient, now.getTime());
  assert.equal(fallback.delivered, 1);
  assert.equal(sent[0].content, `<@${user}>`);
  assert.deepEqual(sent[0].allowedMentions, { users: [user] });

  // Undeliverable rows retry, then give up after 5 attempts.
  const dead = database.addJarvisReminder(guild.id, user, id(7999), 'dead',
    now.getTime() - 500);
  const deadClient = {
    users: { fetch: async () => null },
    guilds: { cache: new Map([[guild.id, guild]]) },
  };
  for (let i = 0; i < 5; i += 1) {
    await jarvis.deliverDueReminders(deadClient, now.getTime());
  }
  const deadRow = database.db.prepare('SELECT * FROM jarvis_reminders WHERE id = ?')
    .get(dead.id);
  assert.equal(deadRow.attempts, 5);
  assert.ok(deadRow.delivered_at, 'given up after 5 attempts');
});

test('persona: guild default, per-user switch persists and greets', async () => {
  const guild = freshGuild();
  const user = id(30);
  assert.equal(jarvis.personaFor(guild.id, user).name, 'JARVIS');
  jarvis.setJarvisSettings(guild.id, { defaultPersona: 'friday' });
  assert.equal(jarvis.personaFor(guild.id, user).name, 'FRIDAY');
  const ctx = ctxFor(guild, user, { fetchFn: fakeFetch([]) });
  const greeting = await jarvis.handleJarvisAsk('hello', ctx);
  assert.match(greeting.spec.description, /All yours, Boss\./);
  await jarvis.handleJarvisAsk('switch to jarvis', ctx);
  assert.equal(database.getJarvisPersona(user), 'jarvis');
  const after = await jarvis.handleJarvisAsk('hello', ctx);
  assert.match(after.spec.description, /At your service, Sir\./);
  // Another user in the same guild still gets the FRIDAY default.
  assert.equal(jarvis.personaFor(guild.id, id(31)).name, 'FRIDAY');
});

test('rate limit: sliding window per user', async () => {
  jarvis.resetJarvisRateLimits();
  const user = id(32);
  const now = Date.now();
  for (let i = 0; i < jarvis.JARVIS_RATE_LIMIT.max; i += 1) {
    assert.equal(jarvis.checkJarvisRateLimit(user, now).ok, true);
  }
  const blocked = jarvis.checkJarvisRateLimit(user, now);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterMs > 0);
  assert.equal(jarvis.checkJarvisRateLimit(id(33), now).ok, true, 'other user unaffected');
  assert.equal(
    jarvis.checkJarvisRateLimit(user, now + jarvis.JARVIS_RATE_LIMIT.windowMs + 1).ok, true);
  // Through the handler: a limited ask gets a clean reply, not a throw.
  jarvis.resetJarvisRateLimits();
  const guild = freshGuild();
  const ctx = ctxFor(guild, user, { fetchFn: fakeFetch([]), rateLimit: true });
  let last;
  for (let i = 0; i < jarvis.JARVIS_RATE_LIMIT.max + 1; i += 1) {
    last = await jarvis.handleJarvisAsk('hello', ctx);
  }
  assert.match(last.spec.description, /too many asks/);
  jarvis.resetJarvisRateLimits();
});

test('logging carries intent name only, never ask text', async () => {
  const guild = freshGuild();
  const secret = 'my-secret-diary-entry-xyz';
  await jarvis.handleJarvisAsk(`remember to ${secret}`,
    ctxFor(guild, id(34), { fetchFn: fakeFetch([]) }));
  await jarvis.handleJarvisAsk(secret, ctxFor(guild, id(34), { fetchFn: fakeFetch([]) }));
  const { rows } = database.listBotLogs(guild.id, { category: 'jarvis', limit: 10 });
  assert.ok(rows.length >= 2);
  assert.ok(rows.every((row) => !row.summary.includes(secret)));
  assert.ok(rows.some((row) => row.action === 'jarvis:todo-add'));
  assert.ok(LOG_CATEGORIES.includes('jarvis'));
});

test('config: Jarvis category, panel limits, toggle handler, defaults', async () => {
  const guild = freshGuild();
  assert.ok(CATEGORIES.map((c) => c.value).includes('jarvis'));
  assert.deepEqual(jarvis.jarvisSettings(guild.id),
    { enabled: true, wakeWord: true, defaultPersona: 'jarvis' });
  for (const category of ['home', 'jarvis']) {
    const view = configView(category, null, guild, id(11));
    assert.ok(payloadComponentCount(view) <= 40, category);
    assert.ok(payloadTextChars(view) <= 4000, category);
    assert.ok(JSON.stringify(view.components[0].toJSON()).includes('Jarvis'), category);
  }
  // Toggle off through the real component handler (owner press).
  const updates = [];
  const interaction = {
    customId: `cfg:${guild.id}:${id(11)}:jarvis:toggle-enabled`,
    guildId: guild.id, guild,
    user: { id: id(11), username: 'owner' },
    member: { id: id(11), user: { id: id(11), username: 'owner' } },
    values: undefined,
    update: async (payload) => { updates.push(payload); },
    reply: async () => {},
  };
  await handleConfigComponent(interaction, null);
  assert.equal(jarvis.jarvisSettings(guild.id).enabled, false);
  assert.equal(updates.length, 1);
  interaction.customId = `cfg:${guild.id}:${id(11)}:jarvis:persona-friday`;
  await handleConfigComponent(interaction, null);
  assert.equal(jarvis.jarvisSettings(guild.id).defaultPersona, 'friday');
  jarvis.setJarvisSettings(guild.id, { enabled: true, wakeWord: true, defaultPersona: 'jarvis' });
});

test('slash command shape, disabled reply, ask + todo flows', async () => {
  const json = jarvisCmd.data.toJSON();
  assert.equal(json.name, 'jarvis');
  assert.deepEqual(json.options.map((o) => o.name), [
    'ask', 'todo-add', 'todo-list', 'todo-done', 'todo-remove',
    'todo-clear', 'remind', 'reminders', 'persona', 'help',
  ]);
  const guild = freshGuild();
  const user = { id: id(35), username: 'member' };
  const makeInteraction = (sub, strings = {}, integers = {}) => ({
    guild, guildId: guild.id, user, channelId: id(7001),
    member: { id: user.id, user },
    options: {
      getSubcommand: () => sub,
      getString: (name) => strings[name] ?? null,
      getInteger: (name) => integers[name] ?? null,
    },
    replies: [], edits: [], deferred: null,
    async reply(payload) { this.replies.push(payload); },
    async deferReply(payload) { this.deferred = payload; },
    async editReply(payload) { this.edits.push(payload); },
  });
  jarvis.setJarvisSettings(guild.id, { enabled: false });
  const off = makeInteraction('ask', { query: 'weather in LA' });
  await jarvisCmd.execute(off, null);
  assert.equal(off.replies[0].ephemeral, true);
  assert.ok(JSON.stringify(off.replies[0].embeds[0].toJSON())
    .includes('Jarvis is off'));
  jarvis.setJarvisSettings(guild.id, { enabled: true });
  const ask = makeInteraction('ask', { query: 'hello' });
  await jarvisCmd.execute(ask, null);
  assert.equal(ask.deferred.ephemeral, true, 'greeting is personal/ephemeral');
  assert.ok(JSON.stringify(ask.edits[0].embeds[0].toJSON())
    .includes('At your service, Sir.'));
  const add = makeInteraction('todo-add', { text: 'water plants' });
  await jarvisCmd.execute(add, null);
  assert.equal(database.countJarvisTodos(guild.id, user.id), 1);
  const list = makeInteraction('todo-list');
  await jarvisCmd.execute(list, null);
  assert.ok(JSON.stringify(list.replies[0].embeds[0].toJSON())
    .includes('water plants'));
  const persona = makeInteraction('persona', { name: 'friday' });
  await jarvisCmd.execute(persona, null);
  assert.equal(database.getJarvisPersona(user.id), 'friday');
});

test('prefix ,jarvis parse, public reply hygiene, disabled reply', async () => {
  assert.deepEqual(prefix.parsePrefixCommand(',jarvis weather in Los Angeles'),
    {
      command: 'jarvis', sub: null, rest: 'weather in Los Angeles',
      args: ['weather', 'in', 'Los', 'Angeles'],
    });
  assert.equal(prefix.parsePrefixCommand(',jarvis').rest, '');
  const guild = freshGuild();
  const member = { id: id(36), user: { id: id(36), username: 'member' } };
  const makeMessage = (content) => {
    const sent = [];
    return {
      guild, guildId: guild.id, member,
      author: { id: member.id, bot: false },
      content, channelId: id(7001), deleted: false, sent,
      channel: {
        send: async (payload) => {
          const message = { payload, delete: async () => {} };
          sent.push(message);
          return message;
        },
      },
      delete: async function del() { this.deleted = true; },
    };
  };
  const message = makeMessage(',jarvis hello');
  assert.equal(await prefix.handlePrefixMessage(message, null), true);
  assert.equal(message.deleted, true, 'invoking message deleted');
  assert.equal(message.sent.length, 1);
  assert.deepEqual(message.sent[0].payload.allowedMentions, { parse: [] });
  assert.ok(JSON.stringify(message.sent[0].payload.embeds[0].toJSON())
    .includes('At your service, Sir.'));
  jarvis.setJarvisSettings(guild.id, { enabled: false });
  const off = makeMessage(',jarvis weather in LA');
  await prefix.handlePrefixMessage(off, null);
  assert.ok(JSON.stringify(off.sent[0].payload.embeds[0].toJSON())
    .includes('Jarvis is off'));
  jarvis.setJarvisSettings(guild.id, { enabled: true });
});

test('help catalogue: Jarvis visible to everyone in both syntax forms', () => {
  const plain = deriveCaps({});
  for (const mode of ['slash', 'prefix']) {
    const categories = helpData.visibleHelpCategories(plain, mode).map((c) => c.key);
    assert.ok(categories.includes('jarvis'), mode);
    const page = helpData.resolveHelpTopic('jarvis', plain, mode).page;
    assert.equal(page.fields.length, 5);
    const syntax = mode === 'slash' ? '/jarvis' : 'rnk';
    assert.ok(page.fields.every((f) => f.name.includes(syntax)), mode);
  }
  const entry = helpData.resolveHelpTopic('jarvis ask', plain, 'slash').page;
  assert.equal(entry.title, 'jarvis ask');
  const prefixEntry = helpData.resolveHelpTopic('jarvis remind', plain, 'prefix').page;
  assert.ok(prefixEntry.fields[0].value.includes('rnk remind me in 10m'));
  for (const e of helpData.HELP_CATEGORIES.find((c) => c.key === 'jarvis').entries) {
    assert.equal(e.gate, 'everyone', e.key);
  }
});

test('wake word: parse variants and false positives', () => {
  assert.deepEqual(jarvis.parseWakeWord('rnk weather in Visalia'),
    { wake: 'rnk', ask: 'weather in Visalia' });
  assert.deepEqual(jarvis.parseWakeWord('rnk, what time is it'),
    { wake: 'rnk', ask: 'what time is it' });
  assert.deepEqual(jarvis.parseWakeWord('Rnk tell me a joke'),
    { wake: 'rnk', ask: 'tell me a joke' });
  assert.deepEqual(jarvis.parseWakeWord('rnk: news'), { wake: 'rnk', ask: 'news' });
  assert.deepEqual(jarvis.parseWakeWord('jarvis joke'), { wake: 'jarvis', ask: 'joke' });
  assert.deepEqual(jarvis.parseWakeWord('Jarvis, hello'), { wake: 'jarvis', ask: 'hello' });
  assert.deepEqual(jarvis.parseWakeWord('rnk'), { wake: 'rnk', ask: '' });
  assert.deepEqual(jarvis.parseWakeWord('rnk,'), { wake: 'rnk', ask: '' });
  for (const content of [
    'rnkx weather', 'hey rnk weather', 'I said rnk weather', 'rnkweather',
    'jarvisx joke', ',rnk weather', 'the rnk bot is cool', '', null, 42,
  ]) {
    assert.equal(jarvis.parseWakeWord(content), null, String(content));
  }
});

test('wake word: message routing, guards, bare greeting, user message kept', async () => {
  const guild = freshGuild();
  const member = { id: id(41), user: { id: id(41), username: 'member' } };
  const makeMessage = (content, extra = {}) => {
    const sent = [];
    return {
      guild, guildId: guild.id, member,
      author: { id: member.id, bot: false },
      content, channelId: id(7001), deleted: false, sent,
      channel: {
        send: async (payload) => {
          const message = { payload, delete: async () => {} };
          sent.push(message);
          return message;
        },
      },
      delete: async function del() { this.deleted = true; },
      ...extra,
    };
  };
  jarvis.resetJarvisRateLimits();
  const ask = makeMessage('rnk hello');
  assert.equal(await prefix.handlePrefixMessage(ask, null), true);
  assert.equal(ask.sent.length, 1);
  assert.equal(ask.deleted, false, 'wake word never deletes the user message');
  assert.ok(JSON.stringify(ask.sent[0].payload.embeds[0].toJSON())
    .includes('At your service, Sir.'));
  const bare = makeMessage('rnk');
  assert.equal(await prefix.handlePrefixMessage(bare, null), true);
  assert.ok(JSON.stringify(bare.sent[0].payload.embeds[0].toJSON())
    .includes('rnk weather in Los Angeles'), 'bare wake = capabilities');
  const jarvisWake = makeMessage('jarvis hello');
  assert.equal(await prefix.handlePrefixMessage(jarvisWake, null), true);
  assert.equal(jarvisWake.sent.length, 1);
  // False positives + bots/webhooks: silent, untouched.
  for (const message of [
    makeMessage('hey rnk hello'),
    makeMessage('rnkx hello'),
    makeMessage('rnk hello', { author: { id: id(42), bot: true } }),
    makeMessage('rnk hello', { webhookId: id(43) }),
  ]) {
    assert.equal(await prefix.handlePrefixMessage(message, null), false);
    assert.equal(message.sent.length, 0);
    assert.equal(message.deleted, false);
  }
  // Wake word off: silent; ,jarvis still works. Module off: silent too.
  jarvis.setJarvisSettings(guild.id, { wakeWord: false });
  const wakeOff = makeMessage('rnk hello');
  assert.equal(await prefix.handlePrefixMessage(wakeOff, null), false);
  assert.equal(wakeOff.sent.length, 0);
  const prefixStill = makeMessage(',jarvis hello');
  assert.equal(await prefix.handlePrefixMessage(prefixStill, null), true);
  assert.equal(prefixStill.sent.length, 1);
  jarvis.setJarvisSettings(guild.id, { wakeWord: true, enabled: false });
  const moduleOff = makeMessage('rnk hello');
  assert.equal(await prefix.handlePrefixMessage(moduleOff, null), false);
  assert.equal(moduleOff.sent.length, 0);
  jarvis.setJarvisSettings(guild.id, { enabled: true });
  // No send permission in channel: silent.
  guild.members.me = { id: id(44) };
  const noPerms = makeMessage('rnk hello');
  noPerms.channel.permissionsFor = () => ({ has: () => false });
  assert.equal(await prefix.handlePrefixMessage(noPerms, null), false);
  assert.equal(noPerms.sent.length, 0);
  delete guild.members.me;
});

test('wake word: rate limit applies, config toggle handler', async () => {
  const guild = freshGuild();
  const member = { id: id(45), user: { id: id(45), username: 'member' } };
  jarvis.resetJarvisRateLimits();
  const sent = [];
  const makeMessage = () => ({
    guild, guildId: guild.id, member,
    author: { id: member.id, bot: false },
    content: 'rnk hello', channelId: id(7001), deleted: false,
    channel: {
      send: async (payload) => {
        const message = { payload, delete: async () => {} };
        sent.push(message);
        return message;
      },
    },
    delete: async () => {},
  });
  for (let i = 0; i < 13; i += 1) {
    assert.equal(await prefix.handlePrefixMessage(makeMessage(), null), true);
  }
  assert.ok(JSON.stringify(sent[12].payload.embeds[0].toJSON())
    .includes('too many asks'), '13th wake ask is rate limited');
  jarvis.resetJarvisRateLimits();
  // Config panel: wake toggle through the real component handler.
  const view = configView('jarvis', null, guild, id(11));
  assert.ok(payloadComponentCount(view) <= 40);
  assert.ok(JSON.stringify(view.components[0].toJSON()).includes('Wake Word'));
  const interaction = {
    customId: `cfg:${guild.id}:${id(11)}:jarvis:toggle-wake`,
    guildId: guild.id, guild,
    user: { id: id(11), username: 'owner' },
    member: { id: id(11), user: { id: id(11), username: 'owner' } },
    values: undefined,
    update: async () => {},
    reply: async () => {},
  };
  await handleConfigComponent(interaction, null);
  assert.equal(jarvis.jarvisSettings(guild.id).wakeWord, false);
  await handleConfigComponent(interaction, null);
  assert.equal(jarvis.jarvisSettings(guild.id).wakeWord, true);
});

test.after(() => {
  jarvis.stopJarvisServices();
  database.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
