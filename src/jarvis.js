// Phase 13: JARVIS module — a Discord-native reimplementation of the
// capability set of GauravSingh9356/J.A.R.V.I.S (time, weather,
// Wikipedia, dictionary + spell suggestion, news, jokes, todo /
// "remember", reminders, YouTube search, Maps search, open website,
// JARVIS/FRIDAY persona switch). No code is copied from that repo and
// none of its Python runs here; every capability is rebuilt for
// Discord with keyless public APIs (Open-Meteo, Wikipedia REST,
// dictionaryapi.dev + Datamuse, public RSS, official-joke-api).
// Desktop-only originals (music playback, email, face recognition,
// OCR, opening local apps) are deliberately not carried over — see
// README "Phase 13".
//
// Privacy: ask text is never logged or stored. Logs carry the intent
// name only. Todo/reminder text is stored because the user saved it.
import {
  addJarvisReminder, addJarvisTodo, cancelJarvisReminder, clearJarvisTodos,
  countJarvisTodos, getGuildSetting, getJarvisPersona, listDueJarvisReminders,
  listJarvisReminders, listJarvisTodos, markJarvisReminderDelivered,
  pruneJarvisReminders, removeJarvisTodo, setGuildSetting, setJarvisPersona,
  setJarvisTodoDone,
} from './database.js';
import { logEvent } from './logs.js';
import { makeEmbed } from './ui.js';

export const JARVIS_DEFAULT_TIMEZONE = 'America/Los_Angeles';
export const JARVIS_TODO_PAGE_SIZE = 10;
export const JARVIS_MAX_OPEN_TODOS = 100;
export const JARVIS_RATE_LIMIT = Object.freeze({ max: 12, windowMs: 60_000 });
const FETCH_TIMEOUT_MS = 8_000;
const USER_AGENT = 'rnk-discord-bot/1.0 (jarvis module)';

// --- Guild settings (guild_settings key 'jarvis') ---
export function jarvisSettings(guildId) {
  const saved = getGuildSetting(guildId, 'jarvis', null) ?? {};
  return {
    enabled: saved.enabled !== false,
    wakeWord: saved.wakeWord !== false,
    defaultPersona: saved.defaultPersona === 'friday' ? 'friday' : 'jarvis',
  };
}
export function setJarvisSettings(guildId, patch) {
  const current = jarvisSettings(guildId);
  const next = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    wakeWord: patch.wakeWord !== undefined ? Boolean(patch.wakeWord) : current.wakeWord,
    defaultPersona: patch.defaultPersona !== undefined
      ? (patch.defaultPersona === 'friday' ? 'friday' : 'jarvis')
      : current.defaultPersona,
  };
  return setGuildSetting(guildId, 'jarvis', next);
}
export const jarvisEnabled = (guildId) => jarvisSettings(guildId).enabled;
export const jarvisWakeWordEnabled = (guildId) => jarvisSettings(guildId).wakeWord;

// Wake word (phase 13.1): a normal message STARTING with the bot's
// name — "rnk weather in Visalia", "rnk, what time is it",
// "Jarvis tell me a joke" — routes to the same intent system, no
// prefix needed. Bare "rnk" is the capabilities greeting. Only at
// message start with a word boundary: "rnkx", "hey rnk ...", and
// mid-sentence mentions never trigger.
export function parseWakeWord(content) {
  if (typeof content !== 'string') return null;
  const match = /^\s*(rnk|jarvis)(?:\s*[:,]\s*|\s+|$)([\s\S]*)$/i.exec(content);
  if (!match) return null;
  return { wake: match[1].toLowerCase(), ask: match[2].trim() };
}

// --- Persona (per user, persisted; guild default as fallback) ---
export const PERSONAS = Object.freeze({
  jarvis: Object.freeze({ key: 'jarvis', name: 'JARVIS', greeting: 'At your service, Sir.' }),
  friday: Object.freeze({ key: 'friday', name: 'FRIDAY', greeting: 'All yours, Boss.' }),
});
export function personaFor(guildId, userId) {
  const saved = userId ? getJarvisPersona(userId) : null;
  if (saved && PERSONAS[saved]) return PERSONAS[saved];
  return PERSONAS[jarvisSettings(guildId).defaultPersona];
}
export function setPersona(userId, persona) {
  const key = String(persona ?? '').toLowerCase() === 'friday' ? 'friday' : 'jarvis';
  setJarvisPersona(userId, key);
  return PERSONAS[key];
}

// --- Rate limit: sliding window per user, in memory ---
const rateBuckets = new Map();
export function checkJarvisRateLimit(userId, now = Date.now(),
  { max = JARVIS_RATE_LIMIT.max, windowMs = JARVIS_RATE_LIMIT.windowMs } = {}) {
  const key = String(userId ?? 'anon');
  const hits = (rateBuckets.get(key) ?? []).filter((at) => now - at < windowMs);
  if (hits.length >= max) {
    rateBuckets.set(key, hits);
    return { ok: false, retryAfterMs: windowMs - (now - hits[0]) };
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) { // bound memory on a busy bot
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] >= windowMs) rateBuckets.delete(k);
    }
  }
  return { ok: true, retryAfterMs: 0 };
}
export function resetJarvisRateLimits() { rateBuckets.clear(); }

// --- Fetch with timeout + small TTL cache (injectable for tests) ---
const responseCache = new Map();
export function clearJarvisCache() { responseCache.clear(); }

async function fetchRaw(url, { fetchFn = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS,
  cacheTtlMs = 0, now = Date.now() } = {}) {
  if (cacheTtlMs > 0) {
    const hit = responseCache.get(url);
    if (hit && now - hit.at < cacheTtlMs) return hit.value;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let response;
  let text;
  try {
    response = await fetchFn(url, {
      signal: controller.signal,
      headers: { 'user-agent': USER_AGENT, accept: 'application/json, text/xml, */*' },
    });
    text = await response.text();
  } finally {
    clearTimeout(timer);
  }
  const value = { status: response.status, ok: response.ok, text };
  if (cacheTtlMs > 0 && response.ok) {
    if (responseCache.size >= 200) responseCache.delete(responseCache.keys().next().value);
    responseCache.set(url, { at: now, value });
  }
  return value;
}

export async function fetchJarvisJson(url, options = {}) {
  const { status, ok, text } = await fetchRaw(url, options);
  let json = null;
  try { json = JSON.parse(text); } catch { /* handled by caller via ok/json */ }
  return { status, ok, json };
}
export async function fetchJarvisText(url, options = {}) {
  return fetchRaw(url, options);
}

// --- Duration parsing: 10m, 2h, 1d, 1h30m, "10 minutes", "tomorrow" ---
const DURATION_UNITS = {
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};
export const JARVIS_REMINDER_MIN_MS = 10_000;
export const JARVIS_REMINDER_MAX_MS = 365 * 86_400_000;

export function parseDurationMs(raw) {
  const text = String(raw ?? '').trim().toLowerCase().replace(/^in\s+/, '');
  if (!text) return null;
  if (text === 'tomorrow') return 86_400_000;
  if (text === 'an hour' || text === 'a hour') return 3_600_000;
  if (text === 'a day') return 86_400_000;
  if (text === 'a minute') return 60_000;
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)];
  if (!parts.length) return null;
  // The whole string must be duration parts (plus spaces/commas/and),
  // so "10 bananas" or "5" never silently becomes a reminder.
  const consumed = text.replace(/(\d+(?:\.\d+)?)\s*([a-z]+)/g, '')
    .replace(/\band\b/g, '').replace(/[\s,]+/g, '');
  if (consumed) return null;
  let total = 0;
  for (const [, amount, unit] of parts) {
    const factor = DURATION_UNITS[unit];
    if (!factor) return null;
    total += Number(amount) * factor;
  }
  total = Math.round(total);
  if (total < JARVIS_REMINDER_MIN_MS || total > JARVIS_REMINDER_MAX_MS) return null;
  return total;
}

// --- URL validation for "open <website>" ---
// http/https only. javascript:/data:/file: and friends are rejected
// outright; a bare domain gets https://. Credentials in the URL are
// rejected so a pasted link can never carry a password into chat.
export function validateOpenUrl(raw) {
  const text = String(raw ?? '').trim().replace(/^<|>$/g, '');
  if (!text || /\s/.test(text)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https?:\/\//i.test(text)) return null;
  const candidate = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  let url;
  try { url = new URL(candidate); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.')) return null;
  if (!/^[a-z0-9.-]+$/i.test(host) || host.startsWith('.') || host.endsWith('.')
    || host.includes('..')) return null;
  return url.toString();
}

// --- Intent router ---
const cleanArg = (value) => String(value ?? '').trim()
  .replace(/^[:"']+|[?!.]+$/g, '').trim();

export function parseJarvisIntent(rawText) {
  let text = String(rawText ?? '').trim().replace(/\s+/g, ' ');
  // Vocative: "jarvis, weather in LA" / "hey friday what time is it".
  text = text.replace(/^(?:hey|hi|hello|ok|okay)?\s*(?:jarvis|friday)\b[\s,:-]*/i, '').trim();
  const lower = text.toLowerCase().replace(/[?!.]+$/, '').trim();
  if (!lower || /^(help|what can you do|commands|menu|options)$/.test(lower)) {
    return { intent: 'help' };
  }
  if (/^(hi|hello|hey|yo|good (morning|afternoon|evening)|greetings|sup)$/.test(lower)) {
    return { intent: 'greeting' };
  }
  let m = lower.match(/^(?:switch (?:to|persona to)|be|become|persona|use)\s+(jarvis|friday)$/);
  if (m) return { intent: 'persona', persona: m[1] };

  // Todo / remember.
  m = text.match(/^todo\s+(?:add|new)\s+(.+)$/i)
    ?? text.match(/^add\s+(.+?)\s+to\s+(?:my\s+)?(?:todo|to-do)(?:\s+list)?$/i)
    ?? text.match(/^remember\s+(?:(?:to|that)\s+)?(.+)$/i);
  if (m && !/^remember\s+(?:me|that\s+in)\b/i.test(text)) {
    return { intent: 'todo-add', text: cleanArg(m[1]) };
  }
  if (/^(?:todo\s+(?:list|show)|(?:list|show)\s+(?:my\s+)?(?:todos?|to-dos?))(?:\s+(\d+))?$/i.test(lower)
    || /^(?:my\s+)?(?:todos?|to-do list|todo list)$/.test(lower)
    || /^what(?:'s| is) on my (?:todo|to-do)(?: list)?$/.test(lower)) {
    const page = Number(lower.match(/(\d+)$/)?.[1] ?? 1);
    return { intent: 'todo-list', page: Number.isFinite(page) && page > 0 ? page : 1 };
  }
  m = lower.match(/^(?:todo\s+)?(?:done|complete|finish|check)\s+#?(\d+)$/)
    ?? lower.match(/^mark\s+(?:todo\s+)?#?(\d+)\s+(?:as\s+)?(?:done|complete)$/);
  if (m) return { intent: 'todo-done', id: Number(m[1]) };
  m = lower.match(/^(?:todo\s+)?(?:remove|delete|drop)\s+#?(\d+)$/);
  if (m) return { intent: 'todo-remove', id: Number(m[1]) };
  m = lower.match(/^(?:todo\s+)?clear(?:\s+(all|done|completed))?$/);
  if ((m && lower.includes('todo')) || /^clear\s+(?:my\s+)?(?:todos?|to-dos?)(?:\s+(all|done|completed))?$/.test(lower)) {
    const scope = (lower.match(/\b(all|done|completed)\b/)?.[1] === 'all') ? 'all' : 'done';
    return { intent: 'todo-clear', scope };
  }

  // Reminders.
  if (/^(?:my\s+)?reminders?(?:\s+list)?$/.test(lower) || /^list\s+reminders?$/.test(lower)) {
    return { intent: 'remind-list' };
  }
  m = lower.match(/^(?:remind(?:er)?\s+)?(?:cancel|remove|delete)\s+(?:reminder\s+)?#?(\d+)$/);
  if (m && lower.includes('remind')) return { intent: 'remind-cancel', id: Number(m[1]) };
  m = text.match(/^remind\s+me\s+in\s+(.+?)\s+to\s+(.+)$/i)
    ?? text.match(/^remind\s+me\s+to\s+(.+?)\s+in\s+(.+)$/i);
  if (m) {
    // First form: duration then task. Second: task then duration.
    const firstIsDuration = parseDurationMs(m[1]) !== null;
    const durationText = firstIsDuration ? m[1] : m[2];
    const task = firstIsDuration ? m[2] : m[1];
    return {
      intent: 'remind', durationMs: parseDurationMs(durationText),
      durationText: durationText.trim(), text: cleanArg(task),
    };
  }
  m = text.match(/^remind\s+me\s+(tomorrow)\s+(?:to\s+)?(.+)$/i);
  if (m) {
    return {
      intent: 'remind', durationMs: parseDurationMs('tomorrow'),
      durationText: 'tomorrow', text: cleanArg(m[2]),
    };
  }
  if (/^remind\b/i.test(text)) return { intent: 'remind', durationMs: null, text: '' };

  // Time / date.
  m = text.match(/^(?:what(?:'s| is) (?:the )?(?:time|date)(?: is it)?|what time is it|current time|time|date)(?:\s+(?:in|at|for)\s+(.+))?$/i);
  if (m) return { intent: 'time', place: m[1] ? cleanArg(m[1]) : null };

  // Weather.
  m = text.match(/^(?:what(?:'s| is) (?:the )?)?(?:weather|temperature|forecast)(?:\s+(?:in|at|for)\s+(.+))?$/i)
    ?? text.match(/^how(?:'s| is) (?:the )?weather(?:\s+(?:in|at|for)\s+(.+))?$/i);
  if (m) return { intent: 'weather', place: m[1] ? cleanArg(m[1]) : null };

  // Dictionary / spelling (before Wikipedia's "what is").
  m = text.match(/^(?:define|definition of|meaning of|what does)\s+(.+?)(?:\s+mean)?$/i)
    ?? text.match(/^how do you spell\s+(.+)$/i);
  if (m) return { intent: 'define', word: cleanArg(m[1]).split(/\s+/)[0].toLowerCase() };

  // News / joke.
  m = text.match(/^(?:latest\s+)?(?:news|headlines)(?:\s+(?:about|on|for)\s+(.+))?$/i)
    ?? text.match(/^what(?:'s| is) (?:the )?(?:latest\s+)?news(?:\s+(?:about|on|for)\s+(.+))?$/i);
  if (m) return { intent: 'news', topic: m[1] ? cleanArg(m[1]) : null };
  if (/^(?:tell me\s+)?(?:a\s+)?joke$/.test(lower) || lower === 'make me laugh') {
    return { intent: 'joke' };
  }

  // YouTube / Maps / open / web search links.
  m = text.match(/^(?:search\s+)?youtube(?:\s+search)?\s+(?:for\s+)?(.+)$/i)
    ?? text.match(/^search\s+(?:on\s+)?youtube\s+for\s+(.+)$/i)
    ?? text.match(/^play\s+(.+?)\s+on\s+youtube$/i);
  if (m) return { intent: 'youtube', query: cleanArg(m[1]) };
  m = text.match(/^(?:google\s+)?maps?\s+(?:search\s+)?(?:for\s+|of\s+)?(.+)$/i)
    ?? text.match(/^directions\s+to\s+(.+)$/i)
    ?? text.match(/^where\s+is\s+(.+?)\s+on\s+(?:the\s+)?map$/i);
  if (m) return { intent: 'maps', query: cleanArg(m[1]) };
  m = text.match(/^(?:open|go to|visit|launch)\s+(?:website\s+)?(.+)$/i);
  if (m) return { intent: 'open', target: cleanArg(m[1]) };
  m = text.match(/^(?:search|google)(?:\s+for)?\s+(.+)$/i);
  if (m) return { intent: 'search', query: cleanArg(m[1]) };

  // Wikipedia (explicit, then who/what/tell-me-about).
  m = text.match(/^(?:wikipedia|wiki)\s+(?:search\s+)?(?:for\s+)?(.+)$/i)
    ?? text.match(/^(?:who is|who was|what is|what was|tell me about)\s+(.+)$/i);
  if (m) return { intent: 'wikipedia', query: cleanArg(m[1]) };

  return { intent: 'unknown', text };
}

// --- Help / greeting copy ---
export function jarvisHelpSpec(persona) {
  return {
    title: persona.name,
    description: `${persona.greeting} Just say my name — \`rnk weather in Los Angeles\` — no prefix needed. \`jarvis ...\`, /jarvis ask, and ,jarvis <ask> work too.`,
    fields: [
      { name: 'Time & weather', value: '`rnk what time is it in London` · `rnk weather in Los Angeles`' },
      { name: 'Look things up', value: '`rnk who is Ada Lovelace` · `rnk define serendipity` · `rnk news` · `rnk joke`' },
      { name: 'Todo & reminders', value: '`rnk remember to buy milk` · `rnk todo list` · `rnk remind me in 10m to stretch`' },
      { name: 'Links', value: '`rnk youtube lofi beats` · `rnk maps Eiffel Tower` · `rnk open example.com`' },
      { name: 'Persona', value: '`rnk switch to friday` — greeting only, saved per user' },
    ],
  };
}

// --- Time ---
const TIMEZONE_ALIASES = Object.freeze({
  utc: 'UTC', gmt: 'UTC', london: 'Europe/London', paris: 'Europe/Paris',
  berlin: 'Europe/Berlin', madrid: 'Europe/Madrid', rome: 'Europe/Rome',
  dubai: 'Asia/Dubai', tokyo: 'Asia/Tokyo', sydney: 'Australia/Sydney',
  'new york': 'America/New_York', nyc: 'America/New_York',
  chicago: 'America/Chicago', denver: 'America/Denver',
  'los angeles': 'America/Los_Angeles', la: 'America/Los_Angeles',
  'san francisco': 'America/Los_Angeles', seattle: 'America/Los_Angeles',
  toronto: 'America/Toronto', vancouver: 'America/Vancouver',
  'mexico city': 'America/Mexico_City', 'sao paulo': 'America/Sao_Paulo',
  mumbai: 'Asia/Kolkata', delhi: 'Asia/Kolkata', karachi: 'Asia/Karachi',
  singapore: 'Asia/Singapore', 'hong kong': 'Asia/Hong_Kong',
  seoul: 'Asia/Seoul', beijing: 'Asia/Shanghai', shanghai: 'Asia/Shanghai',
  auckland: 'Pacific/Auckland', honolulu: 'Pacific/Honolulu',
  anchorage: 'America/Anchorage', phoenix: 'America/Phoenix',
  atlanta: 'America/New_York', miami: 'America/New_York',
  dallas: 'America/Chicago', houston: 'America/Chicago',
});
export function validJarvisTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
export function resolveTimezone(place) {
  if (!place) return JARVIS_DEFAULT_TIMEZONE;
  const raw = String(place).trim();
  if (validJarvisTimezone(raw)) return raw;
  const alias = TIMEZONE_ALIASES[raw.toLowerCase()];
  return alias ?? null;
}
export function formatTimeInZone(now, timeZone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  }).format(now);
}

async function geocodePlace(place, options) {
  const url = 'https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name='
    + encodeURIComponent(place);
  const { ok, json } = await fetchJarvisJson(url, { ...options, cacheTtlMs: 3_600_000 });
  const hit = ok ? json?.results?.[0] : null;
  if (!hit) return null;
  return {
    name: hit.name, admin1: hit.admin1 ?? null, country: hit.country ?? null,
    latitude: hit.latitude, longitude: hit.longitude, timezone: hit.timezone ?? null,
  };
}
const placeLabel = (place) => [place.name, place.admin1, place.country]
  .filter(Boolean).join(', ');

async function timeSpec(intent, { now, fetchFn }) {
  let zone = resolveTimezone(intent.place);
  let label = intent.place ?? zone;
  if (!zone && intent.place) {
    const place = await geocodePlace(intent.place, { fetchFn, now: now.getTime() })
      .catch(() => null);
    if (place?.timezone && validJarvisTimezone(place.timezone)) {
      zone = place.timezone;
      label = placeLabel(place);
    }
  }
  if (!zone) {
    return {
      title: 'Time',
      description: `I don't know the timezone for "${intent.place}". `
        + 'Try a city (London, Tokyo) or an IANA zone like Europe/London.',
    };
  }
  return {
    title: 'Time',
    description: formatTimeInZone(now, zone),
    fields: [{ name: 'Timezone', value: `${label} (${zone})` }],
  };
}

// --- Weather (Open-Meteo, no key) ---
const WEATHER_CODES = Object.freeze({
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Rime fog', 51: 'Light drizzle', 53: 'Drizzle',
  55: 'Dense drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain',
  67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow',
  77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Violent showers',
  85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorm',
  96: 'Thunderstorm with hail', 99: 'Thunderstorm with hail',
});
export const weatherCodeLabel = (code) => WEATHER_CODES[code] ?? 'Unknown conditions';
const toF = (c) => Math.round((c * 9) / 5 + 32);
const round1 = (n) => Math.round(Number(n) * 10) / 10;

export function shapeWeather(place, forecast) {
  const current = forecast?.current ?? {};
  const daily = forecast?.daily ?? {};
  const fields = [
    {
      name: 'Now',
      value: `${round1(current.temperature_2m)}°C (${toF(current.temperature_2m)}°F) · `
        + `${weatherCodeLabel(current.weather_code)} · feels like `
        + `${round1(current.apparent_temperature)}°C (${toF(current.apparent_temperature)}°F)`,
    },
  ];
  if (daily.temperature_2m_max?.[0] !== undefined) {
    fields.push({
      name: 'Today',
      value: `High ${round1(daily.temperature_2m_max[0])}°C (${toF(daily.temperature_2m_max[0])}°F) · `
        + `Low ${round1(daily.temperature_2m_min[0])}°C (${toF(daily.temperature_2m_min[0])}°F)`,
    });
  }
  if (current.relative_humidity_2m !== undefined) {
    fields.push({ name: 'Humidity', value: `${current.relative_humidity_2m}%`, inline: true });
  }
  if (current.wind_speed_10m !== undefined) {
    fields.push({ name: 'Wind', value: `${round1(current.wind_speed_10m)} km/h`, inline: true });
  }
  fields.push({ name: 'Source', value: '[Open-Meteo](https://open-meteo.com/)' });
  return { title: `Weather — ${placeLabel(place)}`, fields };
}

async function weatherSpec(intent, { now, fetchFn }) {
  if (!intent.place) {
    return {
      title: 'Weather',
      description: 'Which city? Try `,jarvis weather in Los Angeles`.',
    };
  }
  const placeQuery = { la: 'Los Angeles', nyc: 'New York' }[intent.place.toLowerCase()]
    ?? intent.place;
  const place = await geocodePlace(placeQuery, { fetchFn, now: now.getTime() });
  if (!place) {
    return { title: 'Weather', description: `I couldn't find a place called "${intent.place}".` };
  }
  const url = 'https://api.open-meteo.com/v1/forecast?current=temperature_2m,'
    + 'apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m'
    + '&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto'
    + `&latitude=${place.latitude}&longitude=${place.longitude}`;
  const { ok, json } = await fetchJarvisJson(url,
    { fetchFn, now: now.getTime(), cacheTtlMs: 600_000 });
  if (!ok || !json?.current) {
    return { title: 'Weather', description: 'Weather service is unavailable right now. Try again shortly.' };
  }
  return shapeWeather(place, json);
}

// --- Wikipedia (REST summary, search fallback) ---
export function shapeWikipedia(summary) {
  const title = summary?.title ?? 'Wikipedia';
  const extract = String(summary?.extract ?? '').trim();
  const pageUrl = summary?.content_urls?.desktop?.page
    ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(String(title).replace(/ /g, '_'))}`;
  return {
    title,
    description: extract.length > 900 ? `${extract.slice(0, 897)}...` : extract,
    fields: [{ name: 'Source', value: `[Wikipedia](${pageUrl})` }],
  };
}

async function wikipediaSpec(intent, { now, fetchFn }) {
  const options = { fetchFn, now: now.getTime(), cacheTtlMs: 3_600_000 };
  const summaryUrl = (title) => 'https://en.wikipedia.org/api/rest_v1/page/summary/'
    + encodeURIComponent(String(title).replace(/ /g, '_'));
  let { ok, json } = await fetchJarvisJson(summaryUrl(intent.query), options);
  if (!ok || !json?.extract || json.type === 'disambiguation') {
    const searchUrl = 'https://en.wikipedia.org/w/api.php?action=opensearch&limit=1&format=json&search='
      + encodeURIComponent(intent.query);
    const search = await fetchJarvisJson(searchUrl, options);
    const found = search.ok ? search.json?.[1]?.[0] : null;
    if (found && found.toLowerCase() !== intent.query.toLowerCase()) {
      ({ ok, json } = await fetchJarvisJson(summaryUrl(found), options));
    }
  }
  if (!ok || !json?.extract) {
    return {
      title: 'Wikipedia',
      description: `No Wikipedia article found for "${intent.query}".`,
    };
  }
  return shapeWikipedia(json);
}

// --- Dictionary + spell suggestion ---
export function shapeDefine(entry) {
  const fields = [];
  for (const meaning of (entry?.meanings ?? []).slice(0, 3)) {
    const definitions = (meaning.definitions ?? []).slice(0, 2)
      .map((d) => d.definition).filter(Boolean);
    if (!definitions.length) continue;
    const example = meaning.definitions?.find((d) => d.example)?.example;
    fields.push({
      name: meaning.partOfSpeech ?? 'definition',
      value: definitions.join('\n') + (example ? `\nExample: ${example}` : ''),
    });
  }
  const phonetic = entry?.phonetic
    ?? entry?.phonetics?.find((p) => p.text)?.text ?? null;
  return {
    title: entry?.word ?? 'Definition',
    description: phonetic ?? undefined,
    fields: [...fields,
      { name: 'Source', value: '[dictionaryapi.dev](https://dictionaryapi.dev/)' }],
  };
}

async function defineSpec(intent, { now, fetchFn }) {
  const options = { fetchFn, now: now.getTime(), cacheTtlMs: 3_600_000 };
  const lookup = async (word) => {
    const { ok, json } = await fetchJarvisJson(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`, options);
    return ok && Array.isArray(json) && json[0] ? json[0] : null;
  };
  const entry = await lookup(intent.word);
  if (entry) return shapeDefine(entry);
  // Spell suggestion via Datamuse (no key), then define the suggestion.
  const { ok, json } = await fetchJarvisJson(
    `https://api.datamuse.com/sug?s=${encodeURIComponent(intent.word)}&max=5`, options);
  const suggestions = ok && Array.isArray(json)
    ? json.map((s) => s.word).filter((w) => w && w !== intent.word) : [];
  if (suggestions.length) {
    const suggested = await lookup(suggestions[0]);
    if (suggested) {
      const spec = shapeDefine(suggested);
      spec.description = `No entry for "${intent.word}". Did you mean **${suggestions[0]}**?`
        + (spec.description ? `\n${spec.description}` : '');
      return spec;
    }
    return {
      title: 'Definition',
      description: `No entry for "${intent.word}". Did you mean: ${suggestions.join(', ')}?`,
    };
  }
  return { title: 'Definition', description: `No dictionary entry found for "${intent.word}".` };
}

// --- News (public RSS, minimal XML parse) ---
const decodeEntities = (value) => String(value ?? '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/<[^>]+>/g, '').trim();

export function parseRssItems(xml, limit = 5) {
  const items = [];
  for (const match of String(xml ?? '').matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = match[1];
    const pick = (tag) => decodeEntities(
      block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? '');
    const title = pick('title');
    const link = pick('link');
    if (!title || !/^https?:\/\//.test(link)) continue;
    items.push({ title, link, pubDate: pick('pubDate') || null });
    if (items.length >= limit) break;
  }
  return items;
}

export function shapeNews(items, topic = null) {
  return {
    title: topic ? `News — ${topic}` : 'Top headlines',
    fields: items.map((item) => ({
      name: item.title.slice(0, 256),
      value: `[Read](${item.link})${item.pubDate ? ` · ${item.pubDate}` : ''}`,
    })),
  };
}

async function newsSpec(intent, { now, fetchFn }) {
  const url = intent.topic
    ? 'https://news.google.com/rss/search?hl=en-US&gl=US&ceid=US:en&q='
      + encodeURIComponent(intent.topic)
    : 'https://feeds.bbci.co.uk/news/rss.xml';
  const { ok, text } = await fetchJarvisText(url,
    { fetchFn, now: now.getTime(), cacheTtlMs: 600_000 });
  const items = ok ? parseRssItems(text, 5) : [];
  if (!items.length) {
    return { title: 'News', description: 'News feed is unavailable right now. Try again shortly.' };
  }
  const spec = shapeNews(items, intent.topic);
  spec.fields.push({
    name: 'Source',
    value: intent.topic ? 'Google News RSS' : '[BBC News](https://www.bbc.com/news)',
  });
  return spec;
}

// --- Joke ---
const LOCAL_JOKES = Object.freeze([
  { setup: 'Why do programmers prefer dark mode?', punchline: 'Because light attracts bugs.' },
  { setup: 'Why did the scarecrow win an award?', punchline: 'Because he was outstanding in his field.' },
  { setup: 'What do you call a fish without eyes?', punchline: 'A fsh.' },
  { setup: 'Why did the math book look so sad?', punchline: 'Because it had too many problems.' },
]);
export function shapeJoke(joke) {
  return {
    title: 'Joke',
    description: `${joke.setup}\n\n${joke.punchline}`,
  };
}
async function jokeSpec({ fetchFn, rng = Math.random }) {
  const { ok, json } = await fetchJarvisJson(
    'https://official-joke-api.appspot.com/random_joke', { fetchFn });
  if (ok && json?.setup && json?.punchline) return shapeJoke(json);
  return shapeJoke(LOCAL_JOKES[Math.floor(rng() * LOCAL_JOKES.length) % LOCAL_JOKES.length]);
}

// --- Todo ---
export function todoListSpec(guildId, userId, page = 1) {
  const total = countJarvisTodos(guildId, userId);
  const pages = Math.max(1, Math.ceil(total / JARVIS_TODO_PAGE_SIZE));
  const current = Math.min(Math.max(1, Math.trunc(page) || 1), pages);
  const rows = listJarvisTodos(guildId, userId, {
    limit: JARVIS_TODO_PAGE_SIZE, offset: (current - 1) * JARVIS_TODO_PAGE_SIZE,
  });
  if (!rows.length) {
    return {
      title: 'Todo',
      description: 'Nothing saved. Add one with `,jarvis remember to buy milk`.',
    };
  }
  return {
    title: pages > 1 ? `Todo (${current}/${pages})` : 'Todo',
    fields: rows.map((row) => ({
      name: `#${row.id}${row.done ? ' (done)' : ''}`,
      value: row.text,
    })),
    description: pages > 1
      ? `Page ${current} of ${pages} — \`,jarvis todo list ${current + 1}\` for the next page.`
      : undefined,
  };
}

function todoAddSpec(guildId, userId, rawText) {
  const text = String(rawText ?? '').trim().slice(0, 200);
  if (!text) return { title: 'Todo', description: 'What should I remember? Try `,jarvis remember to buy milk`.' };
  const open = countJarvisTodos(guildId, userId, { openOnly: true });
  if (open >= JARVIS_MAX_OPEN_TODOS) {
    return {
      title: 'Todo',
      description: `You already have ${JARVIS_MAX_OPEN_TODOS} open todos. Finish or clear some first.`,
    };
  }
  const row = addJarvisTodo(guildId, userId, text);
  return { title: 'Todo saved', description: `#${row.id} — ${row.text}` };
}

// --- Reminders ---
export function reminderListSpec(guildId, userId) {
  const rows = listJarvisReminders(guildId, userId);
  if (!rows.length) {
    return {
      title: 'Reminders',
      description: 'No pending reminders. Set one with `,jarvis remind me in 10m to stretch`.',
    };
  }
  return {
    title: 'Reminders',
    fields: rows.slice(0, 10).map((row) => ({
      name: `#${row.id} — <t:${Math.floor(row.due_at / 1000)}:R>`,
      value: row.text,
    })),
  };
}

function remindSpec(guildId, userId, channelId, intent, now) {
  if (!intent.durationMs || !intent.text) {
    return {
      title: 'Reminder',
      description: 'Try `rnk remind me in 10m to stretch` '
        + '(10m, 2h, 1d, 1h30m — between 10 seconds and a year).',
    };
  }
  const row = addJarvisReminder(guildId, userId, channelId,
    String(intent.text).slice(0, 200), now.getTime() + intent.durationMs);
  return {
    title: 'Reminder set',
    description: `#${row.id} — ${row.text}\n<t:${Math.floor(row.due_at / 1000)}:F> (<t:${Math.floor(row.due_at / 1000)}:R>)`,
  };
}

// --- Link intents ---
function linkSpec(title, label, url, note = null) {
  return {
    title,
    description: note ?? undefined,
    fields: [{ name: label, value: url }],
  };
}

// --- Main entry: one ask -> { intent, spec } ---
// ctx: { guildId, userId, channelId, guild, client, now, fetchFn, rng,
//        rateLimit (false to skip, for tests), log (false to skip) }
export async function handleJarvisAsk(rawText, ctx = {}) {
  const {
    guildId, userId, channelId = null, guild = null, client = null,
    now = new Date(), fetchFn = globalThis.fetch, rng = Math.random,
  } = ctx;
  const persona = personaFor(guildId, userId);
  const intent = parseJarvisIntent(rawText);
  const finish = (spec) => {
    if (guild && ctx.log !== false) {
      // Intent name only — never the ask text.
      logEvent(client, guild, 'jarvis', {
        title: 'Jarvis ask',
        summary: `Jarvis handled a **${intent.intent}** ask in **${guild.name ?? 'this server'}**.`,
        action: `jarvis:${intent.intent}`,
        actorId: userId,
        dbOnly: true,
      });
    }
    return { intent: intent.intent, persona, spec };
  };

  if (ctx.rateLimit !== false) {
    const limit = checkJarvisRateLimit(userId, now.getTime());
    if (!limit.ok) {
      const seconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
      return finish({
        title: persona.name,
        description: `Easy there — too many asks. Try again in ${seconds}s.`,
      });
    }
  }

  try {
    switch (intent.intent) {
      case 'help': return finish(jarvisHelpSpec(persona));
      case 'greeting':
        return finish({
          title: persona.name,
          description: `${persona.greeting} Try \`rnk help\` for what I can do.`,
        });
      case 'persona': {
        const next = setPersona(userId, intent.persona);
        return finish({
          title: next.name,
          description: `${next.greeting} Persona saved — greetings come from ${next.name} now.`,
        });
      }
      case 'time': return finish(await timeSpec(intent, { now, fetchFn }));
      case 'weather': return finish(await weatherSpec(intent, { now, fetchFn }));
      case 'wikipedia': return finish(await wikipediaSpec(intent, { now, fetchFn }));
      case 'define': return finish(await defineSpec(intent, { now, fetchFn }));
      case 'news': return finish(await newsSpec(intent, { now, fetchFn }));
      case 'joke': return finish(await jokeSpec({ fetchFn, rng }));
      case 'todo-add': return finish(todoAddSpec(guildId, userId, intent.text));
      case 'todo-list': return finish(todoListSpec(guildId, userId, intent.page));
      case 'todo-done': {
        const row = setJarvisTodoDone(guildId, userId, intent.id, true);
        return finish(row
          ? { title: 'Todo done', description: `#${row.id} — ${row.text}` }
          : { title: 'Todo', description: `No todo #${intent.id} on your list.` });
      }
      case 'todo-remove': {
        const removed = removeJarvisTodo(guildId, userId, intent.id);
        return finish({
          title: 'Todo',
          description: removed ? `Removed #${intent.id}.` : `No todo #${intent.id} on your list.`,
        });
      }
      case 'todo-clear': {
        const removed = clearJarvisTodos(guildId, userId, intent.scope);
        return finish({
          title: 'Todo',
          description: removed
            ? `Cleared ${removed} ${intent.scope === 'all' ? '' : 'completed '}todo${removed === 1 ? '' : 's'}.`
            : 'Nothing to clear.',
        });
      }
      case 'remind': return finish(remindSpec(guildId, userId, channelId, intent, now));
      case 'remind-list': return finish(reminderListSpec(guildId, userId));
      case 'remind-cancel': {
        const removed = cancelJarvisReminder(guildId, userId, intent.id);
        return finish({
          title: 'Reminders',
          description: removed ? `Cancelled reminder #${intent.id}.` : `No pending reminder #${intent.id}.`,
        });
      }
      case 'youtube':
        return finish(linkSpec('YouTube', intent.query,
          `https://www.youtube.com/results?search_query=${encodeURIComponent(intent.query)}`));
      case 'maps':
        return finish(linkSpec('Maps', intent.query,
          `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(intent.query)}`));
      case 'search':
        return finish(linkSpec('Search', intent.query,
          `https://www.google.com/search?q=${encodeURIComponent(intent.query)}`));
      case 'open': {
        const url = validateOpenUrl(intent.target);
        return finish(url
          ? linkSpec('Open', url, url)
          : {
            title: 'Open',
            description: `"${intent.target}" isn't a website I can open. `
              + 'Use a domain or an http/https link, like `rnk open example.com`.',
          });
      }
      default:
        return finish({
          title: persona.name,
          description: `${persona.greeting} I didn't catch that. `
            + 'Try `rnk help` — time, weather, Wikipedia, definitions, news, '
            + 'jokes, todos, reminders, and links.',
        });
    }
  } catch (error) {
    // Network/API failures stay a clean reply, never a stack in chat.
    console.error('[jarvis]', {
      guildId, userId, intent: intent.intent, outcome: 'failed',
      error: error?.message ?? 'unknown',
    });
    return finish({
      title: persona.name,
      description: 'That service is unavailable right now. Try again shortly.',
    });
  }
}

export const jarvisEmbed = (spec) => makeEmbed(null, spec);

// --- Reminder delivery service (restart-safe: due rows live in DB) ---
export async function deliverDueReminders(client, now = Date.now()) {
  const due = listDueJarvisReminders(now);
  let delivered = 0;
  for (const row of due) {
    const embed = makeEmbed(null, {
      title: 'Reminder',
      description: row.text,
    });
    let sent = false;
    // DM first; channel ping as fallback (DMs closed, user left, ...).
    const user = await client?.users?.fetch?.(row.user_id).catch(() => null);
    if (user?.send) {
      sent = await user.send({ embeds: [embed], allowedMentions: { parse: [] } })
        .then(() => true).catch(() => false);
    }
    if (!sent && row.channel_id) {
      const guild = client?.guilds?.cache?.get?.(row.guild_id) ?? null;
      const channel = guild?.channels?.cache?.get?.(row.channel_id)
        ?? await guild?.channels?.fetch?.(row.channel_id).catch(() => null);
      if (channel?.send) {
        sent = await channel.send({
          content: `<@${row.user_id}>`,
          embeds: [embed],
          allowedMentions: { users: [row.user_id] },
        }).then(() => true).catch(() => false);
      }
    }
    // Mark done on delivery, or after 5 failed sweeps so a dead
    // reminder cannot retry forever. Undelivered rows stay due and
    // are retried next sweep / after a restart.
    if (markJarvisReminderDelivered(row.id, { delivered: sent, now })) delivered += 1;
    if (sent) {
      const guild = client?.guilds?.cache?.get?.(row.guild_id) ?? null;
      if (guild) {
        logEvent(client, guild, 'jarvis', {
          title: 'Reminder delivered',
          summary: `A Jarvis reminder was delivered in **${guild.name ?? 'this server'}**.`,
          action: 'jarvis:reminder-delivered',
          actorId: row.user_id,
          dbOnly: true,
        });
      }
    }
  }
  pruneJarvisReminders(now - 30 * 86_400_000);
  return { due: due.length, delivered };
}

let jarvisTimer = null;
export function startJarvisServices(client, { intervalMs = 30_000 } = {}) {
  if (jarvisTimer) return jarvisTimer;
  const sweep = () => {
    deliverDueReminders(client).catch((error) => {
      console.error('[jarvis]', { action: 'reminder-sweep', outcome: 'failed', error: error.message });
    });
  };
  sweep(); // restart-safe: anything due while the bot was down fires now
  jarvisTimer = setInterval(sweep, intervalMs);
  jarvisTimer.unref?.();
  return jarvisTimer;
}
export function stopJarvisServices() {
  if (jarvisTimer) clearInterval(jarvisTimer);
  jarvisTimer = null;
}
