import { getPersonalRole } from './database.js';
import { AuthorizationError, BotError, isSilentIgnore } from './errors.js';
import {
  addExistingFgRole, applyFgColor, authList, cleanupFgRoles, createFgRoleFor,
  dropFgRole, editPersonalRole, fgMembersList, fgRoleList, isFgAdmin,
  kickFromFgRole, parseOnOff, prepareShareOffer, removeAuthSharer,
  resetPersonalRole, setFgBaseRole, shareableOwnerFor,
} from './personalRoles.js';
import { bleedEmbed, bleedPayload, personLabel, resolveMember } from './bleed.js';
import { messageEmbed } from './ui.js';
import {
  creditOwnerFor, fgSettings, leaderboardEmbed, pageButtons, parsePageDays,
  refreshFgBoard, rotateFgVoiceChannels, setFgSettings, setupFgVoiceChannels,
} from './fgActivity.js';
import {
  authAddFlow, decisionButtons, fgViewOptions, iconPatch, mainFlow, meEmbed,
  shareOfferPayload,
} from './commands/fg.js';
import { computeCapabilities, canUseGate } from './capabilities.js';
import { restoreDeletedRole } from './deletedRoles.js';
import { deletedRolesEmbed } from './commands/roles.js';
import { resolveHelpTopic } from './helpData.js';
import { helpPayload as buildHelpPayload, sendPrefixHelp } from './commands/help.js';
import {
  addBlacklistEntry, removeBlacklistEntry, toggleProtectedRole,
} from './protectedRoles.js';
import { protectResultText } from './commands/protect.js';
import {
  attachBlacklistExpiry, blacklistListPayload,
} from './commands/blacklist.js';
import {
  handleJarvisAsk, jarvisEmbed, jarvisEnabled, jarvisWakeWordEnabled,
  parseWakeWord,
} from './jarvis.js';
import { JARVIS_DISABLED_TEXT } from './commands/jarvis.js';

export const PREFIX = ',';

// Prefix reply hygiene (guard repo): prefix replies are public, so
// error replies auto-delete after 10s and other public replies after
// 90s. Interactive messages (buttons) stay until their buttons expire.
// The invoking command message is deleted after handling; unknown
// ,commands are silent and their message is never touched (it may
// belong to another bot — e.g. Greed owns ,protect and ,setup).
export const PREFIX_ERROR_DELETE_MS = 10_000;
export const PREFIX_REPLY_DELETE_MS = 90_000;

export function schedulePrefixDelete(message, delayMs) {
  if (!message || typeof message.delete !== 'function') return null;
  const timer = setTimeout(() => {
    Promise.resolve(message.delete()).catch(() => {});
  }, delayMs);
  timer.unref?.();
  return timer;
}

// Pure parser: ",fg color #fff #000" -> { command:'fg', sub:'color', rest }
// ",main <name>" is the guard alias for ,fg main.
export function parsePrefixCommand(content) {
  if (typeof content !== 'string' || !content.startsWith(PREFIX)) return null;
  const body = content.slice(PREFIX.length).trim();
  if (!body) return null;
  const match = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(body);
  if (!match) return null;
  const command = match[1].toLowerCase();
  if (command === 'help') {
    // ,help [category] [command...] — topic is everything after ,help.
    const topic = [match[2], match[3]].filter(Boolean).join(' ').trim().toLowerCase() || null;
    const words = topic ? topic.split(/\s+/) : [];
    return {
      command: 'help', sub: words[0] ?? null, topic,
      rest: words.slice(1).join(' '), args: words,
    };
  }
  if (command === 'main') {
    const rest = [match[2], match[3]].filter(Boolean).join(' ').trim();
    return { command: 'fg', sub: 'main', rest, args: rest ? rest.split(/\s+/) : [] };
  }
  if (command === 'roles' || command === 'blacklist') {
    const sub = match[2] ? match[2].toLowerCase() : null;
    const rest = (match[3] ?? '').trim();
    return { command, sub, rest, args: rest ? rest.split(/\s+/) : [] };
  }
  if (command === 'jarvis') {
    // ,jarvis <ask in plain words> — the whole rest is the ask.
    const rest = [match[2], match[3]].filter(Boolean).join(' ').trim();
    return { command: 'jarvis', sub: null, rest, args: rest ? rest.split(/\s+/) : [] };
  }
  if (command === 'guard') {
    // ,guard @role toggles role protection. NOT ,protect: Greed owns
    // ,protect (and ,setup), so those names are never parsed here.
    const rest = [match[2], match[3]].filter(Boolean).join(' ').trim();
    return { command: 'guard', sub: null, rest, args: rest ? rest.split(/\s+/) : [] };
  }
  if (command !== 'fg') return null;
  // Bare ,fg has no subcommand: it points at help (guard-style), it is
  // not /fg view. ,fg view still views your role.
  const sub = match[2] ? match[2].toLowerCase() : null;
  const rest = (match[3] ?? '').trim();
  return { command: 'fg', sub, rest, args: rest ? rest.split(/\s+/) : [] };
}

// Prefix-form help payload for a topic, filtered to what this member
// can actually use (src/capabilities.js). Slash-only commands never
// appear here.
export async function helpPayload(client, guild, member, topic = null) {
  const caps = computeCapabilities(guild, member);
  const result = resolveHelpTopic(topic, caps, 'prefix');
  if (result.kind === 'error') {
    return { embeds: [messageEmbed(result.message)], allowedMentions: { parse: [] } };
  }
  return buildHelpPayload(result.page, guild.id, member.id, 'prefix');
}

function resolveRoleArg(guild, text) {
  const raw = String(text ?? '').trim();
  const mention = /^<@&(\d{17,20})>$/.exec(raw);
  const id = mention?.[1] ?? (/^\d{17,20}$/.test(raw) ? raw : null);
  if (id) return guild.roles.cache.get(id) ?? null;
  const needle = raw.toLowerCase();
  const matches = [...guild.roles.cache.values()]
    .filter((role) => role.name?.toLowerCase() === needle);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new BotError('AMBIGUOUS', `More than one role is named "${raw}". Use the @role mention or ID.`);
  }
  return null;
}

// Wake word (phase 13.1): "rnk weather in Visalia" / "jarvis joke"
// in a normal message — no prefix. Silent when the module or the
// wake word is off (never spam a disabled notice on a name-drop),
// bots/webhooks never trigger, the user's message is left alone,
// and the reply follows prefix auto-delete hygiene.
export async function handleWakeWordMessage(message, client) {
  if (!message.guild || message.author?.bot || message.webhookId) return false;
  const parsed = parseWakeWord(message.content);
  if (!parsed) return false;
  const guild = message.guild;
  const member = message.member;
  if (!member) return false;
  if (!jarvisEnabled(guild.id) || !jarvisWakeWordEnabled(guild.id)) return false;
  // Only where the bot can actually reply with an embed.
  const me = guild.members?.me ?? null;
  const perms = me && typeof message.channel?.permissionsFor === 'function'
    ? message.channel.permissionsFor(me) : null;
  if (perms && typeof perms.has === 'function'
    && !(perms.has('SendMessages') && perms.has('EmbedLinks'))) return false;
  const { spec } = await handleJarvisAsk(parsed.ask || 'help', {
    guildId: guild.id, userId: member.id, channelId: message.channelId,
    guild, client,
  });
  const sent = await message.channel.send({
    embeds: [jarvisEmbed(spec)], allowedMentions: { parse: [] },
  });
  schedulePrefixDelete(sent, PREFIX_REPLY_DELETE_MS);
  return true;
}

export async function handlePrefixMessage(message, client) {
  if (!message.guild || message.author?.bot) return false;
  const parsed = parsePrefixCommand(message.content);
  if (!parsed) return handleWakeWordMessage(message, client);
  const guild = message.guild;
  const member = message.member;
  if (!member) return false;
  const send = async (payload) => {
    const sent = await message.channel.send({
      allowedMentions: { parse: [] }, ...payload,
    });
    // Interactive replies stay until their buttons expire; plain
    // public replies auto-delete after 90s.
    if (!payload.components?.length) schedulePrefixDelete(sent, PREFIX_REPLY_DELETE_MS);
    return sent;
  };
  const sendText = (summary, title = null) => send({
    embeds: [title ? bleedEmbed(client, { title, summary }) : messageEmbed(summary)],
  });
  try {
    if (parsed.command === 'help') {
      await sendPrefixHelp(message, parsed.topic);
      return true;
    }
    const { sub, rest, args } = parsed;
    if (parsed.command === 'jarvis') {
      // Everyone may use Jarvis; only the /config module toggle gates
      // it. Public reply, auto-deleted by send() like other prefix
      // replies. Bare ,jarvis shows the capability list.
      if (!jarvisEnabled(guild.id)) {
        await send({ embeds: [messageEmbed(JARVIS_DISABLED_TEXT)] });
        return true;
      }
      const { spec } = await handleJarvisAsk(rest || 'help', {
        guildId: guild.id, userId: member.id, channelId: message.channelId,
        guild, client,
      });
      await send({ embeds: [jarvisEmbed(spec)] });
      return true;
    }
    if (parsed.command === 'guard' || parsed.command === 'blacklist') {
      // Admin commands: gate first, so unauthorized use is silently
      // ignored even with malformed arguments.
      if (!canUseGate('whitelisted', computeCapabilities(guild, member))) {
        throw new AuthorizationError(
          'Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can do that.');
      }
      if (parsed.command === 'guard') {
        const role = resolveRoleArg(guild, rest);
        if (!role) throw new BotError('BAD_INPUT', 'Usage: ,guard @role');
        const result = toggleProtectedRole(guild, role, member);
        await sendText(protectResultText(guild, result),
          result.protected ? 'Role protected' : 'Role unprotected');
        return true;
      }
      if (sub === 'list' || sub === null) {
        const page = Number.parseInt(rest, 10) || 1;
        const payload = blacklistListPayload(client, guild, member.id, page);
        const sent = await send({
          embeds: payload.embeds, components: payload.components,
        });
        attachBlacklistExpiry(sent, guild, member.id, payload.page);
        return true;
      }
      if (sub === 'add' || sub === 'remove') {
        if (args.length < 2) {
          throw new BotError('BAD_INPUT', `Usage: ,blacklist ${sub} @user @role`);
        }
        const role = resolveRoleArg(guild, args[args.length - 1]);
        if (!role) {
          throw new BotError('NOT_FOUND', 'No role matches that. Use the @role mention or ID.');
        }
        const target = await resolveMember(guild, args.slice(0, -1).join(' '),
          { allowBots: false });
        if (sub === 'add') {
          const { added } = addBlacklistEntry(guild, target, role, member);
          await sendText(added
            ? `${personLabel(target)} is now blacklisted from <@&${role.id}>. If they are given it, it will be removed instantly whoever gave it (except the server owner and staff admins).`
            : `${personLabel(target)} is already blacklisted from <@&${role.id}>.`,
          added ? 'Blacklisted' : 'Already blacklisted');
        } else {
          const { removed } = removeBlacklistEntry(guild, target, role, member);
          await sendText(removed
            ? `${personLabel(target)} is no longer blacklisted from <@&${role.id}>.`
            : `${personLabel(target)} isn't blacklisted from <@&${role.id}>.`,
          removed ? 'Blacklist entry removed' : 'Not blacklisted');
        }
        return true;
      }
      throw new BotError('BAD_INPUT', 'Usage: ,blacklist add|remove @user @role, or ,blacklist list');
    }
    if (parsed.command === 'roles') {
      if (!canUseGate('whitelisted', computeCapabilities(guild, member))) {
        throw new AuthorizationError(
          'Only the server owner, the configured bot owner, or a whitelisted member can use ,roles.');
      }
      if (sub === 'deleted' || sub === null) {
        const page = Number.parseInt(rest, 10) || 1;
        await send({ embeds: [deletedRolesEmbed(client, guild, page)] });
        return true;
      }
      if (sub === 'restore') {
        if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,roles restore <cache id or exact role name>');
        const result = await restoreDeletedRole(guild, rest, { actor: member });
        await sendText(`Brought back **${result.entry.name}** as <@&${result.role.id}>. `
          + `${result.reassigned} member(s) reassigned`
          + `${result.relinked.length ? `; re-linked: ${result.relinked.join(', ')}` : ''}`
          + `${result.fgRelinked ? '; FG ownership/shares/auth re-linked' : ''}.`
          + (result.notes.length ? ` Notes: ${result.notes.join('; ')}.` : ''));
        return true;
      }
      await sendPrefixHelp(message, 'roles');
      return true;
    }
    if (sub === null) {
      // Bare ,fg points at FG help, no usage wall.
      await sendPrefixHelp(message, 'fg');
      return true;
    }
    // FG admin subcommands: gate before argument parsing so
    // unauthorized use is silently ignored, not answered with a
    // usage error. Bare ,fg vc / ,fg board still open help (help
    // only shows what the member can use). Member commands they
    // qualify for (share/color/auth/...) are unaffected.
    const FG_ADMIN_SUBS = ['base', 'add', 'list', 'cleanup'];
    const fgAdminAction = FG_ADMIN_SUBS.includes(sub)
      || ((sub === 'vc' || sub === 'board') && Boolean(args[0]));
    if (fgAdminAction && !isFgAdmin(guild, member)) {
      throw new AuthorizationError(
        'Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can do that.');
    }
    switch (sub) {
      case 'view':
      case 'info': {
        const settings = getPersonalRole(guild.id, member.id);
        const role = settings?.role_id ? guild.roles.cache.get(settings.role_id) : null;
        await send(bleedPayload(client, fgViewOptions(guild, member, settings, role)));
        return true;
      }
      case 'create': {
        let target = member;
        let name = rest;
        const first = args[0] ?? '';
        if (/^<@!?\d+>$/.test(first) || /^\d{17,20}$/.test(first)) {
          const targetId = first.replace(/[<@!>]/g, '');
          if (targetId !== member.id && !isFgAdmin(guild, member)) {
            throw new AuthorizationError(
              'Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can create an FG role for someone else.');
          }
          target = await resolveMember(guild, first, { allowBots: false });
          name = args.slice(1).join(' ');
        }
        const { role, forSelf } = await createFgRoleFor(guild, member, target, name || null);
        await sendText(forSelf
          ? `<@&${role.id}> is your FG role now.`
          : `Created FG role <@&${role.id}> for ${personLabel(target)}.`);
        return true;
      }
      case 'add': {
        if (args.length < 2) throw new BotError('BAD_INPUT', 'Usage: ,fg add @role @member');
        const role = resolveRoleArg(guild, args[0]);
        if (!role) throw new BotError('NOT_FOUND', 'No role matches that. Use the @role mention or ID.');
        const target = await resolveMember(guild, args.slice(1).join(' '), { allowBots: false });
        const result = await addExistingFgRole(guild, member, role, target);
        await sendText(`<@&${result.role.id}> is now ${personLabel(target)}'s FG role.`);
        return true;
      }
      case 'base': {
        const role = resolveRoleArg(guild, rest);
        if (!role) throw new BotError('NOT_FOUND', 'Usage: ,fg base @role');
        const { warning } = await setFgBaseRole(guild, member, role);
        await sendText(`<@&${role.id}> is now the FG base role. FG roles sit just under it.${warning}`);
        return true;
      }
      case 'color':
      case 'colour': {
        if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,fg color <hex> [second hex] | random | holographic | dominant');
        const { choice, note, styleNote } = await applyFgColor(guild, member, rest);
        const described = choice.kind === 'gradient'
          ? `a gradient from ${choice.primary} to ${choice.secondary}`
          : choice.kind === 'holographic' ? 'holographic' : choice.primary;
        await sendText(`Your FG role is ${described}.${note ? ` ${note}` : ''}${styleNote ? ` ${styleNote}` : ''}`);
        return true;
      }
      case 'rename':
      case 'name': {
        if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,fg rename <name>');
        const { role } = await editPersonalRole(guild, member, { name: rest });
        await sendText(`Your FG role is now called <@&${role.id}>.`);
        return true;
      }
      case 'hoist':
      case 'mentionable': {
        const value = parseOnOff(rest);
        if (value === null) throw new BotError('BAD_INPUT', `Usage: ,fg ${sub} on|off`);
        await editPersonalRole(guild, member, { [sub]: value ? 1 : 0 });
        await sendText(`Your FG role is ${value ? 'now' : 'no longer'} ${sub === 'hoist' ? 'shown separately' : 'mentionable'}.`);
        return true;
      }
      case 'icon': {
        const attachment = message.attachments?.first?.();
        const input = attachment?.url ?? rest;
        if (!input) throw new BotError('BAD_INPUT', 'Usage: ,fg icon <emoji|image url|clear> (or attach an image)');
        const { role } = await editPersonalRole(guild, member, iconPatch(input));
        const tierNote = (guild.premiumTier ?? 0) < 2
          ? ' Note: role icons only show on Boost Level 2+ servers.' : '';
        await sendText(`Your FG role <@&${role.id}> icon is set.${tierNote}`);
        return true;
      }
      case 'remove':
      case 'delete': {
        const settings = getPersonalRole(guild.id, member.id);
        if (!settings?.role_id) throw new BotError('NOT_FOUND', "You don't have an FG role to remove.");
        await send({
          embeds: [bleedEmbed(client, {
            title: 'Remove FG role',
            summary: `Delete <@&${settings.role_id}> for good? Tap Yes to delete it.`,
          })],
          components: [decisionButtons(`fg:remove:${member.id}:${Date.now()}`)],
        });
        return true;
      }
      case 'drop': {
        const { role } = await dropFgRole(guild, member);
        await sendText(`Dropped ${role ? `<@&${role.id}>` : 'your shared FG role'}.`);
        return true;
      }
      case 'members':
      case 'shares': {
        const ownerId = shareableOwnerFor(guild, member);
        const { role, lines, total } = fgMembersList(guild, ownerId);
        const shown = lines.slice(0, 25);
        await sendText(
          shown.join('\n') + (total > shown.length ? `\n+${total - shown.length} more` : ''),
          `Members of ${role?.name ?? 'FG role'}`);
        return true;
      }
      case 'list': {
        if (!isFgAdmin(guild, member)) {
          throw new AuthorizationError( 'Only the server owner, the configured bot owner, or a whitelisted member can list FG roles.');
        }
        const entries = fgRoleList(guild);
        const lines = entries.slice(0, 25).map((e) => `${e.roleText} — Owner: ${e.ownerLabel}`);
        await sendText(lines.length ? lines.join('\n') : 'No FG roles yet.', 'FG roles');
        return true;
      }
      case 'cleanup': {
        const result = await cleanupFgRoles(guild, member);
        await sendText(`Cleaned up ${result.removed} owner-left FG roles, ${result.stale} stale entries, ${result.prunedAuth} stale authorisations.`);
        return true;
      }
      case 'share': {
        if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,fg share <@member|username>');
        const target = await resolveMember(guild, rest, { allowBots: false });
        const offer = prepareShareOffer(guild, member, target);
        await message.channel.send(shareOfferPayload(client, guild, {
          ...offer, recipient: target, sharer: member,
        }));
        return true;
      }
      case 'kick':
      case 'unshare': {
        if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,fg kick <@member|username>');
        const target = await resolveMember(guild, rest, { allowBots: false });
        const { role } = await kickFromFgRole(guild, member, target);
        await target.send({
          ...bleedPayload(client, {
            summary: `${member.displayName} removed you from the FG role ${role.name}.`,
          }),
          allowedMentions: { parse: [] },
        }).catch(() => {});
        await sendText(`${personLabel(target)} no longer has <@&${role.id}>.`);
        return true;
      }
      case 'auth': {
        if (!args[0]) {
          await sendPrefixHelp(message, 'fg auth');
          return true;
        }
        const action = args[0].toLowerCase();
        const argText = args.slice(1).join(' ');
        if (action === 'list') {
          const role = argText ? resolveRoleArg(guild, argText) : null;
          const { role: fgRole, lines } = authList(guild, member, role?.id ?? null);
          await send({
            embeds: [bleedEmbed(client, {
              title: `Who can share ${fgRole?.name ?? 'FG role'}`,
              fields: [{ name: 'Authorised sharers', value: lines.join('\n') }],
            })],
          });
          return true;
        }
        if (!argText) throw new BotError('BAD_INPUT', `Usage: ,fg auth ${action} <@member|username>`);
        const target = await resolveMember(guild, argText, { allowBots: false });
        if (action === 'add') {
          await authAddFlow({ guild }, client, member, target, async (summary, extra = {}) => {
            if (extra.payload) return send(extra.payload);
            return sendText(summary);
          });
          return true;
        }
        if (action === 'remove') {
          removeAuthSharer(guild, member, target);
          await sendText(`${personLabel(target)} can no longer share that FG role.`);
          return true;
        }
        throw new BotError('BAD_INPUT', 'Usage: ,fg auth add|remove|list');
      }
      case 'top': {
        const days = parsePageDays(rest || null, 7);
        if (days === null) throw new BotError('BAD_INPUT', 'Usage: ,fg top [1d|7d|14d|30d]');
        await send({
          embeds: [leaderboardEmbed(client, guild, days)],
          components: [pageButtons('fg:top', member.id, days)],
        });
        return true;
      }
      case 'me': {
        const target = rest
          ? await resolveMember(guild, rest, { allowBots: false }) : member;
        if (!creditOwnerFor(guild, target)) {
          throw new BotError('NOT_FOUND', `${personLabel(target)} doesn't hold an FG role.`);
        }
        await send({
          embeds: [meEmbed(client, guild, target, 1)],
          components: [pageButtons(`fg:me:${target.id}`, member.id, 1)],
        });
        return true;
      }
      case 'main': {
        if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,fg main <exact FG role name>');
        await mainFlow({ guild }, client, member, rest, async (summary, extra = {}) => {
          if (extra.payload) return send(extra.payload);
          return sendText(summary);
        });
        return true;
      }
      case 'vc': {
        if (!args[0]) {
          await sendPrefixHelp(message, 'fg vc');
          return true;
        }
        if (!isFgAdmin(guild, member)) {
          throw new AuthorizationError( 'Only the server owner, the configured bot owner, or a whitelisted member can manage FG voice channels.');
        }
        const action = args[0].toLowerCase();
        if (action === 'setup') {
          const category = args[1]
            ? guild.channels.cache.get(args[1].replace(/[<#>]/g, '')) : null;
          const result = await setupFgVoiceChannels(client, guild, category, member);
          await sendText(`Weekly FG voice channels are on. Top ${result.winners.length} crews have channels.`
            + (result.deleted.length ? ` Deleted unmanaged channels: ${result.deleted.join(', ')}.` : ''));
          return true;
        }
        if (action === 'rotate') {
          const result = await rotateFgVoiceChannels(client, guild);
          await sendText(`Rotated FG voice channels${result.changes.length ? `: ${result.changes.join(', ')}` : ' (no changes)'}.`);
          return true;
        }
        if (action === 'off') {
          setFgSettings(guild.id, { vc: { enabled: false } });
          await sendText('FG voice channel rotation is off. Existing channels were left in place.');
          return true;
        }
        throw new BotError('BAD_INPUT', 'Usage: ,fg vc setup [#category] | rotate | off');
      }
      case 'board': {
        if (!args[0]) {
          await sendPrefixHelp(message, 'fg board');
          return true;
        }
        if (!isFgAdmin(guild, member)) {
          throw new AuthorizationError( 'Only the server owner, the configured bot owner, or a whitelisted member can manage the FG board.');
        }
        const action = args[0].toLowerCase();
        if (action === 'emotes') {
          await sendText('Use /fg board emotes — a prefix message cannot open the pop-up form.');
          return true;
        }
        if (action === 'off') {
          setFgSettings(guild.id, { board: { enabled: false } });
          await sendText('Board auto-refresh is off. The posted message was left in place.');
          return true;
        }
        if (action === 'setup') {
          let channel = message.channel;
          let days = fgSettings(guild.id).board.timeframe;
          for (const arg of args.slice(1)) {
            const channelMatch = /^<#(\d+)>$/.exec(arg);
            if (channelMatch) channel = guild.channels.cache.get(channelMatch[1]) ?? channel;
            else {
              const parsedDays = parsePageDays(arg, null);
              if (parsedDays) days = parsedDays;
            }
          }
          setFgSettings(guild.id, {
            board: {
              enabled: true, channelId: channel.id, messageId: null,
              timeframe: days, lastHash: null, failures: 0, backoffUntil: null,
            },
          });
          await refreshFgBoard(client, guild, { force: true });
          await sendText(`FG leaderboard board (${days}d) is live in <#${channel.id}>.`);
          return true;
        }
        throw new BotError('BAD_INPUT', 'Usage: ,fg board setup [#channel] [1d|7d|14d|30d] | off | emotes');
      }
      case 'reset': {
        const { role } = await resetPersonalRole(guild, member);
        await sendText(`Your FG role <@&${role.id}> was reset to defaults.`);
        return true;
      }
      default:
        await sendPrefixHelp(message, 'fg');
        return true;
    }
  } catch (error) {
    // Silent ignore: unauthorized admin use gets no reply at all.
    // The command message is still deleted (finally below).
    if (isSilentIgnore(error)) return true;
    if (error instanceof BotError) {
      const sent = await message.channel.send({
        embeds: [messageEmbed(error.message)], allowedMentions: { parse: [] },
      }).catch(() => null);
      schedulePrefixDelete(sent, PREFIX_ERROR_DELETE_MS);
      return true;
    }
    throw error;
  } finally {
    // Known ,command: delete the invoking message (best-effort).
    // Unknown ,commands returned earlier and are never deleted.
    await Promise.resolve(message.delete?.()).catch(() => {});
  }
}
