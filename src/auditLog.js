// Shared audit-log reader (phase 12 add-on): how both guard layers
// establish WHO did something. Ported from jonahxk8/guard ("Wild")
// and merged with this bot's existing antinuke attribution, keeping
// whichever behavior is stricter/better in each dimension:
//
// Wild's approach (scripts/src/wild/role-guard.ts):
// - Event-first: GuildAuditLogEntryCreate for MemberRoleUpdate hands
//   the guard the entry itself (executor, target, $add changes,
//   reason). No polling for the common case.
// - Corroboration: fetchAuditLogs({type, limit: 50}) and match the
//   entry by id; failing that, best fuzzy match — same target,
//   overlapping added roles, timestamp within 60s — scored exact
//   added-set first, then most overlap, then closest timestamp. Two
//   equally good matches naming different executors are ambiguous:
//   fall back to the entry's own executor instead of guessing (a
//   guessed executor can DM/punish the wrong person). A candidate
//   executed by the bot itself is never corroboration (its own
//   grants are allowed by id; matching one would fail open).
// - Audit lag: if the entry is missing from the first page, re-read
//   once after 500ms. A fetch failure is not retried there; the
//   entry's own executor is used uncorroborated and the log says the
//   audit log could not be read. Unverifiable = fail closed.
// - Dedupe: handled entry IDs in a capped set (500, FIFO).
// - Startup sweep: last 10 minutes, 50/page, up to 3 pages, for
//   grants made while the bot was down.
// - No explicit rate-limit handling (discord.js REST queues/retries
//   internally; a surfaced fetch error just fails the read).
//
// This bot's old antinuke approach (src/vanityGuard.js):
// - Live-entry cache fed by GuildAuditLogEntryCreate (all actions),
//   checked before/each retry so a fast gateway event beats slow
//   REST visibility. Normalized entries dropped changes/reason.
// - auditActor retries fetchAuditLogs per action type (limit 50) at
//   [0, 800, 2000, 4000, 8000]ms; match = action + target (or
//   extra.channel.id) + window [eventTime-10s, now], closest wins.
//   No ambiguity handling: a tie could attribute to the wrong actor.
// - Unverified after retries = auto-revert (fail closed).
//
// Shared reader (this file), used by BOTH layers:
// - Event-first where an entry exists (protected layer), live-entry
//   cache for both, normalized entries now keep reason + $add/$remove
//   changes (bleed/greed attribution needs the reason).
// - Corroboration exactly as Wild (id, else fuzzy ≤60s with
//   exact/overlap/closest scoring, ambiguity never guesses, bot-self
//   candidates excluded), one 500ms re-read when missing.
// - Antinuke actor resolution keeps the old retry ladder
//   [0, 800, 2000, 4000, 8000]ms and tight [event-10s, now] window,
//   but a tied match naming different executors is now ambiguous
//   (keep retrying, then unverified = revert) instead of closest-wins
//   guessing. Stricter than both originals where they differed.
// - Rate limits: a 429 from fetchAuditLogs backs off for the
//   server-provided retry-after (capped, see below) and retries the
//   read, instead of failing it outright (Wild) or burning a whole
//   retry-ladder rung (old sniper). Other fetch failures still fail
//   the read; callers fail closed.
// - Dedupe: handled entry IDs, capped FIFO set, shared by triggers.
import { PermissionFlagsBits } from 'discord.js';

export const AUDIT_FETCH_LIMIT = 50;
export const AUDIT_REREAD_MS = 500;
export const AUDIT_FUZZY_WINDOW_MS = 60_000;
export const AUDIT_ACTOR_DELAYS = Object.freeze([0, 800, 2000, 4000, 8000]);
const AUDIT_CACHE_TTL_MS = 2 * 60_000;
const AUDIT_CACHE_MAX = 1000;
const HANDLED_MAX = 500;
// Cap a single 429 wait: blocking the guard for a long retry-after
// leaves an unauthorized grant standing; failing closed sooner is
// safer. discord.js normally absorbs 429s before they surface here.
const RATE_LIMIT_WAIT_CAP_MS = 2000;
const RATE_LIMIT_RETRIES = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Normalization -----------------------------------------------------

function roleIdsFromChanges(entry, key) {
  if (key === '$add' && Array.isArray(entry?.addedRoleIds)) {
    return entry.addedRoleIds.map(String);
  }
  if (key === '$remove' && Array.isArray(entry?.removedRoleIds)) {
    return entry.removedRoleIds.map(String);
  }
  const ids = new Set();
  const changes = entry?.changes;
  if (!Array.isArray(changes)) return [];
  for (const change of changes) {
    if (!change || typeof change !== 'object' || change.key !== key) continue;
    if (!Array.isArray(change.new)) continue;
    for (const value of change.new) {
      if (typeof value === 'string') ids.add(value);
      else if (value && typeof value.id === 'string') ids.add(value.id);
    }
  }
  return [...ids];
}

export function addedRoleIdsFromEntry(entry) {
  return roleIdsFromChanges(entry, '$add');
}
export function removedRoleIdsFromEntry(entry) {
  return roleIdsFromChanges(entry, '$remove');
}

export function normalizeAuditEntry(entry, guildId = null) {
  if (!entry) return null;
  if (entry.entryId !== undefined && entry.addedRoleIds !== undefined
    && entry.guildId !== undefined) {
    return entry; // already normalized
  }
  const executorId = entry.executorId ?? entry.executor?.id ?? null;
  const createdTimestamp = entry.createdTimestamp
    ?? (entry.createdAt ? new Date(entry.createdAt).getTime() : Date.now());
  return {
    guildId: guildId ?? entry.guildId ?? entry.guild?.id ?? null,
    id: entry.id ?? entry.entryId ?? null,
    entryId: entry.id ?? entry.entryId ?? null,
    action: entry.action,
    targetId: entry.targetId ?? entry.target?.id ?? null,
    extraChannelId: entry.extra?.channel?.id ?? entry.extraChannelId ?? null,
    executorId,
    reason: entry.reason ?? null,
    changes: Array.isArray(entry.changes) ? entry.changes : [],
    addedRoleIds: addedRoleIdsFromEntry(entry),
    removedRoleIds: removedRoleIdsFromEntry(entry),
    createdTimestamp,
    expiresAt: Date.now() + AUDIT_CACHE_TTL_MS,
    // Keep the raw entry for callers that need fields we do not copy.
    raw: entry.raw ?? entry,
  };
}

export function auditEntryTargetId(entry) {
  return entry?.targetId ?? entry?.target?.id ?? null;
}
export function auditEntryExecutorId(entry) {
  return entry?.executorId ?? entry?.executor?.id ?? null;
}
export function auditEntryTime(entry) {
  if (Number.isFinite(entry?.createdTimestamp)) return entry.createdTimestamp;
  if (entry?.createdAt) return new Date(entry.createdAt).getTime();
  return null;
}

// --- Live-entry cache (gateway events beat REST lag) -------------------

const auditEntryCache = new Map();

export function recordAuditEntry(entry, guild = null) {
  const guildId = typeof guild === 'string' ? guild : guild?.id ?? null;
  const normalized = normalizeAuditEntry(entry, guildId);
  if (!normalized?.guildId || !normalized.executorId) return null;
  const key = normalized.entryId
    ? `${normalized.guildId}:${normalized.entryId}`
    : `${normalized.guildId}:${normalized.action}:${normalized.targetId}:${normalized.createdTimestamp}:${normalized.executorId}`;
  auditEntryCache.set(key, normalized);
  if (auditEntryCache.size > AUDIT_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of auditEntryCache) if (v.expiresAt <= now) auditEntryCache.delete(k);
    while (auditEntryCache.size > AUDIT_CACHE_MAX) {
      auditEntryCache.delete(auditEntryCache.keys().next().value);
    }
  }
  return normalized;
}

export function clearAuditEntryCache() {
  auditEntryCache.clear();
}

export function cachedAuditEntries(guildId) {
  const now = Date.now();
  const entries = [];
  for (const [key, entry] of auditEntryCache) {
    if (entry.expiresAt <= now) { auditEntryCache.delete(key); continue; }
    if (entry.guildId === guildId) entries.push(entry);
  }
  return entries;
}

// --- Handled-entry dedupe (Wild: capped FIFO set) ----------------------

const handledEntryIds = new Set();

// Returns true when this entry was already handled (skip it).
export function markAuditEntryHandled(entryId) {
  if (!entryId) return false;
  if (handledEntryIds.has(entryId)) return true;
  handledEntryIds.add(entryId);
  while (handledEntryIds.size > HANDLED_MAX) {
    handledEntryIds.delete(handledEntryIds.values().next().value);
  }
  return false;
}

export function clearHandledAuditEntries() {
  handledEntryIds.clear();
}

// --- Matching ------------------------------------------------------------

// Detailed pure matcher. Options:
// - windowBeforeMs (default 10s, antinuke) / the window end is `now`
//   (pass eventTime+60s for Wild's ±60s fuzzy window).
// - addedRoleIds: require overlapping $add roles and score
//   exact-set > overlap > closest (Wild). Without it, closest wins
//   (antinuke action+target matching).
// - botId + excludeBotExecutor: bot-self candidates never match
//   (corroboration). allowBotTieWin: member-update locate path only,
//   a bot/human tie resolves to the bot (its grants never revert).
// - excludeEntryId: skip the entry being corroborated.
// Returns { entry, ambiguous }: ambiguous means equally good matches
// named different executors — entry is null, never guess.
export function matchAuditEntryDetailed(entries, actions, targetId, eventTime, now = Date.now(), {
  windowBeforeMs = 10_000,
  addedRoleIds = null,
  botId = null,
  excludeBotExecutor = false,
  allowBotTieWin = false,
  excludeEntryId = null,
} = {}) {
  const wanted = new Set(Array.isArray(actions) ? actions : [actions]);
  const wantedRoles = addedRoleIds ? new Set(addedRoleIds.map(String)) : null;
  let best = null;
  let ambiguous = false;
  for (const raw of entries ?? []) {
    const entry = normalizeAuditEntry(raw, raw?.guildId ?? null);
    if (!entry?.executorId || !wanted.has(entry.action)) continue;
    if (excludeEntryId && entry.entryId === excludeEntryId) continue;
    if (entry.targetId !== targetId && entry.extraChannelId !== targetId) continue;
    if (excludeBotExecutor && botId && entry.executorId === botId) continue;
    if (!(entry.createdTimestamp >= eventTime - windowBeforeMs
      && entry.createdTimestamp <= now)) continue;
    let exact = false;
    let overlap = 0;
    if (wantedRoles) {
      const candidateAdded = entry.addedRoleIds ?? [];
      overlap = candidateAdded.filter((id) => wantedRoles.has(id)).length;
      if (!overlap) continue;
      exact = candidateAdded.length === wantedRoles.size
        && candidateAdded.every((id) => wantedRoles.has(id));
    }
    const score = {
      entry, exact, overlap,
      deltaMs: Math.abs(entry.createdTimestamp - eventTime),
      createdTimestamp: entry.createdTimestamp,
    };
    if (!best) { best = score; ambiguous = false; continue; }
    const better = wantedRoles
      ? (score.exact && !best.exact)
        || (score.exact === best.exact && score.overlap > best.overlap)
        || (score.exact === best.exact && score.overlap === best.overlap
          && score.deltaMs < best.deltaMs)
      : score.deltaMs < best.deltaMs;
    const tied = (wantedRoles
      ? score.exact === best.exact && score.overlap === best.overlap
        && score.deltaMs === best.deltaMs
      : score.deltaMs === best.deltaMs)
      && score.entry.executorId !== best.entry.executorId;
    if (better) { best = score; ambiguous = false; }
    else if (tied) {
      if (allowBotTieWin && botId
        && (score.entry.executorId === botId) !== (best.entry.executorId === botId)) {
        if (score.entry.executorId === botId) best = score;
      } else ambiguous = true;
    }
  }
  if (ambiguous) return { entry: null, ambiguous: true };
  return { entry: best?.entry ?? null, ambiguous: false };
}

// Back-compat pure matcher (old vanityGuard signature): closest
// action+target match in [eventTime-10s, now], null when none or
// ambiguous.
export function matchAuditEntry(entries, actions, targetId, eventTime, now = Date.now(), options = {}) {
  return matchAuditEntryDetailed(entries, actions, targetId, eventTime, now, options).entry;
}

// --- Reading pages (with 429 backoff) ------------------------------------

function auditCandidates(logs) {
  const entries = logs?.entries ?? logs;
  if (Array.isArray(entries)) return entries;
  if (entries && typeof entries.values === 'function') return [...entries.values()];
  return [];
}

export function rateLimitRetryMs(error) {
  const status = error?.status ?? error?.httpStatus ?? error?.code;
  const retryAfter = error?.retryAfter ?? error?.retry_after
    ?? error?.rawError?.retry_after ?? null;
  if (status !== 429 && retryAfter === null) return null;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) {
    // Discord reports retry_after in seconds (float).
    return Math.min(Math.ceil(seconds * 1000), RATE_LIMIT_WAIT_CAP_MS);
  }
  return 1000;
}

// One audit-log page. Returns { entries, fetchFailed, unavailable,
// rateLimited }: unavailable = guild has no fetchAuditLogs (mocks /
// partial guilds — callers use what they already have, Wild-style);
// fetchFailed = the read errored (callers fail closed). Entries are
// normalized and recorded into the live cache. A 429 backs off for
// the retry-after (capped) and retries the read up to twice.
export async function readAuditPage(guild, {
  type, limit = AUDIT_FETCH_LIMIT, before = null, sleepFn = sleep,
} = {}) {
  if (typeof guild?.fetchAuditLogs !== 'function') {
    return { entries: [], fetchFailed: false, unavailable: true, rateLimited: false };
  }
  let rateLimited = false;
  for (let attempt = 0; attempt <= RATE_LIMIT_RETRIES; attempt += 1) {
    try {
      const logs = await guild.fetchAuditLogs({
        ...(type !== undefined ? { type } : {}),
        limit,
        ...(before ? { before } : {}),
      });
      const entries = auditCandidates(logs)
        .map((entry) => recordAuditEntry(entry, guild)
          ?? normalizeAuditEntry(entry, guild.id))
        .filter(Boolean);
      return { entries, fetchFailed: false, unavailable: false, rateLimited };
    } catch (error) {
      const waitMs = rateLimitRetryMs(error);
      if (waitMs === null || attempt === RATE_LIMIT_RETRIES) {
        return {
          entries: [], fetchFailed: true, unavailable: false,
          rateLimited: rateLimited || waitMs !== null,
        };
      }
      rateLimited = true;
      await sleepFn(waitMs);
    }
  }
  return { entries: [], fetchFailed: true, unavailable: false, rateLimited };
}

// --- Corroboration (Wild verifyExecutor) ---------------------------------

// Corroborate an audit entry against the guild's recent audit log:
// id match first, else fuzzy (same target, overlapping added roles,
// ±60s), ambiguity falls back to the entry's own executor, bot-self
// candidates excluded, one 500ms re-read when missing. Returns
// { entry, executorId, fetchFailed, ambiguous } and never throws.
// The returned entry is the corroborating one when found (its reason
// is the one to parse for bleed/greed attribution).
export async function verifyExecutor(guild, entry, {
  botId = null, sleepFn = sleep,
} = {}) {
  const fallback = auditEntryExecutorId(entry);
  if (botId && fallback === botId) {
    return { entry, executorId: fallback, fetchFailed: false, ambiguous: false };
  }
  const eventTime = auditEntryTime(entry) ?? Date.now();
  const corroborate = (candidates) => {
    for (const candidate of candidates) {
      if (entry.id && (candidate.entryId ?? candidate.id) === entry.id) {
        return { entry: candidate, executorId: candidate.executorId, ambiguous: false };
      }
    }
    const { entry: matched, ambiguous } = matchAuditEntryDetailed(
      candidates, [entry.action], auditEntryTargetId(entry), eventTime,
      eventTime + AUDIT_FUZZY_WINDOW_MS,
      {
        windowBeforeMs: AUDIT_FUZZY_WINDOW_MS,
        addedRoleIds: addedRoleIdsFromEntry(entry),
        botId, excludeBotExecutor: true, excludeEntryId: entry.id ?? null,
      },
    );
    if (ambiguous) return { entry, executorId: fallback, ambiguous: true };
    if (matched) return { entry: matched, executorId: matched.executorId, ambiguous: false };
    return null;
  };
  let page = await readAuditPage(guild, { type: entry.action, sleepFn });
  if (page.unavailable) {
    return { entry, executorId: fallback, fetchFailed: false, ambiguous: false };
  }
  if (page.fetchFailed) {
    return { entry, executorId: fallback, fetchFailed: true, ambiguous: false };
  }
  let matched = corroborate(page.entries);
  if (!matched) {
    await sleepFn(AUDIT_REREAD_MS);
    page = await readAuditPage(guild, { type: entry.action, sleepFn });
    if (page.fetchFailed) {
      return { entry, executorId: fallback, fetchFailed: true, ambiguous: false };
    }
    if (!page.unavailable) matched = corroborate(page.entries);
  }
  return matched
    ? { ...matched, fetchFailed: false }
    : { entry, executorId: fallback, fetchFailed: false, ambiguous: false };
}

// --- Locate an entry for a gateway event (member-update path) ------------

// Find the audit entry behind an observed change: live cache first,
// then a REST page, then one 500ms re-read (audit lag). Ambiguous
// different executors = no entry (unverifiable, fail closed) unless
// allowBotTieWin resolves a bot/human tie to the bot.
export async function findAuditEntry(guild, {
  actions, targetId, eventTime = Date.now(), addedRoleIds = null,
  botId = null, allowBotTieWin = false, sleepFn = sleep,
} = {}) {
  const actionList = Array.isArray(actions) ? actions : [actions];
  const matchOptions = {
    windowBeforeMs: AUDIT_FUZZY_WINDOW_MS,
    addedRoleIds, botId, allowBotTieWin,
  };
  const locate = (candidates) => {
    const { entry, ambiguous } = matchAuditEntryDetailed(
      candidates, actionList, targetId, eventTime,
      eventTime + AUDIT_FUZZY_WINDOW_MS, matchOptions,
    );
    if (ambiguous) return { entry: null, ambiguous: true, fetchFailed: false };
    return entry ? { entry, ambiguous: false, fetchFailed: false } : null;
  };
  const fromCache = locate(cachedAuditEntries(guild.id));
  if (fromCache?.entry) return fromCache;
  for (const action of actionList) {
    let page = await readAuditPage(guild, { type: action, sleepFn });
    if (page.unavailable) {
      return { entry: null, ambiguous: false, fetchFailed: false, unavailable: true };
    }
    if (page.fetchFailed) return { entry: null, ambiguous: false, fetchFailed: true };
    let found = locate(page.entries);
    if (!found) {
      await sleepFn(AUDIT_REREAD_MS);
      page = await readAuditPage(guild, { type: action, sleepFn });
      if (page.fetchFailed) return { entry: null, ambiguous: false, fetchFailed: true };
      if (!page.unavailable) found = locate(page.entries);
    }
    if (found) return found;
  }
  return { entry: null, ambiguous: false, fetchFailed: false };
}

// --- Antinuke actor resolution (retry ladder) ----------------------------

// Resolve who performed an action: live cache first, then REST pages
// per action type on the [0, 800, 2000, 4000, 8000]ms ladder (audit
// lag). Tight window [eventTime-10s, now]; a tied match naming
// different executors never guesses — it keeps retrying and finally
// returns null (unverified = auto-revert, fail closed).
export async function resolveAuditActor(guild, actions, targetId, options = {}) {
  const opts = Array.isArray(options) ? { delays: options } : (options ?? {});
  const eventTime = Number.isFinite(opts.eventTime) ? opts.eventTime : Date.now();
  const delays = Array.isArray(opts.delays) && opts.delays.length
    ? opts.delays : AUDIT_ACTOR_DELAYS;
  const sleepFn = opts.sleepFn ?? sleep;
  const actionList = Array.isArray(actions) ? actions : [actions];
  const fromCache = () => matchAuditEntry(
    cachedAuditEntries(guild.id), actionList, targetId, eventTime, Date.now(),
  )?.executorId ?? null;
  const cachedFirst = fromCache();
  if (cachedFirst) return cachedFirst;
  const me = guild.members?.me;
  if (me?.permissions && typeof me.permissions.has === 'function'
    && !me.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;
  for (const delay of delays) {
    if (delay > 0) await sleepFn(delay);
    const cached = fromCache();
    if (cached) return cached;
    for (const action of actionList) {
      const page = await readAuditPage(guild, { type: action, sleepFn });
      if (page.unavailable || page.fetchFailed) continue;
      const match = matchAuditEntry(
        page.entries, actionList, targetId, eventTime, Date.now(),
      );
      if (match?.executorId) return match.executorId;
      const cachedAfterFetch = fromCache();
      if (cachedAfterFetch) return cachedAfterFetch;
    }
  }
  return null;
}
