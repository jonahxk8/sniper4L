import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  addProtectedRole, addRoleBlacklist, exportDatabaseBytes, getGuardConfig,
  getIconConfig, getPersonalRoleConfig, insertDeletedRole, listDeletedRoles,
  getRepConfig, getTagConfig, listGuildSettings, listIconImages,
  listProtectedRoles, listRoleBlacklist,
  replaceDatabaseBytes, setGuildSetting, upsertGuardConfig, upsertIconConfig,
  upsertPersonalRoleConfig, upsertRepConfig, upsertTagConfig,
} from './database.js';
import { BotError } from './errors.js';
import { setGuardSettings } from './vanityGuard.js';
import { setFgSettings } from './fgActivity.js';
import { logEvent } from './logs.js';
import { dataDirPath } from './store.js';

// Backups + config export/import (phase 2 item 4).
// Layout: DATA_DIR/backups/<id>/{bot.sqlite, meta.json, config.json, icons/}
// A backup is the whole bot database (all guilds) plus the icons directory
// and a human-readable config export. Config exports are whitelisted field
// by field and scrubbed: never tokens, secrets, or guard snapshots.
export const BACKUP_RETENTION = 10;
export const CONFIG_EXPORT_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
const backupsDir = path.join(dataDirPath, 'backups');
const iconsDir = path.join(dataDirPath, 'icons');
const SECRET_KEY = /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key/i;
const SNOWFLAKE = /^\d{17,20}$/;

function slugReason(reason) {
  const slug = String(reason ?? 'manual').toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 24);
  return slug || 'manual';
}

function backupId(reason, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${slugReason(reason)}-${randomBytes(2).toString('hex')}`;
}

function assertSafeBackupId(id) {
  const value = String(id ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value) || value.includes('..')) {
    throw new BotError('BAD_INPUT', 'That backup ID is not valid. Copy one from /backup list.');
  }
  return value;
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

export function listBackups() {
  if (!fs.existsSync(backupsDir)) return [];
  const backups = [];
  for (const entry of fs.readdirSync(backupsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(backupsDir, entry.name);
    if (!fs.existsSync(path.join(dir, 'bot.sqlite'))) continue;
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch {}
    const stat = fs.statSync(dir);
    backups.push({
      id: entry.name,
      path: dir,
      createdAt: meta.createdAt ?? stat.mtime.toISOString(),
      reason: meta.reason ?? 'unknown',
      guildName: meta.guildName ?? null,
      sizeBytes: dirSize(dir),
      hasIcons: fs.existsSync(path.join(dir, 'icons')),
    });
  }
  return backups.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))
    || b.id.localeCompare(a.id));
}

function pruneBackups({ keep = BACKUP_RETENTION, protectIds = new Set() } = {}) {
  const backups = listBackups();
  let kept = 0;
  for (const backup of backups) {
    if (protectIds.has(backup.id) || kept < keep) { kept += 1; continue; }
    fs.rmSync(backup.path, { recursive: true, force: true });
  }
}

// createBackup(reason, { guild, client }) -> { id, path, createdAt, ... }
// `guild`/`client` only decide whose config export rides along; the
// database copy always covers every guild the bot serves.
export function createBackup(reason = 'manual', { guild = null, client = null, protectIds = null } = {}) {
  const now = new Date();
  const id = backupId(reason, now);
  const dir = path.join(backupsDir, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(path.join(dir, 'bot.sqlite'), exportDatabaseBytes(), { mode: 0o600 });
    if (fs.existsSync(iconsDir)) {
      fs.cpSync(iconsDir, path.join(dir, 'icons'), { recursive: true });
    }
    let configExport;
    if (guild) configExport = exportConfig(guild);
    else if (client?.guilds?.cache?.size) {
      configExport = {
        version: CONFIG_EXPORT_VERSION,
        exportedAt: now.toISOString(),
        guilds: [...client.guilds.cache.values()].map((g) => exportConfig(g)),
      };
    } else {
      configExport = { version: CONFIG_EXPORT_VERSION, exportedAt: now.toISOString(), guilds: [] };
    }
    fs.writeFileSync(path.join(dir, 'config.json'),
      JSON.stringify(configExport, null, 2), { mode: 0o600 });
    const meta = {
      id,
      createdAt: now.toISOString(),
      reason: slugReason(reason),
      guildId: guild?.id ?? null,
      guildName: guild?.name ?? null,
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  pruneBackups({ protectIds: new Set([id, ...(protectIds ?? [])]) });
  return { id, path: dir, createdAt: now.toISOString(), reason: slugReason(reason) };
}

// Restore is destructive, so it snapshots the current state first
// (pre-restore backup) and validates the target before touching anything.
// The caller should tell the owner a restart is recommended afterwards:
// in-memory service caches may still reflect the pre-restore database.
export function restoreBackup(id) {
  const safeId = assertSafeBackupId(id);
  const dir = path.join(backupsDir, safeId);
  const dbFile = path.join(dir, 'bot.sqlite');
  if (!fs.existsSync(dbFile)) {
    throw new BotError('NOT_FOUND', `No backup with ID \`${safeId}\`. Run /backup list to see available backups.`);
  }
  // Read the target into memory first so retention pruning during the
  // pre-restore snapshot can never delete the backup being restored.
  const bytes = fs.readFileSync(dbFile);
  const header = bytes.subarray(0, 16).toString('utf8');
  if (!header.startsWith('SQLite format 3')) {
    throw new BotError('BAD_INPUT', 'That backup\'s database file is corrupt (not SQLite). Nothing was changed.');
  }
  const backupIcons = path.join(dir, 'icons');
  const hasIcons = fs.existsSync(backupIcons);
  const stagedIcons = hasIcons
    ? fs.mkdtempSync(path.join(dataDirPath, '.restore-icons-')) : null;
  try {
    if (hasIcons) fs.cpSync(backupIcons, stagedIcons, { recursive: true });
    const preRestore = createBackup('pre-restore', { protectIds: [safeId] });
    replaceDatabaseBytes(bytes); // validates it is a bot database, then swaps
    let iconsRestored = false;
    if (hasIcons) {
      fs.rmSync(iconsDir, { recursive: true, force: true });
      fs.cpSync(stagedIcons, iconsDir, { recursive: true });
      iconsRestored = true;
    }
    return {
      id: safeId,
      preRestoreId: preRestore.id,
      restoredAt: new Date().toISOString(),
      iconsRestored,
    };
  } finally {
    if (stagedIcons) fs.rmSync(stagedIcons, { recursive: true, force: true });
  }
}

let backupTimer = null;
let backupKickoff = null;

// Daily scheduled backup with retention. If the newest backup is already
// older than a day (or none exists), one runs shortly after startup so a
// frequently-restarting host still gets backups; otherwise the first run
// is a day out. Returns a stop function.
export function startBackupService(client, { intervalMs = DAY_MS } = {}) {
  if (backupTimer || backupKickoff) {
    return () => stopBackupService();
  }
  const run = () => {
    try {
      const backup = createBackup('scheduled', { client });
      console.log('[backup]', { action: 'scheduled', outcome: 'ok', backupId: backup.id });
      for (const guild of client?.guilds?.cache?.values() ?? []) {
        logEvent(client, guild, 'backup', {
          title: 'Scheduled backup created',
          summary: `Daily backup \`${backup.id}\` was saved for **${guild.name}** (newest ${BACKUP_RETENTION} kept).`,
        });
      }
    } catch (error) {
      console.error('[backup]', { action: 'scheduled', outcome: 'failed', error: error.message });
    }
  };
  const newest = listBackups()[0];
  const ageMs = newest ? Date.now() - Date.parse(newest.createdAt) : Infinity;
  if (!Number.isFinite(ageMs) || ageMs >= intervalMs) {
    backupKickoff = setTimeout(() => { backupKickoff = null; run(); }, 60_000);
    backupKickoff.unref?.();
  }
  backupTimer = setInterval(run, intervalMs);
  backupTimer.unref?.();
  return () => stopBackupService();
}

export function stopBackupService() {
  if (backupTimer) clearInterval(backupTimer);
  if (backupKickoff) clearTimeout(backupKickoff);
  backupTimer = null;
  backupKickoff = null;
}

// --- Config export / import ---

const bool = (value) => Boolean(value);

function scrubSecrets(value) {
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY.test(key) || key === 'snapshot' || key === 'snapshot_json'
        || key === 'channel_snapshot') continue;
      out[key] = scrubSecrets(entry);
    }
    return out;
  }
  return value;
}

const TAG_FIELDS = ['reward_role_id', 'log_channel_id', 'announcement_channel_id', 'adoption_message', 'embed_color'];
const REP_STRING_FIELDS = [
  'vanity_code', 'vanity_vc_role_id', 'vanity_vc_role_name', 'vanity_vc_role_color',
  'vanity_message', 'vanity_announcement_channel_id',
  'rep_role_id', 'rep_role_name', 'rep_role_color',
  'top10_role_id', 'top10_role_name', 'top10_role_color',
];
const REP_BOOL_FIELDS = [
  'vanity_vc_enabled', 'vanity_vc_role_hoist', 'vanity_vc_role_mentionable',
  'rep_role_enabled', 'rep_role_hoist', 'rep_role_mentionable',
  'top10_daily_enabled', 'top10_weekly_enabled',
  'top10_role_hoist', 'top10_role_mentionable', 'abuse_guard_enabled',
];

export function exportConfig(guild) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) throw new BotError('BAD_INPUT', 'exportConfig needs a guild.');
  const tag = getTagConfig(guildId);
  const rep = getRepConfig(guildId);
  const personal = getPersonalRoleConfig(guildId);
  const icon = getIconConfig(guildId);
  const guard = getGuardConfig(guildId);
  return {
    version: CONFIG_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    guildName: typeof guild === 'object' ? guild.name ?? null : null,
    tag: tag ? {
      enabled: bool(tag.enabled),
      remove_on_drop: bool(tag.remove_on_drop),
      log_adopt_drop: bool(tag.log_adopt_drop),
      ...Object.fromEntries(TAG_FIELDS.map((f) => [f, tag[f] ?? null])),
    } : null,
    rep: rep ? {
      ...Object.fromEntries(REP_STRING_FIELDS.map((f) => [f, rep[f] ?? null])),
      ...Object.fromEntries(REP_BOOL_FIELDS.map((f) => [f, bool(rep[f])])),
      abuse_threshold: rep.abuse_threshold ?? 5,
      abuse_window_minutes: rep.abuse_window_minutes ?? 10,
    } : null,
    personal: personal ? {
      enabled: bool(personal.enabled),
      anchor_role_id: personal.anchor_role_id ?? null,
      allow_hoist: bool(personal.allow_hoist),
      allow_mentionable: bool(personal.allow_mentionable),
      allow_icon: bool(personal.allow_icon),
      max_shares: personal.max_shares ?? 10,
    } : null,
    icon: {
      enabled: bool(icon?.enabled),
      interval: icon?.interval_minutes ?? 30,
    },
    // Allowlist + protected-role layer: the guard snapshot/baseline is
    // never exported. Staff admin roles ride in settings.guard below.
    // Guard offences and the log-webhook cache (which holds a secret
    // token) are deliberately NOT in config exports; full database
    // backups include every table, offences and webhook cache too.
    guard: {
      allowlist: [...(guard?.allowlist ?? [])],
      protectedRoles: listProtectedRoles(guildId).map((row) => row.role_id),
      blacklist: (() => {
        const entries = [];
        for (let offset = 0; ; offset += 100) {
          const { rows, total } = listRoleBlacklist(guildId, { limit: 100, offset });
          entries.push(...rows.map((row) => ({ userId: row.user_id, roleId: row.role_id })));
          if (entries.length >= total || !rows.length) break;
        }
        return entries;
      })(),
    },
    settings: scrubSecrets(listGuildSettings(guildId)),
    // Deleted-role cache metadata. Icon BYTES are not in the config
    // export (they can be large); they live in the full database
    // backup. Icon URL/emoji metadata is included.
    deletedRoles: listDeletedRoles(guildId, { includeRestored: true, limit: 1000 })
      .map((entry) => ({
        roleId: entry.role_id, name: entry.name, source: entry.source,
        deletedBy: entry.deleted_by, deletedAt: entry.deleted_at,
        restoredAt: entry.restored_at, restoredRoleId: entry.restored_role_id,
        snapshot: { ...entry.snapshot, iconBase64: null },
      })),
  };
}

function fail(message) {
  throw new BotError('BAD_IMPORT', message);
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`Import file: "${label}" must be an object.`);
  }
}

function checkNoSecrets(value, trail = 'file') {
  if (Array.isArray(value)) {
    value.forEach((entry, i) => checkNoSecrets(entry, `${trail}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) {
        fail(`Import file contains a "${key}" field at ${trail}. Config exports never contain secrets — remove it and try again.`);
      }
      checkNoSecrets(entry, `${trail}.${key}`);
    }
  }
}

function checkBoolOrInt(section, fields, label) {
  for (const field of fields) {
    const value = section[field];
    if (value !== undefined && typeof value !== 'boolean' && value !== 0 && value !== 1) {
      fail(`Import file: ${label}.${field} must be true or false.`);
    }
  }
}

function checkStrings(section, fields, label, maxLength = 2000) {
  for (const field of fields) {
    const value = section[field];
    if (value !== undefined && value !== null
      && (typeof value !== 'string' || value.length > maxLength)) {
      fail(`Import file: ${label}.${field} must be a string of at most ${maxLength} characters.`);
    }
  }
}

function checkColor(section, field, label) {
  const value = section[field];
  if (value !== undefined && value !== null
    && (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))) {
    fail(`Import file: ${label}.${field} must be a #RRGGBB color or null.`);
  }
}

function checkId(section, field, label) {
  const value = section[field];
  if (value !== undefined && value !== null
    && (typeof value !== 'string' || !SNOWFLAKE.test(value))) {
    fail(`Import file: ${label}.${field} must be a Discord ID or null.`);
  }
}

function checkIntRange(section, field, label, min, max) {
  const value = section[field];
  if (value !== undefined
    && (!Number.isInteger(value) || value < min || value > max)) {
    fail(`Import file: ${label}.${field} must be a whole number from ${min} to ${max}.`);
  }
}

// Pure validation of an imported config object. Throws BotError with a
// user-readable reason; returns the object unchanged when valid.
export function validateImport(obj) {
  assertPlainObject(obj, 'root');
  checkNoSecrets(obj);
  if (obj.version !== CONFIG_EXPORT_VERSION) {
    fail(`Import file version must be ${CONFIG_EXPORT_VERSION} (got ${JSON.stringify(obj.version ?? null)}). Export a fresh config with /backup export.`);
  }
  if (obj.guildName !== undefined && obj.guildName !== null
    && (typeof obj.guildName !== 'string' || obj.guildName.length > 200)) {
    fail('Import file: guildName must be a short string.');
  }
  if (obj.tag !== undefined && obj.tag !== null) {
    assertPlainObject(obj.tag, 'tag');
    checkBoolOrInt(obj.tag, ['enabled', 'remove_on_drop', 'log_adopt_drop'], 'tag');
    checkStrings(obj.tag, ['adoption_message'], 'tag');
    checkId(obj.tag, 'reward_role_id', 'tag');
    checkId(obj.tag, 'log_channel_id', 'tag');
    checkId(obj.tag, 'announcement_channel_id', 'tag');
    checkColor(obj.tag, 'embed_color', 'tag');
  }
  if (obj.rep !== undefined && obj.rep !== null) {
    assertPlainObject(obj.rep, 'rep');
    checkBoolOrInt(obj.rep, REP_BOOL_FIELDS, 'rep');
    checkStrings(obj.rep, ['vanity_code', 'vanity_message'], 'rep', 1000);
    checkStrings(obj.rep,
      ['vanity_vc_role_name', 'rep_role_name', 'top10_role_name'], 'rep', 100);
    for (const field of ['vanity_vc_role_id', 'rep_role_id', 'top10_role_id']) {
      checkId(obj.rep, field, 'rep');
    }
    checkId(obj.rep, 'vanity_announcement_channel_id', 'rep');
    for (const field of ['vanity_vc_role_color', 'rep_role_color', 'top10_role_color']) {
      checkColor(obj.rep, field, 'rep');
    }
    checkIntRange(obj.rep, 'abuse_threshold', 'rep', 1, 100);
    checkIntRange(obj.rep, 'abuse_window_minutes', 'rep', 1, 1440);
  }
  if (obj.personal !== undefined && obj.personal !== null) {
    assertPlainObject(obj.personal, 'personal');
    checkBoolOrInt(obj.personal,
      ['enabled', 'allow_hoist', 'allow_mentionable', 'allow_icon'], 'personal');
    checkId(obj.personal, 'anchor_role_id', 'personal');
    checkIntRange(obj.personal, 'max_shares', 'personal', 0, 100);
  }
  if (obj.icon !== undefined && obj.icon !== null) {
    assertPlainObject(obj.icon, 'icon');
    checkBoolOrInt(obj.icon, ['enabled'], 'icon');
    const interval = obj.icon.interval ?? obj.icon.interval_minutes;
    if (interval !== undefined
      && (!Number.isInteger(interval) || interval < 5 || interval > 10080)) {
      fail('Import file: icon.interval must be a whole number of minutes from 5 to 10080.');
    }
  }
  if (obj.guard !== undefined && obj.guard !== null) {
    assertPlainObject(obj.guard, 'guard');
    if (obj.guard.allowlist !== undefined) {
      if (!Array.isArray(obj.guard.allowlist) || obj.guard.allowlist.length > 50
        || obj.guard.allowlist.some((id) => typeof id !== 'string' || !SNOWFLAKE.test(id))) {
        fail('Import file: guard.allowlist must be a list of at most 50 Discord user IDs.');
      }
    }
    if (obj.guard.protectedRoles !== undefined) {
      if (!Array.isArray(obj.guard.protectedRoles) || obj.guard.protectedRoles.length > 100
        || obj.guard.protectedRoles.some((id) => typeof id !== 'string' || !SNOWFLAKE.test(id))) {
        fail('Import file: guard.protectedRoles must be a list of at most 100 Discord role IDs.');
      }
    }
    if (obj.guard.blacklist !== undefined) {
      if (!Array.isArray(obj.guard.blacklist) || obj.guard.blacklist.length > 1000
        || obj.guard.blacklist.some((entry) => !entry || typeof entry !== 'object'
          || !SNOWFLAKE.test(entry.userId ?? '') || !SNOWFLAKE.test(entry.roleId ?? ''))) {
        fail('Import file: guard.blacklist must be a list of at most 1000 { userId, roleId } Discord IDs.');
      }
    }
  }
  if (obj.settings !== undefined && obj.settings !== null) {
    assertPlainObject(obj.settings, 'settings');
  }
  if (obj.deletedRoles !== undefined && obj.deletedRoles !== null) {
    if (!Array.isArray(obj.deletedRoles) || obj.deletedRoles.length > 1000) {
      fail('Import file: deletedRoles must be a list of at most 1000 cache entries.');
    }
  }
  return obj;
}

// Apply a validated import to a guild. Role/channel IDs are kept only when
// they exist in the target guild (checked against cache); anything dropped
// is named in the returned summary lines. Guard enablement/snapshot are
// never imported — only the allowlist.
export function applyImport(guild, obj) {
  validateImport(obj);
  const lines = [];
  const roleExists = (id) => Boolean(id && guild.roles?.cache?.has(id));
  const channelExists = (id) => Boolean(id && guild.channels?.cache?.has(id));
  const keepRole = (id, label) => {
    if (!id) return null;
    if (roleExists(id)) return id;
    lines.push(`Dropped ${label}: role ${id} does not exist in this server.`);
    return null;
  };
  const keepChannel = (id, label) => {
    if (!id) return null;
    if (channelExists(id)) return id;
    lines.push(`Dropped ${label}: channel ${id} does not exist in this server.`);
    return null;
  };
  const pick = (section, fields) => Object.fromEntries(
    fields.filter((f) => section[f] !== undefined).map((f) => [f, section[f]]));

  if (obj.tag) {
    const patch = pick(obj.tag, ['enabled', 'remove_on_drop', 'log_adopt_drop', 'adoption_message', 'embed_color']);
    if (obj.tag.reward_role_id !== undefined) {
      patch.reward_role_id = keepRole(obj.tag.reward_role_id, 'tag reward role');
    }
    if (obj.tag.log_channel_id !== undefined) {
      patch.log_channel_id = keepChannel(obj.tag.log_channel_id, 'tag log channel');
    }
    if (obj.tag.announcement_channel_id !== undefined) {
      patch.announcement_channel_id = keepChannel(
        obj.tag.announcement_channel_id, 'tag announcement channel');
    }
    upsertTagConfig(guild.id, patch);
    lines.push(`Server Tag settings applied (system ${patch.enabled ? 'on' : 'off'}).`);
  }
  if (obj.rep) {
    const patch = pick(obj.rep, [
      ...REP_BOOL_FIELDS, 'vanity_code', 'vanity_message',
      'vanity_vc_role_name', 'vanity_vc_role_color',
      'rep_role_name', 'rep_role_color', 'top10_role_name', 'top10_role_color',
      'abuse_threshold', 'abuse_window_minutes',
    ]);
    for (const [field, label] of [
      ['rep_role_id', 'Rep role'], ['vanity_vc_role_id', 'Vanity VC role'],
      ['top10_role_id', 'Top 10 VC role'],
    ]) {
      if (obj.rep[field] !== undefined) patch[field] = keepRole(obj.rep[field], label);
    }
    if (obj.rep.vanity_announcement_channel_id !== undefined) {
      patch.vanity_announcement_channel_id = keepChannel(
        obj.rep.vanity_announcement_channel_id, 'vanity announcement channel');
    }
    upsertRepConfig(guild.id, patch);
    lines.push('Rep / voice reward settings applied (names, colors, toggles, messages).');
  }
  if (obj.personal) {
    const patch = pick(obj.personal,
      ['enabled', 'allow_hoist', 'allow_mentionable', 'allow_icon', 'max_shares']);
    if (obj.personal.anchor_role_id !== undefined) {
      patch.anchor_role_id = keepRole(obj.personal.anchor_role_id, 'FG base role');
    }
    upsertPersonalRoleConfig(guild.id, patch);
    lines.push('FG role settings applied.');
  }
  if (obj.icon) {
    const interval = obj.icon.interval ?? obj.icon.interval_minutes;
    const patch = {};
    if (interval !== undefined) patch.interval_minutes = interval;
    if (obj.icon.enabled !== undefined) {
      patch.enabled = Boolean(obj.icon.enabled);
      patch.next_run_at = patch.enabled && listIconImages(guild.id).length
        ? Date.now() + (interval ?? getIconConfig(guild.id)?.interval_minutes ?? 30) * 60_000
        : null;
      if (patch.enabled && !listIconImages(guild.id).length) {
        lines.push('Icon cycler marked on, but no icons are saved in this server — add some with /icon add.');
      }
    }
    if (Object.keys(patch).length) upsertIconConfig(guild.id, patch);
    lines.push('Icon cycler settings applied (images themselves are not in a config export).');
  }
  if (obj.guard?.allowlist !== undefined) {
    upsertGuardConfig(guild.id, { allowlist: [...obj.guard.allowlist] });
    lines.push(`Guard allowlist applied (${obj.guard.allowlist.length} user(s)). Guard baseline/enabled state was not imported.`);
  }
  if (Array.isArray(obj.guard?.protectedRoles)) {
    let applied = 0;
    for (const roleId of obj.guard.protectedRoles) {
      if (!roleExists(roleId)) {
        lines.push(`Dropped protected role ${roleId}: role does not exist in this server.`);
        continue;
      }
      if (addProtectedRole(guild.id, roleId, null)) applied += 1;
    }
    lines.push(`Protected roles applied (${applied} new).`);
  }
  if (Array.isArray(obj.guard?.blacklist)) {
    const protectedIds = new Set(listProtectedRoles(guild.id).map((row) => row.role_id));
    let applied = 0;
    for (const entry of obj.guard.blacklist) {
      if (!roleExists(entry.roleId) || !protectedIds.has(entry.roleId)) continue;
      if (addRoleBlacklist(guild.id, entry.userId, entry.roleId, null)) applied += 1;
    }
    lines.push(`Blacklist entries applied (${applied} new; entries for roles that are not protected here were skipped).`);
  }
  if (obj.settings) {
    const settings = scrubSecrets(obj.settings);
    let applied = 0;
    for (const [key, value] of Object.entries(settings)) {
      let next = value;
      if (key === 'logs' && value && typeof value === 'object' && value.channelId) {
        next = { ...value, channelId: keepChannel(value.channelId, 'log channel') };
      }
      if (key === 'guard' && value && typeof value === 'object') {
        // Validate/normalize guard granularity; drop IDs that do not
        // exist here; never import an active panic. Baseline untouched.
        const keepIds = (ids, exists) => (Array.isArray(ids) ? ids.filter(exists) : []);
        setGuardSettings(guild.id, {
          trustedBots: keepIds(value.trustedBots, (id) => typeof id === 'string'),
          dryRun: Boolean(value.dryRun),
          panicUntil: null,
          modules: value.modules ?? {},
          sub: value.sub ?? {},
          ignoredChannels: keepIds(value.ignoredChannels, channelExists),
          ignoredCategories: keepIds(value.ignoredCategories, channelExists),
          ignoredRoles: keepIds(value.ignoredRoles, roleExists),
          trustedRoles: keepIds(value.trustedRoles, roleExists),
          staffAdminRoles: keepIds(value.staffAdminRoles, roleExists),
          logUnguarded: Boolean(value.logUnguarded),
        });
        lines.push('Guard preset/sub-toggles/exemptions applied (baseline not imported).');
        applied += 1;
        continue;
      }
      if (key === 'fg' && value && typeof value === 'object') {
        const boardChannel = value.board?.channelId
          ? keepChannel(value.board.channelId, 'FG board channel') : null;
        const vcCategory = value.vc?.categoryId
          ? keepChannel(value.vc.categoryId, 'FG VC category') : null;
        setFgSettings(guild.id, {
          timezone: value.timezone,
          leaderboardEnabled: value.leaderboardEnabled !== false,
          antispam: value.antispam ?? {},
          board: {
            ...(value.board ?? {}),
            channelId: boardChannel,
            messageId: boardChannel ? value.board?.messageId ?? null : null,
            enabled: Boolean(value.board?.enabled && boardChannel),
            lastHash: null, failures: 0, backoffUntil: null,
          },
          vc: {
            ...(value.vc ?? {}),
            categoryId: vcCategory,
            channels: Object.fromEntries(Object.entries(value.vc?.channels ?? {})
              .filter(([, channelId]) => channelExists(channelId))),
          },
        });
        lines.push('FG leaderboard/board/VC settings applied.');
        applied += 1;
        continue;
      }
      setGuildSetting(guild.id, key, next);
      applied += 1;
    }
    if (applied) lines.push(`Applied ${applied} saved setting group(s) (logs and similar).`);
  }
  if (Array.isArray(obj.deletedRoles) && obj.deletedRoles.length) {
    const existing = new Set(listDeletedRoles(guild.id, { includeRestored: true, limit: 1000 })
      .map((entry) => `${entry.role_id}:${entry.deleted_at}`));
    let imported = 0;
    for (const entry of obj.deletedRoles.slice(0, 1000)) {
      if (!entry || typeof entry !== 'object' || !entry.snapshot
        || typeof entry.snapshot !== 'object') continue;
      const key = `${entry.roleId}:${entry.deletedAt}`;
      if (existing.has(key)) continue;
      insertDeletedRole({
        guildId: guild.id,
        roleId: String(entry.roleId ?? 'unknown'),
        name: entry.name ?? entry.snapshot.name ?? null,
        snapshot: { ...entry.snapshot, iconBase64: null },
        source: entry.source ?? 'imported',
        deletedBy: entry.deletedBy ?? null,
        deletedAt: Number(entry.deletedAt) || Date.now(),
      });
      imported++;
    }
    if (imported) {
      lines.push(`Imported ${imported} deleted-role cache entr${imported === 1 ? 'y' : 'ies'} (icon bytes are only in full database backups).`);
    }
  }
  if (!lines.length) lines.push('Nothing to apply: the import file had no settings sections.');
  return lines;
}
