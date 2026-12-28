import fs from 'node:fs';
import path from 'node:path';

export const dataDirPath = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
fs.mkdirSync(dataDirPath, { recursive: true });

const configFile = path.join(dataDirPath, 'config.json');

// Migration: user-token storage was removed in phase 2. Delete any legacy
// token file so a stored user token cannot linger on disk.
try { fs.rmSync(path.join(dataDirPath, 'token.txt'), { force: true }); } catch {}

export const config = {
  guildId: null,
  tagText: null,
  tagColor: null,
  tagIconPath: null,
  autoEnabled: false,
  autoIntervalSec: 600,
};

function writeAtomic(file, contents) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

if (fs.existsSync(configFile)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    delete parsed.token;
    Object.assign(config, parsed);
  } catch (e) {
    console.warn('[store] config.json unreadable, using defaults:', e.message);
  }
}

export function saveConfig() {
  writeAtomic(configFile, JSON.stringify(config, null, 2));
}

export function storageReport() {
  return { dir: dataDirPath, persistent: Boolean(process.env.DATA_DIR) };
}
