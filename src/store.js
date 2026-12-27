import fs from 'node:fs';
import path from 'node:path';

export const dataDirPath = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
fs.mkdirSync(dataDirPath, { recursive: true });

const configFile = path.join(dataDirPath, 'config.json');
const tokenFile = path.join(dataDirPath, 'token.txt');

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
    Object.assign(config, JSON.parse(fs.readFileSync(configFile, 'utf8')));
  } catch (e) {
    console.warn('[store] config.json unreadable, using defaults:', e.message);
  }
}

if (fs.existsSync(tokenFile)) {
  config.token = fs.readFileSync(tokenFile, 'utf8').trim() || undefined;
} else if (process.env.USER_TOKEN) {
  setToken(process.env.USER_TOKEN.trim());
  console.log('[store] seeded token from USER_TOKEN env');
}

export function saveConfig() {
  const { token, ...rest } = config;
  writeAtomic(configFile, JSON.stringify(rest, null, 2));
}

export function setToken(value) {
  config.token = value;
  writeAtomic(tokenFile, value);
  try { fs.chmodSync(tokenFile, 0o600); } catch {}
}

export function clearToken() {
  delete config.token;
  fs.rmSync(tokenFile, { force: true });
}

export function storageReport() {
  return { dir: dataDirPath, persistent: Boolean(process.env.DATA_DIR) };
}
