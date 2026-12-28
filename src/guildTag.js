import { normalizeHex } from './ui.js';

export const BADGE_PACKS = Object.freeze({
  0: 'Standard', 1: 'Standard', 2: 'Standard', 3: 'Standard', 4: 'Standard',
  5: 'Standard', 6: 'Standard', 7: 'Standard', 8: 'Standard', 9: 'Standard',
  10: 'Legacy', 11: 'Legacy', 12: 'Legacy', 13: 'Legacy', 14: 'Legacy',
  15: 'Legacy', 16: 'Legacy', 17: 'Legacy', 18: 'Legacy', 19: 'Legacy', 20: 'Legacy',
  21: 'Pet', 22: 'Pet', 23: 'Pet', 24: 'Pet', 25: 'Pet',
  26: 'Flex', 27: 'Flex', 28: 'Flex', 29: 'Flex', 30: 'Flex',
  31: 'Plant', 32: 'Plant', 33: 'Plant', 34: 'Plant', 35: 'Plant',
  36: 'Creepy Crawlies', 37: 'Creepy Crawlies', 38: 'Creepy Crawlies',
  39: 'Creepy Crawlies', 40: 'Creepy Crawlies',
});

export const BADGE_NAMES = Object.freeze({
  0: 'Sword', 1: 'Water Drop', 2: 'Skull', 3: 'Toadstool', 4: 'Moon',
  5: 'Lightning', 6: 'Leaf', 7: 'Heart', 8: 'Fire', 9: 'Compass',
  10: 'Crosshairs', 11: 'Flower', 12: 'Force', 13: 'Gem', 14: 'Lava',
  15: 'Psychic', 16: 'Smoke', 17: 'Snow', 18: 'Sound', 19: 'Sun', 20: 'Wind',
  21: 'Bunny', 22: 'Dog', 23: 'Frog', 24: 'Goat', 25: 'Cat',
  26: 'Diamond', 27: 'Crown', 28: 'Trophy', 29: 'Money Bag', 30: 'Dollar Sign',
  31: 'Clover', 32: 'Blossom', 33: 'Potted Plant', 34: 'Maple', 35: 'Wilted Flower',
  36: 'Butterfly', 37: 'Snail', 38: 'Caterpillar', 39: 'Spider', 40: 'Bee',
});

export function badgeName(type) {
  if (type === null || type === undefined) return 'Unknown';
  const number = Number(type);
  if (!Number.isInteger(number) || number < 0) return 'Unknown';
  return BADGE_NAMES[number] ?? `Unknown badge (type ${number})`;
}

export function parseBadgeHash(hash) {
  if (typeof hash !== 'string') return { badgeType: null, primary: null, secondary: null, opaque: null };
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(hash)) return { badgeType: null, primary: null, secondary: null, opaque: null };
  const match = /^([0-9]{1,2})[_-]([0-9a-f]{6})[_-]([0-9a-f]{6})$/i.exec(hash);
  if (!match) return { badgeType: null, primary: null, secondary: null, opaque: hash };
  const badgeType = Number(match[1]);
  if (!Number.isInteger(badgeType) || badgeType < 0 || badgeType > 40) {
    return { badgeType: null, primary: null, secondary: null, opaque: hash };
  }
  return {
    badgeType,
    primary: normalizeHex(`#${match[2]}`),
    secondary: normalizeHex(`#${match[3]}`),
    opaque: hash,
  };
}

export function readPrimaryGuild(memberOrUser) {
  const user = memberOrUser?.user ?? memberOrUser;
  const primary = user?.primaryGuild ?? null;
  if (!primary) return { state: 'missing', identityGuildId: null, identityEnabled: null, tag: null, badge: null };
  return {
    state: 'present',
    identityGuildId: primary.identityGuildId ?? null,
    identityEnabled: typeof primary.identityEnabled === 'boolean' ? primary.identityEnabled : null,
    tag: typeof primary.tag === 'string' ? primary.tag : null,
    badge: typeof primary.badge === 'string' ? primary.badge : null,
  };
}

export function primaryGuildState(primary, guildId) {
  if (!primary || primary.state === 'missing') return 'unknown';
  if (primary.identityEnabled === null) return 'unknown';
  if (primary.identityEnabled === false) return 'removed';
  if (primary.identityEnabled === true && primary.identityGuildId === guildId) return 'wearing';
  if (primary.identityEnabled === true) return 'other-guild';
  return 'unknown';
}

export function renderTemplate(template, context) {
  if (typeof template !== 'string') return '';
  const values = {
    '{user}': context.userMention ?? context.user?.toString?.() ?? context.userName ?? '',
    '{user.mention}': context.userMention ?? '',
    '{user.name}': context.userName ?? '',
    '{tag}': context.tag ?? '',
    '{badge}': context.badge ?? '',
    '{server}': context.server ?? '',
  };
  const placeholders = /\{user\.mention\}|\{user\.name\}|\{user\}|\{tag\}|\{badge\}|\{server\}/g;
  return template.slice(0, 2000)
    .replace(placeholders, (placeholder) => {
      const value = String(values[placeholder]);
      if (placeholder === '{user}' || placeholder === '{user.mention}') {
        const mention = /^<@!?(\d{1,20})>$/.exec(value);
        return mention ? `<@${mention[1]}>` : value.replace(/[<>]/g, '');
      }
      return value;
    })
    .replace(/[\r\n]/g, ' ')
    .slice(0, 2000);
}

export function buildAdoptionMessage(template, context) {
  const message = renderTemplate(template, context);
  if (!message) return '';
  if (/thanks? for repping/i.test(message)) return message;
  const thanks = renderTemplate('Thanks for repping {server}!', context);
  return `${thanks} ${message}`.slice(0, 2000);
}

export function statusHasVanityCode(activities, vanityCode) {
  const code = String(vanityCode ?? '').trim().replace(/^\/+/, '');
  if (!code || !Array.isArray(activities)) return false;
  const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffix = new RegExp(`/${escaped}(?![a-z0-9_-])`, 'i');
  return activities.some((activity) =>
    activity.type === 4 && typeof activity.state === 'string' && suffix.test(activity.state));
}

export function tagTransition(previousState, nextState) {
  if (previousState === 'unknown' || nextState === 'unknown') return 'unchanged';
  if (nextState === 'wearing' && previousState !== 'wearing') return 'adopted';
  if (previousState === 'wearing' && (nextState === 'removed' || nextState === 'other-guild')) return 'dropped';
  return 'unchanged';
}
