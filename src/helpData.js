// Help catalogue for /help. Pure data (no Discord imports) so it can be
// unit-tested and reused. `adminOnly` categories are hidden from members
// without Manage Server. Keep usages in step with src/commands/*.js and
// the ,fg prefix commands in src/prefixCommands.js.
export const HELP_CATEGORIES = Object.freeze([
  {
    value: 'tag',
    label: 'Server Tag',
    adminOnly: false,
    description: 'Wear this server\'s tag to unlock FG roles.',
    commands: [
      { usage: '/tag status [member]', description: 'Check whether you (or a member) are wearing the server tag.' },
      { usage: '/tag leaderboard', description: 'Rep leaderboard with 1d/7d/14d/30d pages.' },
      { usage: '/tag config', description: 'Admin: tag system, reward role, log channel, adoption message.' },
      { usage: '/tag sync', description: 'Admin: re-check every member\'s tag state now.' },
    ],
  },
  {
    value: 'fg',
    label: 'FG Roles',
    adminOnly: false,
    description: 'Wear the server tag, make your own FG role. Prefix (,) and slash (/) versions both work.',
    commands: [
      { usage: ',fg  ·  /fg view', description: 'View your FG role.' },
      { usage: ',fg create [name]  ·  /fg create', description: 'Create your FG role (tag wearers only).' },
      { usage: ',fg color <hex> [hex]  ·  /fg color', description: 'Recolor: one hex solid, two gradient, or random/holographic/dominant.' },
      { usage: ',fg rename <name>  ·  /fg rename', description: 'Rename your FG role.' },
      { usage: ',fg icon <emoji|image url|clear>  ·  /fg icon', description: 'Set a role icon (or attach an image to ,fg icon).' },
      { usage: ',fg hoist on|off  ·  ,fg mentionable on|off', description: 'Member-list display and mention settings.' },
      { usage: ',fg share <name>  ·  /fg share', description: 'Offer your FG role; they tap Approve or Decline.' },
      { usage: ',fg kick <name>  ·  ,fg drop  ·  ,fg members', description: 'Remove a holder, give back a shared role, list holders.' },
      { usage: ',fg auth add|remove|list <name>', description: 'Authorised sharers (max 5).' },
      { usage: ',fg remove  ·  ,fg reset', description: 'Delete your FG role (asks first) or reset it.' },
      { usage: ',fg top [1d|7d|14d|30d]  ·  /fg top', description: 'FG leaderboard by crew (messages + voice).' },
      { usage: ',fg me [@user]  ·  ,fg main <name>', description: 'Activity card; switch the crew your stats count toward.' },
      { usage: '/fg base @role  ·  /fg add @role @member', description: 'Admin: base role FG roles sit under; adopt an existing role.' },
      { usage: '/fg list  ·  /fg cleanup', description: 'Admin: all FG roles + owners; remove owner-left roles.' },
      { usage: '/fg vc setup|rotate|off  ·  /fg board setup|off|emotes', description: 'Admin: weekly FG voice channels; auto-refreshing leaderboard board.' },
    ],
  },
  {
    value: 'voice',
    label: 'Voice Rewards',
    adminOnly: true,
    description: 'Top 10 VC and Vanity VC are separate roles with separate permissions.',
    commands: [
      { usage: '/rep setup', description: 'Create/repair the Rep, Vanity VC, and Top 10 VC roles.' },
      { usage: '/rep config', description: 'Toggles: Rep role, Vanity VC + code/message, daily/weekly Top 10, abuse guard.' },
      { usage: '/rep role rep|vanity-vc|top10', description: 'Customize a reward role\'s name, color, hoist, mentionable.' },
      { usage: '/rep status', description: 'Show Rep and voice reward settings.' },
      { usage: '/rep refresh', description: 'Refresh the latest completed Top 10 periods.' },
    ],
  },
  {
    value: 'guard',
    label: 'Guard',
    adminOnly: true,
    description: 'Baseline protection: unauthorized changes to guarded settings are reverted. Owner-only changes.',
    commands: [
      { usage: '/guard setup', description: 'Owner: save the current server as the guard baseline and enable protection.' },
      { usage: '/guard disable', description: 'Owner: turn automatic restoration off (baseline is kept).' },
      { usage: '/guard status', description: 'Protection status, preset, sub-toggles, exemptions, allowlist.' },
      { usage: '/guard whitelist add|remove|list', description: 'Owner: manage users allowed to edit guarded settings.' },
      { usage: '/guard trusted', description: 'Manage trusted users/bots for guard checks.' },
      { usage: '/guard dry-run', description: 'Preview what the guard would revert, without changing anything.' },
      { usage: '/guard panic', description: 'Owner: emergency lockdown from the guard baseline.' },
    ],
  },
  {
    value: 'icon',
    label: 'Icon Cycler',
    adminOnly: true,
    description: 'Cycle the server icon through saved images/GIFs, stored as-is (animation kept).',
    commands: [
      { usage: '/icon add', description: 'Add an image/GIF by attachment or https URL.' },
      { usage: '/icon list', description: 'List saved icons.' },
      { usage: '/icon remove <id>', description: 'Remove one saved icon.' },
      { usage: '/icon clear', description: 'Remove all saved icons.' },
      { usage: '/icon interval <minutes>', description: 'Minutes between icon changes (minimum 5).' },
      { usage: '/icon start  ·  /icon stop', description: 'Start or pause cycling.' },
      { usage: '/icon next', description: 'Apply the next icon now.' },
      { usage: '/icon status', description: 'Show icon cycler status.' },
    ],
  },
  {
    value: 'admin',
    label: 'Config / Admin',
    adminOnly: true,
    description: 'Setup, panels, health checks, and backups.',
    commands: [
      { usage: '/setup', description: 'Guided setup wizard: log channel plus Tag, Rep, Voice, Guard, Icon toggles.' },
      { usage: '/config', description: 'Config panels for Tag, FG Roles, Voice, Guard, and Icon.' },
      { usage: '/doctor', description: 'Health check: permissions, role hierarchy, audit log, storage, config.' },
      { usage: '/backup create|list|restore|export|import', description: 'Owner: database backups and config export/import.' },
      { usage: '/logs view [category] [page]', description: 'Admin: audit log of everything the bot did/detected.' },
      { usage: '/help', description: 'This help menu.' },
    ],
  },
]);

export function visibleHelpCategories(isAdmin) {
  return HELP_CATEGORIES.filter((category) => isAdmin || !category.adminOnly);
}

export function findHelpCategory(value, isAdmin) {
  return visibleHelpCategories(isAdmin).find((category) => category.value === value) ?? null;
}
