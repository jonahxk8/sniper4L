import { Routes } from 'discord.js';
import { makeEmbed, colors } from './ui.js';

const running = new Map();

export function isSniperRunning(guildId) { return running.has(guildId); }
export function sniperInfo(guildId) { return running.get(guildId) ?? null; }
export function runningGuildIds() { return [...running.keys()]; }

export function updateVanityOnce(client, guildId, code) {
  return client.rest.patch(Routes.guildVanityUrl(guildId), {
    body: { code },
    reason: 'Vanity watch explicitly started by a server manager',
  });
}

export function stopSniper(guildId) {
  const state = running.get(guildId);
  if (!state) return false;
  state.active = false;
  clearTimeout(state.timer);
  running.delete(guildId);
  return true;
}

export function startSniper(client, { guildId, code, channelId, intervalMs = 3000 }) {
  stopSniper(guildId);
  const state = {
    guildId, code, channelId, intervalMs: Math.max(60_000, intervalMs),
    attempts: 0, active: true, startedAt: Date.now(), lastError: null, timer: null,
    consecutiveErrors: 0,
  };
  running.set(guildId, state);
  schedule(client, state, 0);
  return state;
}

function schedule(client, state, delay) {
  if (!state.active) return;
  state.timer = setTimeout(() => tick(client, state), delay);
}

async function tick(client, state) {
  if (!state.active) return;
  state.attempts++;
  try {
    const invite = await client.fetchInvite(state.code);
    state.lastError = null;
    state.consecutiveErrors = 0;
    if (invite?.guild?.id === state.guildId) {
      await finish(client, state, `\`${state.code}\` is already this server's vanity. Stopping.`, colors.info);
      return;
    }
  } catch (e) {
    state.lastError = e.message;
    if (e.status === 429) {
      const waitSeconds = Math.ceil((e.retryAfterMs ?? 0) / 1000);
      await finish(client, state, `Discord rate-limited the check. The watch stopped and will not retry automatically. Wait at least ${waitSeconds}s before trying again.`, colors.warning);
      return;
    }
    if (e.status === 401 || e.status === 403) {
      await finish(client, state, 'Vanity watch stopped because Discord denied access to that invite.', colors.error);
      return;
    }
    if (e.status === 404) {
      await claim(client, state);
      return;
    } else {
      state.consecutiveErrors++;
    }
  }
  const backoff = Math.min(state.intervalMs * (2 ** Math.min(state.consecutiveErrors, 5)), 30 * 60 * 1000);
  schedule(client, state, backoff + Math.floor(Math.random() * Math.min(5000, backoff * 0.1)));
}

async function claim(client, state) {
  try {
    await updateVanityOnce(client, state.guildId, state.code);
    await finish(client, state, `Set this server's vanity URL to \`discord.gg/${state.code}\` after ${state.attempts} checks.`);
  } catch (error) {
    state.lastError = error.message;
    const message = error.status === 429
      ? 'Discord rate-limited the vanity update. The watch stopped; Discord.js honored the server retry delay and no further claim attempts will be made.'
      : `Discord rejected the vanity update${error.status ? ` with HTTP ${error.status}` : ''}. The watch stopped without retrying. Check the bot's Manage Server permission and the server's vanity eligibility.`;
    await finish(client, state, message, error.status === 429 ? colors.warning : colors.error);
  }
}

async function finish(client, state, message, accent = colors.success) {
  stopSniper(state.guildId);
  const channel = await client.channels.fetch(state.channelId).catch(() => null);
  if (channel?.isTextBased()) {
    channel.send({
      embeds: [makeEmbed(client, { title: 'Vanity watch result', description: message, accent, footer: 'Vanity watch' })],
    }).catch(() => {});
  }
}
