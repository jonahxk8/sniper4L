// Help catalogue for /help. Pure data (no Discord imports) so it can be
// unit-tested and reused. `adminOnly` categories are hidden from members
// without Manage Server. Keep usages in step with src/commands/*.js and
// the ,rr prefix commands in src/prefixCommands.js.
export const HELP_CATEGORIES = Object.freeze([
  {
    value: 'tag',
    label: 'Server Tag',
    adminOnly: false,
    description: 'Wear this server\'s tag to unlock rep roles.',
    commands: [
      { usage: '/tag status [member]', description: 'Check whether you (or a member) are wearing the server tag.' },
      { usage: '/tag leaderboard', description: 'See who has worn the server tag the longest.' },
      { usage: '/tag config', description: 'Admin: tag system, reward role, log channel, adoption message.' },
      { usage: '/tag sync', description: 'Admin: re-check every member\'s tag state now.' },
    ],
  },
  {
    value: 'rep',
    label: 'Rep Roles',
    adminOnly: false,
    description: 'Your own personal role for repping the server tag. Prefix (,) and slash (/) versions both work.',
    commands: [
      { usage: ',rr  ·  /rr view', description: 'View your personal rep role.' },
      { usage: ',rr create [name]  ·  /rr create', description: 'Create your personal rep role (tag wearers only).' },
      { usage: ',rr name <name>  ·  /rr name', description: 'Rename your role.' },
      { usage: ',rr color #RRGGBB  ·  /rr color', description: 'Set your role color, or clear it.' },
      { usage: ',rr hoist on|off  ·  /rr hoist', description: 'Show your role separately in the member list.' },
      { usage: ',rr mentionable on|off  ·  /rr mentionable', description: 'Allow other members to mention your role.' },
      { usage: ',rr icon <emoji|image url|clear>  ·  /rr icon', description: 'Set a role icon (or attach an image to ,rr icon).' },
      { usage: ',rr share  ·  /rr share', description: 'Post claim buttons so others can claim your role.' },
      { usage: ',rr unshare [@user]  ·  /rr unshare', description: 'Stop sharing, or remove one holder.' },
      { usage: ',rr shares  ·  /rr shares', description: 'List who holds your shared role.' },
      { usage: ',rr reset  ·  /rr reset', description: 'Reset your role to defaults.' },
      { usage: ',rr delete  ·  /rr delete', description: 'Delete your personal role.' },
      { usage: '/rr config', description: 'Admin: enable/disable personal roles, anchor role, sharing limits.' },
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
      { usage: '/guard status', description: 'Show protection status and allowlisted users.' },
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
      { usage: '/config', description: 'Config panels for Tag, Rep/Personal, Voice, Guard, and Icon.' },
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
