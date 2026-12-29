import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { dataDirPath } from './store.js';

fs.mkdirSync(dataDirPath, { recursive: true });

const databaseFile = path.join(dataDirPath, 'bot.sqlite');
const SQL = await initSqlJs();
const existingFile = fs.existsSync(databaseFile) ? fs.readFileSync(databaseFile) : null;
let sqlite = existingFile ? new SQL.Database(existingFile) : new SQL.Database();
export const databaseFilePath = databaseFile;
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
  // Fixed window from the first dirty write: resetting the timer on
  // every write let continuous activity (voice heartbeats, messages)
  // starve the flush indefinitely, so a redeploy could lose far more
  // than the debounce window. Writes inside the window are included
  // because the export happens when the timer fires.
  if (persistTimer) return;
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
  transaction(callback) {
    sqlite.run('BEGIN IMMEDIATE');
    try {
      const result = callback();
      sqlite.run('COMMIT');
      markDirty();
      return result;
    } catch (error) {
      sqlite.run('ROLLBACK');
      throw error;
    }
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
    announcement_channel_id TEXT,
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

  CREATE TABLE IF NOT EXISTS rep_config (
    guild_id TEXT PRIMARY KEY,
    vanity_code TEXT,
    vanity_vc_enabled INTEGER NOT NULL DEFAULT 0,
    vanity_vc_role_id TEXT,
    vanity_vc_role_name TEXT NOT NULL DEFAULT 'Vanity VC',
    vanity_vc_role_color TEXT NOT NULL DEFAULT '#5865F2',
    vanity_vc_role_hoist INTEGER NOT NULL DEFAULT 0,
    vanity_vc_role_mentionable INTEGER NOT NULL DEFAULT 0,
    vanity_message TEXT NOT NULL DEFAULT 'Thanks for repping {server}, {user.mention}!',
    vanity_announcement_channel_id TEXT,
    rep_role_enabled INTEGER NOT NULL DEFAULT 1,
    rep_role_id TEXT,
    rep_role_name TEXT NOT NULL DEFAULT 'Rep',
    rep_role_color TEXT NOT NULL DEFAULT '#5865F2',
    rep_role_hoist INTEGER NOT NULL DEFAULT 0,
    rep_role_mentionable INTEGER NOT NULL DEFAULT 0,
    top10_daily_enabled INTEGER NOT NULL DEFAULT 0,
    top10_weekly_enabled INTEGER NOT NULL DEFAULT 0,
    top10_role_id TEXT,
    top10_role_name TEXT NOT NULL DEFAULT 'Top 10 VC',
    top10_role_color TEXT NOT NULL DEFAULT '#5865F2',
    top10_role_hoist INTEGER NOT NULL DEFAULT 0,
    top10_role_mentionable INTEGER NOT NULL DEFAULT 0,
    abuse_guard_enabled INTEGER NOT NULL DEFAULT 1,
    abuse_threshold INTEGER NOT NULL DEFAULT 5,
    abuse_window_minutes INTEGER NOT NULL DEFAULT 10,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rep_role_grants (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role_kind TEXT NOT NULL,
    role_id TEXT,
    granted_by_bot INTEGER NOT NULL DEFAULT 0,
    remove_after INTEGER,
    PRIMARY KEY (guild_id, user_id, role_kind)
  );

  CREATE TABLE IF NOT EXISTS rep_role_suspensions (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role_kind TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, role_kind)
  );

  CREATE TABLE IF NOT EXISTS voice_sessions (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS voice_intervals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS voice_awards (
    guild_id TEXT NOT NULL,
    period_type TEXT NOT NULL,
    period_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    seconds INTEGER NOT NULL,
    PRIMARY KEY (guild_id, period_type, period_key, user_id)
  );

  CREATE TABLE IF NOT EXISTS voice_period_runs (
    guild_id TEXT NOT NULL,
    period_type TEXT NOT NULL,
    period_key TEXT NOT NULL,
    PRIMARY KEY (guild_id, period_type)
  );

  CREATE TABLE IF NOT EXISTS guard_config (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    server_name TEXT,
    vanity_code TEXT,
    channel_snapshot TEXT NOT NULL DEFAULT '{"channels":[],"categoryMap":{},"channelMap":{}}',
    allowlist TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS personal_role_config (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    anchor_role_id TEXT,
    allow_hoist INTEGER NOT NULL DEFAULT 1,
    allow_mentionable INTEGER NOT NULL DEFAULT 1,
    allow_icon INTEGER NOT NULL DEFAULT 1,
    max_shares INTEGER NOT NULL DEFAULT 10,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS personal_roles (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role_id TEXT,
    name TEXT,
    color TEXT,
    hoist INTEGER NOT NULL DEFAULT 0,
    mentionable INTEGER NOT NULL DEFAULT 0,
    icon_url TEXT,
    unicode_emoji TEXT,
    share_open INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 0,
    remove_after INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_personal_roles_guild ON personal_roles(guild_id);
  CREATE INDEX IF NOT EXISTS idx_personal_roles_role ON personal_roles(guild_id, role_id);

  CREATE TABLE IF NOT EXISTS personal_role_shares (
    guild_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, owner_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_personal_shares_owner ON personal_role_shares(guild_id, owner_id);
  CREATE INDEX IF NOT EXISTS idx_personal_shares_user ON personal_role_shares(guild_id, user_id);
  CREATE TABLE IF NOT EXISTS personal_role_auth (
    guild_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, owner_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_personal_auth_user ON personal_role_auth(guild_id, user_id);
  CREATE TABLE IF NOT EXISTS fg_mains (
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, owner_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS fg_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, owner_id TEXT NOT NULL,
    role_id TEXT, role_name TEXT, kind TEXT NOT NULL,
    amount INTEGER NOT NULL, at INTEGER NOT NULL, dedupe_key TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS idx_fg_activity_guild_at ON fg_activity(guild_id, at);
  CREATE INDEX IF NOT EXISTS idx_fg_activity_owner ON fg_activity(guild_id, owner_id, at);
  CREATE TABLE IF NOT EXISTS fg_daily (
    guild_id TEXT NOT NULL, day_key TEXT NOT NULL, user_id TEXT NOT NULL,
    owner_id TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, day_key, user_id, owner_id, kind)
  );
  CREATE INDEX IF NOT EXISTS idx_fg_daily_guild_day ON fg_daily(guild_id, day_key);
  CREATE TABLE IF NOT EXISTS tracking_meta (
    key TEXT PRIMARY KEY, value INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tag_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, event TEXT NOT NULL,
    at INTEGER NOT NULL, dedupe_key TEXT UNIQUE, details_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_tag_events_guild_user ON tag_events(guild_id, user_id, at);

  CREATE TABLE IF NOT EXISTS icon_config (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    interval_minutes INTEGER NOT NULL DEFAULT 30,
    current_index INTEGER NOT NULL DEFAULT -1,
    next_run_at INTEGER,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS icon_images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    file_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    added_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_icon_images_guild ON icon_images(guild_id, id);

  CREATE INDEX IF NOT EXISTS idx_voice_intervals_guild_time ON voice_intervals(guild_id, started_at, ended_at);
  CREATE INDEX IF NOT EXISTS idx_voice_awards_guild_period ON voice_awards(guild_id, period_type, period_key);
  CREATE TABLE IF NOT EXISTS guild_settings (
    guild_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY (guild_id, key)
  );
  CREATE TABLE IF NOT EXISTS personal_role_cooldowns (
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, action TEXT NOT NULL,
    last_at INTEGER NOT NULL, PRIMARY KEY (guild_id, user_id, action)
  );
  CREATE TABLE IF NOT EXISTS bot_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT,
    category TEXT NOT NULL,
    action TEXT NOT NULL,
    actor_id TEXT,
    actor_label TEXT,
    target_id TEXT,
    target_label TEXT,
    summary TEXT NOT NULL,
    details_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bot_logs_guild_time ON bot_logs(guild_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_bot_logs_guild_category ON bot_logs(guild_id, category, created_at);
  CREATE TABLE IF NOT EXISTS rep_thanks (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    last_at INTEGER,
    last_value TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id, kind)
  );
  CREATE TABLE IF NOT EXISTS deleted_roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    name TEXT,
    snapshot_json TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'deleted',
    deleted_by TEXT,
    deleted_at INTEGER NOT NULL,
    restored_at INTEGER,
    restored_role_id TEXT,
    restored_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_deleted_roles_guild ON deleted_roles(guild_id, deleted_at);
  CREATE TABLE IF NOT EXISTS milestone_grants (
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, milestone_days INTEGER NOT NULL,
    role_id TEXT, granted_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, milestone_days)
  );
`);

// Phase 12 (protected-role guard layer, ported from jonahxk8/guard):
// additive tables only. Kept in a function so restoring a pre-phase-12
// database backup re-creates them instead of breaking every guard query
// until restart. The webhook token lives here (never in guild_settings,
// so config exports — which dump guild_settings — can never carry it).
export function ensureGuardTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS protected_roles (
      guild_id TEXT NOT NULL, role_id TEXT NOT NULL,
      added_by TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, role_id)
    );
    CREATE TABLE IF NOT EXISTS role_blacklist (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, role_id TEXT NOT NULL,
      added_by TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id, role_id)
    );
    CREATE INDEX IF NOT EXISTS idx_role_blacklist_guild
      ON role_blacklist(guild_id, created_at);
    CREATE TABLE IF NOT EXISTS guard_offences (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS log_webhooks (
      guild_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL,
      webhook_id TEXT NOT NULL, webhook_token TEXT,
      name TEXT, updated_at INTEGER NOT NULL
    );
  `);
}
ensureGuardTables();

// Phase 14: the assistant module was removed entirely. Drop its tables
// and purge its guild setting and log rows so existing databases (and
// restored backups that still contain them) carry no trace of it. The
// table/key names below are the only references left in src, and they
// exist solely so this migration can clean up after the removed code.
export function purgeRemovedAssistantData() {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => row.name));
  db.exec(`
    DROP TABLE IF EXISTS jarvis_todos;
    DROP TABLE IF EXISTS jarvis_reminders;
    DROP TABLE IF EXISTS jarvis_prefs;
  `);
  if (tables.has('guild_settings')) {
    db.prepare("DELETE FROM guild_settings WHERE key = 'jarvis'").run();
  }
  if (tables.has('bot_logs')) {
    db.prepare("DELETE FROM bot_logs WHERE category = 'jarvis'").run();
  }
}
purgeRemovedAssistantData();

const guildColumns = db.prepare('PRAGMA table_info(guild_tag_member)').all();
if (!guildColumns.some((column) => column.name === 'wearing_state')) {
  db.exec('ALTER TABLE guild_tag_member ADD COLUMN wearing_state TEXT');
}

const repColumns = new Set(db.prepare('PRAGMA table_info(rep_config)').all().map((column) => column.name));
const repMigrations = {
  vanity_code: 'TEXT',
  vanity_vc_enabled: 'INTEGER NOT NULL DEFAULT 0',
  vanity_vc_role_id: 'TEXT',
  vanity_vc_role_name: "TEXT NOT NULL DEFAULT 'Vanity VC'",
  vanity_vc_role_color: "TEXT NOT NULL DEFAULT '#5865F2'",
  vanity_vc_role_hoist: 'INTEGER NOT NULL DEFAULT 0',
  vanity_vc_role_mentionable: 'INTEGER NOT NULL DEFAULT 0',
  vanity_message: "TEXT NOT NULL DEFAULT 'Thanks for repping {server}, {user.mention}!'",
  vanity_announcement_channel_id: 'TEXT',
  rep_role_enabled: 'INTEGER NOT NULL DEFAULT 1',
  rep_role_id: 'TEXT',
  rep_role_name: "TEXT NOT NULL DEFAULT 'Rep'",
  rep_role_color: "TEXT NOT NULL DEFAULT '#5865F2'",
  rep_role_hoist: 'INTEGER NOT NULL DEFAULT 0',
  rep_role_mentionable: 'INTEGER NOT NULL DEFAULT 0',
  top10_daily_enabled: 'INTEGER NOT NULL DEFAULT 0',
  top10_weekly_enabled: 'INTEGER NOT NULL DEFAULT 0',
  top10_role_id: 'TEXT',
  top10_role_name: "TEXT NOT NULL DEFAULT 'Top 10 VC'",
  top10_role_color: "TEXT NOT NULL DEFAULT '#5865F2'",
  top10_role_hoist: 'INTEGER NOT NULL DEFAULT 0',
  top10_role_mentionable: 'INTEGER NOT NULL DEFAULT 0',
  abuse_guard_enabled: 'INTEGER NOT NULL DEFAULT 1',
  abuse_threshold: 'INTEGER NOT NULL DEFAULT 5',
  abuse_window_minutes: 'INTEGER NOT NULL DEFAULT 10',
};
for (const [column, definition] of Object.entries(repMigrations)) {
  if (!repColumns.has(column)) db.exec(`ALTER TABLE rep_config ADD COLUMN ${column} ${definition}`);
}
const grantColumns = new Set(db.prepare('PRAGMA table_info(rep_role_grants)').all().map((column) => column.name));
if (!grantColumns.has('role_id')) db.exec('ALTER TABLE rep_role_grants ADD COLUMN role_id TEXT');
const voiceSessionColumns = new Set(db.prepare('PRAGMA table_info(voice_sessions)').all().map((column) => column.name));
if (!voiceSessionColumns.has('last_seen_at')) {
  db.exec('ALTER TABLE voice_sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0');
  db.exec('UPDATE voice_sessions SET last_seen_at = started_at WHERE last_seen_at = 0');
}

const tagConfigColumns = new Set(db.prepare('PRAGMA table_info(guild_tag_config)').all().map((column) => column.name));
if (!tagConfigColumns.has('announcement_channel_id')) {
  db.exec('ALTER TABLE guild_tag_config ADD COLUMN announcement_channel_id TEXT');
}
const guardColumns = new Set(db.prepare('PRAGMA table_info(guard_config)').all().map((column) => column.name));
if (!guardColumns.has('snapshot_json')) db.exec('ALTER TABLE guard_config ADD COLUMN snapshot_json TEXT');
const tagMemberColumns = new Set(db.prepare('PRAGMA table_info(guild_tag_member)').all().map((c) => c.name));
for (const [col, def] of Object.entries({
  total_wearing_ms: 'INTEGER NOT NULL DEFAULT 0',
  last_drop_at: 'INTEGER',
  welcome_dm_drop_at: 'INTEGER',
})) if (!tagMemberColumns.has(col)) db.exec(`ALTER TABLE guild_tag_member ADD COLUMN ${col} ${def}`);
for (const [col, def] of Object.entries({
  fg_qualified_seconds: 'INTEGER NOT NULL DEFAULT 0',
  fg_qualified: 'INTEGER NOT NULL DEFAULT 0',
  fg_checked_at: 'INTEGER',
  fg_stream_seconds: 'INTEGER NOT NULL DEFAULT 0',
  fg_video_seconds: 'INTEGER NOT NULL DEFAULT 0',
  fg_streaming: 'INTEGER NOT NULL DEFAULT 0',
  fg_video: 'INTEGER NOT NULL DEFAULT 0',
  fg_qualified_ms: 'INTEGER NOT NULL DEFAULT 0',
  fg_stream_ms: 'INTEGER NOT NULL DEFAULT 0',
  fg_video_ms: 'INTEGER NOT NULL DEFAULT 0',
  fg_credited_seconds: 'INTEGER NOT NULL DEFAULT 0',
  fg_stream_credited_seconds: 'INTEGER NOT NULL DEFAULT 0',
  fg_video_credited_seconds: 'INTEGER NOT NULL DEFAULT 0',
  fg_owner_id: 'TEXT',
})) if (!voiceSessionColumns.has(col)) db.exec(`ALTER TABLE voice_sessions ADD COLUMN ${col} ${def}`);
db.exec(`UPDATE voice_sessions SET fg_qualified_ms = fg_qualified_seconds * 1000
  WHERE fg_qualified_ms = 0 AND fg_qualified_seconds > 0`);
db.exec(`UPDATE voice_sessions SET fg_stream_ms = fg_stream_seconds * 1000
  WHERE fg_stream_ms = 0 AND fg_stream_seconds > 0`);
db.exec(`UPDATE voice_sessions SET fg_video_ms = fg_video_seconds * 1000
  WHERE fg_video_ms = 0 AND fg_video_seconds > 0`);
const personalColumns = new Set(db.prepare('PRAGMA table_info(personal_roles)').all().map((c) => c.name));
if (!personalColumns.has('color2')) {
  db.exec('ALTER TABLE personal_roles ADD COLUMN color2 TEXT');
}
if (!personalColumns.has('fg_exempt')) {
  db.exec('ALTER TABLE personal_roles ADD COLUMN fg_exempt INTEGER NOT NULL DEFAULT 0');
}
if (!personalColumns.has('grandfathered')) {
  db.exec('ALTER TABLE personal_roles ADD COLUMN grandfathered INTEGER NOT NULL DEFAULT 0');
  db.exec('UPDATE personal_roles SET grandfathered = 1');
}
// Phase 7 (instant repping): FG config/shares/auth are retained after a
// revocation so re-repping restores them; retained_until bounds that.
// Existing guilds migrate to instant revocation: any pending 3-hour
// grace from before this deploy becomes due immediately (the expiry
// sweep then revokes + retains). Grace is opt-in from /config after.
if (!personalColumns.has('retained_until')) {
  db.exec('ALTER TABLE personal_roles ADD COLUMN retained_until INTEGER');
  const now = Date.now();
  db.prepare(`UPDATE rep_role_grants SET remove_after = ?
    WHERE role_kind = 'rep' AND granted_by_bot = 1
      AND remove_after IS NOT NULL AND remove_after > ?`).run(now, now);
  db.prepare(`UPDATE personal_roles SET remove_after = ?
    WHERE active = 1 AND remove_after IS NOT NULL AND remove_after > ?`).run(now, now);
}
const shareColumns = new Set(db.prepare('PRAGMA table_info(personal_role_shares)').all().map((c) => c.name));
if (!shareColumns.has('remove_after')) {
  db.exec('ALTER TABLE personal_role_shares ADD COLUMN remove_after INTEGER');
}
if (!shareColumns.has('retained_until')) {
  db.exec('ALTER TABLE personal_role_shares ADD COLUMN retained_until INTEGER');
}
db.exec('DROP TABLE IF EXISTS user_token');
db.exec('DROP TABLE IF EXISTS user_tokens');

export function getTagConfig(guildId) {
  return db.prepare('SELECT * FROM guild_tag_config WHERE guild_id = ?').get(guildId) ?? null;
}

// Announcement (public adoption/thank-you) vs log (adopt/drop) channels are
// separate settings. Migration behavior: announcement_channel_id starts
// NULL for existing guilds and falls back to log_channel_id, so nothing
// moves until an admin picks a different announcement channel. Clearing the
// announcement picker returns to that fallback; clear the adoption message
// to stop announcements entirely.
export function tagAnnouncementChannelId(config) {
  return config?.announcement_channel_id ?? config?.log_channel_id ?? null;
}
export function tagLogChannelId(config) {
  return config?.log_channel_id ?? null;
}

export function upsertTagConfig(guildId, patch) {
  const current = getTagConfig(guildId);
  const value = {
    enabled: 0,
    reward_role_id: null,
    log_channel_id: null,
    announcement_channel_id: null,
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
      guild_id, enabled, reward_role_id, log_channel_id, announcement_channel_id, adoption_message,
      remove_on_drop, log_adopt_drop, embed_color, observed_tag,
      observed_badge_hash, observed_badge_type, observed_primary, observed_secondary, updated_at
    ) VALUES (
      @guildId, @enabled, @reward_role_id, @log_channel_id, @announcement_channel_id, @adoption_message,
      @remove_on_drop, @log_adopt_drop, @embed_color, @observed_tag,
      @observed_badge_hash, @observed_badge_type, @observed_primary, @observed_secondary, @updated_at
    )
    ON CONFLICT(guild_id) DO UPDATE SET
      enabled=excluded.enabled,
      reward_role_id=excluded.reward_role_id,
      log_channel_id=excluded.log_channel_id,
      announcement_channel_id=excluded.announcement_channel_id,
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
    announcement_channel_id: value.announcement_channel_id ?? null,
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

const REP_CONFIG_DEFAULTS = Object.freeze({
  vanity_code: null,
  vanity_vc_enabled: 0,
  vanity_vc_role_id: null,
  vanity_vc_role_name: 'Vanity VC',
  vanity_vc_role_color: '#5865F2',
  vanity_vc_role_hoist: 0,
  vanity_vc_role_mentionable: 0,
  vanity_message: 'Thanks for repping {server}, {user.mention}!',
  vanity_announcement_channel_id: null,
  rep_role_enabled: 1,
  rep_role_id: null,
  rep_role_name: 'Rep',
  rep_role_color: '#5865F2',
  rep_role_hoist: 0,
  rep_role_mentionable: 0,
  top10_daily_enabled: 0,
  top10_weekly_enabled: 0,
  top10_role_id: null,
  top10_role_name: 'Top 10 VC',
  top10_role_color: '#5865F2',
  top10_role_hoist: 0,
  top10_role_mentionable: 0,
  abuse_guard_enabled: 1,
  abuse_threshold: 5,
  abuse_window_minutes: 10,
});

export function getRepConfig(guildId) {
  return db.prepare('SELECT * FROM rep_config WHERE guild_id = ?').get(guildId) ?? null;
}

export function upsertRepConfig(guildId, patch) {
  const current = getRepConfig(guildId);
  const value = { ...REP_CONFIG_DEFAULTS, ...(current ?? {}), ...patch };
  const columns = Object.keys(REP_CONFIG_DEFAULTS);
  const bindings = { guildId, updated_at: Date.now() };
  for (const column of columns) {
    const raw = value[column];
    bindings[column] = [
      'vanity_vc_enabled', 'vanity_vc_role_hoist', 'vanity_vc_role_mentionable',
      'rep_role_enabled', 'rep_role_hoist', 'rep_role_mentionable',
      'top10_daily_enabled', 'top10_weekly_enabled', 'top10_role_hoist',
      'top10_role_mentionable', 'abuse_guard_enabled',
    ].includes(column)
      ? (raw ? 1 : 0)
      : raw;
  }
  const insertColumns = ['guild_id', ...columns, 'updated_at'];
  const assignments = [...columns, 'updated_at'].map((column) => `${column}=excluded.${column}`).join(', ');
  db.prepare(`
    INSERT INTO rep_config (${insertColumns.join(', ')})
    VALUES (${insertColumns.map((column) => `@${column === 'guild_id' ? 'guildId' : column}`).join(', ')})
    ON CONFLICT(guild_id) DO UPDATE SET ${assignments}
  `).run(bindings);
  return getRepConfig(guildId);
}

export function getRepRoleGrant(guildId, userId, roleKind) {
  return db.prepare('SELECT * FROM rep_role_grants WHERE guild_id = ? AND user_id = ? AND role_kind = ?')
    .get(guildId, userId, roleKind) ?? null;
}

export function setRepRoleGrant(guildId, userId, roleKind, { roleId = null, grantedByBot, removeAfter = null }) {
  db.prepare(`
    INSERT INTO rep_role_grants (guild_id, user_id, role_kind, role_id, granted_by_bot, remove_after)
    VALUES (@guildId, @userId, @roleKind, @roleId, @grantedByBot, @removeAfter)
    ON CONFLICT(guild_id, user_id, role_kind) DO UPDATE SET
      role_id=excluded.role_id,
      granted_by_bot=excluded.granted_by_bot,
      remove_after=excluded.remove_after
  `).run({ guildId, userId, roleKind, roleId, grantedByBot: grantedByBot ? 1 : 0, removeAfter });
}

export function deleteRepRoleGrant(guildId, userId, roleKind) {
  db.prepare('DELETE FROM rep_role_grants WHERE guild_id = ? AND user_id = ? AND role_kind = ?')
    .run(guildId, userId, roleKind);
}

export function listExpiredRepRoleGrants(now = Date.now()) {
  return db.prepare('SELECT * FROM rep_role_grants WHERE granted_by_bot = 1 AND remove_after IS NOT NULL AND remove_after <= ?')
    .all(now);
}

export function startVoiceSession(guildId, userId, channelId, startedAt = Date.now(),
  ownerId = null) {
  db.prepare(`
    INSERT INTO voice_sessions (guild_id, user_id, channel_id, started_at, last_seen_at, fg_owner_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO NOTHING
  `).run(guildId, userId, channelId, startedAt, startedAt, ownerId);
}

export function heartbeatVoiceSession(guildId, userId, seenAt = Date.now()) {
  db.prepare('UPDATE voice_sessions SET last_seen_at = ? WHERE guild_id = ? AND user_id = ?')
    .run(seenAt, guildId, userId);
}

export function getVoiceSession(guildId, userId) {
  return db.prepare('SELECT * FROM voice_sessions WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId) ?? null;
}

export function setVoiceSessionOwner(guildId, userId, ownerId) {
  db.prepare('UPDATE voice_sessions SET fg_owner_id = ? WHERE guild_id = ? AND user_id = ?')
    .run(ownerId, guildId, userId);
}

// Mark FG seconds as checkpoint-credited so a later flush/close only
// credits the delta. Credited counters are cumulative for the session.
export function markVoiceCredited(guildId, userId, { voice = null, stream = null, video = null } = {}) {
  const session = getVoiceSession(guildId, userId);
  if (!session) return null;
  db.prepare(`UPDATE voice_sessions SET fg_credited_seconds = ?,
    fg_stream_credited_seconds = ?, fg_video_credited_seconds = ?
    WHERE guild_id = ? AND user_id = ?`)
    .run(voice ?? session.fg_credited_seconds ?? 0,
      stream ?? session.fg_stream_credited_seconds ?? 0,
      video ?? session.fg_video_credited_seconds ?? 0, guildId, userId);
  return getVoiceSession(guildId, userId);
}

// Accumulate qualified/stream/video time at millisecond precision.
// The previous floor-to-seconds on every update discarded the
// sub-second remainder each time, so frequent voice events (busy VC)
// could make qualified time never accumulate; and a 150s cap silently
// dropped time across restarts/gaps while the Top 10 interval counted
// it in full. No cap now: callers reconcile against actual voice
// states, and a session still present after a restart is continuous
// for both systems.
export function updateVoiceQualification(guildId, userId, qualified, at = Date.now(),
  { streaming = false, video = false } = {}) {
  const session = getVoiceSession(guildId, userId);
  if (!session) return null;
  const elapsedMs = session.fg_checked_at ? Math.max(0, at - session.fg_checked_at) : 0;
  const qualifiedMs = (session.fg_qualified_ms ?? (session.fg_qualified_seconds ?? 0) * 1000)
    + (session.fg_qualified ? elapsedMs : 0);
  const streamMs = (session.fg_stream_ms ?? (session.fg_stream_seconds ?? 0) * 1000)
    + (session.fg_streaming ? elapsedMs : 0);
  const videoMs = (session.fg_video_ms ?? (session.fg_video_seconds ?? 0) * 1000)
    + (session.fg_video ? elapsedMs : 0);
  const seconds = Math.floor(qualifiedMs / 1000);
  const streamSeconds = Math.floor(streamMs / 1000);
  const videoSeconds = Math.floor(videoMs / 1000);
  db.prepare(`UPDATE voice_sessions SET fg_qualified_seconds = ?, fg_qualified = ?,
    fg_stream_seconds = ?, fg_video_seconds = ?, fg_streaming = ?, fg_video = ?,
    fg_qualified_ms = ?, fg_stream_ms = ?, fg_video_ms = ?,
    fg_checked_at = ?, last_seen_at = MAX(last_seen_at, ?)
    WHERE guild_id = ? AND user_id = ?`)
    .run(seconds, qualified ? 1 : 0, streamSeconds, videoSeconds,
      streaming ? 1 : 0, video ? 1 : 0, qualifiedMs, streamMs, videoMs,
      at, at, guildId, userId);
  return {
    ...session, fg_qualified_seconds: seconds, fg_qualified: qualified ? 1 : 0,
    fg_stream_seconds: streamSeconds, fg_video_seconds: videoSeconds,
    fg_qualified_ms: qualifiedMs, fg_stream_ms: streamMs, fg_video_ms: videoMs,
    fg_streaming: streaming ? 1 : 0, fg_video: video ? 1 : 0, fg_checked_at: at,
    last_seen_at: Math.max(session.last_seen_at ?? 0, at),
  };
}

export function closeVoiceSession(guildId, userId, endedAt = Date.now()) {
  const session = getVoiceSession(guildId, userId);
  if (!session) return null;
  const end = Math.max(session.started_at, endedAt);
  if (session.fg_checked_at && end > session.fg_checked_at) {
    const elapsedMs = end - session.fg_checked_at;
    if (session.fg_qualified) {
      session.fg_qualified_ms = (session.fg_qualified_ms
        ?? (session.fg_qualified_seconds ?? 0) * 1000) + elapsedMs;
      session.fg_qualified_seconds = Math.floor(session.fg_qualified_ms / 1000);
    }
    if (session.fg_streaming) {
      session.fg_stream_ms = (session.fg_stream_ms
        ?? (session.fg_stream_seconds ?? 0) * 1000) + elapsedMs;
      session.fg_stream_seconds = Math.floor(session.fg_stream_ms / 1000);
    }
    if (session.fg_video) {
      session.fg_video_ms = (session.fg_video_ms
        ?? (session.fg_video_seconds ?? 0) * 1000) + elapsedMs;
      session.fg_video_seconds = Math.floor(session.fg_video_ms / 1000);
    }
  }
  db.transaction(() => {
    db.prepare('DELETE FROM voice_sessions WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
    if (end > session.started_at) {
      db.prepare(`
        INSERT INTO voice_intervals (guild_id, user_id, channel_id, started_at, ended_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(guildId, userId, session.channel_id, session.started_at, end);
    }
  });
  return session;
}

export function pruneVoiceIntervals(olderThanMs, now = Date.now()) {
  return db.prepare('DELETE FROM voice_intervals WHERE ended_at < ?')
    .run(now - olderThanMs).changes;
}

export function listVoiceIntervals(guildId, start, end) {
  const ended = db.prepare(`
    SELECT guild_id, user_id, channel_id, started_at, ended_at
    FROM voice_intervals
    WHERE guild_id = ? AND started_at < ? AND ended_at > ?
  `).all(guildId, end, start);
  const active = db.prepare(`
    SELECT guild_id, user_id, channel_id, started_at, NULL AS ended_at
    FROM voice_sessions
    WHERE guild_id = ? AND started_at < ?
  `).all(guildId, end);
  return [...ended, ...active];
}

export function replaceVoiceAwards(guildId, periodType, periodKey, awards) {
  return updateVoiceAward(guildId, periodType, periodKey, awards);
}

export function listVoiceAwards(guildId) {
  return db.prepare('SELECT period_type, period_key, user_id, seconds FROM voice_awards WHERE guild_id = ?')
    .all(guildId);
}

export function listActiveVoiceSessions(guildId) {
  return db.prepare('SELECT * FROM voice_sessions WHERE guild_id = ?').all(guildId);
}

export function listRepRoleGrants(guildId, roleKind) {
  return db.prepare('SELECT * FROM rep_role_grants WHERE guild_id = ? AND role_kind = ?')
    .all(guildId, roleKind);
}

export function suspendRepRole(guildId, userId, roleKind, expiresAt = Date.now() + 24 * 60 * 60 * 1000) {
  db.prepare(`
    INSERT INTO rep_role_suspensions (guild_id, user_id, role_kind, expires_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, role_kind) DO UPDATE SET expires_at=excluded.expires_at
  `).run(guildId, userId, roleKind, expiresAt);
}

export function isRepRoleSuspended(guildId, userId, roleKind, now = Date.now()) {
  return Boolean(db.prepare(`
    SELECT 1 FROM rep_role_suspensions
    WHERE guild_id = ? AND user_id = ? AND role_kind = ? AND expires_at > ?
  `).get(guildId, userId, roleKind, now));
}

export function listExpiredRepRoleSuspensions(now = Date.now()) {
  return db.prepare('SELECT * FROM rep_role_suspensions WHERE expires_at <= ?').all(now);
}

export function deleteRepRoleSuspension(guildId, userId, roleKind) {
  db.prepare('DELETE FROM rep_role_suspensions WHERE guild_id = ? AND user_id = ? AND role_kind = ?')
    .run(guildId, userId, roleKind);
}

export function getGuardConfig(guildId) {
  const row = db.prepare('SELECT * FROM guard_config WHERE guild_id = ?').get(guildId);
  if (!row) return null;
  return {
    ...row,
    enabled: Boolean(row.enabled),
    channel_snapshot: JSON.parse(row.channel_snapshot || '{"channels":[],"categoryMap":{},"channelMap":{}}'),
    allowlist: JSON.parse(row.allowlist || '[]'),
    snapshot: row.snapshot_json ? JSON.parse(row.snapshot_json) : null,
  };
}

export function upsertGuardConfig(guildId, patch) {
  const current = getGuardConfig(guildId) ?? {
    enabled: false,
    server_name: null,
    vanity_code: null,
    channel_snapshot: { channels: [], categoryMap: {}, channelMap: {} },
    allowlist: [],
    snapshot: null,
  };
  const value = { ...current, ...patch };
  db.prepare(`
    INSERT INTO guard_config (guild_id, enabled, server_name, vanity_code, channel_snapshot, allowlist, snapshot_json, updated_at)
    VALUES (@guildId, @enabled, @serverName, @vanityCode, @channelSnapshot, @allowlist, @snapshotJson, @updatedAt)
    ON CONFLICT(guild_id) DO UPDATE SET
      enabled=excluded.enabled,
      server_name=excluded.server_name,
      vanity_code=excluded.vanity_code,
      channel_snapshot=excluded.channel_snapshot,
      allowlist=excluded.allowlist,
      snapshot_json=excluded.snapshot_json,
      updated_at=excluded.updated_at
  `).run({
    guildId,
    enabled: value.enabled ? 1 : 0,
    serverName: value.server_name,
    vanityCode: value.vanity_code,
    channelSnapshot: JSON.stringify(value.channel_snapshot),
    allowlist: JSON.stringify(value.allowlist),
    snapshotJson: value.snapshot ? JSON.stringify(value.snapshot) : null,
    updatedAt: Date.now(),
  });
  return getGuardConfig(guildId);
}

export function getVoiceAward(guildId, periodType) {
  return db.prepare('SELECT period_key FROM voice_period_runs WHERE guild_id = ? AND period_type = ?')
    .get(guildId, periodType)?.period_key ?? null;
}

export function updateVoiceAward(guildId, periodType, periodKey, awards) {
  db.transaction(() => {
    db.prepare('DELETE FROM voice_awards WHERE guild_id = ? AND period_type = ? AND period_key = ?')
      .run(guildId, periodType, periodKey);
    const insert = db.prepare(`
      INSERT INTO voice_awards (guild_id, period_type, period_key, user_id, seconds)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const award of awards) insert.run(guildId, periodType, periodKey, award.userId, award.seconds);
    db.prepare(`
      INSERT INTO voice_period_runs (guild_id, period_type, period_key) VALUES (?, ?, ?)
      ON CONFLICT(guild_id, period_type) DO UPDATE SET period_key=excluded.period_key
    `).run(guildId, periodType, periodKey);
  });
}

// --- Personal rep roles (additive) ---
const PERSONAL_CONFIG_DEFAULTS = Object.freeze({
  enabled: 1, anchor_role_id: null, allow_hoist: 1,
  allow_mentionable: 0, allow_icon: 1, max_shares: 10,
});
export function getPersonalRoleConfig(guildId) {
  return db.prepare('SELECT * FROM personal_role_config WHERE guild_id = ?').get(guildId) ?? null;
}
export function upsertPersonalRoleConfig(guildId, patch) {
  const value = { ...PERSONAL_CONFIG_DEFAULTS, ...(getPersonalRoleConfig(guildId) ?? {}), ...patch };
  db.prepare(`
    INSERT INTO personal_role_config (guild_id, enabled, anchor_role_id, allow_hoist, allow_mentionable, allow_icon, max_shares, updated_at)
    VALUES (@guildId, @enabled, @anchor, @hoist, @mentionable, @icon, @maxShares, @updatedAt)
    ON CONFLICT(guild_id) DO UPDATE SET enabled=excluded.enabled, anchor_role_id=excluded.anchor_role_id,
      allow_hoist=excluded.allow_hoist, allow_mentionable=excluded.allow_mentionable,
      allow_icon=excluded.allow_icon, max_shares=excluded.max_shares, updated_at=excluded.updated_at
  `).run({
    guildId, enabled: value.enabled ? 1 : 0, anchor: value.anchor_role_id ?? null,
    hoist: value.allow_hoist ? 1 : 0, mentionable: value.allow_mentionable ? 1 : 0,
    icon: value.allow_icon ? 1 : 0,
    maxShares: Math.min(100, Math.max(0, Math.trunc(Number(value.max_shares) || 0))),
    updatedAt: Date.now(),
  });
  return getPersonalRoleConfig(guildId);
}
export function getPersonalRole(guildId, userId) {
  return db.prepare('SELECT * FROM personal_roles WHERE guild_id = ? AND user_id = ?').get(guildId, userId) ?? null;
}
export function getPersonalRoleByRoleId(guildId, roleId) {
  return db.prepare('SELECT * FROM personal_roles WHERE guild_id = ? AND role_id = ?').get(guildId, roleId) ?? null;
}
export function listPersonalRoles(guildId) {
  return db.prepare('SELECT * FROM personal_roles WHERE guild_id = ?').all(guildId);
}
export function upsertPersonalRole(guildId, userId, patch) {
  const current = getPersonalRole(guildId, userId);
  const value = {
    role_id: null, name: null, color: null, color2: null, fg_exempt: 0, hoist: 0, mentionable: 0,
    icon_url: null, unicode_emoji: null, share_open: 0, active: 0, remove_after: null, retained_until: null,
    ...(current ?? {}), ...patch,
  };
  db.prepare(`
    INSERT INTO personal_roles (guild_id, user_id, role_id, name, color, color2, fg_exempt, hoist, mentionable, icon_url, unicode_emoji, share_open, active, remove_after, retained_until, created_at, updated_at)
    VALUES (@guildId, @userId, @roleId, @name, @color, @color2, @fgExempt, @hoist, @mentionable, @iconUrl, @emoji, @shareOpen, @active, @removeAfter, @retainedUntil, @createdAt, @updatedAt)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET role_id=excluded.role_id, name=excluded.name, color=excluded.color, color2=excluded.color2, fg_exempt=excluded.fg_exempt,
      hoist=excluded.hoist, mentionable=excluded.mentionable, icon_url=excluded.icon_url,
      unicode_emoji=excluded.unicode_emoji, share_open=excluded.share_open, active=excluded.active,
      remove_after=excluded.remove_after, retained_until=excluded.retained_until, updated_at=excluded.updated_at
  `).run({
    guildId, userId, roleId: value.role_id, name: value.name, color: value.color, color2: value.color2 ?? null, fgExempt: value.fg_exempt ? 1 : 0,
    hoist: value.hoist ? 1 : 0, mentionable: value.mentionable ? 1 : 0,
    iconUrl: value.icon_url, emoji: value.unicode_emoji,
    shareOpen: value.share_open ? 1 : 0, active: value.active ? 1 : 0,
    removeAfter: value.remove_after ?? null, retainedUntil: value.retained_until ?? null,
    createdAt: current?.created_at ?? Date.now(), updatedAt: Date.now(),
  });
  return getPersonalRole(guildId, userId);
}
export function deletePersonalRole(guildId, userId) {
  db.transaction(() => {
    db.prepare('DELETE FROM personal_role_shares WHERE guild_id = ? AND owner_id = ?').run(guildId, userId);
    db.prepare('DELETE FROM personal_role_auth WHERE guild_id = ? AND owner_id = ?').run(guildId, userId);
    db.prepare('DELETE FROM personal_roles WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
  });
}
export function listExpiredPersonalRoles(now = Date.now()) {
  return db.prepare('SELECT * FROM personal_roles WHERE active = 1 AND remove_after IS NOT NULL AND remove_after <= ?').all(now);
}
export function listPersonalShares(guildId, ownerId) {
  return db.prepare('SELECT * FROM personal_role_shares WHERE guild_id = ? AND owner_id = ? ORDER BY created_at').all(guildId, ownerId);
}
export function addPersonalShare(guildId, ownerId, userId) {
  db.prepare(`INSERT INTO personal_role_shares (guild_id, owner_id, user_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, owner_id, user_id) DO NOTHING`).run(guildId, ownerId, userId, Date.now());
  return listPersonalShares(guildId, ownerId);
}
export function removePersonalShare(guildId, ownerId, userId) {
  return db.prepare('DELETE FROM personal_role_shares WHERE guild_id = ? AND owner_id = ? AND user_id = ?')
    .run(guildId, ownerId, userId).changes > 0;
}
export function clearPersonalShares(guildId, ownerId) {
  db.prepare('DELETE FROM personal_role_shares WHERE guild_id = ? AND owner_id = ?').run(guildId, ownerId);
}
export function updatePersonalShare(guildId, ownerId, userId, patch) {
  const sets = [];
  const values = [];
  for (const key of ['remove_after', 'retained_until']) {
    if (key in patch) { sets.push(`${key} = ?`); values.push(patch[key] ?? null); }
  }
  if (!sets.length) return false;
  return db.prepare(`UPDATE personal_role_shares SET ${sets.join(', ')}
    WHERE guild_id = ? AND owner_id = ? AND user_id = ?`)
    .run(...values, guildId, ownerId, userId).changes > 0;
}
export function listPersonalSharesForUser(guildId, userId) {
  return db.prepare('SELECT * FROM personal_role_shares WHERE guild_id = ? AND user_id = ? ORDER BY created_at').all(guildId, userId);
}
export function listPersonalAuth(guildId, ownerId) {
  return db.prepare('SELECT * FROM personal_role_auth WHERE guild_id = ? AND owner_id = ? ORDER BY created_at').all(guildId, ownerId);
}
export function listPersonalAuthForUser(guildId, userId) {
  return db.prepare('SELECT * FROM personal_role_auth WHERE guild_id = ? AND user_id = ? ORDER BY created_at').all(guildId, userId);
}
export function addPersonalAuth(guildId, ownerId, userId) {
  db.prepare(`INSERT INTO personal_role_auth (guild_id, owner_id, user_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, owner_id, user_id) DO NOTHING`).run(guildId, ownerId, userId, Date.now());
  return listPersonalAuth(guildId, ownerId);
}
export function removePersonalAuth(guildId, ownerId, userId) {
  return db.prepare('DELETE FROM personal_role_auth WHERE guild_id = ? AND owner_id = ? AND user_id = ?')
    .run(guildId, ownerId, userId).changes > 0;
}
export function clearPersonalAuth(guildId, ownerId) {
  db.prepare('DELETE FROM personal_role_auth WHERE guild_id = ? AND owner_id = ?').run(guildId, ownerId);
}

// --- FG mains + activity (phase 3) ---
export function getFgMain(guildId, userId) {
  return db.prepare('SELECT owner_id FROM fg_mains WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId)?.owner_id ?? null;
}
export function setFgMain(guildId, userId, ownerId) {
  if (!ownerId) {
    db.prepare('DELETE FROM fg_mains WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
    return null;
  }
  db.prepare(`INSERT INTO fg_mains (guild_id, user_id, owner_id, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET owner_id=excluded.owner_id, updated_at=excluded.updated_at`)
    .run(guildId, userId, ownerId, Date.now());
  return ownerId;
}
export function clearFgMainsForOwner(guildId, ownerId) {
  return db.prepare('DELETE FROM fg_mains WHERE guild_id = ? AND owner_id = ?').run(guildId, ownerId).changes;
}
export function insertFgActivity({ guildId, userId, ownerId, roleId = null, roleName = null,
  kind, amount, at = Date.now(), dedupeKey = null }) {
  const info = db.prepare(`INSERT INTO fg_activity
    (guild_id, user_id, owner_id, role_id, role_name, kind, amount, at, dedupe_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(guildId, userId, ownerId, roleId, roleName, kind, Math.trunc(amount), at, dedupeKey);
  return info.changes > 0;
}
// Append-only event + materialized daily aggregate, one transaction.
// dayKey is the guild-timezone calendar day (YYYY-MM-DD) of `at`.
export function insertFgActivityAggregated(event, dayKey) {
  let inserted = false;
  db.transaction(() => {
    inserted = insertFgActivity(event);
    if (!inserted) return;
    db.prepare(`INSERT INTO fg_daily (guild_id, day_key, user_id, owner_id, kind, amount)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, day_key, user_id, owner_id, kind)
      DO UPDATE SET amount = amount + excluded.amount`)
      .run(event.guildId, dayKey, event.userId, event.ownerId, event.kind, Math.trunc(event.amount));
  });
  return inserted;
}
export function getFgActivityByDedupe(dedupeKey) {
  return db.prepare('SELECT * FROM fg_activity WHERE dedupe_key = ?').get(dedupeKey) ?? null;
}
export function listFgDaily(guildId, fromDayKey, toDayKey = '9999-12-31') {
  return db.prepare(`SELECT day_key, user_id, owner_id, kind, amount FROM fg_daily
    WHERE guild_id = ? AND day_key >= ? AND day_key <= ?`).all(guildId, fromDayKey, toDayKey);
}
// Raw events are pruned after retention while daily aggregates are
// permanent, so repair/drift must only rebuild the range raw events
// still cover. Rebuilding everything deleted permanent aggregates
// older than retention; drift compared pruned events against full
// aggregates and reported false drift forever after the first prune.
function fgRebuildFromDay(guildId, dayKeyFor) {
  const watermark = db.prepare(
    "SELECT value FROM tracking_meta WHERE key = 'fg_pruned_before'").get()?.value ?? null;
  if (watermark) {
    // Events on/before the watermark day may be partially pruned;
    // that day's aggregate is preserved as-is.
    const [y, m, d] = dayKeyFor(watermark).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  }
  const earliest = db.prepare(
    'SELECT MIN(at) AS at FROM fg_activity WHERE guild_id = ?').get(guildId)?.at ?? null;
  return earliest == null ? null : dayKeyFor(earliest);
}

export function rebuildFgDaily(guildId, dayKeyFor) {
  const fromDay = fgRebuildFromDay(guildId, dayKeyFor);
  if (!fromDay) return 0; // nothing raw left to rebuild from; keep aggregates
  const rows = db.prepare('SELECT * FROM fg_activity WHERE guild_id = ? ORDER BY at')
    .all(guildId)
    .filter((row) => dayKeyFor(row.at) >= fromDay);
  db.transaction(() => {
    db.prepare('DELETE FROM fg_daily WHERE guild_id = ? AND day_key >= ?').run(guildId, fromDay);
    const insert = db.prepare(`INSERT INTO fg_daily (guild_id, day_key, user_id, owner_id, kind, amount)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, day_key, user_id, owner_id, kind)
      DO UPDATE SET amount = amount + excluded.amount`);
    for (const row of rows) {
      insert.run(guildId, dayKeyFor(row.at), row.user_id, row.owner_id, row.kind, row.amount);
    }
  });
  return rows.length;
}

export function fgAggregateDrift(guildId, dayKeyFor = (at) => new Date(at).toISOString().slice(0, 10)) {
  const fromDay = fgRebuildFromDay(guildId, dayKeyFor);
  if (!fromDay) return [];
  const bucket = (dayKey, userId, ownerId, kind) => `${dayKey}|${userId}|${ownerId}|${kind}`;
  const events = new Map();
  for (const row of db.prepare('SELECT * FROM fg_activity WHERE guild_id = ?').all(guildId)) {
    const dayKey = dayKeyFor(row.at);
    if (dayKey < fromDay) continue;
    const key = bucket(dayKey, row.user_id, row.owner_id, row.kind);
    events.set(key, (events.get(key) ?? 0) + row.amount);
  }
  const daily = new Map();
  for (const row of db.prepare(
    'SELECT * FROM fg_daily WHERE guild_id = ? AND day_key >= ?').all(guildId, fromDay)) {
    daily.set(bucket(row.day_key, row.user_id, row.owner_id, row.kind), row.amount);
  }
  const drift = [];
  for (const key of new Set([...events.keys(), ...daily.keys()])) {
    const eventTotal = events.get(key) ?? 0;
    const dailyTotal = daily.get(key) ?? 0;
    if (eventTotal === dailyTotal) continue;
    const [dayKey, userId, ownerId, kind] = key.split('|');
    drift.push({ kind, dayKey, userId, ownerId, events: eventTotal, daily: dailyTotal });
  }
  return drift;
}

export function pruneFgActivity(olderThanMs, now = Date.now()) {
  // Raw events compact after retention; daily aggregates are permanent.
  // Dedupe keys live on raw rows, so retention bounds dedupe memory.
  const cutoff = now - olderThanMs;
  const changes = db.prepare('DELETE FROM fg_activity WHERE at < ?').run(cutoff).changes;
  db.prepare(`INSERT INTO tracking_meta (key, value) VALUES ('fg_pruned_before', ?)
    ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`).run(cutoff);
  return changes;
}

export function insertTagEvent({ guildId, userId, event, at = Date.now(), dedupeKey = null, details = null }) {
  const info = db.prepare(`INSERT INTO tag_events (guild_id, user_id, event, at, dedupe_key, details_json)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(guildId, userId, event, at, dedupeKey, details ? JSON.stringify(details) : null);
  return info.changes > 0;
}
export function listTagEvents(guildId, userId = null) {
  return userId
    ? db.prepare('SELECT * FROM tag_events WHERE guild_id = ? AND user_id = ? ORDER BY at, id').all(guildId, userId)
    : db.prepare('SELECT * FROM tag_events WHERE guild_id = ? ORDER BY at, id').all(guildId);
}
export function listFgActivity(guildId, start, end) {
  return db.prepare(`SELECT user_id, owner_id, role_id, role_name, kind, amount, at
    FROM fg_activity WHERE guild_id = ? AND at >= ? AND at < ?`).all(guildId, start, end);
}

// --- Server icon cycler (additive) ---
export function getIconConfig(guildId) {
  return db.prepare('SELECT * FROM icon_config WHERE guild_id = ?').get(guildId) ?? null;
}
export function upsertIconConfig(guildId, patch) {
  const value = {
    enabled: 0, interval_minutes: 30, current_index: -1, next_run_at: null,
    ...(getIconConfig(guildId) ?? {}), ...patch,
  };
  db.prepare(`
    INSERT INTO icon_config (guild_id, enabled, interval_minutes, current_index, next_run_at, updated_at)
    VALUES (@guildId, @enabled, @interval, @idx, @nextRun, @updatedAt)
    ON CONFLICT(guild_id) DO UPDATE SET enabled=excluded.enabled, interval_minutes=excluded.interval_minutes,
      current_index=excluded.current_index, next_run_at=excluded.next_run_at, updated_at=excluded.updated_at
  `).run({
    guildId, enabled: value.enabled ? 1 : 0,
    interval: Math.max(5, Math.trunc(Number(value.interval_minutes) || 30)),
    idx: Math.trunc(Number(value.current_index) ?? -1),
    nextRun: value.next_run_at ?? null, updatedAt: Date.now(),
  });
  return getIconConfig(guildId);
}
export function listDueIconConfigs(now = Date.now()) {
  return db.prepare('SELECT * FROM icon_config WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?').all(now);
}
export function addIconImage(guildId, { name, mime, fileName, size, addedBy }) {
  db.prepare('INSERT INTO icon_images (guild_id, name, mime, file_name, size, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(guildId, name, mime, fileName, size, addedBy ?? null, Date.now());
  return db.prepare('SELECT * FROM icon_images WHERE guild_id = ? ORDER BY id DESC LIMIT 1').get(guildId);
}
export function listIconImages(guildId) {
  return db.prepare('SELECT * FROM icon_images WHERE guild_id = ? ORDER BY id').all(guildId);
}
export function getIconImage(guildId, id) {
  return db.prepare('SELECT * FROM icon_images WHERE guild_id = ? AND id = ?').get(guildId, id) ?? null;
}
export function deleteIconImage(guildId, id) {
  return db.prepare('DELETE FROM icon_images WHERE guild_id = ? AND id = ?').run(guildId, id).changes > 0;
}
export function clearIconImages(guildId) {
  db.prepare('DELETE FROM icon_images WHERE guild_id = ?').run(guildId);
}

// --- Phase 2: generic per-guild settings + helpers ---
export function getGuildSetting(guildId, key, fallback = null) {
  const row = db.prepare('SELECT value_json FROM guild_settings WHERE guild_id = ? AND key = ?').get(guildId, key);
  if (!row) return fallback;
  try { return JSON.parse(row.value_json); } catch { return fallback; }
}
export function setGuildSetting(guildId, key, value) {
  db.prepare(`INSERT INTO guild_settings (guild_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`)
    .run(guildId, key, JSON.stringify(value), Date.now());
  return value;
}
export function listGuildSettings(guildId) {
  const out = {};
  for (const row of db.prepare('SELECT key, value_json FROM guild_settings WHERE guild_id = ?').all(guildId)) {
    try { out[row.key] = JSON.parse(row.value_json); } catch {}
  }
  return out;
}
export function listTagMembers(guildId) {
  return db.prepare('SELECT * FROM guild_tag_member WHERE guild_id = ?').all(guildId);
}
export function listAllPersonalRoles() {
  return db.prepare('SELECT * FROM personal_roles').all();
}
export function listAllPersonalShares(guildId = null) {
  return guildId
    ? db.prepare('SELECT * FROM personal_role_shares WHERE guild_id = ?').all(guildId)
    : db.prepare('SELECT * FROM personal_role_shares').all();
}
export function deleteSharesForUser(guildId, userId) {
  return db.prepare('DELETE FROM personal_role_shares WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes;
}
export function getCooldown(guildId, userId, action) {
  return db.prepare('SELECT last_at FROM personal_role_cooldowns WHERE guild_id = ? AND user_id = ? AND action = ?')
    .get(guildId, userId, action)?.last_at ?? null;
}
export function setCooldown(guildId, userId, action, at = Date.now()) {
  db.prepare(`INSERT INTO personal_role_cooldowns (guild_id, user_id, action, last_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, action) DO UPDATE SET last_at=excluded.last_at`).run(guildId, userId, action, at);
}
export function getMilestoneGrant(guildId, userId, days) {
  return db.prepare('SELECT * FROM milestone_grants WHERE guild_id = ? AND user_id = ? AND milestone_days = ?')
    .get(guildId, userId, days) ?? null;
}
export function setMilestoneGrant(guildId, userId, days, roleId) {
  db.prepare(`INSERT INTO milestone_grants (guild_id, user_id, milestone_days, role_id, granted_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, milestone_days) DO UPDATE SET role_id=excluded.role_id, granted_at=excluded.granted_at`)
    .run(guildId, userId, days, roleId ?? null, Date.now());
}
export function deleteMilestoneGrant(guildId, userId, days) {
  db.prepare('DELETE FROM milestone_grants WHERE guild_id = ? AND user_id = ? AND milestone_days = ?').run(guildId, userId, days);
}
export function listMilestoneGrants(guildId, userId = null) {
  return userId
    ? db.prepare('SELECT * FROM milestone_grants WHERE guild_id = ? AND user_id = ?').all(guildId, userId)
    : db.prepare('SELECT * FROM milestone_grants WHERE guild_id = ?').all(guildId);
}
// --- Deleted-role cache (phase 7 add-on) ---
export function insertDeletedRole({ guildId, roleId, name, snapshot, source = 'deleted', deletedBy = null, deletedAt = Date.now() }) {
  db.prepare(`INSERT INTO deleted_roles
    (guild_id, role_id, name, snapshot_json, source, deleted_by, deleted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(guildId, roleId, name ?? null, JSON.stringify(snapshot), source, deletedBy, deletedAt);
  return db.prepare('SELECT last_insert_rowid() AS id').get().id;
}
function parseDeletedRole(row) {
  if (!row) return null;
  let snapshot = {};
  try { snapshot = JSON.parse(row.snapshot_json); } catch {}
  return { ...row, snapshot };
}
export function getDeletedRole(guildId, id) {
  return parseDeletedRole(db.prepare(
    'SELECT * FROM deleted_roles WHERE guild_id = ? AND id = ?').get(guildId, id));
}
export function listDeletedRoles(guildId, { includeRestored = false, limit = 200 } = {}) {
  const rows = includeRestored
    ? db.prepare('SELECT * FROM deleted_roles WHERE guild_id = ? ORDER BY deleted_at DESC LIMIT ?').all(guildId, limit)
    : db.prepare('SELECT * FROM deleted_roles WHERE guild_id = ? AND restored_at IS NULL ORDER BY deleted_at DESC LIMIT ?').all(guildId, limit);
  return rows.map(parseDeletedRole);
}
export function findDeletedRole(guildId, query) {
  const value = String(query ?? '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const byId = getDeletedRole(guildId, Number(value));
    if (byId) return byId;
    const byRoleId = db.prepare(`SELECT * FROM deleted_roles
      WHERE guild_id = ? AND role_id = ? ORDER BY deleted_at DESC LIMIT 1`).get(guildId, value);
    if (byRoleId) return parseDeletedRole(byRoleId);
  }
  const byName = db.prepare(`SELECT * FROM deleted_roles
    WHERE guild_id = ? AND lower(name) = lower(?) AND restored_at IS NULL
    ORDER BY deleted_at DESC LIMIT 1`).get(guildId, value);
  return parseDeletedRole(byName);
}
export function markDeletedRoleRestored(id, { restoredRoleId, restoredBy, restoredAt = Date.now() }) {
  return db.prepare(`UPDATE deleted_roles
    SET restored_at = ?, restored_role_id = ?, restored_by = ?
    WHERE id = ? AND restored_at IS NULL`)
    .run(restoredAt, restoredRoleId ?? null, restoredBy ?? null, id).changes > 0;
}
export function pruneDeletedRoles(guildId, { retentionDays = 90, cap = 200, now = Date.now() } = {}) {
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  let removed = db.prepare(
    'DELETE FROM deleted_roles WHERE guild_id = ? AND deleted_at < ?')
    .run(guildId, cutoff).changes;
  const rows = db.prepare(
    'SELECT id FROM deleted_roles WHERE guild_id = ? ORDER BY deleted_at DESC').all(guildId);
  for (const row of rows.slice(cap)) {
    removed += db.prepare('DELETE FROM deleted_roles WHERE id = ?').run(row.id).changes;
  }
  return removed;
}
export function countDeletedRoles(guildId) {
  const row = db.prepare(`SELECT COUNT(*) AS total,
    SUM(CASE WHEN restored_at IS NULL THEN 1 ELSE 0 END) AS unrestored
    FROM deleted_roles WHERE guild_id = ?`).get(guildId);
  return { total: row?.total ?? 0, unrestored: row?.unrestored ?? 0 };
}

export function exportDatabaseBytes() {
  flushDatabase();
  return Buffer.from(sqlite.export());
}
export function replaceDatabaseBytes(bytes) {
  const header = Buffer.from(bytes).subarray(0, 16).toString('utf8');
  if (!header.startsWith('SQLite format 3')) throw new Error('That backup is not a SQLite database.');
  const candidate = new SQL.Database(new Uint8Array(bytes));
  try {
    const tables = candidate.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='guild_tag_config'");
    if (!tables.length || !tables[0].values.length) throw new Error('That backup does not look like a bot database.');
  } finally { candidate.close(); }
  const previous = sqlite;
  sqlite = new SQL.Database(new Uint8Array(bytes));
  try { previous.close(); } catch {}
  // A backup from before phase 12 has no protected-role tables, and a
  // backup from before phase 14 may still carry the removed assistant
  // module's tables/settings/logs — purge those on restore too.
  ensureGuardTables();
  purgeRemovedAssistantData();
  dirty = true;
  flushDatabase();
}

export function insertBotLog({ guildId = null, category, action, actorId = null, actorLabel = null,
  targetId = null, targetLabel = null, summary, details = null, createdAt = Date.now() }) {
  db.prepare(`INSERT INTO bot_logs (guild_id, category, action, actor_id, actor_label, target_id, target_label, summary, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(guildId, category, action, actorId, actorLabel, targetId, targetLabel, summary,
      details ? JSON.stringify(details) : null, createdAt);
  return db.prepare('SELECT last_insert_rowid() AS id').get().id;
}
export function listBotLogs(guildId, { category = null, limit = 10, offset = 0 } = {}) {
  const where = category ? 'guild_id = ? AND category = ?' : 'guild_id = ?';
  const args = category ? [guildId, category] : [guildId];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM bot_logs WHERE ${where}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM bot_logs WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, Math.min(50, Math.max(1, limit)), Math.max(0, offset));
  return { rows, total };
}
export function pruneBotLogs(olderThanMs, now = Date.now()) {
  return db.prepare('DELETE FROM bot_logs WHERE created_at < ?').run(now - olderThanMs).changes;
}
export function countBotLogs(guildId) {
  return db.prepare('SELECT COUNT(*) AS n FROM bot_logs WHERE guild_id = ?').get(guildId).n;
}

// --- Phase 12: protected roles, role blacklist, guard offences, log webhook ---
export function listProtectedRoles(guildId) {
  return db.prepare(
    'SELECT * FROM protected_roles WHERE guild_id = ? ORDER BY created_at, role_id',
  ).all(guildId);
}
export function isProtectedRole(guildId, roleId) {
  return Boolean(db.prepare(
    'SELECT 1 AS x FROM protected_roles WHERE guild_id = ? AND role_id = ?',
  ).get(guildId, roleId));
}
export function addProtectedRole(guildId, roleId, addedBy = null) {
  return db.prepare(`INSERT OR IGNORE INTO protected_roles
    (guild_id, role_id, added_by, created_at) VALUES (?, ?, ?, ?)`)
    .run(guildId, roleId, addedBy, Date.now()).changes > 0;
}
export function removeProtectedRole(guildId, roleId) {
  return db.prepare('DELETE FROM protected_roles WHERE guild_id = ? AND role_id = ?')
    .run(guildId, roleId).changes > 0;
}

export function isRoleBlacklisted(guildId, userId, roleId) {
  return Boolean(db.prepare(
    'SELECT 1 AS x FROM role_blacklist WHERE guild_id = ? AND user_id = ? AND role_id = ?',
  ).get(guildId, userId, roleId));
}
export function addRoleBlacklist(guildId, userId, roleId, addedBy = null) {
  return db.prepare(`INSERT OR IGNORE INTO role_blacklist
    (guild_id, user_id, role_id, added_by, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(guildId, userId, roleId, addedBy, Date.now()).changes > 0;
}
export function removeRoleBlacklist(guildId, userId, roleId) {
  return db.prepare(
    'DELETE FROM role_blacklist WHERE guild_id = ? AND user_id = ? AND role_id = ?',
  ).run(guildId, userId, roleId).changes > 0;
}
export function listRoleBlacklist(guildId, { limit = 10, offset = 0 } = {}) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM role_blacklist WHERE guild_id = ?')
    .get(guildId).n;
  const rows = db.prepare(`SELECT * FROM role_blacklist WHERE guild_id = ?
    ORDER BY created_at, user_id, role_id LIMIT ? OFFSET ?`)
    .all(guildId, Math.min(100, Math.max(1, limit)), Math.max(0, offset));
  return { rows, total };
}
export function countRoleBlacklist(guildId) {
  return db.prepare('SELECT COUNT(*) AS n FROM role_blacklist WHERE guild_id = ?')
    .get(guildId).n;
}

// One offence per unauthorized assignment event (not per role). Returns
// the new total so the log can flag repeat offenders at 3+.
export function recordGuardOffence(guildId, userId, now = Date.now()) {
  db.prepare(`INSERT INTO guard_offences (guild_id, user_id, count, last_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET
      count = count + 1, last_at = excluded.last_at`)
    .run(guildId, userId, now);
  return getGuardOffenceCount(guildId, userId);
}
export function getGuardOffenceCount(guildId, userId) {
  return db.prepare(
    'SELECT count FROM guard_offences WHERE guild_id = ? AND user_id = ?',
  ).get(guildId, userId)?.count ?? 0;
}
export function listGuardOffences(guildId, { minCount = 3 } = {}) {
  return db.prepare(`SELECT * FROM guard_offences
    WHERE guild_id = ? AND count >= ? ORDER BY count DESC, last_at DESC`)
    .all(guildId, minCount);
}

// Cached "<bot name> Logs" webhook for the guild's log channel. The
// token is a secret: it is only ever read back to construct the webhook
// client, never logged or exported.
export function getLogWebhookCache(guildId) {
  return db.prepare('SELECT * FROM log_webhooks WHERE guild_id = ?').get(guildId) ?? null;
}
export function setLogWebhookCache(guildId, { channelId, webhookId, webhookToken = null, name = null }) {
  db.prepare(`INSERT INTO log_webhooks
      (guild_id, channel_id, webhook_id, webhook_token, name, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET
      channel_id = excluded.channel_id, webhook_id = excluded.webhook_id,
      webhook_token = excluded.webhook_token, name = excluded.name,
      updated_at = excluded.updated_at`)
    .run(guildId, channelId, webhookId, webhookToken, name, Date.now());
  return getLogWebhookCache(guildId);
}
export function deleteLogWebhookCache(guildId) {
  return db.prepare('DELETE FROM log_webhooks WHERE guild_id = ?').run(guildId).changes > 0;
}
