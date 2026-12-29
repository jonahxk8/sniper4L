import { getRepConfig, getVoiceAward, getVoiceSession, isRepRoleSuspended, listActiveVoiceSessions, listRepRoleGrants, listVoiceAwards, listVoiceIntervals, markVoiceCredited, setVoiceSessionOwner, startVoiceSession, closeVoiceSession, updateVoiceQualification, updateVoiceAward, deleteRepRoleGrant } from './database.js';
import { grantTop10Role, revokeTop10Role, expireRepRoleGrants } from './repRewards.js';
import { expirePersonalRoles } from './personalRoles.js';
import { bleedPayload, personLabel } from './bleed.js';
import { logEvent } from './logs.js';
import { creditFgVoice, creditOwnerFor } from './fgActivity.js';

const PACIFIC = 'America/Los_Angeles';
const WEEKDAY_NUMBER = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });

function localParts(date) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: PACIFIC,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    weekday: WEEKDAY_NUMBER[values.weekday],
  };
}

function shiftDate({ year, month, day }, amount) {
  const date = new Date(Date.UTC(year, month - 1, day + amount));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function pacificMidnight(parts) {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const local = new Intl.DateTimeFormat('en-US', {
      timeZone: PACIFIC,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(guess));
    const values = Object.fromEntries(local.map((part) => [part.type, part.value]));
    const representedAsUtc = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour),
      Number(values.minute),
      Number(values.second),
    );
    guess += target - representedAsUtc;
  }
  return guess;
}

export function getCompletedVoicePeriod(type, now = new Date()) {
  const today = localParts(now);
  if (type === 'daily') {
    const startDate = shiftDate(today, -1);
    return {
      start: pacificMidnight(startDate),
      end: pacificMidnight(today),
      key: `${startDate.year}-${String(startDate.month).padStart(2, '0')}-${String(startDate.day).padStart(2, '0')}`,
    };
  }
  if (type === 'weekly') {
    const daysSinceMonday = (today.weekday + 6) % 7;
    const thisMonday = shiftDate(today, -daysSinceMonday);
    const previousMonday = shiftDate(thisMonday, -7);
    return {
      start: pacificMidnight(previousMonday),
      end: pacificMidnight(thisMonday),
      key: `${previousMonday.year}-${String(previousMonday.month).padStart(2, '0')}-${String(previousMonday.day).padStart(2, '0')}`,
    };
  }
  throw new TypeError(`Unsupported voice award period: ${type}`);
}

// Every completed period after lastKey, oldest first, capped. A bot
// down across midnight(s) used to skip periods entirely: only the
// most recent completed period was ever processed. First enable
// (lastKey null) processes only the latest period, never all history.
export function completedVoicePeriods(type, now = new Date(), lastKey = null) {
  const latest = getCompletedVoicePeriod(type, now);
  if (!lastKey) return [latest];
  if (lastKey >= latest.key) return [];
  const cap = type === 'weekly' ? 12 : 31;
  const periods = [latest];
  while (periods.length < cap) {
    const previous = getCompletedVoicePeriod(type, new Date(periods[0].start));
    if (previous.key <= lastKey) break;
    periods.unshift(previous);
  }
  return periods;
}

export function scoreVoiceIntervals(intervals, start, end) {
  // Union per user: overlapping intervals (restart overlap, restored
  // backup, duplicate close) must not double-count voice time.
  const byUser = new Map();
  for (const interval of intervals) {
    const intervalStart = Math.max(start, Number(interval.started_at));
    const rawEnd = interval.ended_at == null ? Date.now() : Number(interval.ended_at);
    const intervalEnd = Math.min(end, rawEnd);
    if (intervalEnd <= intervalStart) continue;
    const list = byUser.get(interval.user_id) ?? [];
    list.push([intervalStart, intervalEnd]);
    byUser.set(interval.user_id, list);
  }
  const scores = [];
  for (const [userId, spans] of byUser) {
    spans.sort((a, b) => a[0] - b[0]);
    let seconds = 0;
    let [curStart, curEnd] = spans[0];
    for (const [spanStart, spanEnd] of spans.slice(1)) {
      if (spanStart <= curEnd) curEnd = Math.max(curEnd, spanEnd);
      else { seconds += Math.floor((curEnd - curStart) / 1000); [curStart, curEnd] = [spanStart, spanEnd]; }
    }
    seconds += Math.floor((curEnd - curStart) / 1000);
    if (seconds > 0) scores.push({ userId, seconds });
  }
  return scores
    .sort((a, b) => b.seconds - a.seconds || a.userId.localeCompare(b.userId))
    .slice(0, 10);
}

const FG_CHECKPOINT_SECONDS = 300;

// Flush the un-credited FG delta for a session to the crew stored on
// it. Checkpointing during the session (instead of crediting the
// whole total to whoever holds a role at disconnect) keeps long
// sessions, midnight splits, owner changes, and role loss accurate,
// and bounds restart loss to the un-flushed remainder, which the
// durable session counters recover on close.
function flushFgCheckpoint(guild, session, endedAt, { force = false } = {}) {
  if (!session) return false;
  const voiceDelta = Math.max(0,
    (session.fg_qualified_seconds ?? 0) - (session.fg_credited_seconds ?? 0));
  const streamDelta = Math.max(0,
    (session.fg_stream_seconds ?? 0) - (session.fg_stream_credited_seconds ?? 0));
  const videoDelta = Math.max(0,
    (session.fg_video_seconds ?? 0) - (session.fg_video_credited_seconds ?? 0));
  if (!voiceDelta && !streamDelta && !videoDelta) return false;
  if (!force && voiceDelta < FG_CHECKPOINT_SECONDS
    && streamDelta < FG_CHECKPOINT_SECONDS && videoDelta < FG_CHECKPOINT_SECONDS) {
    return false;
  }
  const member = guild.members.cache.get(session.user_id);
  const ownerId = session.fg_owner_id
    ?? (member ? creditOwnerFor(guild, member) : null);
  if (!ownerId) return false;
  const segmentKey = `seg:${guild.id}:${session.user_id}:${session.started_at}`
    + `:${session.fg_credited_seconds ?? 0}-${session.fg_qualified_seconds ?? 0}`
    + `:${session.fg_stream_credited_seconds ?? 0}-${session.fg_stream_seconds ?? 0}`
    + `:${session.fg_video_credited_seconds ?? 0}-${session.fg_video_seconds ?? 0}`;
  const credited = creditFgVoice(guild, session.user_id, voiceDelta, endedAt, {
    streamSeconds: streamDelta, videoSeconds: videoDelta, ownerId, segmentKey,
  });
  if (credited) {
    markVoiceCredited(guild.id, session.user_id, {
      voice: session.fg_qualified_seconds ?? 0,
      stream: session.fg_stream_seconds ?? 0,
      video: session.fg_video_seconds ?? 0,
    });
  }
  return credited;
}

function closeAndCredit(guild, userId, endedAt) {
  const session = closeVoiceSession(guild.id, userId, endedAt);
  if (session) flushFgCheckpoint(guild, session, endedAt, { force: true });
  return session;
}

export function closeVoiceSessionForMember(guild, userId, endedAt = Date.now()) {
  return closeAndCredit(guild, userId, endedAt);
}

// FG voice counts everything human (per Jiah): AFK channel, muted,
// deafened, and solo time all count. Only bots are excluded.
export function isFgQualifiedVoiceState(state, guild) {
  if (!state.channelId) return false;
  // Member may be uncached (large guild/boot): unknown is not a bot.
  if (state.member?.user?.bot) return false;
  return Boolean(state.id ?? state.member?.id);
}

function isCountedVoiceState(state) {
  // AFK channel time counts too (per Jiah) — Top 10 VC included.
  // An uncached member object must not close/skip a real session;
  // only a known bot is excluded.
  return Boolean(state.channelId && (state.id ?? state.member?.id)
    && !state.member?.user?.bot);
}

export function closeGuildVoiceSessions(guild) {
  for (const session of listActiveVoiceSessions(guild.id)) {
    closeAndCredit(guild, session.user_id,
      Math.max(session.started_at, session.last_seen_at));
  }
}

// Bring one active member's session up to date: accumulate, track the
// crew held while earning, checkpoint-flush. Owner transitions flush
// pending time to the old crew first; gaining a role mid-session
// baselines the counters so pre-role time is not credited; losing
// the role flushes what was earned and stops further credit.
function touchVoiceSession(guild, state, now) {
  const userId = state.id ?? state.member.id;
  let session = getVoiceSession(guild.id, userId);
  if (session && session.channel_id !== state.channelId) {
    closeAndCredit(guild, userId, Math.max(session.started_at, session.last_seen_at));
    session = null;
  }
  if (!session) {
    startVoiceSession(guild.id, userId, state.channelId, now);
    session = getVoiceSession(guild.id, userId);
  }
  session = updateVoiceQualification(
    guild.id, userId, isFgQualifiedVoiceState(state, guild), now, {
      streaming: Boolean(state.streaming), video: Boolean(state.selfVideo),
    }) ?? session;
  const memberKnown = Boolean(state.member);
  const currentOwner = memberKnown ? creditOwnerFor(guild, state.member) : null;
  const storedOwner = session.fg_owner_id ?? null;
  if (memberKnown && storedOwner && storedOwner !== currentOwner) {
    flushFgCheckpoint(guild, session, now, { force: true });
    session = getVoiceSession(guild.id, userId) ?? session;
    setVoiceSessionOwner(guild.id, userId, currentOwner);
    session = { ...session, fg_owner_id: currentOwner };
    if (currentOwner) {
      // Baseline: time before holding the new crew's role is not theirs.
      markVoiceCredited(guild.id, userId, {
        voice: session.fg_qualified_seconds ?? 0,
        stream: session.fg_stream_seconds ?? 0,
        video: session.fg_video_seconds ?? 0,
      });
      session = getVoiceSession(guild.id, userId) ?? session;
    }
  } else if (memberKnown && !storedOwner && currentOwner) {
    // Acquiring a crew mid-session: pending delta is at most one
    // heartbeat of pre-role time (no-owner touches baseline below),
    // except a legacy/restarted session whose owner was never
    // stored — that pending time credits the current holder.
    setVoiceSessionOwner(guild.id, userId, currentOwner);
    session = { ...session, fg_owner_id: currentOwner };
  } else if (memberKnown && !storedOwner && !currentOwner) {
    // No crew: baseline the counters so time earned without an FG
    // role is never credited retroactively if they gain one later.
    markVoiceCredited(guild.id, userId, {
      voice: session.fg_qualified_seconds ?? 0,
      stream: session.fg_stream_seconds ?? 0,
      video: session.fg_video_seconds ?? 0,
    });
    session = getVoiceSession(guild.id, userId) ?? session;
  }
  if (session.fg_owner_id) flushFgCheckpoint(guild, session, now);
  return session;
}

export async function syncVoiceSessions(guild, now = Date.now()) {
  // An unavailable guild (outage/shard disconnect) has an empty or
  // partial voice-state cache; reconciling against it would close
  // every session and lose the gap. Wait for the next heartbeat.
  if (guild.available === false) return;
  const currentlyActive = new Map();
  for (const state of guild.voiceStates.cache.values()) {
    if (!isCountedVoiceState(state)) continue;
    currentlyActive.set(state.id, state);
  }
  for (const session of listActiveVoiceSessions(guild.id)) {
    if (!currentlyActive.has(session.user_id)) {
      // Left while the bot was down / event missed: close at the last
      // heartbeat, never inventing phantom time.
      closeAndCredit(guild, session.user_id,
        Math.max(session.started_at, session.last_seen_at));
    }
  }
  for (const state of currentlyActive.values()) {
    touchVoiceSession(guild, state, now);
  }
}

export function handleVoiceStateUpdate(oldState, newState, now = Date.now()) {
  const member = newState.member ?? oldState.member;
  const memberId = newState.id ?? oldState.id ?? member?.id;
  if (!memberId || member?.user?.bot) return;
  const guild = newState.guild;
  const oldActive = isCountedVoiceState(oldState);
  const newActive = isCountedVoiceState(newState);
  const moved = oldState.channelId !== newState.channelId;
  if (oldActive && (!newActive || moved)) closeAndCredit(guild, memberId, now);
  // Only the affected member is updated. Re-syncing everyone on every
  // voice event was O(members) DB writes per mute toggle and, with
  // the old truncation, actively destroyed qualified time. The 60s
  // heartbeat reconciles everyone else.
  if (newActive) {
    touchVoiceSession(guild, { ...newState, id: memberId }, now);
  }
}

async function syncTop10Role(guild, now = new Date()) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  const enabledPeriods = [
    ...(config.top10_daily_enabled ? ['daily'] : []),
    ...(config.top10_weekly_enabled ? ['weekly'] : []),
  ];
  const winners = new Set();
  for (const periodType of enabledPeriods) {
    const periodKey = getCompletedVoicePeriod(periodType, now).key;
    for (const award of listVoiceAwards(guild.id)) {
      if (award.period_type === periodType
        && award.period_key === periodKey
        && !isRepRoleSuspended(guild.id, award.user_id, 'top10')) {
        winners.add(award.user_id);
      }
    }
  }

  for (const grant of listRepRoleGrants(guild.id, 'top10')) {
    if (winners.has(grant.user_id)) continue;
    const member = await guild.members.fetch(grant.user_id).catch(() => null);
    if (member) {
      await revokeTop10Role(guild, member);
      logEvent(guild.client, guild, 'voice', {
        title: 'Top 10 VC removed', action: 'top10-remove', target: member,
        summary: `${personLabel(member)} no longer holds **Top 10 VC** in **${guild.name}**.`,
      });
    }
    else deleteRepRoleGrant(guild.id, grant.user_id, 'top10');
  }
  for (const userId of winners) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || member.user.bot) continue;
    const result = await grantTop10Role(guild, member);
    if (result.added) {
      logEvent(guild.client, guild, 'voice', {
        title: 'Top 10 VC granted', action: 'top10-grant', target: member,
        summary: `${personLabel(member)} earned **${result.role.name}** in **${guild.name}**.`,
      });
      await member.send({ ...bleedPayload(guild.client, {
        title: 'Top 10 VC',
        summary: `${personLabel(member)} earned the **${result.role.name}** voice activity role in **${guild.name}**.`,
        footer: guild.name,
      }), allowedMentions: { parse: [] } }).catch(() => {});
    }
  }
}

async function processPeriod(guild, type, enabled, now = new Date()) {
  if (!enabled) return;
  for (const period of completedVoicePeriods(type, now, getVoiceAward(guild.id, type))) {
    const intervals = listVoiceIntervals(guild.id, period.start, period.end);
    const awards = scoreVoiceIntervals(intervals, period.start, period.end);
    updateVoiceAward(guild.id, type, period.key, awards);
  }
}

export async function refreshVoiceAwards(guild, now = new Date()) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  await processPeriod(guild, 'daily', Boolean(config.top10_daily_enabled), now);
  await processPeriod(guild, 'weekly', Boolean(config.top10_weekly_enabled), now);
  await syncTop10Role(guild, now);
}

function msToNextPacificMidnight(now = new Date()) {
  const today = localParts(now);
  const tomorrow = shiftDate(today, 1);
  return Math.max(1000, pacificMidnight(tomorrow) - now.getTime());
}

export function startVoiceAwardServices(client) {
  for (const guild of client.guilds.cache.values()) {
    syncVoiceSessions(guild).catch((error) => {
      console.error('[voice-session]', { guildId: guild.id, action: 'startup-sync', outcome: 'failed', error: error.message });
    });
    refreshVoiceAwards(guild).catch((error) => {
      console.error('[voice-award]', { guildId: guild.id, action: 'startup-refresh', outcome: 'failed', error: error.message });
    });
  }
  const heartbeat = setInterval(() => {
    for (const guild of client.guilds.cache.values()) {
      syncVoiceSessions(guild).catch((error) => {
        console.error('[voice-session]', { guildId: guild.id, action: 'heartbeat', outcome: 'failed', error: error.message });
      });
    }
  }, 60_000);
  heartbeat.unref();
  const expiry = setInterval(() => {
    expireRepRoleGrants(client).catch((error) => {
      console.error('[rep-role]', { action: 'expiry-sweep', outcome: 'failed', error: error.message });
    });
    expirePersonalRoles(client).catch((error) => {
      console.error('[personal-role]', { action: 'expiry-sweep', outcome: 'failed', error: error.message });
    });
  }, 60_000);
  expiry.unref();

  let midnightTimer;
  const schedule = () => {
    midnightTimer = setTimeout(async () => {
      for (const guild of client.guilds.cache.values()) {
        await refreshVoiceAwards(guild).catch((error) => {
          console.error('[voice-award]', { guildId: guild.id, action: 'midnight-refresh', outcome: 'failed', error: error.message });
        });
      }
      schedule();
    }, msToNextPacificMidnight());
    midnightTimer.unref();
  };
  schedule();
  return () => {
    clearInterval(heartbeat);
    clearInterval(expiry);
    clearTimeout(midnightTimer);
  };
}
