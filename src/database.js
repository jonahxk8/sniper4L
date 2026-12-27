import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { dataDirPath } from './store.js';

fs.mkdirSync(dataDirPath, { recursive: true });

const databaseFile = path.join(dataDirPath, 'bot.sqlite');
const SQL = await initSqlJs();
const existingFile = fs.existsSync(databaseFile) ? fs.readFileSync(databaseFile) : null;
const sqlite = existingFile ? new SQL.Database(existingFile) : new SQL.Database();
let dirty = false;
let persistTimer = null;

function persistDatabase() {
  if (!dirty) return;
  const temporaryFile = `${databaseFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, Buffer.from(sqlite.export()), { mode: 0o600 });
  fs.renameSync(temporaryFile, databaseFile);
  dirty = false;
}

function markDirty() {
  dirty = true;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      persistDatabase();
    } catch (error) {
      console.error('[database]', { action: 'persist', outcome: 'failed', error: error.message });
      markDirty();
    }
  }, 250);
  persistTimer.unref();
}

function bindValues(args) {
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    return Object.fromEntries(Object.entries(args[0]).map(([key, value]) => [`@${key.replace(/^[@:$]/, '')}`, value]));
  }
  return args;
}

function rowsFromStatement(statement) {
  const rows = [];
  while (statement.step()) {
    rows.push(statement.getAsObject());
  }
  return rows;
}

export const db = {
  exec(sql) {
    sqlite.exec(sql);
    markDirty();
  },
  prepare(sql) {
    return {
      all(...args) {
        const statement = sqlite.prepare(sql);
        try {
          if (args.length) statement.bind(bindValues(args));
          return rowsFromStatement(statement);
        } finally {
          statement.free();
        }
      },
      get(...args) {
        const statement = sqlite.prepare(sql);
        try {
          if (args.length) statement.bind(bindValues(args));
          return statement.step() ? statement.getAsObject() : undefined;
        } finally {
          statement.free();
        }
      },
      run(...args) {
        sqlite.run(sql, bindValues(args));
        const changes = sqlite.getRowsModified();
        markDirty();
        return { changes };
      },
    };
  },
  flush: persistDatabase,
  close() {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    persistDatabase();
    sqlite.close();
  },
};

export function flushDatabase() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  persistDatabase();
}

db.exec(`
  CREATE TABLE IF NOT EXISTS guild_tag_config (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    reward_role_id TEXT,
    log_channel_id TEXT,
    adoption_message TEXT,
    remove_on_drop INTEGER NOT NULL DEFAULT 1,
    log_adopt_drop INTEGER NOT NULL DEFAULT 1,
    embed_color TEXT,
    observed_tag TEXT,
    observed_badge_hash TEXT,
    observed_badge_type INTEGER,
    observed_primary TEXT,
    observed_secondary TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS guild_tag_member (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    identity_guild_id TEXT,
    tag TEXT,
    badge_hash TEXT,
    badge_type INTEGER,
    primary_color TEXT,
    secondary_color TEXT,
    wearing_since INTEGER,
    reward_granted_by_bot INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_guild_tag_member_guild ON guild_tag_member(guild_id);
  CREATE INDEX IF NOT EXISTS idx_guild_tag_member_user ON guild_tag_member(guild_id, user_id);
`);

const guildColumns = db.prepare('PRAGMA table_info(guild_tag_member)').all();
if (!guildColumns.some((column) => column.name === 'wearing_state')) {
  db.exec('ALTER TABLE guild_tag_member ADD COLUMN wearing_state TEXT');
}

export function getTagConfig(guildId) {
  return db.prepare('SELECT * FROM guild_tag_config WHERE guild_id = ?').get(guildId) ?? null;
}

export function upsertTagConfig(guildId, patch) {
  const current = getTagConfig(guildId);
  const value = {
    enabled: 0,
    reward_role_id: null,
    log_channel_id: null,
    adoption_message: null,
    remove_on_drop: 1,
    log_adopt_drop: 1,
    embed_color: null,
    observed_tag: null,
    observed_badge_hash: null,
    observed_badge_type: null,
    observed_primary: null,
    observed_secondary: null,
    ...Object.fromEntries(Object.entries(current ?? {}).filter(([key]) => key !== 'guild_id' && key !== 'updated_at')),
    ...patch,
  };
  db.prepare(`
    INSERT INTO guild_tag_config (
      guild_id, enabled, reward_role_id, log_channel_id, adoption_message,
      remove_on_drop, log_adopt_drop, embed_color, observed_tag,
      observed_badge_hash, observed_badge_type, observed_primary, observed_secondary, updated_at
    ) VALUES (
      @guildId, @enabled, @reward_role_id, @log_channel_id, @adoption_message,
      @remove_on_drop, @log_adopt_drop, @embed_color, @observed_tag,
      @observed_badge_hash, @observed_badge_type, @observed_primary, @observed_secondary, @updated_at
    )
    ON CONFLICT(guild_id) DO UPDATE SET
      enabled=excluded.enabled,
      reward_role_id=excluded.reward_role_id,
      log_channel_id=excluded.log_channel_id,
      adoption_message=excluded.adoption_message,
      remove_on_drop=excluded.remove_on_drop,
      log_adopt_drop=excluded.log_adopt_drop,
      embed_color=excluded.embed_color,
      observed_tag=excluded.observed_tag,
      observed_badge_hash=excluded.observed_badge_hash,
      observed_badge_type=excluded.observed_badge_type,
      observed_primary=excluded.observed_primary,
      observed_secondary=excluded.observed_secondary,
      updated_at=excluded.updated_at
  `).run({
    guildId,
    enabled: value.enabled ? 1 : 0,
    reward_role_id: value.reward_role_id,
    log_channel_id: value.log_channel_id,
    adoption_message: value.adoption_message,
    remove_on_drop: value.remove_on_drop ? 1 : 0,
    log_adopt_drop: value.log_adopt_drop ? 1 : 0,
    embed_color: value.embed_color,
    observed_tag: value.observed_tag,
    observed_badge_hash: value.observed_badge_hash,
    observed_badge_type: value.observed_badge_type,
    observed_primary: value.observed_primary,
    observed_secondary: value.observed_secondary,
    updated_at: Date.now(),
  });
  return getTagConfig(guildId);
}

export function getTagMember(guildId, userId) {
  return db.prepare('SELECT * FROM guild_tag_member WHERE guild_id = ? AND user_id = ?').get(guildId, userId) ?? null;
}

export function upsertTagMember(guildId, userId, patch) {
  const current = getTagMember(guildId, userId);
  db.prepare(`
    INSERT INTO guild_tag_member (
      guild_id, user_id, identity_guild_id, tag, badge_hash, badge_type,
      primary_color, secondary_color, wearing_state, wearing_since, reward_granted_by_bot, updated_at
    ) VALUES (
      @guildId, @userId, @identityGuildId, @tag, @badgeHash, @badgeType,
      @primaryColor, @secondaryColor, @wearingState, @wearingSince, @rewardGranted, @updatedAt
    )
    ON CONFLICT(guild_id, user_id) DO UPDATE SET
      identity_guild_id=excluded.identity_guild_id,
      tag=excluded.tag,
      badge_hash=excluded.badge_hash,
      badge_type=excluded.badge_type,
      primary_color=excluded.primary_color,
      secondary_color=excluded.secondary_color,
      wearing_state=excluded.wearing_state,
      wearing_since=excluded.wearing_since,
      reward_granted_by_bot=excluded.reward_granted_by_bot,
      updated_at=excluded.updated_at
  `).run({
    guildId,
    userId,
    identityGuildId: patch.identityGuildId ?? current?.identity_guild_id ?? null,
    tag: patch.tag ?? current?.tag ?? null,
    badgeHash: patch.badgeHash ?? current?.badge_hash ?? null,
    badgeType: patch.badgeType ?? current?.badge_type ?? null,
    primaryColor: patch.primaryColor ?? current?.primary_color ?? null,
    secondaryColor: patch.secondaryColor ?? current?.secondary_color ?? null,
    wearingState: patch.wearingState ?? current?.wearing_state ?? null,
    wearingSince: patch.wearingSince ?? current?.wearing_since ?? null,
    rewardGranted: (patch.rewardGrantedByBot ?? Boolean(current?.reward_granted_by_bot)) ? 1 : 0,
    updatedAt: Date.now(),
  });
  return getTagMember(guildId, userId);
}
