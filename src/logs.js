import { getGuildSetting, getTagConfig, insertBotLog, listBotLogs, pruneBotLogs, setGuildSetting } from './database.js';
import { bleedPayload, personLabel } from './bleed.js';

// Per-guild log channel + per-category toggles (item 15). Categories:
// guard, roles, icon, milestones, backup, doctor, tag.
export const LOG_CATEGORIES = Object.freeze([
  'guard', 'roles', 'icon', 'milestones', 'backup', 'doctor', 'tag',
  'config', 'setup', 'voice', 'errors', 'system', 'commands',
]);
const DEFAULTS = Object.freeze({
  channelId: null,
  categories: Object.fromEntries(LOG_CATEGORIES.map((c) => [c, true])),
  retentionDays: 90,
  adminCommandLogging: true,
});

export function logSettings(guildId) {
  const saved = getGuildSetting(guildId, 'logs', null) ?? {};
  return {
    channelId: saved.channelId ?? getTagConfig(guildId)?.log_channel_id ?? null,
    categories: { ...DEFAULTS.categories, ...(saved.categories ?? {}) },
    retentionDays: saved.retentionDays ?? DEFAULTS.retentionDays,
    adminCommandLogging: saved.adminCommandLogging !== false,
  };
}
export function setLogSettings(guildId, patch) {
  const current = logSettings(guildId);
  const next = {
    channelId: patch.channelId !== undefined ? patch.channelId : current.channelId,
    categories: { ...current.categories, ...(patch.categories ?? {}) },
    retentionDays: patch.retentionDays !== undefined
      ? Math.min(3650, Math.max(1, Math.trunc(Number(patch.retentionDays) || 90))) : current.retentionDays,
    adminCommandLogging: patch.adminCommandLogging !== undefined
      ? Boolean(patch.adminCommandLogging) : current.adminCommandLogging,
  };
  return setGuildSetting(guildId, 'logs', next);
}

// Dedupe + burst aggregation so the owner/log is not spammed per event
// (e.g. a ticket bot creating channels). Identical events inside the window
// collapse; bursts flush as one embed summarizing N events.
export class EventAggregator {
  constructor({ windowMs = 12_000, maxItems = 10, onFlush } = {}) {
    this.windowMs = windowMs;
    this.maxItems = maxItems;
    this.onFlush = onFlush;
    this.buckets = new Map();
  }
  add(key, item) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { items: [], seen: new Map(), timer: null };
      this.buckets.set(key, bucket);
      bucket.timer = setTimeout(() => this.flush(key), this.windowMs);
      bucket.timer.unref?.();
    }
    const dedupeKey = item.dedupeKey ?? item.summary;
    if (bucket.seen.has(dedupeKey)) {
      bucket.seen.get(dedupeKey).count += 1;
    } else {
      const entry = { ...item, count: 1 };
      bucket.seen.set(dedupeKey, entry);
      bucket.items.push(entry);
    }
    if (bucket.items.length >= this.maxItems) this.flush(key);
    return bucket.items.length;
  }
  flush(key) {
    const bucket = this.buckets.get(key);
    if (!bucket) return null;
    clearTimeout(bucket.timer);
    this.buckets.delete(key);
    const payload = summarizeEvents(bucket.items);
    if (this.onFlush) Promise.resolve(this.onFlush(key, payload, bucket.items)).catch(() => {});
    return payload;
  }
  flushAll() {
    return [...this.buckets.keys()].map((key) => this.flush(key));
  }
}

export function summarizeEvents(items) {
  const total = items.reduce((sum, i) => sum + (i.count ?? 1), 0);
  if (items.length === 1 && total === 1) {
    return { title: items[0].title, summary: items[0].summary, fields: items[0].fields ?? [], alert: items[0].alert, total };
  }
  const lines = items.map((i) => `• ${i.summary}${i.count > 1 ? ` (×${i.count})` : ''}`);
  return {
    title: items[0].title,
    summary: `${total} events in **${items[0].guildName ?? 'this server'}**:\n${lines.join('\n')}`,
    fields: items[0].fields ?? [],
    alert: items.some((i) => i.alert),
    total,
  };
}

const logAggregator = new EventAggregator({
  windowMs: 12_000,
  onFlush: async (key, payload) => {
    const [guildId, category] = key.split(':');
    const pending = pendingLogs.get(key);
    pendingLogs.delete(key);
    if (!pending) return;
    const { client, guild } = pending;
    const settings = logSettings(guildId);
    const channelId = pending.channelId ?? settings.channelId;
    if (!channelId || settings.categories[category] === false) return;
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased()) return;
    const payloadMsg = {
      ...bleedPayload(client, {
        title: payload.title, summary: payload.summary, fields: payload.fields,
        alert: payload.alert, footer: guild.name,
      }),
      allowedMentions: { parse: [] },
    };
    // DB record already exists; retry transient channel failures once.
    await channel.send(payloadMsg).catch(async () => {
      await new Promise((r) => setTimeout(r, 2000));
      await channel.send(payloadMsg).catch(() => {});
    });
  },
});
const pendingLogs = new Map();

// --- Central logger: DB audit trail always, channel embed when configured ---
const SECRET_KEY = /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|authorization/i;
export function redactSecrets(value, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') {
    return value
      .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{27,}/g, '[redacted]')
      .replace(/(Bearer|Bot)\s+[A-Za-z0-9._-]+/gi, '$1 [redacted]');
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactSecrets(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 50)) {
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redactSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}

function labelOf(person, fallbackId) {
  if (person) return personLabel(person).replace(/\*\*/g, '');
  return fallbackId ? `<@${fallbackId}>` : null;
}

// Every subsystem logs through here. DB record is written even when no log
// channel is set or the category is toggled off for the channel (toggles
// control channel posting; the audit trail keeps everything). Never throws.
export function logEvent(client, guild, category, {
  title, summary, fields = [], alert = false, action = null,
  actor = null, actorId = null, target = null, targetId = null, details = null,
  channelId = null, dbOnly = false,
} = {}) {
  try {
    const cleanSummary = redactSecrets(String(summary ?? title ?? 'Event'));
    const cleanTitle = redactSecrets(String(title ?? category));
    insertBotLog({
      guildId: guild?.id ?? null,
      category,
      action: action ?? cleanTitle,
      actorId: actorId ?? actor?.id ?? actor?.user?.id ?? null,
      actorLabel: labelOf(actor, actorId),
      targetId: targetId ?? target?.id ?? target?.user?.id ?? null,
      targetLabel: labelOf(target, targetId),
      summary: cleanSummary,
      details: details ? redactSecrets(details) : (fields.length ? redactSecrets({ fields }) : null),
    });
  } catch (error) {
    console.error('[logger]', { category, action: 'db-write', outcome: 'failed', error: error.message });
  }
  if (!guild || dbOnly) return;
  const settings = logSettings(guild.id);
  // channelId overrides the general log channel for this event only (e.g.
  // tag adopt/drop logs go to the tag log channel); general bot logs keep
  // using their own settings.
  if (!(channelId ?? settings.channelId) || settings.categories[category] === false) return;
  const key = `${guild.id}:${category}`;
  pendingLogs.set(key, { client, guild, channelId });
  logAggregator.add(key, {
    title: redactSecrets(String(title ?? category)), summary: redactSecrets(String(summary ?? '')),
    fields, alert, guildName: guild.name, dedupeKey: `${title}|${summary}`,
  });
}

export function queryBotLogs(guildId, { category = null, page = 0, pageSize = 10 } = {}) {
  const safePage = Math.max(0, Math.trunc(Number(page) || 0));
  const { rows, total } = listBotLogs(guildId, {
    category: category && category !== 'all' ? category : null,
    limit: pageSize, offset: safePage * pageSize,
  });
  return { rows, total, page: safePage, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

export function pruneOldBotLogs(guildId = null, now = Date.now()) {
  // Retention is per-guild configurable; prune uses each guild's setting when
  // known, else the 90-day default. Global prune uses the default.
  const days = guildId ? (logSettings(guildId).retentionDays ?? 90) : 90;
  return pruneBotLogs(days * 24 * 60 * 60 * 1000, now);
}

const dmAggregator = new EventAggregator({
  windowMs: 12_000,
  onFlush: async (key, payload) => {
    const pending = pendingDms.get(key);
    pendingDms.delete(key);
    if (!pending) return;
    const { client, user, guild } = pending;
    await user.send({
      ...bleedPayload(client, {
        title: payload.title, summary: payload.summary, fields: payload.fields,
        alert: payload.alert, footer: guild?.name ?? null,
      }),
      allowedMentions: { parse: [] },
    }).catch(() => {});
  },
});
const pendingDms = new Map();

// Aggregated bleed-style DM (guard alerts etc). One embed per burst.
export function queueBleedDm(client, user, guild, { title, summary, fields = [], alert = true }) {
  if (!user) return;
  const key = `${guild?.id ?? 'dm'}:${user.id}`;
  pendingDms.set(key, { client, user, guild });
  dmAggregator.add(key, { title, summary, fields, alert, guildName: guild?.name, dedupeKey: `${title}|${summary}` });
}

// Immediate single bleed DM (welcome-back, milestones) — no plain text.
export async function sendBleedDm(client, user, guild, options) {
  if (!user) return false;
  try {
    await user.send({
      // Explicit footer: null means no footer (minimal DMs); only an
      // omitted footer falls back to the guild name.
      ...bleedPayload(client, {
        ...options,
        footer: options.footer !== undefined ? options.footer : guild?.name ?? null,
      }),
      allowedMentions: { parse: [] },
    });
    return true;
  } catch { return false; }
}

export function flushPendingLogsAndDms() {
  logAggregator.flushAll();
  dmAggregator.flushAll();
}
