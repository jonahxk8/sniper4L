import fs from 'node:fs';
import path from 'node:path';
import { PermissionFlagsBits } from 'discord.js';
import {
  addIconImage, clearIconImages, deleteIconImage, getGuardConfig, getIconConfig,
  getIconImage, listDueIconConfigs, listIconImages, upsertGuardConfig, upsertIconConfig,
} from './database.js';
import { BotError } from './errors.js';
import { dataDirPath } from './store.js';
import { markBotAction } from './botActions.js';
import { logEvent } from './logs.js';

export const MIN_INTERVAL_MINUTES = 5;
export const MAX_ICON_BYTES = 8 * 1024 * 1024;
export const MAX_ICON_IMAGES = 50;
const iconDir = path.join(dataDirPath, 'icons');

export function validateInterval(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value) || value < MIN_INTERVAL_MINUTES) {
    throw new BotError('BAD_INPUT', `Cycle interval must be at least ${MIN_INTERVAL_MINUTES} minutes.`);
  }
  return Math.trunc(value);
}

// Sniff real type from magic bytes; bytes are stored and uploaded as-is, so
// animated / transparent GIFs keep their animation and transparency.
export function sniffImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  const head = buffer.subarray(0, 6).toString('ascii');
  if (head === 'GIF87a' || head === 'GIF89a') return { mime: 'image/gif', ext: 'gif' };
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

export function validateIconBytes(buffer) {
  if (!buffer?.length) throw new BotError('BAD_INPUT', 'That image is empty.');
  if (buffer.length > MAX_ICON_BYTES) {
    throw new BotError('BAD_INPUT', `Icons must be ${MAX_ICON_BYTES / 1024 / 1024}MB or smaller.`);
  }
  const type = sniffImageType(buffer);
  if (!type) throw new BotError('BAD_INPUT', 'Use a PNG, JPG, GIF, or WebP image.');
  return type;
}

function assertSafeUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new BotError('BAD_INPUT', 'That is not a valid URL.'); }
  if (url.protocol !== 'https:') throw new BotError('BAD_INPUT', 'Image URLs must start with https://');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')
    || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1') {
    throw new BotError('BAD_INPUT', 'That URL host is not allowed.');
  }
  return url;
}

export async function downloadIcon(rawUrl) {
  const url = assertSafeUrl(rawUrl);
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow' })
    .catch(() => { throw new BotError('BAD_INPUT', 'Could not download that image.'); });
  if (!response.ok) throw new BotError('BAD_INPUT', `Could not download that image (HTTP ${response.status}).`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_ICON_BYTES) throw new BotError('BAD_INPUT', `Icons must be ${MAX_ICON_BYTES / 1024 / 1024}MB or smaller.`);
  const buffer = Buffer.from(await response.arrayBuffer());
  validateIconBytes(buffer);
  return buffer;
}

export function iconConfig(guildId) {
  return getIconConfig(guildId) ?? upsertIconConfig(guildId, {});
}

export function storeIconImage(guildId, buffer, name, addedBy) {
  const type = validateIconBytes(buffer);
  if (listIconImages(guildId).length >= MAX_ICON_IMAGES) {
    throw new BotError('BAD_INPUT', `Icon list is full (maximum ${MAX_ICON_IMAGES}). Remove one first.`);
  }
  fs.mkdirSync(path.join(iconDir, guildId), { recursive: true });
  const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${type.ext}`;
  // Stored byte-for-byte: no re-encode, so GIF animation/transparency survives.
  fs.writeFileSync(path.join(iconDir, guildId, fileName), buffer, { mode: 0o600 });
  return addIconImage(guildId, {
    name: String(name || fileName).slice(0, 80), mime: type.mime, fileName,
    size: buffer.length, addedBy,
  });
}

function readIconBytes(image) {
  return fs.readFileSync(path.join(iconDir, image.guild_id, image.file_name));
}

export function removeIconImage(guildId, id) {
  const image = getIconImage(guildId, id);
  if (!image) return false;
  deleteIconImage(guildId, id);
  fs.rmSync(path.join(iconDir, guildId, image.file_name), { force: true });
  return true;
}

export function clearAllIconImages(guildId) {
  for (const image of listIconImages(guildId)) {
    fs.rmSync(path.join(iconDir, guildId, image.file_name), { force: true });
  }
  clearIconImages(guildId);
  upsertIconConfig(guildId, { current_index: -1 });
}

export function nextIndex(current, count) {
  if (count <= 0) return -1;
  return ((current ?? -1) + 1) % count;
}

function assertCanSetIcon(guild) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) {
    throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Server to change the server icon.');
  }
}

// Apply the next icon now. Returns the image applied.
export async function applyNextIcon(guild) {
  assertCanSetIcon(guild);
  const images = listIconImages(guild.id);
  if (!images.length) throw new BotError('NOT_FOUND', 'No icons saved yet. Add one with /icon add.');
  const config = iconConfig(guild.id);
  const index = nextIndex(config.current_index, images.length);
  const image = images[index];
  let bytes;
  try { bytes = readIconBytes(image); } catch {
    removeIconImage(guild.id, image.id);
    throw new BotError('NOT_FOUND', `Saved icon "${image.name}" was missing on disk and was removed from the list.`);
  }
  markBotAction(guild.id, 'guild-icon');
  markBotAction(guild.id, 'guild-update');
  await guild.setIcon(bytes, 'Server icon cycler');
  const interval = Math.max(MIN_INTERVAL_MINUTES, config.interval_minutes);
  upsertIconConfig(guild.id, {
    current_index: index,
    next_run_at: config.enabled ? Date.now() + interval * 60_000 : config.next_run_at,
  });
  // Keep the guard baseline in step so it never reverts the cycler.
  const guard = getGuardConfig(guild.id);
  if (guard?.enabled && guard.snapshot?.guild) {
    guard.snapshot.guild.icon = guild.icon;
    guard.snapshot.guild.iconUrl = guild.iconURL({ extension: guild.icon?.startsWith('a_') ? 'gif' : 'png', size: 1024 });
    upsertGuardConfig(guild.id, { snapshot: guard.snapshot });
  }
  logEvent(guild.client, guild, 'icon', {
    title: 'Server icon changed',
    summary: `The server icon in **${guild.name}** cycled to **${image.name}**.`,
    fields: [{ name: 'Icon', value: image.name, inline: true }, { name: 'Interval', value: `${interval} minutes`, inline: true }],
  });
  return image;
}

export function startIconCycler(guild) {
  const config = iconConfig(guild.id);
  if (!listIconImages(guild.id).length) throw new BotError('NOT_FOUND', 'Add at least one icon first with /icon add.');
  return upsertIconConfig(guild.id, {
    enabled: 1,
    next_run_at: Date.now() + Math.max(MIN_INTERVAL_MINUTES, config.interval_minutes) * 60_000,
  });
}

export function stopIconCycler(guildId) {
  return upsertIconConfig(guildId, { enabled: 0, next_run_at: null });
}

let timer = null;
export function startIconCyclerService(client) {
  if (timer) return () => clearInterval(timer);
  const tick = async () => {
    for (const config of listDueIconConfigs()) {
      const guild = client.guilds.cache.get(config.guild_id);
      if (!guild) continue;
      try {
        await applyNextIcon(guild);
      } catch (error) {
        const retryAfter = Number(error?.retryAfter ?? error?.rawError?.retry_after ?? 0);
        const backoff = retryAfter > 0 ? retryAfter * 1000 : 5 * 60_000;
        upsertIconConfig(guild.id, { next_run_at: Date.now() + Math.max(backoff, MIN_INTERVAL_MINUTES * 60_000) });
        console.error('[icon-cycler]', { guildId: guild.id, action: 'apply', outcome: 'failed', error: error.message });
        logEvent(guild.client, guild, 'icon', {
          title: 'Icon cycler error', alert: true, action: 'icon-error',
          summary: `The icon cycler failed in **${guild.name}** and backed off. ${error.message}`,
        });
      }
    }
  };
  timer = setInterval(() => { tick().catch(() => {}); }, 30_000);
  timer.unref();
  tick().catch(() => {});
  return () => { clearInterval(timer); timer = null; };
}
