import { AuditLogEvent, PermissionFlagsBits } from 'discord.js';
import { labelForId, personLabel } from './bleed.js';
import {
  getGuardConfig, getGuildSetting, getPersonalRoleByRoleId, getRepConfig,
  setGuildSetting, upsertGuardConfig,
} from './database.js';
import { BotError } from './errors.js';
import { logEvent, queueBleedDm } from './logs.js';
import { isBotAction, markBotAction } from './botActions.js';
import { markRestoredByGuard } from './deletedRoles.js';

const OWNER_ID = process.env.OWNER_ID;
const GUARD_LOCKS = new Set();
const CHANNEL_TYPES = new Set([0, 2, 4, 5, 13, 15, 16]);

function log(guildId, action, outcome, details = {}) {
  console[ outcome === 'failed' ? 'error' : 'warn' ]('[vanity-guard]', {
    guildId,
    action,
    outcome,
    ...details,
  });
}

// --- Guard settings (phase 2): trusted bots/apps, dry-run, panic, modules ---
// Stored additively in guild_settings under key 'guard':
//   { trustedBots: string[], dryRun: boolean, panicUntil: number|null,
//     modules: { channels, roles, guild, emojis, stickers, webhooks,
//                dangerousRoles } }  (all modules default on)
// Trusted bots (e.g. ticket bots) may create/edit guarded things and their
// accepted changes update the baseline, exactly like allowlisted humans.
// During panic, the allowlist AND trusted bots are suspended: only the
// guild owner, the configured OWNER_ID, and this bot pass. Dry-run is also
// suspended while panic is active (panic is an explicit emergency restore);
// the dryRun setting itself is kept and resumes when panic ends.
//
// Modules are real toggles: a module that is off is not reverted and sends
// no DM/log for that category; the change is silently accepted into the
// baseline so re-enabling the module protects the then-current state
// instead of reverting legitimate changes made while it was off.
// dangerousRoles is the extra layer for personal/rep role edits and for
// role permission-escalation edits: personal/rep roles are governed by it
// (off = those roles are exempt from role guard), and it still catches
// permission escalation on general roles even when the roles module is off.
// With roles on, unauthorized general-role edits are reverted by the roles
// module regardless of dangerousRoles.
export const GUARD_MODULES = Object.freeze([
  { value: 'channels', label: 'Channels' },
  { value: 'roles', label: 'Roles' },
  { value: 'guild', label: 'Server settings' },
  { value: 'emojis', label: 'Emojis' },
  { value: 'stickers', label: 'Stickers' },
  { value: 'webhooks', label: 'Webhooks' },
  { value: 'dangerousRoles', label: 'Dangerous roles' },
]);
const GUARD_MODULE_DEFAULTS = Object.freeze(
  Object.fromEntries(GUARD_MODULES.map((m) => [m.value, true])),
);

function normalizeGuardModules(saved) {
  const modules = { ...GUARD_MODULE_DEFAULTS };
  if (saved && typeof saved === 'object') {
    for (const { value } of GUARD_MODULES) {
      if (saved[value] !== undefined) modules[value] = Boolean(saved[value]);
    }
  }
  return modules;
}

// Phase 3 sub-toggles: finer than modules. Defaults all ON, so existing
// guilds keep exactly their current behavior on upgrade.
export const GUARD_SUBTOGGLES = Object.freeze({
  channels: Object.freeze([
    { value: 'create', label: 'Channel creates' },
    { value: 'delete', label: 'Channel deletes' },
    { value: 'update', label: 'Channel edits' },
    { value: 'overwrites', label: 'Permission overwrites' },
  ]),
  roles: Object.freeze([
    { value: 'create', label: 'Role creates' },
    { value: 'delete', label: 'Role deletes' },
    { value: 'update', label: 'Role edits' },
    { value: 'dangerousGrants', label: 'Dangerous permission grants' },
  ]),
  guild: Object.freeze([
    { value: 'name', label: 'Server name' },
    { value: 'icon', label: 'Server icon' },
    { value: 'vanity', label: 'Vanity URL' },
    { value: 'banner', label: 'Banner / splash' },
    { value: 'description', label: 'Description' },
    { value: 'other', label: 'Other server settings' },
  ]),
  emojis: Object.freeze([
    { value: 'create', label: 'Emoji creates' },
    { value: 'delete', label: 'Emoji deletes' },
    { value: 'update', label: 'Emoji edits' },
  ]),
  stickers: Object.freeze([
    { value: 'create', label: 'Sticker creates' },
    { value: 'delete', label: 'Sticker deletes' },
    { value: 'update', label: 'Sticker edits' },
  ]),
  webhooks: Object.freeze([
    { value: 'create', label: 'Webhook creates' },
    { value: 'delete', label: 'Webhook deletes' },
    { value: 'update', label: 'Webhook edits' },
  ]),
});
export const GUARD_SUB_DEFAULTS = Object.freeze(Object.fromEntries(
  Object.entries(GUARD_SUBTOGGLES).map(([mod, subs]) => [
    mod, Object.freeze(Object.fromEntries(subs.map((x) => [x.value, true]))),
  ]),
));
function normalizeGuardSub(saved) {
  const sub = {};
  for (const [mod, subs] of Object.entries(GUARD_SUBTOGGLES)) {
    sub[mod] = { ...GUARD_SUB_DEFAULTS[mod] };
    if (saved?.[mod] && typeof saved[mod] === 'object') {
      for (const { value } of subs) {
        if (saved[mod][value] !== undefined) sub[mod][value] = Boolean(saved[mod][value]);
      }
    }
  }
  return sub;
}
const idList = (v) => (Array.isArray(v)
  ? [...new Set(v.filter((id) => typeof id === 'string' && id))].slice(0, 100) : []);

// Presets. Strict = everything on (the pre-phase-3 default, so existing
// guilds read as Strict/Custom, never silently weakened). Standard relaxes
// cosmetic edits. Light guards only name/vanity/dangerous roles + deletes.
function presetShape({ modulesOff = [], subOff = {} } = {}) {
  const modules = { ...GUARD_MODULE_DEFAULTS };
  for (const m of modulesOff) modules[m] = false;
  const sub = normalizeGuardSub(null);
  for (const [mod, offs] of Object.entries(subOff)) {
    for (const key of offs) if (key in sub[mod]) sub[mod][key] = false;
  }
  return { modules, sub };
}
export const GUARD_PRESETS = Object.freeze({
  light: Object.freeze({
    label: 'Light',
    description: 'Only server name, vanity, dangerous roles, and deletes are guarded.',
    ...presetShape({ subOff: {
      channels: ['create', 'update', 'overwrites'],
      roles: ['create', 'update'],
      guild: ['icon', 'banner', 'description', 'other'],
      emojis: ['create', 'update'],
      stickers: ['create', 'update'],
      webhooks: ['create', 'update'],
    } }),
  }),
  standard: Object.freeze({
    label: 'Standard',
    description: 'Everything guarded except emoji/sticker/webhook edits and minor server settings.',
    ...presetShape({ subOff: {
      guild: ['other'],
      emojis: ['update'],
      stickers: ['update'],
      webhooks: ['update'],
    } }),
  }),
  strict: Object.freeze({
    label: 'Strict',
    description: 'Everything guarded (the original default).',
    ...presetShape(),
  }),
});
export function guardPresetName(settings) {
  for (const [name, preset] of Object.entries(GUARD_PRESETS)) {
    if (JSON.stringify(settings.modules) === JSON.stringify(preset.modules)
      && JSON.stringify(normalizeGuardSub(settings.sub)) === JSON.stringify(preset.sub)) return name;
  }
  return 'custom';
}
export function applyGuardPreset(guildId, name) {
  const preset = GUARD_PRESETS[name];
  if (!preset) throw new BotError('BAD_INPUT', `Unknown guard preset: ${name}. Use light, standard, or strict.`);
  return setGuardSettings(guildId, {
    modules: { ...preset.modules },
    sub: JSON.parse(JSON.stringify(preset.sub)),
  });
}

export function guardSettings(guildId) {
  const saved = getGuildSetting(guildId, 'guard', null) ?? {};
  const settings = {
    trustedBots: idList(saved.trustedBots),
    dryRun: Boolean(saved.dryRun),
    panicUntil: Number.isFinite(saved.panicUntil) && saved.panicUntil > 0 ? saved.panicUntil : null,
    modules: normalizeGuardModules(saved.modules),
    sub: normalizeGuardSub(saved.sub),
    ignoredChannels: idList(saved.ignoredChannels),
    ignoredCategories: idList(saved.ignoredCategories),
    ignoredRoles: idList(saved.ignoredRoles),
    trustedRoles: idList(saved.trustedRoles),
    logUnguarded: Boolean(saved.logUnguarded),
  };
  settings.preset = guardPresetName(settings);
  return settings;
}

export function setGuardSettings(guildId, patch = {}) {
  const current = guardSettings(guildId);
  const mergedSub = patch.sub !== undefined
    ? normalizeGuardSub(Object.fromEntries(Object.keys(GUARD_SUBTOGGLES).map((mod) => [
      mod, { ...current.sub[mod], ...(patch.sub?.[mod] ?? {}) },
    ])))
    : current.sub;
  const next = {
    trustedBots: patch.trustedBots !== undefined ? idList(patch.trustedBots) : current.trustedBots,
    dryRun: patch.dryRun !== undefined ? Boolean(patch.dryRun) : current.dryRun,
    panicUntil: patch.panicUntil !== undefined
      ? (Number.isFinite(patch.panicUntil) && patch.panicUntil > 0 ? patch.panicUntil : null)
      : current.panicUntil,
    modules: patch.modules !== undefined
      ? normalizeGuardModules({ ...current.modules, ...(patch.modules ?? {}) })
      : current.modules,
    sub: mergedSub,
    ignoredChannels: patch.ignoredChannels !== undefined ? idList(patch.ignoredChannels) : current.ignoredChannels,
    ignoredCategories: patch.ignoredCategories !== undefined ? idList(patch.ignoredCategories) : current.ignoredCategories,
    ignoredRoles: patch.ignoredRoles !== undefined ? idList(patch.ignoredRoles) : current.ignoredRoles,
    trustedRoles: patch.trustedRoles !== undefined ? idList(patch.trustedRoles) : current.trustedRoles,
    logUnguarded: patch.logUnguarded !== undefined ? Boolean(patch.logUnguarded) : current.logUnguarded,
  };
  setGuildSetting(guildId, 'guard', next);
  return { ...next, preset: guardPresetName(next) };
}

export function isGuardModuleEnabled(guildId, module) {
  return guardSettings(guildId).modules[module] === true;
}
export function isGuardSubEnabled(guildId, module, sub) {
  const settings = guardSettings(guildId);
  return settings.modules[module] === true && settings.sub[module]?.[sub] !== false;
}
export function setGuardModuleEnabled(guildId, module, enabled) {
  if (!GUARD_MODULES.some((m) => m.value === module)) {
    throw new BotError('BAD_INPUT', `Unknown guard module: ${module}.`);
  }
  return setGuardSettings(guildId, { modules: { [module]: Boolean(enabled) } });
}
export function setGuardSubEnabled(guildId, module, sub, enabled) {
  if (!GUARD_SUBTOGGLES[module]?.some((x) => x.value === sub)) {
    throw new BotError('BAD_INPUT', `Unknown guard setting: ${module}.${sub}.`);
  }
  return setGuardSettings(guildId, { sub: { [module]: { [sub]: Boolean(enabled) } } });
}

// Pure scope decision: is this action guarded at all, before actor checks?
// Returns { guarded, reason } — reason names the toggle/exemption that
// made it unguarded, for the quiet DB log.
export function guardScope({ settings, module, sub = null, channelId = null, parentId = null, roleId = null } = {}) {
  const s = settings ?? {};
  if (channelId && (s.ignoredChannels ?? []).includes(channelId)) {
    return { guarded: false, reason: 'ignored channel' };
  }
  if (parentId && (s.ignoredCategories ?? []).includes(parentId)) {
    return { guarded: false, reason: 'ignored category' };
  }
  if (channelId && (s.ignoredCategories ?? []).includes(channelId)) {
    return { guarded: false, reason: 'ignored category' };
  }
  if (roleId && (s.ignoredRoles ?? []).includes(roleId)) {
    return { guarded: false, reason: 'ignored role' };
  }
  if (s.modules?.[module] === false) return { guarded: false, reason: `${module} module off` };
  if (sub && s.sub?.[module]?.[sub] === false) {
    return { guarded: false, reason: `${module}.${sub} off` };
  }
  return { guarded: true, reason: null };
}

// Quiet DB-only record for unguarded actions (toggleable, default off).
function logUnguarded(client, guild, what, reason) {
  if (!guardSettings(guild.id).logUnguarded) return;
  logEvent(client, guild, 'guard', {
    title: 'Guard (unguarded)',
    summary: `${what} in **${guild.name}** was not guarded (${reason}), so nothing was reverted.`,
    action: 'guard:unguarded', details: { reason }, dbOnly: true,
  });
}

export function isPanicActive(guildId, now = Date.now()) {
  const { panicUntil } = guardSettings(guildId);
  return Boolean(panicUntil && panicUntil > now);
}

// Effective dry-run: the setting, suspended while panic lockdown is active.
export function isGuardDryRun(guildId, now = Date.now()) {
  const settings = guardSettings(guildId);
  return settings.dryRun && !(settings.panicUntil && settings.panicUntil > now);
}

export function addGuardTrustedBot(guildId, botId) {
  const settings = guardSettings(guildId);
  if (settings.trustedBots.includes(botId)) return settings;
  return setGuardSettings(guildId, { trustedBots: [...settings.trustedBots, botId] });
}

export function removeGuardTrustedBot(guildId, botId) {
  const settings = guardSettings(guildId);
  return setGuardSettings(guildId, { trustedBots: settings.trustedBots.filter((id) => id !== botId) });
}

function serializeChannel(channel) {
  if (!CHANNEL_TYPES.has(channel.type)) return null;
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    parentId: channel.parentId ?? null,
    position: channel.position,
    topic: channel.topic ?? null,
    nsfw: Boolean(channel.nsfw),
    rateLimitPerUser: channel.rateLimitPerUser ?? null,
    bitrate: channel.bitrate ?? null,
    userLimit: channel.userLimit ?? null,
    rtcRegion: channel.rtcRegion ?? null,
    videoQualityMode: channel.videoQualityMode ?? null,
    permissionOverwrites: [...channel.permissionOverwrites.cache.values()]
      .map((overwrite) => ({
        id: overwrite.id,
        type: overwrite.type,
        allow: overwrite.allow.bitfield.toString(),
        deny: overwrite.deny.bitfield.toString(),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function channelSnapshot(guild) {
  return [...guild.channels.cache.values()]
    .map(serializeChannel)
    .filter(Boolean)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

async function vanityCode(guild) {
  if (!guild.features.includes('VANITY_URL')) return null;
  try {
    return (await guild.fetchVanityData()).code ?? null;
  } catch (error) {
    log(guild.id, 'read-vanity', 'failed', { error: error.message });
    return guild.vanityURLCode ?? null;
  }
}

export async function initializeGuard(guild, { refresh = false } = {}) {
  await guild.channels.fetch();
  await Promise.allSettled([guild.roles.fetch(), guild.emojis.fetch(), guild.stickers.fetch()]);
  const config = getGuardConfig(guild.id);
  if (!refresh && config?.enabled && config.server_name && config.channel_snapshot?.channels?.length) {
    if (!config.snapshot) {
      return upsertGuardConfig(guild.id, { snapshot: await buildExtendedSnapshot(guild) });
    }
    return config;
  }
  return upsertGuardConfig(guild.id, {
    enabled: true,
    server_name: guild.name,
    vanity_code: await vanityCode(guild),
    channel_snapshot: {
      channels: channelSnapshot(guild),
      categoryMap: {},
      channelMap: {},
    },
    snapshot: await buildExtendedSnapshot(guild),
  });
}

export function guardConfigStatus(guildId) {
  return getGuardConfig(guildId);
}

function isAllowed(config, userId, guild = null) {
  if (!userId) return false;
  if (userId === OWNER_ID || userId === guild?.ownerId) return true;
  const guildId = guild?.id ?? config?.guild_id;
  // Panic suspends the allowlist and trusted bots (owner/bot only).
  if (guildId && isPanicActive(guildId)) return false;
  if (config?.allowlist?.includes(userId)) return true;
  if (!guildId) return false;
  const settings = guardSettings(guildId);
  if (settings.trustedBots.includes(userId)) return true;
  const member = guild?.members?.cache?.get(userId);
  return Boolean(member && settings.trustedRoles.some((id) => member.roles?.cache?.has(id)));
}

// Pure guard decision. Unverified actors are reverted (Jiah's explicit rule),
// after audit-log retries in auditActor(). Optional phase-2 params:
// trustedBots (bot/app IDs that pass like the allowlist) and panic /
// panicActive (when true, allowlist + trusted bots are suspended; only the
// guild owner, configured owner, and this bot pass).
export function guardDecision({
  actorId, botId, guildOwnerId, configuredOwnerId, allowlist = [],
  trustedBots = [], trustedRoles = [], actorRoleIds = [],
  panic = false, panicActive = false, selfAction = false,
}) {
  if (selfAction || (actorId && actorId === botId)) return 'bot';
  if (!actorId) return 'revert-unverified';
  if (actorId === guildOwnerId || actorId === configuredOwnerId) return 'allow';
  if (panic || panicActive) return 'revert';
  if (allowlist.includes(actorId) || trustedBots.includes(actorId)) return 'allow';
  if (trustedRoles.some((id) => actorRoleIds.includes(id))) return 'allow';
  return 'revert';
}

function isSelfAction(guild, kind, targetId) {
  return isBotAction(guild.id, kind, targetId) || isBotAction(guild.id, `${kind}-create`)
    || isBotAction(guild.id, `${kind}-delete`, targetId);
}

function decide(guild, config, actorId, kind, targetId) {
  const settings = guardSettings(guild.id);
  return guardDecision({
    actorId, botId: guild.members.me?.id, guildOwnerId: guild.ownerId,
    configuredOwnerId: OWNER_ID, allowlist: config.allowlist,
    trustedBots: settings.trustedBots,
    trustedRoles: settings.trustedRoles,
    actorRoleIds: actorId
      ? [...(guild.members.cache.get(actorId)?.roles?.cache?.keys() ?? [])] : [],
    panic: Boolean(settings.panicUntil && settings.panicUntil > Date.now()),
    selfAction: isSelfAction(guild, kind, targetId),
  });
}

// Pure, testable channel outcome used by handleChannel. decision is a
// guardDecision() result; dryRun is the effective dry-run state.
// - bot/allow: accept the change and update the baseline (trusted ticket
//   bots creating channels land here, so they are never reverted/spammed).
// - revert / revert-unverified: remove (create), recreate (delete), or
//   restore saved settings (update); in dry-run, change nothing and do not
//   touch the baseline, only report what would have happened.
export function channelGuardOutcome({ action, decision, dryRun = false } = {}) {
  const would = {
    create: 'removed the newly created channel',
    delete: 'recreated the deleted channel from the saved baseline',
    update: 'restored the channel to its saved baseline settings',
  }[action] ?? 'reverted the channel change';
  if (decision === 'bot' || decision === 'allow') {
    return {
      outcome: 'accept', decision, action, dryRun: false,
      shouldRevert: false, revert: false, updateBaseline: true,
      actionTaken: 'Accepted the change and updated the saved baseline.',
      wouldHave: null,
    };
  }
  if (dryRun) {
    return {
      outcome: 'dry-run', decision, action, dryRun: true,
      shouldRevert: false, revert: false, updateBaseline: false,
      actionTaken: `Dry run — would have reverted this: the bot would have ${would}. Nothing was changed and the baseline was not updated.`,
      wouldHave: would,
    };
  }
  return {
    outcome: 'revert', decision, action, dryRun: false,
    shouldRevert: true, revert: true, updateBaseline: false,
    actionTaken: `Reverted it: the bot ${would}.`,
    wouldHave: would,
  };
}
export const guardChannelOutcome = channelGuardOutcome;

const recentReverts = new Map();
function revertCooldown(guildId, kind, targetId) {
  const key = `${guildId}:${kind}:${targetId}`;
  const last = recentReverts.get(key) ?? 0;
  if (Date.now() - last < 10_000) return true;
  recentReverts.set(key, Date.now());
  if (recentReverts.size > 1000) recentReverts.clear();
  return false;
}

export function isGuardActorAllowed(guildId, userId) {
  const config = getGuardConfig(guildId);
  return Boolean(config && isAllowed(config, userId));
}

// --- Bleed DM + log alerts (aggregated in logs.js; never plain text) ---
async function resolveActor(client, guild, actorId) {
  if (!actorId) return { label: 'an unverified actor', isBot: null };
  const member = guild?.members?.cache?.get(actorId)
    ?? await guild?.members?.fetch(actorId).catch(() => null);
  if (member) return { label: personLabel(member), isBot: Boolean(member.user?.bot) };
  const user = client?.users?.cache?.get(actorId)
    ?? await client?.users?.fetch(actorId).catch(() => null);
  if (user) return { label: personLabel(user), isBot: Boolean(user.bot) };
  return { label: await labelForId(client, guild, actorId), isBot: null };
}

function allowlistHint(guild, actorId, isBot) {
  const panicNote = isPanicActive(guild.id)
    ? ' Panic lockdown is active, so the allowlist and trusted bots are suspended until it ends (`/guard panic-off`).'
    : '';
  if (actorId && isBot === true) {
    return `If this bot/app should be trusted: \`/guard trusted add user:<its name>\`.${panicNote}`;
  }
  if (actorId && isBot === false) {
    return `If this person should be allowed: \`/guard whitelist add user:<their name>\`.${panicNote}`;
  }
  return `People: \`/guard whitelist add user:<their name>\` — bots/apps: \`/guard trusted add user:<its name>\`.${panicNote}`;
}

// Structured guard alert: one bleed embed to the log channel (logEvent) and
// one aggregated bleed DM to the configured owner (queueBleedDm).
// notifyOwner(client, guild, summary, meta):
// - summary may contain {actor} and {guild} placeholders, or pass
//   meta.what ("A channel was created") and the sentence is built as
//   "<what> in **<guild>** by <actor>. <actionTaken>".
// - meta: { title, actorId, target, actionTaken, allowlistHint, alert,
//           dryRun, fields } — fields are appended after the standard
//   Actor / Target / Action taken / How to allowlist fields.
async function notifyOwner(client, guild, summary, meta = {}) {
  if (!guild) return false;
  const title = meta.title ?? 'Guard Antinuke';
  const alert = meta.alert ?? true;
  const { label: actorLabel, isBot } = await resolveActor(client, guild, meta.actorId ?? null);
  const actionTaken = meta.actionTaken
    ?? (meta.dryRun
      ? 'Dry run — would have reverted this change. Nothing was changed and the baseline was not updated.'
      : 'Alerted the owner with the details below.');
  let text;
  if (meta.what) {
    text = `${meta.what} in **${guild.name}** by ${actorLabel}. ${actionTaken}`;
  } else {
    text = String(summary ?? 'A guarded change was detected.')
      .replaceAll('{actor}', actorLabel)
      .replaceAll('{guild}', guild.name);
    if (!text.includes(guild.name)) text = `In **${guild.name}**: ${text}`;
    if (meta.actionTaken && !text.includes(meta.actionTaken)) text = `${text} ${meta.actionTaken}`;
  }
  if (meta.dryRun && !/^Dry run — would have reverted/.test(text)) {
    text = `Dry run — would have reverted this change. ${text}`;
  }
  const fields = [
    {
      name: 'Actor',
      value: meta.actorId
        ? `${actorLabel}\n<@${meta.actorId}>`
        : 'Unverified — no matching audit-log entry after retries',
      inline: true,
    },
    ...(meta.target ? [{ name: 'Target', value: String(meta.target), inline: true }] : []),
    { name: 'Action taken', value: actionTaken, inline: false },
    {
      name: 'How to allowlist',
      value: meta.allowlistHint ?? allowlistHint(guild, meta.actorId ?? null, isBot),
      inline: false,
    },
    ...(meta.fields ?? []),
  ];
  logEvent(client, guild, 'guard', { title, summary: text, fields, alert });
  if (!OWNER_ID) return true;
  const owner = client.users.cache?.get(OWNER_ID)
    ?? await client.users.fetch(OWNER_ID).catch((error) => {
      log(guild.id, 'notify-owner', 'failed', { error: error.message });
      return null;
    });
  if (owner) queueBleedDm(client, owner, guild, { title, summary: text, fields, alert });
  return Boolean(owner);
}
const notifyGuard = notifyOwner;

// --- Audit-log actor matching ---
// Live entries fed by the integrator from GuildAuditLogEntryCreate via
// recordAuditEntry(entry, guild). Cache is checked before/each retry so a
// fast audit event beats slow REST audit-log visibility.
const AUDIT_CACHE_TTL_MS = 2 * 60_000;
const AUDIT_CACHE_MAX = 1000;
const auditEntryCache = new Map(); // key -> normalized entry

function normalizeAuditEntry(entry, guildId) {
  if (!entry) return null;
  const executorId = entry.executorId ?? entry.executor?.id ?? null;
  const createdTimestamp = entry.createdTimestamp
    ?? (entry.createdAt ? new Date(entry.createdAt).getTime() : Date.now());
  return {
    guildId: guildId ?? entry.guildId ?? entry.guild?.id ?? null,
    entryId: entry.id ?? null,
    action: entry.action,
    targetId: entry.targetId ?? entry.target?.id ?? null,
    extraChannelId: entry.extra?.channel?.id ?? entry.extraChannelId ?? null,
    executorId,
    createdTimestamp,
    expiresAt: Date.now() + AUDIT_CACHE_TTL_MS,
  };
}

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

// Pure matcher: action + target (or extra.channel.id) + tight window
// [eventTime - 10s, now]; closest entry to eventTime wins.
export function matchAuditEntry(entries, actions, targetId, eventTime, now = Date.now()) {
  const wanted = new Set(Array.isArray(actions) ? actions : [actions]);
  const candidates = [];
  for (const raw of entries ?? []) {
    const entry = raw?.executorId !== undefined || raw?.extraChannelId !== undefined
      ? raw
      : normalizeAuditEntry(raw, raw?.guildId ?? null);
    if (!entry?.executorId || !wanted.has(entry.action)) continue;
    if (entry.targetId !== targetId && entry.extraChannelId !== targetId) continue;
    if (!(entry.createdTimestamp >= eventTime - 10_000 && entry.createdTimestamp <= now)) continue;
    candidates.push(entry);
  }
  candidates.sort((a, b) =>
    Math.abs(a.createdTimestamp - eventTime) - Math.abs(b.createdTimestamp - eventTime)
    || b.createdTimestamp - a.createdTimestamp);
  return candidates[0] ?? null;
}

function cachedAuditActor(guildId, actions, targetId, eventTime) {
  const now = Date.now();
  const entries = [];
  for (const [key, entry] of auditEntryCache) {
    if (entry.expiresAt <= now) { auditEntryCache.delete(key); continue; }
    if (entry.guildId === guildId) entries.push(entry);
  }
  return matchAuditEntry(entries, actions, targetId, eventTime, now)?.executorId ?? null;
}

// auditActor(guild, actions, targetId, { eventTime, delays }) — the legacy
// 4th argument (a delays array) is still accepted. Defaults retry at
// [0, 800, 2000, 4000, 8000]ms before the actor is treated as unverified.
export async function auditActor(guild, actions, targetId, options = {}) {
  const opts = Array.isArray(options) ? { delays: options } : (options ?? {});
  const eventTime = Number.isFinite(opts.eventTime) ? opts.eventTime : Date.now();
  const delays = Array.isArray(opts.delays) && opts.delays.length
    ? opts.delays : [0, 800, 2000, 4000, 8000];
  const actionList = Array.isArray(actions) ? actions : [actions];
  const fromCache = () => cachedAuditActor(guild.id, actionList, targetId, eventTime);
  const cachedFirst = fromCache();
  if (cachedFirst) return cachedFirst;
  const me = guild.members?.me;
  if (me?.permissions && !me.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;
  for (const delay of delays) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const cached = fromCache();
    if (cached) return cached;
    for (const action of actionList) {
      const logs = await guild.fetchAuditLogs({ type: action, limit: 50 }).catch(() => null);
      const entries = logs?.entries ? [...logs.entries.values()] : [];
      for (const entry of entries) recordAuditEntry(entry, guild);
      const match = matchAuditEntry(entries, actionList, targetId, eventTime, Date.now());
      if (match?.executorId) return match.executorId;
    }
    const cachedAfterFetch = fromCache();
    if (cachedAfterFetch) return cachedAfterFetch;
  }
  return null;
}

function updateChannelSnapshot(config, channelId, value) {
  const snapshot = config.channel_snapshot ?? { channels: [], categoryMap: {} };
  const current = snapshot.channels.filter((item) => item.id !== channelId);
  if (value) current.push(value);
  return { ...snapshot, channels: current.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)) };
}

function getSnapshotForChannel(config, channelId) {
  const snapshot = config.channel_snapshot ?? { channels: [], categoryMap: {} };
  const mapped = Object.entries(snapshot.channelMap ?? {}).find(([, currentId]) => currentId === channelId)?.[0]
    ?? Object.entries(snapshot.categoryMap ?? {}).find(([, currentId]) => currentId === channelId)?.[0];
  return snapshot.channels.find((item) => item.id === channelId || item.id === mapped) ?? null;
}

function mappedParent(snapshot, parentId) {
  if (!parentId) return null;
  return snapshot.categoryMap?.[parentId] ?? parentId;
}

function addChannelTypeProperties(data, saved) {
  const isTextLike = [0, 5, 15, 16].includes(saved.type);
  const isVoice = [2, 13].includes(saved.type);
  if (isTextLike) {
    data.nsfw = saved.nsfw;
    if (saved.topic !== null) data.topic = saved.topic;
    if (saved.rateLimitPerUser !== null) data.rateLimitPerUser = saved.rateLimitPerUser;
  }
  if (isVoice) {
    data.nsfw = saved.nsfw;
    if (saved.type === 13 && saved.topic !== null) data.topic = saved.topic;
    if (saved.bitrate !== null) data.bitrate = saved.bitrate;
    if (saved.userLimit !== null) data.userLimit = saved.userLimit;
    if (saved.rtcRegion !== null) data.rtcRegion = saved.rtcRegion;
    if (saved.videoQualityMode !== null) data.videoQualityMode = saved.videoQualityMode;
  }
  return data;
}

function editableChannelData(saved, snapshot) {
  return addChannelTypeProperties({
    name: saved.name,
    parent: mappedParent(snapshot, saved.parentId),
    position: saved.position,
    permissionOverwrites: saved.permissionOverwrites.map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: BigInt(overwrite.allow),
      deny: BigInt(overwrite.deny),
    })),
  }, saved);
}

async function restoreChannel(client, guild, config, channel, savedInput, meta = {}) {
  const saved = meta.partialSaved ?? savedInput;
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new Error('Missing permission: Manage Channels.');
  }
  const snapshot = config.channel_snapshot ?? { channels: [], categoryMap: {} };
  if (channel) {
    markBotAction(guild.id, 'channel', channel.id);
    await channel.edit(editableChannelData(saved, snapshot), { reason: 'Vanity Guard restoring saved channel settings' });
    return;
  }
  const parentId = mappedParent(snapshot, saved.parentId);
  if (saved.parentId && !guild.channels.cache.has(parentId)) {
    throw new Error(`Saved parent category ${saved.parentId} is not available.`);
  }
  const options = addChannelTypeProperties({
    name: saved.name,
    type: saved.type,
    parent: parentId,
    position: saved.position,
    permissionOverwrites: saved.permissionOverwrites.map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: BigInt(overwrite.allow),
      deny: BigInt(overwrite.deny),
    })),
  }, saved);
  options.reason = 'Vanity Guard restoring a deleted channel';
  markBotAction(guild.id, 'channel-create');
  const created = await guild.channels.create(options);
  const latestSnapshot = getGuardConfig(guild.id)?.channel_snapshot ?? snapshot;
  const nextSnapshot = {
    ...latestSnapshot,
    channelMap: { ...latestSnapshot.channelMap, [saved.id]: created.id },
    categoryMap: saved.type === 4 ? { ...latestSnapshot.categoryMap, [saved.id]: created.id } : latestSnapshot.categoryMap,
  };
  upsertGuardConfig(guild.id, { channel_snapshot: nextSnapshot });
  if (meta.notify !== false) {
    await notifyOwner(client, guild, null, {
      title: 'Channel Antinuke',
      actorId: meta.actorId ?? null,
      what: `A channel was deleted`,
      target: `**${saved.name}** → <#${created.id}>`,
      actionTaken: `Recreated the deleted channel **${saved.name}** as <#${created.id}> from the saved baseline. Discord assigns a new channel ID; deleted message history cannot be restored.`,
    });
  }
  return created;
}

function acceptChannelBaseline(config, channel, action) {
  const savedOff = getSnapshotForChannel(config, channel.id);
  const currentOff = action === 'delete' ? null : serializeChannel(channel);
  const baselineIdOff = savedOff?.id ?? channel.id;
  const entryOff = currentOff
    ? { ...currentOff, id: baselineIdOff, parentId: savedOff?.parentId ?? currentOff.parentId } : null;
  upsertGuardConfig(channel.guild.id, { channel_snapshot: updateChannelSnapshot(config, baselineIdOff, entryOff) });
}

async function handleChannel(client, channel, action, oldChannel = null) {
  const guild = channel.guild;
  const eventTime = Date.now();
  if (!guild || !guardRecognizesChannelType(channel.type)) return;
  const config = getGuardConfig(guild.id);
  if (!config?.enabled) return;
  const settings = guardSettings(guild.id);
  const savedAtStart = getSnapshotForChannel(config, channel.id);
  const parentId = channel.parentId ?? savedAtStart?.parentId ?? oldChannel?.parentId ?? null;
  // Update split: overwrites vs everything else, so each sub-toggle bites.
  let guardedOther = true;
  let guardedOverwrites = true;
  if (action === 'update') {
    const before = oldChannel ? serializeChannel(oldChannel) : savedAtStart;
    const after = serializeChannel(channel);
    const overwriteChanged = JSON.stringify(before?.permissionOverwrites ?? [])
      !== JSON.stringify(after?.permissionOverwrites ?? []);
    const otherFields = ['name', 'parentId', 'position', 'topic', 'nsfw',
      'rateLimitPerUser', 'bitrate', 'userLimit', 'rtcRegion', 'videoQualityMode'];
    const otherChanged = !before || otherFields.some((f) => before[f] !== after?.[f]);
    guardedOther = otherChanged && isGuardSubEnabled(guild.id, 'channels', 'update');
    guardedOverwrites = overwriteChanged && isGuardSubEnabled(guild.id, 'channels', 'overwrites');
    const ignored = guardScope({ settings, module: 'channels', channelId: channel.id, parentId });
    if (!ignored.guarded || (!guardedOther && !guardedOverwrites)) {
      acceptChannelBaseline(config, channel, action);
      logUnguarded(client, guild, `A channel edit (**${channel.name}**)`,
        ignored.guarded ? 'channel edit/overwrite toggles off' : ignored.reason);
      return;
    }
  } else {
    const scope = guardScope({
      settings, module: 'channels', sub: action, channelId: channel.id, parentId,
    });
    if (!scope.guarded) {
      // Unguarded: no revert, no DM; accept into baseline silently.
      acceptChannelBaseline(config, channel, action);
      logUnguarded(client, guild, `A channel ${action} (**${channel.name}**)`, scope.reason);
      return;
    }
  }
  const lockKey = `${guild.id}:${action}:${channel.id}`;
  if (GUARD_LOCKS.has(lockKey)) return;
  GUARD_LOCKS.add(lockKey);
  let actorId = null;
  try {
    const auditAction = action === 'create'
      ? AuditLogEvent.ChannelCreate
      : action === 'delete'
        ? AuditLogEvent.ChannelDelete
        : [
          AuditLogEvent.ChannelUpdate,
          AuditLogEvent.ChannelOverwriteCreate,
          AuditLogEvent.ChannelOverwriteUpdate,
          AuditLogEvent.ChannelOverwriteDelete,
        ];
    actorId = await auditActor(guild, auditAction, channel.id, { eventTime }).catch((error) => {
      log(guild.id, `audit-${action}`, 'failed', { channelId: channel.id, error: error.message });
      return null;
    });
    const decision = decide(guild, config, actorId, 'channel', channel.id);
    const outcome = channelGuardOutcome({ action, decision, dryRun: isGuardDryRun(guild.id) });
    if (decision === 'bot') {
      const latest = getGuardConfig(guild.id);
      const savedBot = latest && getSnapshotForChannel(latest, channel.id);
      if (action === 'update' && savedBot) {
        const current = serializeChannel(channel);
        upsertGuardConfig(guild.id, {
          channel_snapshot: updateChannelSnapshot(latest, savedBot.id, { ...current, id: savedBot.id, parentId: savedBot.parentId }),
        });
      } else if (action === 'create' && latest && !getSnapshotForChannel(latest, channel.id)) {
        const current = serializeChannel(channel);
        if (current) upsertGuardConfig(guild.id, { channel_snapshot: updateChannelSnapshot(latest, channel.id, current) });
      } else if (action === 'delete' && latest && savedBot) {
        upsertGuardConfig(guild.id, { channel_snapshot: updateChannelSnapshot(latest, savedBot.id, null) });
      }
      return;
    }
    if (!actorId && revertCooldown(guild.id, 'channel', channel.id)) return;
    const latestConfig = getGuardConfig(guild.id);
    if (!latestConfig?.enabled) return;
    const saved = getSnapshotForChannel(latestConfig, channel.id);
    if (actorId === client.user.id) {
      if (action === 'update' && saved) {
        const current = serializeChannel(channel);
        const baselineEntry = { ...current, id: saved.id, parentId: saved.parentId };
        upsertGuardConfig(guild.id, { channel_snapshot: updateChannelSnapshot(latestConfig, saved.id, baselineEntry) });
      }
      return;
    }

    // Allowlisted humans and trusted bots/apps: accept + update baseline.
    // (isAllowed already accounts for panic suspending both lists.)
    if (decision === 'allow' || isAllowed(latestConfig, actorId, guild)) {
      const current = action === 'delete' ? null : serializeChannel(channel);
      const baselineId = saved?.id ?? channel.id;
      const baselineEntry = current ? { ...current, id: baselineId, parentId: saved?.parentId ?? current.parentId } : null;
      upsertGuardConfig(guild.id, { channel_snapshot: updateChannelSnapshot(latestConfig, baselineId, baselineEntry) });
      return;
    }

    const what = {
      create: 'A channel was created',
      delete: 'A channel was deleted',
      update: 'A channel was edited',
    }[action];
    const target = `**${saved?.name ?? channel.name}**${action === 'delete' ? '' : ` (<#${channel.id}>)`}`;

    if (outcome.outcome === 'dry-run') {
      const would = action !== 'create' && !saved
        ? 'alerted the owner, because no saved baseline copy of this channel exists to restore from'
        : outcome.wouldHave;
      await notifyOwner(client, guild, null, {
        title: 'Channel Antinuke', actorId, target, dryRun: true,
        what: `Dry run — would have reverted a channel ${action === 'create' ? 'creation' : action === 'delete' ? 'deletion' : 'edit'}`,
        actionTaken: `Dry run — would have reverted this: the bot would have ${would}. Nothing was changed and the baseline was not updated. Turn it off with \`/guard dry-run state:off\` to enforce.`,
      });
      return;
    }

    if (action === 'create') {
      // Unverified and unauthorized creates are removed automatically.
      if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
        throw new Error('Missing permission: Manage Channels.');
      }
      const removedName = channel.name;
      markBotAction(guild.id, 'channel-delete', channel.id);
      await channel.delete('Vanity Guard removing an unauthorized channel');
      await notifyOwner(client, guild, null, {
        title: 'Channel Antinuke', actorId, what,
        target: `**${removedName}**`,
        actionTaken: `Removed the newly created channel **${removedName}**.`,
      });
      return;
    }
    if (action === 'delete') {
      if (!saved) {
        await notifyOwner(client, guild, null, {
          title: 'Channel Antinuke', actorId, what, target,
          actionTaken: 'Alerted the owner: no saved baseline copy of this channel exists, so the bot could not recreate it. Run `/guard setup` to refresh the baseline.',
        });
        return;
      }
      await restoreChannel(client, guild, latestConfig, null, saved, { actorId });
      return;
    }
    if (!saved) {
      await notifyOwner(client, guild, null, {
        title: 'Channel Antinuke', actorId, what, target,
        actionTaken: 'Alerted the owner: no saved baseline copy of this channel exists, so the bot could not restore its settings. Run `/guard setup` to refresh the baseline.',
      });
      return;
    }
    const currentNow = serializeChannel(channel);
    const partialSaved = {
      ...saved,
      // Unguarded parts keep their new values (and join the baseline).
      ...(guardedOther ? {} : {
        name: currentNow.name, parentId: currentNow.parentId, position: currentNow.position,
        topic: currentNow.topic, nsfw: currentNow.nsfw,
        rateLimitPerUser: currentNow.rateLimitPerUser, bitrate: currentNow.bitrate,
        userLimit: currentNow.userLimit, rtcRegion: currentNow.rtcRegion,
        videoQualityMode: currentNow.videoQualityMode,
      }),
      ...(guardedOverwrites ? {} : { permissionOverwrites: currentNow.permissionOverwrites }),
    };
    await restoreChannel(client, guild, latestConfig, channel, saved, { actorId, notify: false, partialSaved });
    if (!guardedOther || !guardedOverwrites) {
      const latest2 = getGuardConfig(guild.id);
      upsertGuardConfig(guild.id, {
        channel_snapshot: updateChannelSnapshot(latest2, saved.id, { ...partialSaved, id: saved.id }),
      });
    }
    await notifyOwner(client, guild, null, {
      title: 'Channel Antinuke', actorId, what, target,
      actionTaken: `Restored channel **${saved.name}** to its saved baseline settings (name, topic, position, and permission overwrites).`,
    });
  } catch (error) {
    log(guild.id, `restore-${action}`, 'failed', { channelId: channel.id, error: error.message });
    await notifyOwner(client, guild, null, {
      title: 'Channel Antinuke', actorId,
      what: `A channel ${action} could not be reverted`,
      target: `**${channel.name}**`,
      actionTaken: `Alerted the owner: restoring the channel ${action} failed (${error.message}). Check the bot permissions and role position, then fix the channel manually if needed.`,
    }).catch(() => {});
  } finally {
    GUARD_LOCKS.delete(lockKey);
  }
}

export function handleChannelCreate(client, channel) {
  return handleChannel(client, channel, 'create');
}

export function handleChannelDelete(client, channel) {
  return handleChannel(client, channel, 'delete');
}

export function handleChannelUpdate(client, oldChannel, newChannel) {
  return handleChannel(client, newChannel, 'update', oldChannel);
}

// --- Guild (server) settings restore, shared by guard + panic ---
export const GUILD_FIELD_SUBS = Object.freeze({
  name: 'name', icon: 'icon', description: 'description', banner: 'banner',
  splash: 'banner', afkChannelId: 'other', afkTimeout: 'other',
  systemChannelId: 'other', rulesChannelId: 'other',
  publicUpdatesChannelId: 'other', verificationLevel: 'other',
  explicitContentFilter: 'other', defaultMessageNotifications: 'other',
  preferredLocale: 'other', vanityURLCode: 'vanity',
});
function buildGuildRestore(guild, config, onlySubs = null) {
  const wanted = (sub) => !onlySubs || onlySubs.has(sub);
  const savedGuild = config.snapshot?.guild ?? null;
  const changes = [];
  const edit = {};
  if (wanted('name') && config.server_name && guild.name !== config.server_name) {
    edit.name = config.server_name; changes.push('server name');
  }
  if (savedGuild) {
    for (const field of ['description', 'afkChannelId', 'afkTimeout', 'systemChannelId',
      'rulesChannelId', 'publicUpdatesChannelId', 'verificationLevel',
      'explicitContentFilter', 'defaultMessageNotifications', 'preferredLocale']) {
      if (wanted(GUILD_FIELD_SUBS[field]) && guild[field] !== savedGuild[field]) { edit[field] = savedGuild[field]; changes.push(field); }
    }
    if (wanted('icon') && guild.icon !== savedGuild.icon) { edit.icon = savedGuild.iconUrl ?? null; changes.push('server icon'); }
    if (wanted('banner') && guild.banner !== savedGuild.banner) { edit.banner = savedGuild.bannerUrl ?? null; changes.push('server banner'); }
    if (wanted('banner') && guild.splash !== savedGuild.splash) { edit.splash = savedGuild.splashUrl ?? null; changes.push('invite splash'); }
  }
  return { edit, changes };
}

// Applies the baseline guild edit + vanity. Returns { changes, vanityChanged }.
// On a full-edit failure (e.g. an expired icon/banner URL) retries with the
// core fields only, so one bad image cannot block the rest of the restore.
async function applyGuildRestore(client, guild, config, currentVanity, onlySubs = null) {
  const { edit, changes } = buildGuildRestore(guild, config, onlySubs);
  const applied = [];
  if (Object.keys(edit).length) {
    markBotAction(guild.id, 'guild-update');
    try {
      await guild.edit({ ...edit, reason: 'Guard restoring saved server settings' });
      applied.push(...changes);
    } catch (error) {
      const core = { ...edit };
      delete core.icon; delete core.banner; delete core.splash;
      if (!Object.keys(core).length) throw error;
      markBotAction(guild.id, 'guild-update');
      await guild.edit({ ...core, reason: 'Guard restoring saved server settings' });
      applied.push(...changes.filter((c) => !['server icon', 'server banner', 'invite splash'].includes(c)));
      log(guild.id, 'restore-guild-images', 'failed', { error: error.message });
    }
  }
  let vanityChanged = false;
  if ((!onlySubs || onlySubs.has('vanity')) && currentVanity !== undefined && currentVanity !== config.vanity_code) {
    if (!client.rest?.patch) throw new Error('Vanity restore is unavailable in this runtime.');
    markBotAction(guild.id, 'guild-update');
    await client.rest.patch(`/guilds/${guild.id}/vanity-url`, {
      body: { code: config.vanity_code },
      reason: 'Guard restoring saved vanity URL',
    });
    applied.push('vanity URL');
    vanityChanged = true;
  }
  return { changes: applied, vanityChanged };
}

export async function handleGuildUpdate(client, oldGuild, newGuild) {
  const eventTime = Date.now();
  const config = getGuardConfig(newGuild.id);
  if (!config?.enabled) return;
  const watched = Object.keys(GUILD_FIELD_SUBS);
  const changedSubs = new Set(watched
    .filter((f) => oldGuild[f] !== newGuild[f])
    .map((f) => GUILD_FIELD_SUBS[f]));
  if (!changedSubs.size) return;
  const guardedSubs = new Set([...changedSubs]
    .filter((sub) => isGuardSubEnabled(newGuild.id, 'guild', sub)));
  if (!guardedSubs.size) {
    // Unguarded fields only: accept into baseline, no revert, no DM.
    upsertGuardConfig(newGuild.id, {
      server_name: newGuild.name,
      vanity_code: await vanityCode(newGuild),
      snapshot: config.snapshot
        ? { ...config.snapshot, guild: serializeGuild(newGuild) } : config.snapshot,
    });
    logUnguarded(client, newGuild, 'A server settings change',
      isGuardModuleEnabled(newGuild.id, 'guild') ? `guild ${[...changedSubs].join('/')} off` : 'guild module off');
    return;
  }
  // Icon cycler / bot's own edit: accept and refresh baseline.
  if (isBotAction(newGuild.id, 'guild-update') || isBotAction(newGuild.id, 'guild-icon')) {
    upsertGuardConfig(newGuild.id, {
      server_name: newGuild.name,
      snapshot: config.snapshot ? { ...config.snapshot, guild: serializeGuild(newGuild) } : config.snapshot,
    });
    return;
  }
  const lockKey = `${newGuild.id}:guild-update`;
  if (GUARD_LOCKS.has(lockKey)) return;
  GUARD_LOCKS.add(lockKey);
  let actorId = null;
  try {
    const currentVanity = await vanityCode(newGuild);
    actorId = await auditActor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id, { eventTime }).catch((error) => {
      log(newGuild.id, 'audit-guild-update', 'failed', { error: error.message });
      return null;
    });
    const latestConfig = getGuardConfig(newGuild.id);
    if (!latestConfig?.enabled) return;
    const decision = decide(newGuild, latestConfig, actorId, 'guild-update', newGuild.id);
    if (decision === 'bot' || decision === 'allow') {
      upsertGuardConfig(newGuild.id, {
        server_name: newGuild.name,
        vanity_code: currentVanity,
        snapshot: latestConfig.snapshot
          ? { ...latestConfig.snapshot, guild: serializeGuild(newGuild) } : latestConfig.snapshot,
      });
      return;
    }
    if (!actorId && revertCooldown(newGuild.id, 'guild', newGuild.id)) return;
    const { changes: pending } = buildGuildRestore(newGuild, latestConfig, guardedSubs);
    if (guardedSubs.has('vanity') && currentVanity !== latestConfig.vanity_code) pending.push('vanity URL');
    if (!pending.length) return; // already matches the baseline
    if (isGuardDryRun(newGuild.id)) {
      await notifyOwner(client, newGuild, null, {
        title: 'Server Antinuke', actorId, dryRun: true,
        what: 'Dry run — would have reverted a server settings change',
        target: `**${newGuild.name}**`,
        actionTaken: `Dry run — would have reverted this: the bot would have restored ${pending.join(', ')} to the saved baseline. Nothing was changed and the baseline was not updated. Turn it off with \`/guard dry-run state:off\` to enforce.`,
      });
      return;
    }
    if (!newGuild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) {
      throw new Error('Missing permission: Manage Server.');
    }
    const captured = serializeGuild(newGuild);
    const { changes } = await applyGuildRestore(client, newGuild, latestConfig, currentVanity, guardedSubs);
    // Unguarded fields that changed in the same edit join the baseline.
    if (guardedSubs.size < changedSubs.size && latestConfig.snapshot?.guild) {
      const baselineGuild = { ...latestConfig.snapshot.guild };
      for (const field of watched) {
        if (field !== 'vanityURLCode' && !guardedSubs.has(GUILD_FIELD_SUBS[field])) {
          baselineGuild[field] = captured[field];
          if (field === 'icon') baselineGuild.iconUrl = captured.iconUrl;
          if (field === 'banner') baselineGuild.bannerUrl = captured.bannerUrl;
          if (field === 'splash') baselineGuild.splashUrl = captured.splashUrl;
        }
      }
      upsertGuardConfig(newGuild.id, {
        ...(guardedSubs.has('name') ? {} : { server_name: newGuild.name }),
        ...(guardedSubs.has('vanity') ? {} : { vanity_code: currentVanity }),
        snapshot: { ...latestConfig.snapshot, guild: baselineGuild },
      });
    }
    if (changes.length) {
      await notifyOwner(client, newGuild, null, {
        title: 'Server Antinuke', actorId,
        what: 'Server settings were changed',
        target: `**${latestConfig.server_name ?? newGuild.name}**`,
        actionTaken: `Restored ${changes.join(', ')} to the saved baseline.`,
      });
    }
  } catch (error) {
    log(newGuild.id, 'restore-guild-update', 'failed', { error: error.message });
    await notifyOwner(client, newGuild, null, {
      title: 'Server Antinuke', actorId,
      what: 'A server settings change could not be reverted',
      target: `**${newGuild.name}**`,
      actionTaken: `Alerted the owner: restoring server settings failed (${error.message}). Check the bot permissions, then fix the settings manually if needed.`,
    }).catch(() => {});
  } finally {
    GUARD_LOCKS.delete(lockKey);
  }
}

// --- Panic lockdown ---
// What panic does, precisely:
// 1. Saves a pre-panic snapshot of the current state to the guild setting
//    'guardPanicSnapshot' (kept after panic ends, for reference; re-running
//    panic while already active keeps the original snapshot and extends).
// 2. Sets panicUntil (default 60 minutes). While active, the allowlist and
//    trusted bots are suspended and dry-run is suspended: only the guild
//    owner, the configured OWNER_ID, and this bot may change guarded
//    settings; everyone/everything else is reverted, including unverified
//    actors. Panic expires on its own at panicUntil, or early via endPanic
//    (`/guard panic-off`). Ending panic does not undo the restore below.
// 3. Immediately restores the saved baseline, best-effort, counting
//    restored / skipped (already matching, managed, or bot-managed) /
//    failed: server name/icon/banner/splash/description and settings plus
//    vanity; every baseline channel/category (settings edited back, missing
//    ones recreated with a new ID); every baseline role (settings edited
//    back, missing non-managed ones recreated with saved members).
//    Channels/roles that are not in the baseline are left in place and
//    counted as extras in the summary — panic never deletes data that is
//    not in the baseline. Emojis, stickers, and webhooks are not restored
//    by panic (the live guard still protects them during panic). Modules
//    that are off are skipped by the panic restore too and named in the
//    summary; panic does not turn modules back on.
// 4. Sends one aggregated bleed DM + log summary with the counts.
function channelMatchesSaved(current, saved, snapshot) {
  if (!current) return false;
  const normalized = {
    ...current,
    id: saved.id,
    parentId: current.parentId === mappedParent(snapshot, saved.parentId)
      ? saved.parentId : current.parentId,
  };
  return JSON.stringify(normalized) === JSON.stringify(saved);
}

export async function panicLockdown(client, guild, { minutes = 60, actorId = null } = {}) {
  const config = getGuardConfig(guild.id);
  if (!config?.enabled) {
    throw new BotError('BAD_INPUT', 'Run /guard setup before panic lockdown, so there is a baseline to restore.');
  }
  const mins = Math.min(1440, Math.max(1, Math.trunc(Number(minutes)) || 60));
  const panicUntil = Date.now() + mins * 60_000;
  const alreadyActive = isPanicActive(guild.id);

  if (!alreadyActive) {
    const current = await buildExtendedSnapshot(guild).catch(() => null);
    setGuildSetting(guild.id, 'guardPanicSnapshot', {
      takenAt: Date.now(),
      panicUntil,
      guild: serializeGuild(guild),
      vanityCode: await vanityCode(guild).catch(() => guild.vanityURLCode ?? null),
      channels: channelSnapshot(guild),
      roles: (current?.roles ?? []).map(({ memberIds, ...role }) => role),
      emojis: current?.emojis ?? [],
      stickers: current?.stickers ?? [],
      webhooks: current?.webhooks ?? [],
    });
  }
  // Lock first, then restore: concurrent guarded changes are reverted while
  // the restore runs, and the bot's own restore edits are marked as bot
  // actions so the guard never reverts them.
  setGuardSettings(guild.id, { panicUntil });

  let restored = 0;
  let skipped = 0;
  let failed = 0;
  const failures = [];
  const noteFailure = (label, error) => {
    failed += 1;
    if (failures.length < 10) failures.push(`${label}: ${error.message}`);
    log(guild.id, 'panic-restore', 'failed', { label, error: error.message });
  };

  const modulesSkipped = GUARD_MODULES
    .filter((m) => !isGuardModuleEnabled(guild.id, m.value)).map((m) => m.value);

  // Server settings + vanity (guild module).
  if (!isGuardModuleEnabled(guild.id, 'guild')) skipped += 1;
  else try {
    const latest = getGuardConfig(guild.id);
    const currentVanity = await vanityCode(guild);
    const guardedGuildSubs = new Set(GUARD_SUBTOGGLES.guild.map((x) => x.value)
      .filter((sub) => isGuardSubEnabled(guild.id, 'guild', sub)));
    const { changes } = buildGuildRestore(guild, latest, guardedGuildSubs);
    if (!changes.length && (!guardedGuildSubs.has('vanity') || currentVanity === latest.vanity_code)) skipped += 1;
    else {
      await applyGuildRestore(client, guild, latest, currentVanity, guardedGuildSubs);
      restored += 1;
    }
  } catch (error) { noteFailure('server settings', error); }

  // Channels/categories: categories first so parents exist for children.
  const savedChannels = isGuardModuleEnabled(guild.id, 'channels')
    ? [...(getGuardConfig(guild.id)?.channel_snapshot?.channels ?? [])]
      .sort((a, b) => (a.type === 4 ? 0 : 1) - (b.type === 4 ? 0 : 1) || a.position - b.position)
    : [];
  const panicSettings = guardSettings(guild.id);
  for (const saved of savedChannels) {
    if (panicSettings.ignoredChannels.includes(saved.id)
      || panicSettings.ignoredCategories.includes(saved.id)
      || (saved.parentId && panicSettings.ignoredCategories.includes(saved.parentId))) {
      skipped += 1; continue;
    }
    try {
      const latest = getGuardConfig(guild.id);
      const snapshot = latest.channel_snapshot ?? { channels: [], categoryMap: {}, channelMap: {} };
      const currentId = snapshot.channelMap?.[saved.id] ?? snapshot.categoryMap?.[saved.id] ?? saved.id;
      const channel = guild.channels.cache.get(currentId)
        ?? await guild.channels.fetch(currentId).catch(() => null);
      if (!channel) {
        if (!isGuardSubEnabled(guild.id, 'channels', 'delete')) { skipped += 1; continue; }
        await restoreChannel(client, guild, latest, null, saved, { notify: false });
        restored += 1;
      } else if (channelMatchesSaved(serializeChannel(channel), saved, snapshot)
        || !isGuardSubEnabled(guild.id, 'channels', 'update')) {
        skipped += 1;
      } else {
        await restoreChannel(client, guild, latest, channel, saved, { notify: false });
        restored += 1;
      }
    } catch (error) { noteFailure(`channel ${saved.name}`, error); }
  }
  const baselineChannelIds = new Set();
  {
    const snapshot = getGuardConfig(guild.id)?.channel_snapshot ?? {};
    for (const saved of snapshot.channels ?? []) baselineChannelIds.add(saved.id);
    for (const id of Object.values(snapshot.channelMap ?? {})) baselineChannelIds.add(id);
    for (const id of Object.values(snapshot.categoryMap ?? {})) baselineChannelIds.add(id);
  }
  const extraChannels = [...guild.channels.cache.values()]
    .filter((c) => guardRecognizesChannelType(c.type) && !baselineChannelIds.has(c.id)).length;

  // Roles.
  const savedRoles = isGuardModuleEnabled(guild.id, 'roles')
    ? [...(getGuardConfig(guild.id)?.snapshot?.roles ?? [])] : [];
  for (const saved of savedRoles) {
    try {
      if (saved.managed || saved.id === guild.id || isBotManagedRole(guild, saved.id)
        || panicSettings.ignoredRoles.includes(saved.id)) {
        skipped += 1;
        continue;
      }
      const role = guild.roles.cache.get(saved.id)
        ?? await guild.roles.fetch(saved.id).catch(() => null);
      if (!role) {
        if (!isGuardSubEnabled(guild.id, 'roles', 'delete')) { skipped += 1; continue; }
        markBotAction(guild.id, 'role-create');
        const created = await guild.roles.create({
          name: saved.name, color: saved.color, hoist: saved.hoist,
          mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
          position: saved.position,
          ...(saved.unicodeEmoji ? { unicodeEmoji: saved.unicodeEmoji } : saved.iconUrl ? { icon: saved.iconUrl } : {}),
          reason: 'Guard panic lockdown restoring a deleted role',
        }).catch(async () => guild.roles.create({
          name: saved.name, color: saved.color, hoist: saved.hoist,
          mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
          reason: 'Guard panic lockdown restoring a deleted role',
        }));
        const latest = getGuardConfig(guild.id);
        if (latest?.snapshot) {
          latest.snapshot.roleMap = { ...latest.snapshot.roleMap, [saved.id]: created.id };
          latest.snapshot.roles = latest.snapshot.roles.map((r) => (r.id === saved.id ? { ...saved, id: created.id } : r));
          saveSnapshot(guild.id, latest.snapshot);
        }
        for (const userId of saved.memberIds ?? []) {
          const member = await guild.members.fetch(userId).catch(() => null);
          if (member) {
            markBotAction(guild.id, 'member-role', userId);
            await member.roles.add(created, 'Guard panic lockdown restoring role members').catch(() => {});
          }
        }
        restored += 1;
      } else if (
        role.name === saved.name && role.color === saved.color && role.hoist === saved.hoist
        && role.mentionable === saved.mentionable
        && role.permissions.bitfield.toString() === String(saved.permissions)
      ) {
        skipped += 1;
      } else if (!isGuardSubEnabled(guild.id, 'roles', 'update')
        && !(panicSettings.modules.dangerousRoles && panicSettings.sub.roles.dangerousGrants
          && permissionEscalation(saved, role))) {
        skipped += 1;
      } else {
        markBotAction(guild.id, 'role', role.id);
        await role.edit({
          name: saved.name, color: saved.color, hoist: saved.hoist,
          mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
          reason: 'Guard panic lockdown restoring saved role settings',
        });
        restored += 1;
      }
    } catch (error) { noteFailure(`role ${saved.name}`, error); }
  }
  const baselineRoleIds = new Set(savedRoles.map((r) => r.id));
  const extraRoles = [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && !r.managed && !baselineRoleIds.has(r.id)).length;

  const result = {
    panicUntil, minutes: mins, alreadyActive, restored, skipped, failed,
    failures, extraChannels, extraRoles, modulesSkipped,
  };
  await notifyGuard(client, guild, null, {
    title: 'Guard Panic Lockdown', actorId,
    what: alreadyActive ? 'Panic lockdown was extended' : 'Panic lockdown was started',
    target: `**${guild.name}**`,
    actionTaken: `Locked Guard until <t:${Math.floor(panicUntil / 1000)}:F>: only the server owner, the configured bot owner, and this bot may change guarded settings — the allowlist, trusted bots, and dry-run are suspended. Restored the saved baseline now: ${restored} restored, ${skipped} already matching/skipped, ${failed} failed. ${extraChannels} channel(s) and ${extraRoles} role(s) outside the baseline were left in place.${modulesSkipped.length ? ` Modules off and skipped by the restore: ${modulesSkipped.join(', ')}.` : ''} End it early with \`/guard panic-off\`.`,
    allowlistHint: 'Allowlist and trusted bots are suspended during panic. End panic with `/guard panic-off` to restore normal access.',
    fields: failures.length
      ? [{ name: 'Restore failures', value: failures.join('\n').slice(0, 1024), inline: false }]
      : [],
  }).catch(() => {});
  return result;
}

export async function endPanic(client, guild, { actorId = null } = {}) {
  const wasActive = isPanicActive(guild.id);
  setGuardSettings(guild.id, { panicUntil: null });
  const snapshot = getGuildSetting(guild.id, 'guardPanicSnapshot', null);
  if (snapshot) setGuildSetting(guild.id, 'guardPanicSnapshot', { ...snapshot, endedAt: Date.now() });
  await notifyGuard(client, guild, null, {
    title: 'Guard Panic Ended', actorId, alert: false,
    what: wasActive ? 'Panic lockdown was ended' : 'Panic lockdown was cleared (it was not active)',
    target: `**${guild.name}**`,
    actionTaken: 'Cleared the panic lock: the allowlist and trusted bots work again, and dry-run resumes if it was on. The baseline restore done at panic start is not undone.',
  }).catch(() => {});
  return { wasActive, panicUntil: null };
}

export function addGuardAllowlistUser(guildId, userId) {
  const config = getGuardConfig(guildId);
  if (!config) throw new Error('Run /guard setup before editing the allowlist.');
  if (config.allowlist.includes(userId)) return config;
  return upsertGuardConfig(guildId, { allowlist: [...config.allowlist, userId] });
}

export function removeGuardAllowlistUser(guildId, userId) {
  const config = getGuardConfig(guildId);
  if (!config) throw new Error('Run /guard setup before editing the allowlist.');
  return upsertGuardConfig(guildId, { allowlist: config.allowlist.filter((id) => id !== userId) });
}

export function guardRecognizesChannelType(type) {
  return CHANNEL_TYPES.has(type);
}

// --- Extended guard: guild settings, roles, emojis, stickers, webhooks ---
export function serializeGuild(guild) {
  return {
    name: guild.name, icon: guild.icon ?? null,
    iconUrl: guild.icon ? guild.iconURL({ extension: guild.icon.startsWith('a_') ? 'gif' : 'png', size: 1024 }) : null,
    description: guild.description ?? null,
    banner: guild.banner ?? null,
    bannerUrl: guild.banner ? guild.bannerURL({ extension: guild.banner.startsWith('a_') ? 'gif' : 'png', size: 1024 }) : null,
    splash: guild.splash ?? null,
    splashUrl: guild.splashURL ? guild.splashURL({ size: 1024 }) : null,
    afkChannelId: guild.afkChannelId ?? null, afkTimeout: guild.afkTimeout,
    systemChannelId: guild.systemChannelId ?? null,
    rulesChannelId: guild.rulesChannelId ?? null,
    publicUpdatesChannelId: guild.publicUpdatesChannelId ?? null,
    verificationLevel: guild.verificationLevel,
    explicitContentFilter: guild.explicitContentFilter,
    defaultMessageNotifications: guild.defaultMessageNotifications,
    preferredLocale: guild.preferredLocale,
  };
}

function serializeRole(role) {
  return {
    id: role.id, name: role.name, color: role.color, hoist: role.hoist,
    mentionable: role.mentionable, permissions: role.permissions.bitfield.toString(),
    position: role.position, managed: role.managed,
    iconUrl: role.icon ? role.iconURL({ size: 128 }) : null,
    unicodeEmoji: role.unicodeEmoji ?? null,
    memberIds: [...role.members.keys()].slice(0, 500),
  };
}
function serializeEmoji(emoji) {
  return {
    id: emoji.id, name: emoji.name, animated: emoji.animated,
    url: emoji.imageURL ? emoji.imageURL({ size: 128 }) : null,
    roleIds: [...(emoji.roles?.cache?.keys() ?? [])],
  };
}
function serializeSticker(sticker) {
  return {
    id: sticker.id, name: sticker.name, description: sticker.description ?? '',
    tags: sticker.tags ?? '', url: sticker.url ?? null, format: sticker.format,
  };
}

export async function buildExtendedSnapshot(guild) {
  let webhooks = [];
  try {
    const fetched = await guild.fetchWebhooks();
    webhooks = [...fetched.values()].map((w) => ({
      id: w.id, name: w.name, channelId: w.channelId, avatar: w.avatar ?? null,
    }));
  } catch { webhooks = []; }
  return {
    guild: serializeGuild(guild),
    roles: [...guild.roles.cache.values()].filter((r) => r.id !== guild.id).map(serializeRole),
    emojis: [...guild.emojis.cache.values()].map(serializeEmoji),
    stickers: [...guild.stickers.cache.values()].map(serializeSticker),
    webhooks,
    roleMap: {}, emojiMap: {}, stickerMap: {},
  };
}

function saveSnapshot(guildId, snapshot) {
  upsertGuardConfig(guildId, { snapshot });
}
function isBotManagedRole(guild, roleId) {
  if (getPersonalRoleByRoleId(guild.id, roleId)) return true;
  const rep = getRepConfig(guild.id);
  return Boolean(rep && [rep.rep_role_id, rep.vanity_vc_role_id, rep.top10_role_id].includes(roleId));
}

const ENTITY_MODULES = { role: 'roles', emoji: 'emojis', sticker: 'stickers' };
const ENTITY_TITLES = { role: 'Role Antinuke', emoji: 'Emoji Antinuke', sticker: 'Sticker Antinuke' };

// Permission bits whose gain counts as escalation for dangerousRoles.
const DANGEROUS_PERMISSIONS = [
  PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks, PermissionFlagsBits.ManageGuildExpressions,
  PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.MentionEveryone,
];
function permissionEscalation(saved, entity) {
  try {
    const before = BigInt(saved?.permissions ?? '0');
    const after = entity.permissions?.bitfield ?? 0n;
    const gained = after & ~before;
    return DANGEROUS_PERMISSIONS.some((bit) => (gained & BigInt(bit)) !== 0n);
  } catch { return false; }
}

async function guardEntity(client, guild, kind, action, entity, auditActions, handlers) {
  const eventTime = Date.now();
  const config = getGuardConfig(guild.id);
  if (!config?.enabled || !config.snapshot) return;
  const title = ENTITY_TITLES[kind] ?? 'Guard Antinuke';
  const target = `**${entity.name ?? kind}**`;
  const lockKey = `${guild.id}:${kind}:${action}:${entity.id}`;
  if (GUARD_LOCKS.has(lockKey)) return;
  GUARD_LOCKS.add(lockKey);
  let actorId = null;
  try {
    const settings = guardSettings(guild.id);
    const dangerousOn = settings.modules.dangerousRoles
      && settings.sub.roles.dangerousGrants !== false;
    if (kind === 'role' && isBotManagedRole(guild, entity.id)) {
      // Personal/rep roles are governed by the dangerousRoles module.
      if (!dangerousOn || settings.ignoredRoles.includes(entity.id)) {
        if (action !== 'delete') {
          const snap = getGuardConfig(guild.id)?.snapshot;
          if (snap) {
            snap.roles = [...snap.roles.filter((r) => r.id !== entity.id), serializeRole(entity)];
            saveSnapshot(guild.id, snap);
          }
        }
        return;
      }
      // Bot and the role's owner may edit; anyone else is reverted.
      const personal = getPersonalRoleByRoleId(guild.id, entity.id);
      actorId = await auditActor(guild, auditActions, entity.id, { eventTime }).catch(() => null);
      const latest = getGuardConfig(guild.id);
      const decision = decide(guild, latest, actorId, kind, entity.id);
      const ownerEdit = personal && actorId === personal.user_id && !isPanicActive(guild.id);
      if (decision === 'bot' || decision === 'allow' || ownerEdit || action === 'create') {
        if (action !== 'delete') {
          const snap = latest.snapshot;
          snap.roles = [...snap.roles.filter((r) => r.id !== entity.id), serializeRole(entity)];
          saveSnapshot(guild.id, snap);
        }
        return;
      }
      if (action === 'update' && personal) {
        if (isGuardDryRun(guild.id)) {
          await notifyOwner(client, guild, null, {
            title, actorId, target, dryRun: true,
            what: 'Dry run — would have reverted an FG role edit',
            actionTaken: `Dry run — would have reverted this: the bot would have restored FG role **${entity.name}** to its saved settings. Nothing was changed and the baseline was not updated. Turn it off with \`/guard dry-run state:off\` to enforce.`,
          });
          return;
        }
        markBotAction(guild.id, 'role', entity.id);
        await entity.edit({
          name: personal.name ?? entity.name,
          color: personal.color ?? '#5865F2',
          hoist: Boolean(personal.hoist), mentionable: Boolean(personal.mentionable),
          permissions: [],
          reason: 'Guard restoring FG role settings',
        }).catch(() => {});
        await notifyOwner(client, guild, null, {
          title, actorId, target,
          what: 'An FG role was edited',
          actionTaken: `Restored FG role **${entity.name}** to its saved settings and cleared its permissions.`,
        });
      }
      return;
    }

    const scope = guardScope({
      settings, module: ENTITY_MODULES[kind], sub: action,
      roleId: kind === 'role' ? entity.id : null,
    });
    const escalationPath = kind === 'role' && ['create', 'update'].includes(action)
      && dangerousOn && scope.reason !== 'ignored role';
    if (!scope.guarded && !escalationPath) {
      // Unguarded: no revert, no DM; accept into baseline silently.
      await handlers.accept(config.snapshot);
      logUnguarded(client, guild, `A ${kind} ${action} (**${entity.name ?? kind}**)`, scope.reason);
      return;
    }

    actorId = await auditActor(guild, auditActions, entity.id, { eventTime }).catch(() => null);
    const latest = getGuardConfig(guild.id);
    if (!latest?.enabled || !latest.snapshot) return;
    const decision = decide(guild, latest, actorId, kind, entity.id);
    if (decision === 'bot' || decision === 'allow') {
      await handlers.accept(latest.snapshot);
      return;
    }
    if (!scope.guarded) {
      // Role create/edit unguarded, dangerous grants guarded: only a
      // dangerous-permission escalation is reverted; the rest is accepted.
      const savedRole = latest.snapshot.roles.find((r) => r.id === entity.id);
      if (!permissionEscalation(savedRole, entity)) {
        await handlers.accept(latest.snapshot);
        logUnguarded(client, guild, `A role ${action} (**${entity.name}**)`, scope.reason);
        return;
      }
    }
    if (!actorId && revertCooldown(guild.id, kind, entity.id)) return;
    if (isGuardDryRun(guild.id)) {
      const would = handlers.wouldRevert
        ? handlers.wouldRevert(latest.snapshot)
        : `reverted the ${kind} ${action}`;
      await notifyOwner(client, guild, null, {
        title, actorId, target, dryRun: true,
        what: `Dry run — would have reverted a ${kind} ${action === 'create' ? 'creation' : action === 'delete' ? 'deletion' : 'edit'}`,
        actionTaken: `Dry run — would have reverted this: the bot would have ${would}. Nothing was changed and the baseline was not updated. Turn it off with \`/guard dry-run state:off\` to enforce.`,
      });
      return;
    }
    await handlers.revert(latest.snapshot, actorId);
  } catch (error) {
    log(guild.id, `${kind}-${action}`, 'failed', { targetId: entity.id, error: error.message });
    await notifyOwner(client, guild, null, {
      title, actorId, target,
      what: `A ${kind} ${action} could not be reverted`,
      actionTaken: `Alerted the owner: restoring the ${kind} ${action} failed (${error.message}). Check the bot permissions and role position, then fix it manually if needed.`,
    }).catch(() => {});
  } finally {
    GUARD_LOCKS.delete(lockKey);
  }
}

function entityNotify(client, guild, kind, actorId, what, target, actionTaken) {
  return notifyOwner(client, guild, null, {
    title: ENTITY_TITLES[kind] ?? 'Guard Antinuke', actorId, what, target, actionTaken,
  });
}

export function handleRoleCreate(client, role) {
  return guardEntity(client, role.guild, 'role', 'create', role, AuditLogEvent.RoleCreate, {
    accept: async (snap) => { snap.roles = [...snap.roles.filter((r) => r.id !== role.id), serializeRole(role)]; saveSnapshot(role.guild.id, snap); },
    wouldRevert: () => (role.managed
      ? `alerted the owner, because role **${role.name}** is a managed/integration role the bot cannot delete`
      : `removed the newly created role **${role.name}**`),
    revert: async (_snap, actorId) => {
      if (role.managed) {
        await entityNotify(client, role.guild, 'role', actorId, 'A role was created', `**${role.name}**`,
          `Alerted the owner: **${role.name}** is a managed/integration role, so the bot cannot delete it. Remove the integration or the role manually if it should not exist.`);
        return;
      }
      markBotAction(role.guild.id, 'role-delete', role.id);
      await role.delete('Guard removing an unauthorized role');
      await entityNotify(client, role.guild, 'role', actorId, 'A role was created', `**${role.name}**`,
        `Removed the newly created role **${role.name}**.`);
    },
  });
}
export function handleRoleDelete(client, role) {
  return guardEntity(client, role.guild, 'role', 'delete', role, AuditLogEvent.RoleDelete, {
    accept: async (snap) => { snap.roles = snap.roles.filter((r) => r.id !== role.id); saveSnapshot(role.guild.id, snap); },
    wouldRevert: (snap) => {
      const saved = snap.roles.find((r) => r.id === role.id);
      return saved && !saved.managed
        ? `recreated the deleted role **${saved.name}** and restored its saved members`
        : `alerted the owner, because role **${role.name}** ${saved ? 'is a managed/integration role that cannot be recreated' : 'has no saved baseline copy'}`;
    },
    revert: async (snap, actorId) => {
      const saved = snap.roles.find((r) => r.id === role.id);
      if (!saved || saved.managed) {
        await entityNotify(client, role.guild, 'role', actorId, 'A role was deleted', `**${role.name}**`,
          `Alerted the owner: role **${role.name}** ${saved ? 'is a managed/integration role, so it cannot be recreated by the bot' : 'has no saved baseline copy to restore from'}. Recreate it manually if it is still needed.`);
        return;
      }
      markBotAction(role.guild.id, 'role-create');
      const created = await role.guild.roles.create({
        name: saved.name, color: saved.color, hoist: saved.hoist,
        mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
        position: saved.position,
        ...(saved.unicodeEmoji ? { unicodeEmoji: saved.unicodeEmoji } : saved.iconUrl ? { icon: saved.iconUrl } : {}),
        reason: 'Guard restoring a deleted role',
      }).catch(async () => role.guild.roles.create({
        name: saved.name, color: saved.color, hoist: saved.hoist,
        mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
        reason: 'Guard restoring a deleted role',
      }));
      // Deleted-role cache: guard already brought it back; no duplicate restore.
      markRestoredByGuard(role.guild.id, saved.id, created.id);
      snap.roleMap = { ...snap.roleMap, [saved.id]: created.id };
      snap.roles = snap.roles.map((r) => (r.id === saved.id ? { ...saved, id: created.id } : r));
      saveSnapshot(role.guild.id, snap);
      for (const userId of saved.memberIds ?? []) {
        const member = await role.guild.members.fetch(userId).catch(() => null);
        if (member) {
          markBotAction(role.guild.id, 'member-role', userId);
          await member.roles.add(created, 'Guard restoring role members').catch(() => {});
        }
      }
      await entityNotify(client, role.guild, 'role', actorId, 'A role was deleted', `**${saved.name}**`,
        `Recreated the deleted role **${saved.name}** (new ID) and restored its saved members.`);
    },
  });
}
export function handleRoleUpdate(client, _oldRole, newRole) {
  return guardEntity(client, newRole.guild, 'role', 'update', newRole, AuditLogEvent.RoleUpdate, {
    accept: async (snap) => { snap.roles = [...snap.roles.filter((r) => r.id !== newRole.id), serializeRole(newRole)]; saveSnapshot(newRole.guild.id, snap); },
    wouldRevert: (snap) => {
      const saved = snap.roles.find((r) => r.id === newRole.id);
      return saved && !saved.managed && !newRole.managed
        ? `restored role **${saved.name}** to its saved baseline settings, including its permissions`
        : `alerted the owner, because role **${newRole.name}** ${saved ? 'is a managed/integration role the bot cannot edit' : 'has no saved baseline copy'}`;
    },
    revert: async (snap, actorId) => {
      const saved = snap.roles.find((r) => r.id === newRole.id);
      if (!saved || saved.managed || newRole.managed) {
        await entityNotify(client, newRole.guild, 'role', actorId, 'A role was edited', `**${newRole.name}**`,
          `Alerted the owner: role **${newRole.name}** ${saved ? 'is a managed/integration role, so the bot cannot restore its settings' : 'has no saved baseline copy to restore from'}. Check its permissions manually.`);
        return;
      }
      markBotAction(newRole.guild.id, 'role', newRole.id);
      await newRole.edit({
        name: saved.name, color: saved.color, hoist: saved.hoist,
        mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
        reason: 'Guard restoring saved role settings',
      });
      await entityNotify(client, newRole.guild, 'role', actorId, 'A role was edited', `**${saved.name}**`,
        `Restored role **${saved.name}** to its saved baseline settings, including its permissions.`);
    },
  });
}

export function handleEmojiCreate(client, emoji) {
  return guardEntity(client, emoji.guild, 'emoji', 'create', emoji, AuditLogEvent.EmojiCreate, {
    accept: async (snap) => { snap.emojis = [...snap.emojis.filter((e) => e.id !== emoji.id), serializeEmoji(emoji)]; saveSnapshot(emoji.guild.id, snap); },
    wouldRevert: () => `removed the newly created emoji **${emoji.name}**`,
    revert: async (_snap, actorId) => {
      markBotAction(emoji.guild.id, 'emoji-delete', emoji.id);
      await emoji.delete('Guard removing an unauthorized emoji');
      await entityNotify(client, emoji.guild, 'emoji', actorId, 'An emoji was created', `**${emoji.name}**`,
        `Removed the newly created emoji **${emoji.name}**.`);
    },
  });
}
export function handleEmojiDelete(client, emoji) {
  return guardEntity(client, emoji.guild, 'emoji', 'delete', emoji, AuditLogEvent.EmojiDelete, {
    accept: async (snap) => { snap.emojis = snap.emojis.filter((e) => e.id !== emoji.id); saveSnapshot(emoji.guild.id, snap); },
    wouldRevert: (snap) => {
      const saved = snap.emojis.find((e) => e.id === emoji.id);
      return saved?.url
        ? `recreated the deleted emoji **${saved.name}** from the saved image`
        : `alerted the owner, because emoji **${emoji.name}** has no saved image to restore from`;
    },
    revert: async (snap, actorId) => {
      const saved = snap.emojis.find((e) => e.id === emoji.id);
      if (!saved?.url) {
        await entityNotify(client, emoji.guild, 'emoji', actorId, 'An emoji was deleted', `**${emoji.name}**`,
          `Alerted the owner: emoji **${emoji.name}** has no saved image to restore from. Re-upload it manually if it is still needed.`);
        return;
      }
      markBotAction(emoji.guild.id, 'emoji-create');
      const created = await emoji.guild.emojis.create({ attachment: saved.url, name: saved.name, reason: 'Guard restoring a deleted emoji' });
      snap.emojis = snap.emojis.map((e) => (e.id === saved.id ? { ...saved, id: created.id } : e));
      saveSnapshot(emoji.guild.id, snap);
      await entityNotify(client, emoji.guild, 'emoji', actorId, 'An emoji was deleted', `**${saved.name}**`,
        `Recreated the deleted emoji **${saved.name}** (new ID) from the saved image.`);
    },
  });
}
export function handleEmojiUpdate(client, _oldEmoji, newEmoji) {
  return guardEntity(client, newEmoji.guild, 'emoji', 'update', newEmoji, AuditLogEvent.EmojiUpdate, {
    accept: async (snap) => { snap.emojis = [...snap.emojis.filter((e) => e.id !== newEmoji.id), serializeEmoji(newEmoji)]; saveSnapshot(newEmoji.guild.id, snap); },
    wouldRevert: (snap) => {
      const saved = snap.emojis.find((e) => e.id === newEmoji.id);
      return saved
        ? `restored emoji **${saved.name}** to its saved baseline settings`
        : `alerted the owner, because emoji **${newEmoji.name}** has no saved baseline copy`;
    },
    revert: async (snap, actorId) => {
      const saved = snap.emojis.find((e) => e.id === newEmoji.id);
      if (!saved) {
        await entityNotify(client, newEmoji.guild, 'emoji', actorId, 'An emoji was edited', `**${newEmoji.name}**`,
          `Alerted the owner: emoji **${newEmoji.name}** has no saved baseline copy to restore from.`);
        return;
      }
      markBotAction(newEmoji.guild.id, 'emoji', newEmoji.id);
      await newEmoji.edit({ name: saved.name, roles: saved.roleIds, reason: 'Guard restoring saved emoji settings' });
      await entityNotify(client, newEmoji.guild, 'emoji', actorId, 'An emoji was edited', `**${saved.name}**`,
        `Restored emoji **${saved.name}** to its saved baseline settings.`);
    },
  });
}

export function handleStickerCreate(client, sticker) {
  return guardEntity(client, sticker.guild, 'sticker', 'create', sticker, AuditLogEvent.StickerCreate, {
    accept: async (snap) => { snap.stickers = [...snap.stickers.filter((s) => s.id !== sticker.id), serializeSticker(sticker)]; saveSnapshot(sticker.guild.id, snap); },
    wouldRevert: () => `removed the newly created sticker **${sticker.name}**`,
    revert: async (_snap, actorId) => {
      markBotAction(sticker.guild.id, 'sticker-delete', sticker.id);
      await sticker.delete('Guard removing an unauthorized sticker');
      await entityNotify(client, sticker.guild, 'sticker', actorId, 'A sticker was created', `**${sticker.name}**`,
        `Removed the newly created sticker **${sticker.name}**.`);
    },
  });
}
export function handleStickerDelete(client, sticker) {
  return guardEntity(client, sticker.guild, 'sticker', 'delete', sticker, AuditLogEvent.StickerDelete, {
    accept: async (snap) => { snap.stickers = snap.stickers.filter((s) => s.id !== sticker.id); saveSnapshot(sticker.guild.id, snap); },
    wouldRevert: (snap) => {
      const saved = snap.stickers.find((s) => s.id === sticker.id);
      return saved?.url
        ? `recreated the deleted sticker **${saved.name}** from the saved file`
        : `alerted the owner, because sticker **${sticker.name}** has no saved file to restore from`;
    },
    revert: async (snap, actorId) => {
      const saved = snap.stickers.find((s) => s.id === sticker.id);
      if (!saved?.url) {
        await entityNotify(client, sticker.guild, 'sticker', actorId, 'A sticker was deleted', `**${sticker.name}**`,
          `Alerted the owner: sticker **${sticker.name}** has no saved file to restore from. Re-upload it manually if it is still needed.`);
        return;
      }
      try {
        markBotAction(sticker.guild.id, 'sticker-create');
        const created = await sticker.guild.stickers.create({
          file: saved.url, name: saved.name, tags: saved.tags || saved.name,
          description: saved.description, reason: 'Guard restoring a deleted sticker',
        });
        snap.stickers = snap.stickers.map((s) => (s.id === saved.id ? { ...saved, id: created.id } : s));
        saveSnapshot(sticker.guild.id, snap);
        await entityNotify(client, sticker.guild, 'sticker', actorId, 'A sticker was deleted', `**${saved.name}**`,
          `Recreated the deleted sticker **${saved.name}** (new ID) from the saved file.`);
      } catch (error) {
        await entityNotify(client, sticker.guild, 'sticker', actorId, 'A sticker was deleted', `**${saved.name}**`,
          `Alerted the owner: Discord rejected recreating sticker **${saved.name}** from the saved file (${error.message}). Re-upload it manually.`);
      }
    },
  });
}
export function handleStickerUpdate(client, _oldSticker, newSticker) {
  return guardEntity(client, newSticker.guild, 'sticker', 'update', newSticker, AuditLogEvent.StickerUpdate, {
    accept: async (snap) => { snap.stickers = [...snap.stickers.filter((s) => s.id !== newSticker.id), serializeSticker(newSticker)]; saveSnapshot(newSticker.guild.id, snap); },
    wouldRevert: (snap) => {
      const saved = snap.stickers.find((s) => s.id === newSticker.id);
      return saved
        ? `restored sticker **${saved.name}** to its saved baseline settings`
        : `alerted the owner, because sticker **${newSticker.name}** has no saved baseline copy`;
    },
    revert: async (snap, actorId) => {
      const saved = snap.stickers.find((s) => s.id === newSticker.id);
      if (!saved) {
        await entityNotify(client, newSticker.guild, 'sticker', actorId, 'A sticker was edited', `**${newSticker.name}**`,
          `Alerted the owner: sticker **${newSticker.name}** has no saved baseline copy to restore from.`);
        return;
      }
      markBotAction(newSticker.guild.id, 'sticker', newSticker.id);
      await newSticker.edit({ name: saved.name, description: saved.description, tags: saved.tags, reason: 'Guard restoring saved sticker settings' });
      await entityNotify(client, newSticker.guild, 'sticker', actorId, 'A sticker was edited', `**${saved.name}**`,
        `Restored sticker **${saved.name}** to its saved baseline settings.`);
    },
  });
}

// Webhooks: unauthorized new webhooks are deleted; edited names are
// restored; deleted webhooks cannot get their original token back, so the
// owner is alerted with specifics. Trusted bots'/allowlisted changes are
// accepted into the baseline. Module off = silently sync the baseline.
export async function handleWebhookUpdate(client, channel) {
  const eventTime = Date.now();
  const guild = channel.guild;
  const config = getGuardConfig(guild.id);
  if (!config?.enabled || !config.snapshot) return;
  const dryRun = isGuardDryRun(guild.id);
  const syncBaseline = (mutate) => {
    const snap = getGuardConfig(guild.id)?.snapshot;
    if (!snap) return;
    snap.webhooks = mutate([...(snap.webhooks ?? [])]);
    saveSnapshot(guild.id, snap);
  };
  try {
    const current = await guild.fetchWebhooks();
    const wSettings = guardSettings(guild.id);
    const webhookGuarded = (action, channelId) => guardScope({
      settings: wSettings, module: 'webhooks', sub: action,
      channelId, parentId: channel.parentId ?? null,
    }).guarded;
    const syncAllWebhooks = () => syncBaseline(() => [...current.values()].map((w) => ({
      id: w.id, name: w.name, channelId: w.channelId, avatar: w.avatar ?? null,
    })));
    if (!isGuardModuleEnabled(guild.id, 'webhooks')) {
      syncAllWebhooks();
      logUnguarded(client, guild, 'A webhook change', 'webhooks module off');
      return;
    }
    const savedIds = new Set((config.snapshot.webhooks ?? []).map((w) => w.id));
    for (const webhook of current.values()) {
      if (savedIds.has(webhook.id) || webhook.owner?.id === client.user.id) continue;
      if (!webhookGuarded('create', webhook.channelId)) {
        syncBaseline((list) => [...list.filter((w) => w.id !== webhook.id), {
          id: webhook.id, name: webhook.name, channelId: webhook.channelId, avatar: webhook.avatar ?? null,
        }]);
        logUnguarded(client, guild, `A webhook create (**${webhook.name}**)`, 'webhooks.create off or ignored channel');
        continue;
      }
      const actorId = await auditActor(guild,
        [AuditLogEvent.WebhookCreate, AuditLogEvent.WebhookUpdate], webhook.id, { eventTime }).catch(() => null);
      const decision = decide(guild, getGuardConfig(guild.id) ?? config, actorId, 'webhook', webhook.id);
      if (decision === 'bot' || decision === 'allow') {
        syncBaseline((list) => [...list.filter((w) => w.id !== webhook.id), {
          id: webhook.id, name: webhook.name, channelId: webhook.channelId, avatar: webhook.avatar ?? null,
        }]);
      } else if (dryRun) {
        await notifyOwner(client, guild, null, {
          title: 'Webhook Antinuke', actorId, dryRun: true,
          what: 'Dry run — would have reverted a webhook creation',
          target: `**${webhook.name}** in <#${webhook.channelId}>`,
          actionTaken: `Dry run — would have reverted this: the bot would have removed webhook **${webhook.name}** in <#${webhook.channelId}>. Nothing was changed and the baseline was not updated. Turn it off with \`/guard dry-run state:off\` to enforce.`,
        });
      } else {
        markBotAction(guild.id, 'webhook-delete', webhook.id);
        await webhook.delete('Guard removing an unauthorized webhook').catch(() => {});
        await notifyOwner(client, guild, null, {
          title: 'Webhook Antinuke', actorId,
          what: 'A webhook was created',
          target: `**${webhook.name}** in <#${webhook.channelId}>`,
          actionTaken: `Removed webhook **${webhook.name}** in <#${webhook.channelId}>.`,
        });
      }
    }
    for (const saved of config.snapshot.webhooks ?? []) {
      const webhook = current.get(saved.id);
      if (webhook && webhook.name !== saved.name && !webhookGuarded('update', webhook.channelId)) {
        syncBaseline((list) => list.map((w) => (w.id === saved.id ? { ...w, name: webhook.name } : w)));
        logUnguarded(client, guild, `A webhook edit (**${webhook.name}**)`, 'webhooks.update off or ignored channel');
      } else if (webhook && webhook.name !== saved.name) {
        const actorId = await auditActor(guild, AuditLogEvent.WebhookUpdate, webhook.id, { eventTime }).catch(() => null);
        const decision = decide(guild, getGuardConfig(guild.id) ?? config, actorId, 'webhook', webhook.id);
        if (decision === 'bot' || decision === 'allow') {
          syncBaseline((list) => list.map((w) => (w.id === saved.id ? { ...w, name: webhook.name } : w)));
        } else if (dryRun) {
          await notifyOwner(client, guild, null, {
            title: 'Webhook Antinuke', actorId, dryRun: true,
            what: 'Dry run — would have reverted a webhook edit',
            target: `**${saved.name}** in <#${webhook.channelId}>`,
            actionTaken: `Dry run — would have reverted this: the bot would have restored the webhook name to **${saved.name}**. Nothing was changed and the baseline was not updated. Turn it off with \`/guard dry-run state:off\` to enforce.`,
          });
        } else {
          markBotAction(guild.id, 'webhook', webhook.id);
          await webhook.edit({ name: saved.name, reason: 'Guard restoring webhook name' }).catch(() => {});
          await notifyOwner(client, guild, null, {
            title: 'Webhook Antinuke', actorId,
            what: 'A webhook was edited',
            target: `**${saved.name}** in <#${webhook.channelId}>`,
            actionTaken: `Restored the webhook name to **${saved.name}**. Webhook avatars cannot be restored from a hash.`,
          });
        }
      }
    }
    const currentIds = new Set(current.keys());
    for (const saved of config.snapshot.webhooks ?? []) {
      if (currentIds.has(saved.id)) continue;
      if (!webhookGuarded('delete', saved.channelId)) {
        syncBaseline((list) => list.filter((w) => w.id !== saved.id));
        logUnguarded(client, guild, `A webhook delete (**${saved.name}**)`, 'webhooks.delete off or ignored channel');
        continue;
      }
      const actorId = await auditActor(guild, AuditLogEvent.WebhookDelete, saved.id, { eventTime }).catch(() => null);
      const decision = decide(guild, getGuardConfig(guild.id) ?? config, actorId, 'webhook', saved.id);
      if (decision === 'bot' || decision === 'allow') {
        syncBaseline((list) => list.filter((w) => w.id !== saved.id));
      } else if (dryRun) {
        // Baseline kept in dry-run, so this can repeat on later webhook
        // events; aggregation in logs.js collapses bursts.
        await notifyOwner(client, guild, null, {
          title: 'Webhook Antinuke', actorId, dryRun: true,
          what: 'Dry run — would have reverted a webhook deletion',
          target: `**${saved.name}** in <#${saved.channelId}>`,
          actionTaken: `Dry run — would have reverted this: the bot would have alerted the owner that webhook **${saved.name}** in <#${saved.channelId}> was deleted, because Discord does not let bots restore a webhook original token/URL. Nothing was changed and the baseline was not updated. Turn it off with \`/guard dry-run state:off\` to enforce.`,
        });
      } else {
        await notifyOwner(client, guild, null, {
          title: 'Webhook Antinuke', actorId,
          what: 'A webhook was deleted',
          target: `**${saved.name}** in <#${saved.channelId}>`,
          actionTaken: `Alerted the owner: webhook **${saved.name}** in <#${saved.channelId}> was deleted, and Discord does not let bots restore a webhook original token/URL. Recreate it and update anything posting to it.`,
        });
        syncBaseline((list) => list.filter((w) => w.id !== saved.id));
      }
    }
  } catch (error) {
    log(guild.id, 'webhook-update', 'failed', { channelId: channel.id, error: error.message });
    if (!revertCooldown(guild.id, 'webhook-error', channel.id)) {
      await notifyOwner(client, guild, null, {
        title: 'Webhook Antinuke', actorId: null,
        what: 'A webhook change could not be checked',
        target: `<#${channel.id}>`,
        actionTaken: `Alerted the owner: checking webhooks failed (${error.message}). Check the bot Manage Webhooks permission.`,
      }).catch(() => {});
    }
  }
}
