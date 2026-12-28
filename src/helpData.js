// Help catalogue + page resolution, guard-repo style (wild/help.ts):
// paged embeds, one field per command, plain text, no emojis, no color.
// Help is personalised: a listing only ever shows commands the invoker
// can actually use right now, filtered through the capability gates in
// src/capabilities.js (the same gates execution checks). There are no
// "Who:" lines; a command you cannot use never appears, and asking for
// one by name gets "You can't use that command." with no syntax leaked.
//
// Syntax-form isolation: /help shows slash forms, ,help shows prefix
// forms. Commands with no prefix form (everything except ,fg / ,help /
// ,main / ,roles / ,guard / ,blacklist / ,jarvis) appear only in slash help; in
// prefix help their categories and topics are simply not there (same
// can't-use reply, no slash syntax). ,guard is /protect's prefix form
// because Greed owns ,protect.
import { canUseGate } from './capabilities.js';

export const CANNOT_USE_COMMAND_ERROR = "You can't use that command.";
export const HELP_PAGE_SIZE = 7;

// Adapted from the guard repo's no-FG-role note for sniper4L's
// eligibility (server tag or earned VC perms).
export const NO_FG_ROLE_NOTE =
  "You don't have an FG role yet. Wear the server tag or earn VC perms "
  + '(Top 10 VC / Vanity VC), then create one, or ask the server owner '
  + 'or a whitelisted member to make one for you.';

// Entry: key (lookup name), slash/prefix syntax (prefix null = slash
// only), purpose, examples per form, and the capability gate.
const e = (key, slash, prefix, purpose, example, examplePrefix, gate) => ({
  key, slash, prefix, purpose, example, examplePrefix, gate,
});
const slashOnly = (key, slash, purpose, example, gate) =>
  e(key, slash, null, purpose, example, null, gate);

const FG_ENTRIES = [
  e('fg view', '/fg view', ',fg view', 'View your FG role', '/fg view', ',fg view', 'everyone'),
  e('fg create', '/fg create <name> [@member]', ',fg create [name]', 'Create your FG role (tag wearers or VC-perm earners)', '/fg create My Role', ',fg create My Role', 'createFg'),
  e('fg color', '/fg color <color> [second_color]', ',fg color <color> [second_color]', 'Recolor your FG role (hex, random, holographic, dominant)', '/fg color #ff0000', ',fg color #ff0000', 'fgOwner'),
  e('fg rename', '/fg rename <name>', ',fg rename <name>', 'Rename your FG role', '/fg rename New Name', ',fg rename New Name', 'fgOwner'),
  e('fg icon', '/fg icon <url>', ',fg icon <emoji|image url|clear>', 'Set your FG role icon', '/fg icon https://example.com/icon.png', ',fg icon clear', 'fgOwner'),
  e('fg hoist', '/fg hoist <enabled>', ',fg hoist on|off', 'Show your FG role separately in the member list', '/fg hoist enabled:true', ',fg hoist on', 'fgOwner'),
  e('fg mentionable', '/fg mentionable <enabled>', ',fg mentionable on|off', 'Allow mentioning your FG role', '/fg mentionable enabled:true', ',fg mentionable on', 'fgOwner'),
  e('fg remove', '/fg remove', ',fg remove', 'Delete your FG role (asks first)', '/fg remove', ',fg remove', 'fgOwner'),
  e('fg reset', '/fg reset', ',fg reset', 'Reset your FG role to defaults', '/fg reset', ',fg reset', 'fgOwner'),
  e('fg drop', '/fg drop', ',fg drop', 'Give back an FG role someone shared with you', '/fg drop', ',fg drop', 'sharedHolder'),
  e('fg members', '/fg members', ',fg members', 'List the members of your FG role', '/fg members', ',fg members', 'canShare'),
  e('fg share', '/fg share @member', ',fg share <@member|username>', 'Offer your FG role', '/fg share @Alex', ',fg share @Alex', 'canShare'),
  e('fg kick', '/fg kick @member', ',fg kick <@member|username>', 'Remove a member from your FG role', '/fg kick @Alex', ',fg kick @Alex', 'canShare'),
  e('fg auth add', '/fg auth add @member', ',fg auth add <@member|username>', 'Let a member share your FG role', '/fg auth add @Alex', ',fg auth add @Alex', 'canAuth'),
  e('fg auth remove', '/fg auth remove @member', ',fg auth remove <@member|username>', 'Stop a member sharing your FG role', '/fg auth remove @Alex', ',fg auth remove @Alex', 'canAuth'),
  e('fg auth list', '/fg auth list [@role]', ',fg auth list [@role]', 'List who can share an FG role', '/fg auth list', ',fg auth list', 'canAuthList'),
  e('fg main', '/fg main <name>', ',fg main <name>', 'Switch your main FG role (the crew your stats count toward)', '/fg main My Role', ',main My Role', 'holdsFg'),
  e('fg top', '/fg top [timeframe]', ',fg top [1d|7d|14d|30d]', 'Top FG crews by messages and voice', '/fg top 7d', ',fg top 7d', 'everyone'),
  e('fg me', '/fg me [@member]', ',fg me [@user]', "Your FG activity card, or someone else's", '/fg me', ',fg me @Alex', 'everyone'),
  e('fg base', '/fg base @role', ',fg base @role', 'Set the FG base role', '/fg base @FG', ',fg base @FG', 'whitelisted'),
  e('fg add', '/fg add @role @member', ',fg add @role @member', 'Add an existing role as an FG role', '/fg add @My Role @Alex', ',fg add @My Role @Alex', 'whitelisted'),
  e('fg list', '/fg list', ',fg list', 'List FG roles and owners', '/fg list', ',fg list', 'whitelisted'),
  e('fg cleanup', '/fg cleanup', ',fg cleanup', 'Remove FG roles of leavers', '/fg cleanup', ',fg cleanup', 'whitelisted'),
  e('fg vc setup', '/fg vc setup [#category]', ',fg vc setup [#category]', 'Enable weekly FG voice channels', '/fg vc setup', ',fg vc setup', 'whitelisted'),
  e('fg vc rotate', '/fg vc rotate', ',fg vc rotate', 'Run the FG voice channel rotation now', '/fg vc rotate', ',fg vc rotate', 'whitelisted'),
  e('fg vc off', '/fg vc off', ',fg vc off', 'Stop the weekly FG voice channel rotation', '/fg vc off', ',fg vc off', 'whitelisted'),
  e('fg board setup', '/fg board setup [#channel] [timeframe]', ',fg board setup [#channel] [1d|7d|14d|30d]', 'Post the FG leaderboard in a channel', '/fg board setup #leaderboards 7d', ',fg board setup #leaderboards 7d', 'whitelisted'),
  e('fg board off', '/fg board off', ',fg board off', 'Stop auto-updating the posted FG leaderboard', '/fg board off', ',fg board off', 'whitelisted'),
  slashOnly('fg board emotes', '/fg board emotes', 'Set custom rank emotes for the leaderboard (slash only)', '/fg board emotes', 'whitelisted'),
  slashOnly('fg repair', '/fg repair <confirm>', 'Rebuild FG tracking aggregates from the event log (slash only)', '/fg repair confirm:true', 'whitelisted'),
];

const TAG_ENTRIES = [
  slashOnly('tag status', '/tag status [@member]', 'Check whether you (or a member) are wearing the server tag', '/tag status', 'everyone'),
  slashOnly('tag leaderboard', '/tag leaderboard', 'Rep leaderboard with 1d/7d/14d/30d pages', '/tag leaderboard', 'everyone'),
  slashOnly('tag config', '/tag config', 'Tag system, reward role, log channel, adoption message', '/tag config', 'whitelisted'),
  slashOnly('tag sync', '/tag sync', "Re-check every member's tag state now", '/tag sync', 'whitelisted'),
];

const VOICE_ENTRIES = [
  slashOnly('rep setup', '/rep setup', 'Create/repair the Rep, Vanity VC, and Top 10 VC roles (Rep/Vanity get pic/link perms)', '/rep setup', 'whitelisted'),
  slashOnly('rep config', '/rep config', 'Toggles: Rep role, Vanity VC, daily/weekly Top 10, abuse guard', '/rep config', 'whitelisted'),
  slashOnly('rep role rep', '/rep role rep', 'Customize the Server Tag Rep role', '/rep role rep', 'whitelisted'),
  slashOnly('rep role vanity-vc', '/rep role vanity-vc', 'Customize the Vanity VC reward role', '/rep role vanity-vc', 'whitelisted'),
  slashOnly('rep role top10', '/rep role top10', 'Customize the Top 10 VC role', '/rep role top10', 'whitelisted'),
  slashOnly('rep status', '/rep status', 'Show Rep and voice reward settings', '/rep status', 'whitelisted'),
  slashOnly('rep refresh', '/rep refresh', 'Refresh the latest completed Top 10 periods', '/rep refresh', 'whitelisted'),
];

const GUARD_ENTRIES = [
  e('protect', '/protect @role', ',guard @role', 'Protect a role, or stop protecting it (only whitelisted members may assign it)', '/protect @pic', ',guard @pic', 'whitelisted'),
  slashOnly('guard status', '/guard status', 'Protection status, protected roles, blacklist, preset, exemptions, allowlist', '/guard status', 'whitelisted'),
  slashOnly('guard setup', '/guard setup', 'Save the current server as the guard baseline and enable protection', '/guard setup', 'owner'),
  slashOnly('guard disable', '/guard disable', 'Turn automatic restoration off (baseline is kept)', '/guard disable', 'owner'),
  slashOnly('guard dry-run', '/guard dry-run <on|off>', 'Report what Guard would revert, without changing anything', '/guard dry-run state:on', 'owner'),
  slashOnly('guard panic', '/guard panic [minutes]', 'Panic lockdown: suspend the whitelist and restore the baseline now', '/guard panic', 'owner'),
  slashOnly('guard panic-off', '/guard panic-off', 'End panic lockdown early', '/guard panic-off', 'owner'),
  slashOnly('guard whitelist add', '/guard whitelist add <user>', 'Whitelist a member (mention, username, display name, or ID)', '/guard whitelist add user:@Alex', 'owner'),
  slashOnly('guard whitelist remove', '/guard whitelist remove <user>', 'Remove a member from the whitelist', '/guard whitelist remove user:@Alex', 'owner'),
  slashOnly('guard whitelist list', '/guard whitelist list', 'List whitelisted members', '/guard whitelist list', 'owner'),
  slashOnly('guard trusted add', '/guard trusted add <bot>', 'Trust a bot/app to edit guarded settings', '/guard trusted add user:@TicketBot', 'owner'),
  slashOnly('guard trusted remove', '/guard trusted remove <bot>', 'Remove a bot/app from trusted bots', '/guard trusted remove user:@TicketBot', 'owner'),
  slashOnly('guard trusted list', '/guard trusted list', 'List trusted bots/apps', '/guard trusted list', 'owner'),
];

const BLACKLIST_ENTRIES = [
  e('blacklist add', '/blacklist add @user @role', ',blacklist add @user @role', 'Block a member from a protected role (removed instantly if given it)', '/blacklist add @Alex @pic', ',blacklist add @Alex @pic', 'whitelisted'),
  e('blacklist remove', '/blacklist remove @user @role', ',blacklist remove @user @role', 'Remove a member from the blacklist for a role', '/blacklist remove @Alex @pic', ',blacklist remove @Alex @pic', 'whitelisted'),
  e('blacklist list', '/blacklist list', ',blacklist list', 'List blacklist entries (10 per page)', '/blacklist list', ',blacklist list', 'whitelisted'),
];

const ICON_ENTRIES = [
  slashOnly('icon add', '/icon add [image] [url] [name]', 'Add an image/GIF to the server icon cycle', '/icon add', 'whitelisted'),
  slashOnly('icon list', '/icon list', 'List saved icons', '/icon list', 'whitelisted'),
  slashOnly('icon remove', '/icon remove <id>', 'Remove one saved icon', '/icon remove id:1', 'whitelisted'),
  slashOnly('icon clear', '/icon clear', 'Remove all saved icons', '/icon clear', 'whitelisted'),
  slashOnly('icon interval', '/icon interval <minutes>', 'Minutes between icon changes (minimum 5)', '/icon interval minutes:30', 'whitelisted'),
  slashOnly('icon start', '/icon start', 'Start cycling the server icon', '/icon start', 'whitelisted'),
  slashOnly('icon stop', '/icon stop', 'Pause cycling the server icon', '/icon stop', 'whitelisted'),
  slashOnly('icon next', '/icon next', 'Apply the next icon now', '/icon next', 'whitelisted'),
  slashOnly('icon status', '/icon status', 'Show icon cycler status', '/icon status', 'whitelisted'),
];

const ROLES_ENTRIES = [
  e('roles deleted', '/roles deleted [page]', ',roles deleted [page]', 'List deleted roles saved in the cache', '/roles deleted', ',roles deleted', 'whitelisted'),
  e('roles restore', '/roles restore <id|name>', ',roles restore <id|name>', 'Bring back a deleted role with its members', '/roles restore 3', ',roles restore 3', 'whitelisted'),
];

const JARVIS_ENTRIES = [
  e('jarvis ask', '/jarvis ask <query>', 'rnk <ask>', 'Say my name, no prefix: time, weather, Wikipedia, definitions, news, jokes, links (also ,jarvis <ask>)', '/jarvis ask weather in Los Angeles', 'rnk weather in Los Angeles', 'everyone'),
  e('jarvis todo', '/jarvis todo-add|todo-list|todo-done|todo-remove|todo-clear', 'rnk remember to <thing>', 'Todos rnk remembers for you (list, done, remove, clear)', '/jarvis todo-list', 'rnk todo list', 'everyone'),
  e('jarvis remind', '/jarvis remind <in> <text>', 'rnk remind me in 10m to <thing>', 'Set a reminder (10m, 2h, 1d); list/cancel pending ones', '/jarvis remind in:10m text:stretch', 'rnk remind me in 10m to stretch', 'everyone'),
  e('jarvis persona', '/jarvis persona [name]', 'rnk switch to friday', 'Switch greeting persona between JARVIS and FRIDAY', '/jarvis persona name:friday', 'rnk switch to friday', 'everyone'),
  e('jarvis help', '/jarvis help', 'rnk help', 'What rnk can do — just say my name', '/jarvis help', 'rnk help', 'everyone'),
];

const ADMIN_ENTRIES = [
  slashOnly('config', '/config', 'Config panels for Tag, FG Roles, Voice, Guard, Icon, Jarvis, and Logs', '/config', 'whitelisted'),
  slashOnly('setup', '/setup', 'Guided setup wizard: log channel plus module toggles', '/setup', 'whitelisted'),
  slashOnly('doctor', '/doctor', 'Health check: permissions, hierarchy, audit log, storage, config', '/doctor', 'whitelisted'),
  slashOnly('logs view', '/logs view [category] [page]', 'Audit log of everything the bot did or detected', '/logs view', 'whitelisted'),
  slashOnly('backup create', '/backup create', 'Create a database backup now', '/backup create', 'botOwner'),
  slashOnly('backup list', '/backup list', 'List saved backups', '/backup list', 'botOwner'),
  slashOnly('backup restore', '/backup restore <id>', 'Restore a backup (asks first)', '/backup restore id:2026-12-27', 'botOwner'),
  slashOnly('backup export', '/backup export', "Export this server's config as JSON", '/backup export', 'botOwner'),
  slashOnly('backup import', '/backup import <file>', 'Import a config JSON export (asks first)', '/backup import', 'botOwner'),
  e('help', '/help [topic]', ',help [topic]', 'Show the commands you can use, or help for one command', '/help fg create', ',help fg create', 'everyone'),
];

export const HELP_CATEGORIES = Object.freeze([
  { key: 'fg', title: 'FG', summary: 'Personal FG roles', entries: FG_ENTRIES },
  { key: 'tag', title: 'Tag', summary: 'Server tag and rep streaks', entries: TAG_ENTRIES },
  { key: 'voice', title: 'Voice', summary: 'Rep and voice reward roles', entries: VOICE_ENTRIES },
  { key: 'guard', title: 'Guard', summary: 'Protected roles, antinuke baseline, and the whitelist', entries: GUARD_ENTRIES },
  { key: 'blacklist', title: 'Blacklist', summary: 'Members blocked from protected roles', entries: BLACKLIST_ENTRIES },
  { key: 'icon', title: 'Icon', summary: 'Cycle the server icon', entries: ICON_ENTRIES },
  { key: 'jarvis', title: 'Jarvis', summary: 'Say "rnk ...": weather, Wikipedia, todos, reminders', entries: JARVIS_ENTRIES },
  { key: 'roles', title: 'Roles', summary: 'Deleted-role cache: bring deleted roles back', entries: ROLES_ENTRIES },
  { key: 'admin', title: 'Admin', summary: 'Setup, config, health checks, logs, and backups', entries: ADMIN_ENTRIES },
]);

const ALL_ENTRIES = HELP_CATEGORIES.flatMap((category) => category.entries);
const CATEGORY_ALIASES = { rep: 'voice', 'server-tag': 'tag', deleted: 'roles' };
// One-word topics that resolve to an FG entry (guard-style).
const FG_SINGLE_WORDS = {
  view: 'fg view', create: 'fg create', color: 'fg color', colour: 'fg color',
  rename: 'fg rename', hoist: 'fg hoist', mentionable: 'fg mentionable',
  remove: 'fg remove', reset: 'fg reset', drop: 'fg drop',
  members: 'fg members', share: 'fg share', kick: 'fg kick',
  main: 'fg main', top: 'fg top', me: 'fg me', base: 'fg base',
  cleanup: 'fg cleanup',
};

function entrySyntax(entry, mode) {
  return mode === 'prefix' ? entry.prefix : entry.slash;
}

export function visibleEntries(category, caps, mode = 'slash') {
  return category.entries.filter((entry) =>
    entrySyntax(entry, mode) && canUseGate(entry.gate, caps));
}

// FG is always shown (with the no-FG-role note when the member has no
// FG role and cannot create one). Other categories appear only when
// the member can use at least one of their commands in this form; the
// Admin category does not appear just for /help itself.
export function visibleHelpCategories(caps, mode = 'slash') {
  return HELP_CATEGORIES.filter((category) => {
    if (category.key === 'fg') return visibleEntries(category, caps, mode).length > 0;
    return visibleEntries(category, caps, mode)
      .some((entry) => entry.key !== 'help');
  });
}

function needsNoFgNote(caps) {
  return !caps.fgOwner && !caps.sharedHolder && !caps.authed
    && !caps.eligible && !caps.whitelisted;
}

function mainHelpPage(caps, mode) {
  const categories = visibleHelpCategories(caps, mode);
  const helpWord = mode === 'prefix' ? ',help' : '/help';
  return {
    title: 'Help',
    description: `Pick a category, or ${helpWord} <command>.`,
    fields: categories.map((category) => {
      const count = visibleEntries(category, caps, mode).length;
      const countText = `${count} command${count === 1 ? '' : 's'}`;
      if (category.key === 'fg' && needsNoFgNote(caps)) {
        return { name: category.title, value: `${NO_FG_ROLE_NOTE}\n${countText}` };
      }
      return { name: category.title, value: `${category.summary}\n${countText}` };
    }),
    buttons: categories.map((category) => ({
      id: `category:${category.key}:1`, label: category.title,
    })),
    kind: 'main',
  };
}

function categoryHelpPage(category, page, caps, mode) {
  const entries = visibleEntries(category, caps, mode);
  const totalPages = Math.max(1, Math.ceil(entries.length / HELP_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * HELP_PAGE_SIZE;
  const buttons = [];
  if (safePage > 1) buttons.push({ id: `category:${category.key}:${safePage - 1}`, label: 'Prev' });
  if (safePage < totalPages) buttons.push({ id: `category:${category.key}:${safePage + 1}`, label: 'Next' });
  buttons.push({ id: 'main', label: 'Back' });
  return {
    title: totalPages > 1
      ? `Help - ${category.title} (${safePage}/${totalPages})`
      : `Help - ${category.title}`,
    description: category.key === 'fg' && needsNoFgNote(caps)
      ? NO_FG_ROLE_NOTE : category.summary,
    fields: entries.slice(start, start + HELP_PAGE_SIZE).map((entry) => ({
      name: `\`${entrySyntax(entry, mode)}\``,
      value: entry.purpose,
    })),
    buttons,
    kind: 'category',
    category: category.key,
    page: safePage,
    totalPages,
  };
}

function entryHelpPage(entry, caps, mode) {
  const category = HELP_CATEGORIES.find((item) =>
    item.entries.some((candidate) => candidate.key === entry.key));
  const visible = visibleEntries(category, caps, mode);
  const index = visible.findIndex((candidate) => candidate.key === entry.key);
  const page = Math.floor(Math.max(0, index) / HELP_PAGE_SIZE) + 1;
  return {
    title: entry.key,
    fields: [
      { name: 'Syntax', value: `\`${entrySyntax(entry, mode)}\`` },
      { name: 'What it does', value: entry.purpose },
      {
        name: 'Example',
        value: `\`${mode === 'prefix' ? entry.examplePrefix : entry.example}\``,
      },
    ],
    buttons: [{ id: `category:${category.key}:${page}`, label: 'Back' }],
    kind: 'command',
    category: category.key,
    page,
    entryKey: entry.key,
  };
}

const errorResult = () => ({ kind: 'error', message: CANNOT_USE_COMMAND_ERROR });

function categoryResult(category, page, caps, mode) {
  const visible = visibleHelpCategories(caps, mode)
    .some((candidate) => candidate.key === category.key);
  if (!visible) return errorResult();
  return { kind: 'embed', page: categoryHelpPage(category, page, caps, mode) };
}

function entryResult(entry, caps, mode) {
  if (!entry || !entrySyntax(entry, mode) || !canUseGate(entry.gate, caps)) {
    return errorResult();
  }
  return { kind: 'embed', page: entryHelpPage(entry, caps, mode) };
}

/** Resolve a button target ("main", "category:fg:2", "command:fg_create"). */
export function resolveHelpTarget(target, caps, mode = 'slash') {
  const cleaned = String(target ?? '').trim().toLowerCase();
  if (!cleaned || cleaned === 'main') {
    return { kind: 'embed', page: mainHelpPage(caps, mode) };
  }
  const categoryMatch = cleaned.match(/^category:([a-z-]+)(?::(\d+))?$/);
  if (categoryMatch) {
    const category = HELP_CATEGORIES.find((entry) => entry.key === categoryMatch[1]);
    if (category) return categoryResult(category, Number(categoryMatch[2] ?? '1'), caps, mode);
    return errorResult();
  }
  const commandMatch = cleaned.match(/^command:(.+)$/);
  if (commandMatch) {
    const key = commandMatch[1].replace(/_/g, ' ');
    return entryResult(ALL_ENTRIES.find((entry) => entry.key === key), caps, mode);
  }
  return errorResult();
}

/**
 * Resolve a help topic: nothing (main), a category ("fg", "guard 2"),
 * or a command ("fg create", "guard whitelist add", "admin config").
 * Can't-use and unknown topics get the same short reply, never syntax.
 */
export function resolveHelpTopic(topic, caps, mode = 'slash') {
  const cleaned = String(topic ?? '').trim().toLowerCase()
    .replace(/^[/,]+/, '').replace(/\s+/g, ' ');
  if (!cleaned || cleaned === 'help') {
    return { kind: 'embed', page: mainHelpPage(caps, mode) };
  }
  const words = cleaned.split(' ');
  const categoryKey = CATEGORY_ALIASES[words[0]] ?? words[0];
  const category = HELP_CATEGORIES.find((entry) => entry.key === categoryKey);
  if (category && (words.length === 1 || (words.length === 2 && /^\d+$/.test(words[1])))) {
    return categoryResult(category, Number(words[1] ?? '1'), caps, mode);
  }
  // Direct command key ("fg create", "guard whitelist add", "config").
  const direct = ALL_ENTRIES.find((entry) => entry.key === cleaned);
  if (direct) return entryResult(direct, caps, mode);
  // Category + command ("admin config", "voice rep setup", "fg auth").
  if (category && words.length > 1) {
    const rest = words.slice(1).join(' ');
    const candidates = [
      rest,
      `${category.key} ${rest}`,
      category.key === 'voice' ? `rep ${rest}` : null,
      category.key === 'admin' ? `backup ${rest}` : null,
    ].filter(Boolean);
    for (const key of candidates) {
      const entry = ALL_ENTRIES.find((candidate) => candidate.key === key
        && category.entries.includes(candidate));
      if (entry) return entryResult(entry, caps, mode);
    }
    // Bare group inside a category ("fg auth", "fg vc", "guard whitelist")
    // points at the category page instead of a usage wall.
    if (category.entries.some((entry) => entry.key.startsWith(`${category.key} ${rest} `)
      || entry.key.startsWith(`${rest} `))) {
      return categoryResult(category, 1, caps, mode);
    }
    return errorResult();
  }
  const fgSingle = FG_SINGLE_WORDS[cleaned];
  if (fgSingle) {
    return entryResult(ALL_ENTRIES.find((entry) => entry.key === fgSingle), caps, mode);
  }
  return errorResult();
}

export function findHelpEntry(key) {
  return ALL_ENTRIES.find((entry) => entry.key === key) ?? null;
}
