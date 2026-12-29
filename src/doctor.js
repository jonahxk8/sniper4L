import fs from 'node:fs';
import path from 'node:path';
import { GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import { bleedEmbed } from './bleed.js';
import {
  databaseFilePath, flushDatabase, getGuardConfig, getIconConfig,
  getLogWebhookCache, getPersonalRoleConfig, getRepConfig, getTagConfig,
  listIconImages,
} from './database.js';
import { protectedGuardStatus } from './protectedRoles.js';
import { logEvent, logSettings, logWebhookName } from './logs.js';
import { dataDirPath, storageReport } from './store.js';
import { guardSettings } from './vanityGuard.js';
import { trackingHealth } from './fgActivity.js';
import { tagTrackingHealth } from './streaks.js';
import { repThanksSettings } from './repThanks.js';
import { formatGrace, reppingDrift, reppingSettings, reppingSweepHealth } from './repping.js';
import { deletedRoleCacheHealth } from './deletedRoles.js';

// /doctor health checks. evaluateDoctorChecks is pure: runDoctor gathers
// the facts from Discord/disk/DB, the evaluator turns them into checks.
// Input shape (all optional, missing facts become warnings, never throws):
// {
//   missingPermissions: string[],            // display names the bot lacks
//   botHighestPosition: number|null,
//   botHighestRoleName: string|null,
//   hierarchyRoles: [{ label, name, position, configuredId, exists }],
//   auditLogOk: boolean|null, auditLogError: string|null,
//   dbWritable: boolean|null, dbError: string|null,
//   storagePersistent: boolean|null,
//   categories: [{ label, configured, enabled, missing: string[], fix }],
//   icons: { total, missingNames: string[] },
//   guardEnabled: boolean, guardBaseline: boolean,
// }
export const DOCTOR_PERMISSIONS = Object.freeze([
  [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
  [PermissionFlagsBits.ManageChannels, 'Manage Channels'],
  [PermissionFlagsBits.ManageGuild, 'Manage Server'],
  [PermissionFlagsBits.ViewAuditLog, 'View Audit Log'],
  [PermissionFlagsBits.ManageGuildExpressions, 'Manage Expressions'],
  [PermissionFlagsBits.ManageWebhooks, 'Manage Webhooks'],
  [PermissionFlagsBits.MuteMembers, 'Mute Members'],
  [PermissionFlagsBits.DeafenMembers, 'Deafen Members'],
  [PermissionFlagsBits.MoveMembers, 'Move Members'],
  [PermissionFlagsBits.SendMessages, 'Send Messages'],
  [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
]);

const check = (name, status, detail, fix = null) => ({ name, status, detail, fix });

function permissionCheck(input) {
  const missing = Array.isArray(input.missingPermissions) ? input.missingPermissions : null;
  if (!missing) {
    return check('Bot permissions', 'warn',
      'Could not read the bot\'s permissions in this server.',
      'Re-invite the bot or check its role in Server Settings > Roles.');
  }
  if (!missing.length) {
    return check('Bot permissions', 'pass',
      `Bot has all ${DOCTOR_PERMISSIONS.length} permissions it needs.`);
  }
  return check('Bot permissions', 'fail',
    `Missing: ${missing.join(', ')}.`,
    'Grant these to the bot\'s role in Server Settings > Roles, then run /doctor again.');
}

function hierarchyCheck(input) {
  if (Array.isArray(input.hierarchyProblems) && !Array.isArray(input.hierarchyRoles)) {
    return input.hierarchyProblems.length
      ? check('Role hierarchy', 'fail', `${input.hierarchyProblems.join('; ')}.`,
        'Move the bot\'s highest role above the Rep, Vanity VC, Top 10 VC, and anchor roles in Server Settings > Roles.')
      : check('Role hierarchy', 'pass', 'Reward and anchor roles sit below the bot\'s highest role.');
  }
  const roles = Array.isArray(input.hierarchyRoles) ? input.hierarchyRoles : [];
  const botPosition = Number.isFinite(input.botHighestPosition) ? input.botHighestPosition : null;
  const botName = input.botHighestRoleName ? `**${input.botHighestRoleName}**` : 'the bot\'s highest role';
  if (botPosition === null) {
    return check('Role hierarchy', 'warn',
      'Could not read the bot\'s highest role position.',
      'Make sure the bot is in the server with a role above the reward roles.');
  }
  const problems = [];
  const notes = [];
  for (const role of roles) {
    if (!role.configuredId && !role.exists) {
      notes.push(`${role.label}: not set up yet`);
    } else if (role.configuredId && !role.exists) {
      problems.push(`${role.label}: configured role no longer exists`);
    } else if (Number.isFinite(role.position) && role.position >= botPosition) {
      problems.push(`${role.label} (**${role.name ?? 'role'}**) is at or above ${botName}`);
    }
  }
  if (problems.length) {
    return check('Role hierarchy', 'fail', problems.join('; ') + '.',
      `Move ${botName} above the Rep, Vanity VC, Top 10 VC, and anchor roles in Server Settings > Roles.`);
  }
  if (notes.length) {
    return check('Role hierarchy', 'warn',
      `Bot role is high enough for the roles that exist. ${notes.join('; ')}.`,
      'Run /setup or /rep setup to create the missing roles below the bot.');
  }
  return check('Role hierarchy', 'pass',
    `Rep, Vanity VC, Top 10 VC, and the personal-role anchor all sit below ${botName}.`);
}

function auditLogCheck(input) {
  if (input.auditLogOk === true) {
    return check('Audit log access', 'pass',
      'Tested live: the bot can read the audit log, so guard attribution works.');
  }
  if (input.auditLogOk === false) {
    return check('Audit log access', 'fail',
      `Tested live and it failed${input.auditLogError ? `: ${input.auditLogError}` : ''}. Guard cannot verify who changed guarded settings.`,
      'Grant the bot View Audit Log, then run /doctor again.');
  }
  return check('Audit log access', 'warn', 'Audit log access was not tested.',
    'Run /doctor again; if this persists, check View Audit Log.');
}

function databaseCheck(input) {
  if (input.dbWritable === true) {
    return check('Database', 'pass', 'Database file is present and the data directory is writable.');
  }
  if (input.dbWritable === false) {
    return check('Database', 'fail',
      `Database is not writable${input.dbError ? `: ${input.dbError}` : ''}. Settings and roles will not save.`,
      'Check the DATA_DIR volume is mounted and writable by the bot process.');
  }
  return check('Database', 'warn', 'Database writability could not be confirmed.',
    'Check the DATA_DIR volume is mounted and writable.');
}

function storageCheck(input) {
  const persistent = input.storagePersistent ?? input.persistent;
  if (persistent === true) {
    return check('Data persistence', 'pass',
      'DATA_DIR is set, so the database, icons, and backups live on persistent storage.');
  }
  if (persistent === false) {
    return check('Data persistence', 'warn',
      'DATA_DIR is not set. Data is stored next to the bot and will be lost on redeploy/restart of the host.',
      'Set DATA_DIR to a persistent volume path (for example a Railway volume) and redeploy.');
  }
  return check('Data persistence', 'warn', 'Could not tell whether DATA_DIR is set.',
    'Set DATA_DIR to a persistent volume path.');
}

const CATEGORY_LABELS = {
  tag: 'Server Tag', rep: 'FG Roles', voice: 'Voice Rewards',
  guard: 'Guard', icon: 'Icon Cycler', logs: 'Logs',
};

function categoryChecks(input) {
  const categories = Array.isArray(input.categories)
    ? input.categories
    : input.categories && typeof input.categories === 'object'
      ? Object.entries(input.categories).map(([key, on]) => ({
        label: CATEGORY_LABELS[key] ?? key,
        configured: Boolean(on),
        enabled: Boolean(on),
        missing: [],
        fix: 'Run /setup or open /config to set this up.',
      }))
      : [];
  return categories.map((category) => {
    const name = `Config: ${category.label}`;
    const missing = Array.isArray(category.missing) ? category.missing : [];
    if (!category.configured) {
      return check(name, 'warn', 'Not set up yet.', category.fix ?? 'Run /setup or open /config.');
    }
    if (missing.length) {
      return check(name, 'warn',
        `${category.enabled ? 'On' : 'Off'}, but missing: ${missing.join(', ')}.`,
        category.fix ?? 'Open /config to finish this category.');
    }
    if (!category.enabled) {
      return check(name, 'warn', 'Set up but turned off.',
        category.fix ?? 'Turn it on in /config if you want it running.');
    }
    return check(name, 'pass', category.detail ?? 'Set up and on.');
  });
}

function iconFilesCheck(input) {
  if (typeof input.iconFilesOk === 'boolean' && !input.icons) {
    return input.iconFilesOk
      ? check('Icon files', 'pass', 'Saved icon files are present on disk.')
      : check('Icon files', 'fail', 'Some saved icon files are missing on disk.',
        'Remove broken entries with /icon list + /icon remove, then re-add them.');
  }
  const total = Number(input.icons?.total ?? 0);
  const missingNames = Array.isArray(input.icons?.missingNames) ? input.icons.missingNames : [];
  if (!total) {
    return check('Icon files', 'warn', 'No server icons saved yet (optional).',
      'Add images with /icon add if you want the icon cycler.');
  }
  if (missingNames.length) {
    return check('Icon files', 'fail',
      `${missingNames.length} of ${total} saved icon file(s) are missing on disk: ${missingNames.slice(0, 5).join(', ')}${missingNames.length > 5 ? ', …' : ''}.`,
      'Remove the broken entries with /icon list + /icon remove, then re-add them. A /backup restore can also bring the files back.');
  }
  return check('Icon files', 'pass', `All ${total} saved icon file(s) are present on disk.`);
}

function guardBaselineCheck(input) {
  if (input.guardBaseline && input.guardEnabled) {
    return check('Guard baseline', 'pass',
      'Baseline is saved and guard protection is on.');
  }
  if (input.guardBaseline) {
    return check('Guard baseline', 'warn',
      'Baseline is saved but guard protection is off, so changes are not reverted.',
      'Owner: run /guard setup to turn protection back on.');
  }
  return check('Guard baseline', 'warn',
    'No guard baseline saved, so guarded settings are not protected yet.',
    'Owner: run /setup (guard step) or /guard setup to save a baseline.');
}

function trackingCheck(input) {
  const tracking = input.tracking;
  if (!tracking) return check('Tracking', 'warn', 'Tracking health was not checked.', 'Run /doctor again; if it persists, run /fg repair confirm:true.');
  const problems = [];
  if (tracking.staleSessions) problems.push(`${tracking.staleSessions} stale open voice session(s)`);
  if (tracking.orphanSessions) problems.push(`${tracking.orphanSessions} voice session(s) in deleted channels`);
  if (tracking.drift?.length) problems.push(`aggregate drift in ${[...new Set(tracking.drift.map((d) => d.kind))].join(', ')}`);
  if (tracking.tagDrift?.length) problems.push(`${tracking.tagDrift.length} tag streak mismatch(es) vs event log`);
  if (problems.length) {
    return check('Tracking', 'warn', `Tracking issues: ${problems.join('; ')}.`,
      'Admin: run /fg repair confirm:true to rebuild aggregates from the event log.');
  }
  return check('Tracking', 'pass',
    'Text/voice/tag tracking is consistent (event log matches daily aggregates).');
}

function guardScopeCheck(input) {
  const scope = input.guardScope;
  if (!scope) return check('Guard scope', 'warn', 'Guard preset/exemptions were not checked.', 'Open /config > Guard to review preset and exemptions.');
  const stale = scope.staleIds ?? 0;
  const detail = `Preset: ${scope.preset}. Ignored: ${scope.ignoredChannels} channels, `
    + `${scope.ignoredCategories} categories, ${scope.ignoredRoles} roles. `
    + `Trusted roles: ${scope.trustedRoles}. Log unguarded: ${scope.logUnguarded ? 'on' : 'off'}.`
    + (scope.trustedRoles ? ' Anyone with a trusted role counts as allowlisted.' : '');
  if (stale) {
    return check('Guard scope', 'warn', `${detail} ${stale} exemption/trusted ID(s) no longer exist.`,
      'Clean them up in /config > Guard > Exemptions.');
  }
  return check('Guard scope', 'pass', detail);
}

function reppingCheck(input) {
  const repping = input.repping;
  if (!repping) {
    return check('Repping system', 'warn', 'Repping health was not checked.',
      'Run /doctor again; if it persists, check tag detection in /config > Server Tag.');
  }
  const problems = [];
  if (repping.presenceIntent === false) {
    problems.push('Guild Presences intent is not enabled in the bot code/config, so vanity-status drops cannot be detected');
  }
  if (repping.sweepAgeMs != null && repping.sweepAgeMs > 5 * 60_000) {
    problems.push(`fast repping sweep last ran ${Math.round(repping.sweepAgeMs / 60000)}m ago (expected every ~90s)`);
  }
  if (repping.drift?.length) {
    problems.push(`${repping.drift.length} drift item(s): ${repping.drift.slice(0, 3).join('; ')}`);
  }
  if (repping.vanityOfflineHolders > 0) {
    problems.push(`${repping.vanityOfflineHolders} offline member(s) still hold Vanity VC (removed after the ${repping.vanityOfflineDebounceSeconds ?? 25}s debounce sweep)`);
  }
  const detail = `Instant revoke for Rep/reward/milestone/vanity; FG grace ${formatGrace(repping.fgGraceMinutes)} with warning DM ${repping.fgWarningDmEnabled ? 'on' : 'off'}; `
    + `presence intent ${repping.presenceIntent === true ? 'enabled (portal approval cannot be verified from inside)' : repping.presenceIntent === false ? 'missing' : 'unknown'}; `
    + (repping.sweepAgeMs == null
      ? 'fast sweep has not run yet this boot'
      : `fast sweep ran ${Math.max(0, Math.round(repping.sweepAgeMs / 1000))}s ago (${repping.sweepChecked ?? 0} known repper(s) checked)`)
    + `; vanity offline removal ${repping.vanityOfflineRemoveEnabled === false ? 'off' : `on (${repping.vanityOfflineDebounceSeconds ?? 25}s debounce, restored on return)`}`
    + '. Unknown tag data never revokes; going offline never touches tag/FG roles.';
  if (problems.length) {
    return check('Repping system', 'warn', `${detail} Issues: ${problems.join('; ')}.`,
      'Enable Server Members + Presence intents in the Developer Portal, then /tag sync. Drift self-heals on the next sweep.');
  }
  return check('Repping system', 'pass', detail);
}

function picLinkPermsCheck(input) {
  const picLink = input.picLinkPerms;
  if (!picLink) {
    return check('Pic/link perms', 'warn', 'Pic/link perms were not checked.',
      'Run /doctor again; manage them in /config > Server Tag and Voice Rewards.');
  }
  const roles = picLink.roles ?? [];
  const enabled = roles.filter((r) => r.enabled);
  if (!enabled.length) {
    return check('Pic/link perms', 'pass',
      'Pic/link perms (Attach Files + Embed Links) are off for both Rep and Vanity VC roles.');
  }
  const problems = enabled.filter((r) => r.exists && r.missing?.length);
  const detail = enabled.map((r) => !r.exists
    ? `${r.label}: role not created yet (created with pic/link perms)`
    : r.missing?.length
      ? `${r.label}: missing ${r.missing.join(' + ')}`
      : `${r.label}: pic/link perms on`).join('; ') + '.';
  if (problems.length) {
    return check('Pic/link perms', 'warn', detail,
      `Move the bot's highest role above ${problems.map((r) => r.label).join(' and ')} in Server Settings > Roles, make sure the bot has Manage Roles, then /config > Voice Rewards > Create/repair roles.`);
  }
  return check('Pic/link perms', 'pass', detail);
}

function deletedRoleCacheCheck(input) {
  const cache = input.deletedRoleCache;
  if (!cache) {
    return check('Deleted role cache', 'warn', 'Cache health was not checked.',
      'Run /doctor again; manage it in /config > Server Tag.');
  }
  if (!cache.enabled) {
    return check('Deleted role cache', 'warn',
      'Deleted-role cache is off, so deleted roles cannot be brought back.',
      'Turn it on in /config > Server Tag.');
  }
  return check('Deleted role cache', 'pass',
    `${cache.unrestored} restorable / ${cache.total} total cached role(s), kept ${cache.retentionDays} days (cap ${cache.cap}/guild). `
    + `FG auto-restore on re-rep is ${cache.autoRestoreFg ? 'on' : 'off'}. Restore with /roles restore <id>.`);
}

function protectedRolesCheck(input) {
  const status = input.protectedRoles;
  if (!status) {
    return check('Protected roles', 'warn',
      'Protected-role guard was not checked.',
      'Run /doctor again; manage it with /protect @role and /guard status.');
  }
  const detail = `${status.protectedCount} protected role(s), `
    + `${status.blacklistCount} blacklist entr${status.blacklistCount === 1 ? 'y' : 'ies'}, `
    + `${status.staffAdminCount} staff admin role(s), `
    + `${status.repeatOffenders} repeat offender(s) at 3+. `
    + 'Only the server owner, staff admins, whitelisted members, and trusted bots may assign protected roles; '
    + 'unverified grants are removed (fail closed).';
  if (status.warnings?.length) {
    return check('Protected roles', 'fail',
      `${detail} Problems: ${status.warnings.join(' ')}`,
      'Move the bot\'s highest role above protected/FG roles and grant Manage Roles + View Audit Log, then run /doctor again.');
  }
  if (!status.protectedCount) {
    return check('Protected roles', 'warn',
      `${detail} No roles are protected yet.`,
      'Protect staff/pic-style roles with /protect @role (prefix ,guard @role).');
  }
  return check('Protected roles', 'pass', detail);
}

function logWebhookCheck(input) {
  const webhook = input.logWebhook;
  if (!webhook) {
    return check('Log webhook', 'warn', 'Log webhook was not checked.',
      'Run /doctor again; set a log channel in /config > Logs.');
  }
  if (!webhook.channelId) {
    return check('Log webhook', 'warn',
      'No log channel is set, so guard alerts have nowhere to post.',
      'Pick a log channel in /setup or /config > Logs.');
  }
  if (webhook.cached) {
    return check('Log webhook', 'pass',
      `Guard alerts post through the "${webhook.name}" webhook in <#${webhook.channelId}>.`);
  }
  if (webhook.canManage === false) {
    return check('Log webhook', 'warn',
      `The bot lacks Manage Webhooks, so logs post as normal bot messages in <#${webhook.channelId}> instead of through a "${webhook.name}" webhook.`,
      'Grant the bot Manage Webhooks; the webhook is created automatically on the next log post.');
  }
  return check('Log webhook', 'warn',
    `No "${webhook.name}" webhook is cached yet for <#${webhook.channelId}>; it is created automatically on the next log post.`,
    'Trigger any log event (or run /guard status) and check the log channel.');
}

function messageContentCheck() {
  // Honest limit: a bot cannot read its own privileged-intent approval
  // state from inside Discord. Prefix commands receiving message text is
  // the practical signal.
  return check('Message Content intent', 'warn',
    'Cannot be detected directly from inside the bot. If prefix commands like ,fg respond, the intent is working; if they silently do nothing, it is off.',
    'In the Discord Developer Portal > Bot > Privileged Gateway Intents, enable Message Content Intent.');
}

export function evaluateDoctorChecks(input = {}) {
  const safe = input && typeof input === 'object' ? input : {};
  return [
    permissionCheck(safe),
    hierarchyCheck(safe),
    auditLogCheck(safe),
    databaseCheck(safe),
    storageCheck(safe),
    ...categoryChecks(safe),
    iconFilesCheck(safe),
    guardBaselineCheck(safe),
    guardScopeCheck(safe),
    protectedRolesCheck(safe),
    logWebhookCheck(safe),
    trackingCheck(safe),
    reppingCheck(safe),
    picLinkPermsCheck(safe),
    deletedRoleCacheCheck(safe),
    messageContentCheck(),
  ];
}

export function doctorSummary(checks) {
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const entry of checks) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  return counts;
}

const STATUS_LABEL = { pass: 'Pass', warn: 'Warn', fail: 'Fail' };

export function doctorEmbed(client, guild, checks) {
  const counts = doctorSummary(checks);
  const summary = counts.fail
    ? `**${guild.name}** has ${counts.fail} failing check(s) and ${counts.warn} warning(s). Fix the failures first — features below them may not work.`
    : counts.warn
      ? `**${guild.name}** is working, with ${counts.warn} warning(s) worth a look. ${counts.pass} check(s) pass.`
      : `**${guild.name}** passes every check.`;
  return bleedEmbed(client, {
    title: counts.fail ? 'Doctor: problems found' : 'Doctor: server health',
    summary,

    fields: checks.map((entry) => ({
      name: `${STATUS_LABEL[entry.status] ?? entry.status} — ${entry.name}`,
      value: entry.fix && entry.status !== 'pass'
        ? `${entry.detail}\nFix: ${entry.fix}`
        : entry.detail,
      inline: false,
    })),
  });
}

function roleFact(guild, label, roleId) {
  const role = roleId ? guild.roles.cache.get(roleId) ?? null : null;
  return {
    label,
    name: role?.name ?? null,
    position: role?.position ?? null,
    configuredId: roleId ?? null,
    exists: Boolean(role),
  };
}

export async function runDoctor(client, guild) {
  const me = guild.members.me
    ?? (client?.user?.id ? await guild.members.fetch(client.user.id).catch(() => null) : null);
  const missingPermissions = me
    ? DOCTOR_PERMISSIONS.filter(([flag]) => !me.permissions.has(flag)).map(([, label]) => label)
    : null;

  const tag = getTagConfig(guild.id);
  const rep = getRepConfig(guild.id);
  const personal = getPersonalRoleConfig(guild.id);
  const guard = getGuardConfig(guild.id);
  const icon = getIconConfig(guild.id);
  const logs = logSettings(guild.id);
  const iconImages = listIconImages(guild.id);

  // Hierarchy roles: refresh cache best-effort so positions are current.
  await guild.roles.fetch().catch(() => null);
  const hierarchyRoles = [
    roleFact(guild, 'Rep role', rep?.rep_role_id),
    roleFact(guild, 'Vanity VC role', rep?.vanity_vc_role_id),
    roleFact(guild, 'Top 10 VC role', rep?.top10_role_id),
    roleFact(guild, 'FG base role', personal?.anchor_role_id),
    roleFact(guild, 'Tag reward role', tag?.reward_role_id),
  ];

  let auditLogOk = null;
  let auditLogError = null;
  try {
    await guild.fetchAuditLogs({ limit: 1 });
    auditLogOk = true;
  } catch (error) {
    auditLogOk = false;
    auditLogError = error?.message ? String(error.message).slice(0, 200) : 'unknown error';
  }

  let dbWritable = null;
  let dbError = null;
  try {
    flushDatabase();
    fs.accessSync(dataDirPath, fs.constants.W_OK);
    dbWritable = fs.existsSync(databaseFilePath);
    if (!dbWritable) dbError = 'database file does not exist yet';
  } catch (error) {
    dbWritable = false;
    dbError = error?.message ? String(error.message).slice(0, 200) : 'unknown error';
  }

  const logChannelExists = logs.channelId
    ? guild.channels.cache.has(logs.channelId) : false;
  const categories = [
    {
      label: 'Server Tag',
      configured: Boolean(tag),
      enabled: Boolean(tag?.enabled),
      missing: [
        ...(tag?.enabled && !tag.log_channel_id ? ['log channel'] : []),
        ...(tag?.log_channel_id && !guild.channels.cache.has(tag.log_channel_id)
          ? ['log channel no longer exists'] : []),
        ...(tag?.announcement_channel_id && !guild.channels.cache.has(tag.announcement_channel_id)
          ? ['announcement channel no longer exists'] : []),
        ...(tag?.enabled && repThanksSettings(guild.id, 'tag').enabled
          && !tag.announcement_channel_id && !tag.log_channel_id
          ? ['announcement channel (tag-wearer thank-yous have nowhere to post)'] : []),
      ],
      detail: 'Tag detection is on.',
      fix: 'Open /config > Server Tag, or run /setup.',
    },
    {
      label: 'FG Roles',
      configured: Boolean(personal || rep),
      enabled: Boolean(personal?.enabled),
      missing: [
        ...(rep?.rep_role_enabled && !rep.rep_role_id ? ['Rep role not created'] : []),
        ...(personal?.anchor_role_id && !guild.roles.cache.has(personal.anchor_role_id)
          ? ['FG base role no longer exists'] : []),
      ],
      detail: 'FG roles are on for tag wearers (,fg create).',
      fix: 'Open /config > FG Roles, or run /setup.',
    },
    {
      label: 'Voice Rewards',
      configured: Boolean(rep),
      enabled: Boolean(rep?.top10_daily_enabled || rep?.top10_weekly_enabled || rep?.vanity_vc_enabled),
      missing: [
        ...((rep?.top10_daily_enabled || rep?.top10_weekly_enabled) && !rep.top10_role_id
          ? ['Top 10 VC role not created'] : []),
        ...(rep?.vanity_vc_enabled && !rep.vanity_code ? ['vanity code'] : []),
        ...(rep?.vanity_vc_enabled && !rep.vanity_vc_role_id ? ['Vanity VC role not created'] : []),
        ...(rep?.vanity_vc_enabled && repThanksSettings(guild.id, 'vanity').enabled
          && !rep.vanity_announcement_channel_id && !tag?.announcement_channel_id && !tag?.log_channel_id
          ? ['announcement channel (vanity thank-yous have nowhere to post)'] : []),
      ],
      detail: 'Voice rewards are on.',
      fix: 'Open /config > Voice Rewards, or run /rep setup.',
    },
    {
      label: 'Guard',
      configured: Boolean(guard),
      enabled: Boolean(guard?.enabled),
      missing: [],
      detail: 'Guard protection is on.',
      fix: 'Owner: run /guard setup to save a baseline and enable protection.',
    },
    {
      label: 'Icon Cycler',
      configured: Boolean(icon),
      enabled: Boolean(icon?.enabled),
      missing: icon?.enabled && !iconImages.length ? ['no icons saved'] : [],
      detail: `Cycling ${iconImages.length} icon(s) every ${icon?.interval_minutes ?? 30} minutes.`,
      fix: 'Add icons with /icon add, then /icon start.',
    },
    {
      label: 'Logs',
      configured: Boolean(logs.channelId),
      enabled: Boolean(logs.channelId && logChannelExists),
      missing: logs.channelId && !logChannelExists ? ['log channel no longer exists'] : [],
      detail: logs.channelId ? `Logging to <#${logs.channelId}>.` : 'Logging is on.',
      fix: 'Pick a log channel in /setup.',
    },
  ];

  const missingIconNames = iconImages
    .filter((image) => !fs.existsSync(
      path.join(dataDirPath, 'icons', guild.id, path.basename(image.file_name))))
    .map((image) => image.name);

  const checks = evaluateDoctorChecks({
    missingPermissions,
    botHighestPosition: me?.roles?.highest?.position ?? null,
    botHighestRoleName: me?.roles?.highest?.name ?? null,
    hierarchyRoles,
    auditLogOk,
    auditLogError,
    dbWritable,
    dbError,
    storagePersistent: storageReport().persistent,
    categories,
    icons: { total: iconImages.length, missingNames: missingIconNames },
    guardEnabled: Boolean(guard?.enabled),
    guardBaseline: Boolean(guard?.snapshot || guard?.channel_snapshot?.channels?.length),
    guardScope: (() => {
      const scope = guardSettings(guild.id);
      const staleIds = [
        ...scope.ignoredChannels.filter((id) => !guild.channels.cache.has(id)),
        ...scope.ignoredCategories.filter((id) => !guild.channels.cache.has(id)),
        ...scope.ignoredRoles.filter((id) => !guild.roles.cache.has(id)),
        ...scope.trustedRoles.filter((id) => !guild.roles.cache.has(id)),
      ].length;
      return {
        preset: scope.preset,
        ignoredChannels: scope.ignoredChannels.length,
        ignoredCategories: scope.ignoredCategories.length,
        ignoredRoles: scope.ignoredRoles.length,
        trustedRoles: scope.trustedRoles.length,
        logUnguarded: scope.logUnguarded,
        staleIds,
      };
    })(),
    repping: (() => {
      try {
        const drift = reppingDrift(guild);
        const sweep = reppingSweepHealth(guild.id);
        const intents = client?.options?.intents;
        return {
          fgGraceMinutes: drift.fgGraceMinutes,
          fgWarningDmEnabled: reppingSettings(guild.id).fgWarningDmEnabled,
          drift: drift.details,
          vanityOfflineHolders: drift.vanityOfflineHolders ?? 0,
          vanityOfflineRemoveEnabled: drift.vanityOfflineRemoveEnabled,
          vanityOfflineDebounceSeconds: drift.vanityOfflineDebounceSeconds,
          presenceIntent: intents?.has
            ? Boolean(intents.has(GatewayIntentBits.GuildPresences))
            : null,
          sweepAgeMs: sweep ? Date.now() - sweep.at : null,
          sweepChecked: sweep?.checked ?? null,
        };
      } catch { return null; }
    })(),
    picLinkPerms: (() => {
      try {
        const settings = reppingSettings(guild.id);
        const facts = [
          ['Rep role', rep?.rep_role_id, settings.repPicLinkPermsEnabled],
          ['Vanity VC role', rep?.vanity_vc_role_id, settings.vanityPicLinkPermsEnabled],
        ].map(([label, roleId, enabled]) => {
          const role = roleId ? guild.roles.cache.get(roleId) ?? null : null;
          const missing = role ? [
            [PermissionFlagsBits.AttachFiles, 'Attach Files'],
            [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
          ].filter(([flag]) => !role.permissions.has(flag)).map(([, name]) => name) : [];
          return { label, enabled, exists: Boolean(role), missing };
        });
        return { roles: facts };
      } catch { return null; }
    })(),
    deletedRoleCache: (() => {
      try { return deletedRoleCacheHealth(guild.id); } catch { return null; }
    })(),
    protectedRoles: (() => {
      try {
        const status = protectedGuardStatus(guild);
        return {
          protectedCount: status.protectedRoles.length,
          blacklistCount: status.blacklistCount,
          staffAdminCount: status.staffAdminRoles.length,
          repeatOffenders: status.repeatOffenders.length,
          warnings: status.hierarchyWarnings,
        };
      } catch { return null; }
    })(),
    logWebhook: (() => {
      try {
        const cached = getLogWebhookCache(guild.id);
        return {
          channelId: logs.channelId,
          name: logWebhookName(client, guild),
          cached: Boolean(cached && cached.channel_id === logs.channelId),
          canManage: me?.permissions
            ? me.permissions.has(PermissionFlagsBits.ManageWebhooks) : null,
        };
      } catch { return null; }
    })(),
    tracking: (() => {
      try {
        const health = trackingHealth(guild);
        const tagHealth = tagTrackingHealth(guild.id);
        return { ...health, tagDrift: tagHealth.drift };
      } catch { return null; }
    })(),
  });

  const failures = checks.filter((entry) => entry.status === 'fail');
  if (failures.length) {
    logEvent(client, guild, 'doctor', {
      title: 'Doctor check failed',
      summary: `**${guild.name}** failed ${failures.length} doctor check(s): ${failures.map((f) => f.name).join(', ')}.`,
      alert: true,
      fields: failures.slice(0, 10).map((f) => ({
        name: f.name, value: f.fix ? `${f.detail}\nFix: ${f.fix}` : f.detail, inline: false,
      })),
    });
  }
  return checks;
}
