import { AuditLogEvent } from 'discord.js';
import { getRepConfig, suspendRepRole } from './database.js';
import { removeRoleForAbuse } from './repRewards.js';
import { labelForId, personLabel } from './bleed.js';
import { logEvent, queueBleedDm } from './logs.js';

const OWNER_ID = process.env.OWNER_ID;
const actionsByActor = new Map();
const handledEntries = new Set();
const AUDITED_ACTIONS = new Set([AuditLogEvent.MemberUpdate, AuditLogEvent.MemberDisconnect]);

function log(guildId, userId, outcome, details = {}) {
  console[outcome === 'failed' ? 'error' : 'warn']('[voice-abuse]', {
    guildId,
    userId,
    action: 'audit-reconcile',
    outcome,
    ...details,
  });
}

function changesToRestore(entry) {
  return (entry.changes ?? [])
    .filter((change) => ['mute', 'deaf'].includes(change.key) && typeof change.old === 'boolean' && typeof change.new === 'boolean')
    .map((change) => ({ key: change.key, before: change.old, after: change.new }));
}

async function restoreAction(guild, action) {
  const member = await guild.members.fetch(action.targetId).catch(() => null);
  if (!member) return;
  for (const change of changesToRestore(action)) {
    const current = change.key === 'mute' ? member.voice.serverMute : member.voice.serverDeaf;
    if (current !== change.after) continue;
    if (change.key === 'mute') await member.voice.setMute(change.before, 'Reverting a voice moderation action after abuse threshold');
    else await member.voice.setDeaf(change.before, 'Reverting a voice moderation action after abuse threshold');
  }
}

async function notifyOwner(client, guild, actorId, count, threshold, removedKinds, preservedKinds) {
  if (!OWNER_ID) return;
  const owner = await client.users.fetch(OWNER_ID).catch(() => null);
  const actor = await labelForId(client, guild, actorId);
  const summary = `The voice abuse guard hit its threshold in **${guild.name}**. ${actor} took ${count} moderation actions. Removed bot-granted role(s): ${removedKinds.join(', ') || 'none'}. Reverted matching mute/deafen changes where possible.`;
  const fields = [
    { name: 'Actor', value: actor, inline: true },
    { name: 'Action taken', value: `Removed: ${removedKinds.join(', ') || 'none'}; preserved (not bot-granted): ${preservedKinds.join(', ') || 'none'}`, inline: false },
    { name: 'Note', value: 'Discord does not let bots undo a disconnect.', inline: false },
  ];
  if (owner) queueBleedDm(client, owner, guild, { title: 'Voice Abuse Antinuke', summary, fields, alert: true });
  logEvent(client, guild, 'guard', { title: 'Voice Abuse Antinuke', summary, fields, alert: true });
  logEvent(client, guild, 'voice', {
    title: 'Voice abuse suspension', summary, fields, alert: true,
    action: 'voice-abuse-suspend', actorId,
  });
}

export async function handleVoiceAuditEntry(client, entry) {
  if (!AUDITED_ACTIONS.has(entry.action) || !entry.guild || !entry.executorId || !entry.targetId) return;
  if (handledEntries.has(entry.id)) return;
  handledEntries.add(entry.id);
  if (handledEntries.size > 2000) handledEntries.clear();

  const guild = entry.guild;
  const actorId = entry.executorId;
  const config = getRepConfig(guild.id);
  if (!config?.abuse_guard_enabled) return;
  const actor = await guild.members.fetch(actorId).catch(() => null);
  if (!actor) return;
  const roleKinds = [];
  if (config.top10_role_id && actor.roles.cache.has(config.top10_role_id)) roleKinds.push('top10');
  if (config.vanity_vc_role_id && actor.roles.cache.has(config.vanity_vc_role_id)) roleKinds.push('vanity_vc');
  if (!roleKinds.length) return;

  const now = Date.now();
  const key = `${guild.id}:${actorId}`;
  const windowMs = Math.max(1, Number(config.abuse_window_minutes) || 10) * 60_000;
  const history = (actionsByActor.get(key) ?? []).filter((item) => now - item.at <= windowMs);
  history.push({
    at: now,
    entryId: entry.id,
    targetId: entry.targetId,
    action: entry.action,
    changes: changesToRestore(entry),
    roleKinds,
  });
  actionsByActor.set(key, history);
  const threshold = Math.max(1, Number(config.abuse_threshold) || 5);
  if (history.length < threshold) return;

  for (const action of [...history].reverse()) {
    try {
      await restoreAction(guild, action);
    } catch (error) {
      log(guild.id, actorId, 'failed', { targetId: action.targetId, error: error.message });
    }
  }
  const implicatedRoleKinds = new Set(history.flatMap((action) => action.roleKinds));
  const removedKinds = [];
  const preservedKinds = [];
  for (const roleKind of implicatedRoleKinds) {
    try {
      const removed = await removeRoleForAbuse(guild, actor, roleKind);
      if (removed) {
        suspendRepRole(guild.id, actorId, roleKind);
        removedKinds.push(roleKind);
      } else {
        preservedKinds.push(roleKind);
      }
    } catch (error) {
      log(guild.id, actorId, 'failed', { action: `remove-${roleKind}-role`, error: error.message });
    }
  }
  actionsByActor.set(key, []);
  await notifyOwner(client, guild, actorId, history.length, threshold, removedKinds, preservedKinds);
}
