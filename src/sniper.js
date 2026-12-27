import { makeEmbed, colors } from './ui.js';

const running = new Map();

export function isSniperRunning(guildId) { return running.has(guildId); }
export function sniperInfo(guildId) { return running.get(guildId) ?? null; }
export function runningGuildIds() { return [...running.keys()]; }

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
    const invite = await client.userRest.getInvite(state.code);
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
      await finish(client, state, 'Vanity watch stopped because Discord rejected the stored token or access.', colors.error);
      return;
    }
    if (e.status === 404) {
      const claimed = await claim(client, state);
      if (claimed) return;
    } else {
      state.consecutiveErrors++;
    }
  }
  const backoff = Math.min(state.intervalMs * (2 ** Math.min(state.consecutiveErrors, 5)), 30 * 60 * 1000);
  schedule(client, state, backoff + Math.floor(Math.random() * Math.min(5000, backoff * 0.1)));
}

async function claim(client, state) {
  try { await client.userRest.setVanity(state.guildId, state.code); }
  catch (e) {
    state.lastError = e.message;
    const message = e.status === 429
      ? `Discord rate-limited the vanity update${e.retryAfterMs ? `. Wait at least ${Math.ceil(e.retryAfterMs / 1000)}s before trying again` : ''}. The watch stopped and will not repeat the update.`
      : `The vanity update failed${e.status ? ` with HTTP ${e.status}` : ''}. The watch stopped and will not repeat the update.`;
    await finish(client, state, message, e.status === 429 ? colors.warning : colors.error);
    return true;
  }
  await finish(client, state, `Claimed \`discord.gg/${state.code}\` after ${state.attempts} checks.`);
  return true;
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
