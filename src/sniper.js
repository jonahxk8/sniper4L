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
    guildId, code, channelId, intervalMs,
    attempts: 0, active: true, startedAt: Date.now(), lastError: null, timer: null,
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
    if (invite?.guild?.id === state.guildId) {
      await finish(client, state, `\`${state.code}\` is already this server's vanity. Stopping.`);
      return;
    }
  } catch (e) {
    state.lastError = e.message;
    if (e.status === 401 || e.status === 403) {
      await finish(client, state, 'Vanity sniper stopped because the stored user token was rejected or lacks the required access.');
      return;
    }
    if (e.status === 404) {
      const claimed = await claim(client, state);
      if (claimed) return;
    }
  }
  schedule(client, state, state.intervalMs + Math.floor(Math.random() * 400));
}

async function claim(client, state) {
  try { await client.userRest.setVanity(state.guildId, state.code); }
  catch (e) { state.lastError = e.message; return false; }
  await finish(client, state, `Claimed \`discord.gg/${state.code}\` after ${state.attempts} checks.`);
  return true;
}

async function finish(client, state, message) {
  stopSniper(state.guildId);
  const channel = await client.channels.fetch(state.channelId).catch(() => null);
  if (channel?.isTextBased()) {
    channel.send({
      embeds: [makeEmbed(client, { title: 'Vanity sniper result', description: message, accent: colors.success, footer: 'Vanity sniper' })],
    }).catch(() => {});
  }
}
