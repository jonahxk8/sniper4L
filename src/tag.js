import fs from 'node:fs';
import path from 'node:path';
import { config, dataDirPath, saveConfig } from './store.js';

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export function saveIcon(buffer, ext) {
  for (const file of fs.readdirSync(dataDirPath)) {
    if (file.startsWith('tag-icon.')) fs.rmSync(path.join(dataDirPath, file), { force: true });
  }
  const target = path.join(dataDirPath, `tag-icon.${ext}`);
  fs.writeFileSync(target, buffer);
  config.tagIconPath = target;
  saveConfig();
  return target;
}

export async function applyTag(client, guildId) {
  const applied = [];
  const errs = [];
  if (!guildId) return { applied, errs: ['no guild configured'] };

  if (config.tagText) {
    try { await client.userRest.setTag(guildId, config.tagText); applied.push('text'); }
    catch (e) { errs.push(`text: ${e.message}`); }
  }
  if (config.tagColor !== null && config.tagColor !== undefined) {
    try { await client.userRest.setTagColor(guildId, config.tagColor); applied.push('color'); }
    catch (e) { errs.push(`color: ${e.message}`); }
  }
  if (config.tagIconPath && fs.existsSync(config.tagIconPath)) {
    try {
      const ext = path.extname(config.tagIconPath).slice(1).toLowerCase();
      await client.userRest.setTagIcon(guildId, fs.readFileSync(config.tagIconPath), `tag.${ext}`, MIME[ext] ?? 'image/png');
      applied.push('icon');
    } catch (e) { errs.push(`icon: ${e.message}`); }
  }
  return { applied, errs };
}
