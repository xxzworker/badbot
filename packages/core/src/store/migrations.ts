import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "./db.js";

export interface Migration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

/**
 * Ordered, append-only list. Every migration after the first only ever adds to
 * or reshapes the schema; existing rows must survive an upgrade.
 */
export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    up(db) {
      db.exec(`
        CREATE TABLE bots (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT 'local',
          name TEXT NOT NULL,
          config_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_bots_user ON bots (user_id);

        CREATE TABLE timers (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'local',
          bot_id TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          note TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'fired', 'cancelled', 'failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          repeat_ms INTEGER,
          max_runs INTEGER,
          runs INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_timers_status_due ON timers (status, due_at);
        CREATE INDEX idx_timers_user_bot ON timers (user_id, bot_id);

        CREATE TABLE jobs (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'local',
          bot_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'unknown')),
          progress REAL,
          spec_json TEXT NOT NULL,
          log_path TEXT,
          exit_code INTEGER,
          owner_token TEXT,
          started_at INTEGER,
          ended_at INTEGER,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_jobs_user_bot ON jobs (user_id, bot_id);
        CREATE INDEX idx_jobs_user_status ON jobs (user_id, status);

        CREATE TABLE requests (
          user_id TEXT NOT NULL DEFAULT 'local',
          bot_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'done')),
          receipt_json TEXT,
          run_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, bot_id, request_id)
        );

        CREATE TABLE approvals (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'local',
          bot_id TEXT NOT NULL,
          command TEXT NOT NULL,
          reason TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'allow', 'deny', 'timeout')),
          created_at INTEGER NOT NULL,
          resolved_at INTEGER,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_approvals_user_status_created ON approvals (user_id, status, created_at);
      `);
    },
  },
  {
    version: 2,
    name: "owner_auth_settings_bots_usage",
    up(db) {
      db.exec(`
        CREATE TABLE owner (
          user_id TEXT PRIMARY KEY,
          password_hash TEXT NOT NULL,
          display_name TEXT NOT NULL,
          avatar TEXT,
          about_me TEXT NOT NULL DEFAULT '',
          preferences_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE auth_sessions (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'owner',
          token_hash TEXT NOT NULL UNIQUE,
          label TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          ip TEXT,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_auth_sessions_token_hash ON auth_sessions (token_hash);
        CREATE INDEX idx_auth_sessions_user_expires ON auth_sessions (user_id, expires_at);

        CREATE TABLE api_tokens (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'owner',
          token_hash TEXT NOT NULL UNIQUE,
          label TEXT NOT NULL,
          prefix TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_api_tokens_token_hash ON api_tokens (token_hash);

        CREATE TABLE settings (
          user_id TEXT NOT NULL DEFAULT 'owner',
          key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          PRIMARY KEY (user_id, key)
        );

        CREATE TABLE usage (
          user_id TEXT NOT NULL DEFAULT 'owner',
          date TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          model TEXT NOT NULL,
          turns INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL NOT NULL DEFAULT 0,
          PRIMARY KEY (user_id, date, bot_id, model)
        );
        CREATE INDEX idx_usage_user_date ON usage (user_id, date);

        CREATE TABLE bots_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT 'owner',
          name TEXT NOT NULL,
          avatar TEXT,
          persona TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT 'deepseek/deepseek-flash',
          busy_mode TEXT NOT NULL DEFAULT 'steer'
            CHECK (busy_mode IN ('steer', 'queue', 'interrupt')),
          quiet_hours_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO bots_new (id, user_id, name, persona, created_at, updated_at)
        SELECT id,
               CASE WHEN user_id = 'local' THEN 'owner' ELSE user_id END,
               name,
               '',
               created_at,
               created_at
        FROM bots;
        DROP TABLE bots;
        ALTER TABLE bots_new RENAME TO bots;
        CREATE INDEX idx_bots_user ON bots (user_id);
      `);
    },
  },
  {
    version: 3,
    name: "memories_and_search",
    up(db) {
      db.exec(`
        CREATE TABLE memories (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT 'owner',
          scope TEXT NOT NULL CHECK (scope IN ('user', 'bot')),
          bot_id TEXT,
          text TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('user_said', 'inferred', 'manual')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          CHECK (
            (scope = 'user' AND bot_id IS NULL) OR
            (scope = 'bot' AND bot_id IS NOT NULL)
          )
        );
        CREATE INDEX idx_memories_user_scope ON memories (user_id, scope, bot_id);
        CREATE INDEX idx_memories_user_created ON memories (user_id, created_at);

        CREATE TABLE search_messages (
          user_id TEXT NOT NULL DEFAULT 'owner',
          bot_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          body TEXT NOT NULL,
          tokens TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
          PRIMARY KEY (user_id, bot_id, message_id)
        );
        CREATE INDEX idx_search_messages_bot_created ON search_messages (bot_id, created_at DESC);
      `);
    },
  },
  {
    version: 4,
    name: "bot_capabilities",
    up(db) {
      // JSON BotCapabilities; NULL = DEFAULT_CAPABILITIES
      db.exec("ALTER TABLE bots ADD COLUMN capabilities_json TEXT");
    },
  },
  {
    version: 5,
    name: "rooms",
    up(db) {
      db.exec(`
        CREATE TABLE rooms (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'owner',
          name TEXT NOT NULL,
          avatar TEXT,
          member_ids_json TEXT NOT NULL,
          admin_id TEXT NOT NULL,
          topic TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_rooms_user ON rooms (user_id);

        CREATE TABLE room_messages (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'owner',
          room_id TEXT NOT NULL,
          author_bot_id TEXT NOT NULL DEFAULT '',
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
          text TEXT NOT NULL,
          attachments_json TEXT,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_room_messages_room_created
          ON room_messages (user_id, room_id, created_at, id);
      `);
    },
  },
  {
    version: 6,
    name: "search_messages_room_id",
    up(db) {
      db.exec(`
        ALTER TABLE search_messages ADD COLUMN room_id TEXT;
        CREATE INDEX idx_search_messages_room ON search_messages (room_id, created_at DESC);
      `);
    },
  },
  {
    version: 7,
    name: "inbox",
    up(db) {
      // Durable inbox for direct-chat user messages: the row exists before the
      // message is handed to pi, so a crash can neither drop a queued message
      // nor hide a turn that was killed mid-flight.
      db.exec(`
        CREATE TABLE inbox (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'owner',
          bot_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('user')),
          text TEXT NOT NULL,
          attachments_json TEXT,
          client_id TEXT,
          origin TEXT,
          status TEXT NOT NULL CHECK (
            status IN ('queued', 'running', 'done', 'failed', 'interrupted')
          ),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_inbox_user_bot_status_created
          ON inbox (user_id, bot_id, status, created_at);
      `);
    },
  },
  {
    version: 8,
    name: "room_cursors",
    up(db) {
      db.exec(`
        CREATE TABLE room_cursors (
          user_id TEXT NOT NULL DEFAULT 'owner',
          room_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          message_created_at INTEGER NOT NULL,
          message_id TEXT NOT NULL,
          PRIMARY KEY (user_id, room_id, bot_id)
        );
      `);
    },
  },
  {
    version: 9,
    name: "inbox_sending_status",
    up(db) {
      // A prompt can append to pi's JSONL before the SQLite row is settled.
      // Keep an explicit pre-prompt marker so restart recovery can deduplicate
      // that narrow crash window instead of replaying the user message.
      db.exec(`
        ALTER TABLE inbox RENAME TO inbox_before_sending;
        CREATE TABLE inbox (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'owner',
          bot_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('user')),
          text TEXT NOT NULL,
          attachments_json TEXT,
          client_id TEXT,
          origin TEXT,
          status TEXT NOT NULL CHECK (
            status IN ('queued', 'sending', 'running', 'done', 'failed', 'interrupted')
          ),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, id)
        );
        INSERT INTO inbox
          (id, user_id, bot_id, kind, text, attachments_json, client_id, origin,
           status, created_at, updated_at)
        SELECT id, user_id, bot_id, kind, text, attachments_json, client_id, origin,
               status, created_at, updated_at
        FROM inbox_before_sending;
        DROP TABLE inbox_before_sending;
        CREATE INDEX idx_inbox_user_bot_status_created
          ON inbox (user_id, bot_id, status, created_at);
      `);
    },
  },
  {
    version: 10,
    name: "remote_hosts_and_bot_machine",
    up(db) {
      db.exec(`
        CREATE TABLE hosts (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'owner',
          name TEXT NOT NULL,
          host TEXT NOT NULL,
          port INTEGER NOT NULL DEFAULT 22,
          user_name TEXT NOT NULL,
          dir TEXT NOT NULL DEFAULT '~',
          has_own_key INTEGER NOT NULL DEFAULT 0 CHECK (has_own_key IN (0, 1)),
          status TEXT NOT NULL DEFAULT 'unknown'
            CHECK (status IN ('unknown', 'ok', 'error')),
          error TEXT,
          fingerprint TEXT,
          last_checked_at INTEGER,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_hosts_user ON hosts (user_id);
        ALTER TABLE bots ADD COLUMN machine TEXT;
      `);
    },
  },
  {
    version: 11,
    name: "usage_cache_write_tokens",
    up(db) {
      db.exec("ALTER TABLE usage ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;");
    },
  },
  {
    version: 12,
    name: "timer_days_and_paused",
    up(db) {
      // days: comma-separated weekday set (1 = Monday); NULL = interval repeat
      // paused: owner paused the timer; it stays pending but is skipped
      db.exec(`
        ALTER TABLE timers ADD COLUMN days TEXT;
        ALTER TABLE timers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 13,
    name: "timer_last_fired_at",
    up(db) {
      db.exec("ALTER TABLE timers ADD COLUMN last_fired_at INTEGER;");
    },
  },
  {
    version: 14,
    name: "bot_context_budget",
    up(db) {
      // NULL = the server's PIBOT_CONTEXT_BUDGET; 0 = the model's full window
      db.exec("ALTER TABLE bots ADD COLUMN context_budget_tokens INTEGER;");
    },
  },
  {
    version: 15,
    name: "timer_last_error",
    up(db) {
      db.exec(`
        ALTER TABLE timers ADD COLUMN last_error TEXT;
        ALTER TABLE timers ADD COLUMN last_error_at INTEGER;
      `);
    },
  },
  {
    version: 16,
    name: "room_private_cursors",
    up(db) {
      // The last private-chat message each room member was handed, so the room session
      // gets only what is new in the owner's direct chat with that bot.
      db.exec(`
        CREATE TABLE room_private_cursors (
          user_id TEXT NOT NULL DEFAULT 'owner',
          room_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          message_created_at INTEGER NOT NULL,
          message_id TEXT NOT NULL,
          PRIMARY KEY (user_id, room_id, bot_id)
        );
      `);
    },
  },
  {
    version: 17,
    name: "default_model_opencode_go",
    up(db) {
      // The first-run bot used to be seeded with DeepSeek's own catalog id. The owner
      // runs opencode-go, so move bots that never left that default; a bot pointed at
      // any other model is untouched.
      db.exec(
        "UPDATE bots SET model = 'opencode-go/deepseek-v4.1-flash' " +
          "WHERE model IN ('deepseek/deepseek-flash', 'deepseek-flash');",
      );
    },
  },
  {
    version: 18,
    name: "room_runtime_state",
    up(db) {
      // Who is speaking, who is queued, and the relay cap — so a crash can resume drain
      // without making the interrupted speaker talk twice.
      db.exec(`
        CREATE TABLE room_runtime_state (
          user_id TEXT NOT NULL DEFAULT 'owner',
          room_id TEXT NOT NULL,
          speaking_bot_id TEXT,
          queue_json TEXT NOT NULL,
          paused INTEGER NOT NULL,
          relay_used INTEGER NOT NULL,
          round INTEGER NOT NULL,
          follow_ups_json TEXT NOT NULL,
          speak_after_created_at INTEGER,
          speak_after_id TEXT,
          PRIMARY KEY (user_id, room_id)
        );
      `);
    },
  },
  {
    version: 19,
    name: "timer_name_last_result",
    up(db) {
      db.exec("ALTER TABLE timers ADD COLUMN name TEXT;");
      db.exec("ALTER TABLE timers ADD COLUMN last_result TEXT;");
    },
  },
  {
    version: 20,
    name: "memory_kind_author",
    up(db) {
      // Journals are dated history that ages out of the prompt; author_bot_id records which
      // assistant wrote a shared entry. Old rows stay notes with no author.
      db.exec(
        "ALTER TABLE memories ADD COLUMN kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'journal'));",
      );
      db.exec("ALTER TABLE memories ADD COLUMN author_bot_id TEXT;");
      db.exec(
        "CREATE INDEX idx_memories_user_kind_created ON memories (user_id, kind, created_at);",
      );
    },
  },
  {
    // Reaction rows stay when their message disappears from a transcript: message ids are
    // never reused, so an orphan is dead weight only until the next reset.
    version: 21,
    name: "message_reactions",
    up(db) {
      db.exec(`
        CREATE TABLE message_reactions (
          user_id TEXT NOT NULL DEFAULT 'owner',
          bot_id TEXT,
          room_id TEXT,
          message_id TEXT NOT NULL,
          emoji TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, message_id, emoji),
          CHECK ((bot_id IS NULL) <> (room_id IS NULL))
        );
      `);
    },
  },
  {
    // A group turn's tool steps used to live in memory only, so a restart lost them and history
    // came back without any. They belong to the assistant message that ran them, like a private
    // chat's steps belong to their bubble.
    version: 22,
    name: "room_tool_calls",
    up(db) {
      db.exec(`
        CREATE TABLE room_tool_calls (
          user_id TEXT NOT NULL DEFAULT 'owner',
          room_id TEXT NOT NULL,
          id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          name TEXT NOT NULL,
          class TEXT NOT NULL,
          summary TEXT NOT NULL,
          intent TEXT,
          status TEXT NOT NULL,
          output TEXT,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          PRIMARY KEY (user_id, room_id, id)
        );
        CREATE INDEX idx_room_tool_calls_message
          ON room_tool_calls (user_id, room_id, message_id, started_at);
      `);
    },
  },
  {
    version: 23,
    name: "bot_thinking_level",
    up(db) {
      // NULL = follow ModelSettings.thinkingLevel
      db.exec("ALTER TABLE bots ADD COLUMN thinking_level TEXT;");
    },
  },
  {
    version: 24,
    name: "room_runtime_speakers",
    up(db) {
      // Several members' turns can run at once (a long turn no longer holds the room), so the
      // one speaker column becomes a list. A saved speaker is carried over.
      db.exec(`
        ALTER TABLE room_runtime_state ADD COLUMN speakers_json TEXT NOT NULL DEFAULT '[]';
        UPDATE room_runtime_state
          SET speakers_json = json_array(
            CASE WHEN speak_after_id IS NULL OR speak_after_created_at IS NULL
              THEN json_object('botId', speaking_bot_id)
              ELSE json_object('botId', speaking_bot_id, 'speakAfter',
                json_object('createdAt', speak_after_created_at, 'id', speak_after_id))
            END)
          WHERE speaking_bot_id IS NOT NULL AND speaking_bot_id <> '';
        ALTER TABLE room_runtime_state DROP COLUMN speaking_bot_id;
        ALTER TABLE room_runtime_state DROP COLUMN speak_after_created_at;
        ALTER TABLE room_runtime_state DROP COLUMN speak_after_id;
      `);
    },
  },
  {
    version: 25,
    name: "job_delivered_at",
    up(db) {
      // A finished job's result is owed to its bot until it was handed over; a restart in between
      // delivers it on the next start. Jobs that ended before this column existed were delivered.
      db.exec(`
        ALTER TABLE jobs ADD COLUMN delivered_at INTEGER;
        UPDATE jobs SET delivered_at = COALESCE(ended_at, started_at, 0) WHERE status <> 'running';
      `);
    },
  },
  {
    version: 26,
    name: "owner_cards",
    up(db) {
      // ask_user and request_secret cards end the bot's turn and wait here for the owner, across
      // reloads and restarts. payload_json: the question and options, or the key name, reason and
      // site. A secret's value is never stored here.
      db.exec(`
        CREATE TABLE owner_cards (
          id TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'local',
          kind TEXT NOT NULL CHECK (kind IN ('ask', 'secret')),
          bot_id TEXT NOT NULL,
          room_id TEXT,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'skipped', 'provided', 'cancelled')),
          answer TEXT,
          created_at INTEGER NOT NULL,
          resolved_at INTEGER,
          PRIMARY KEY (user_id, id)
        );
        CREATE INDEX idx_owner_cards_user_status ON owner_cards (user_id, status, created_at);
      `);
    },
  },
  {
    version: 27,
    name: "room_message_client_identity",
    up(db) {
      db.exec("ALTER TABLE room_messages ADD COLUMN client_id TEXT");
    },
  },
  {
    version: 28,
    name: "channel_inbound_receipts",
    up(db) {
      // Keep only identities after inbox retention expires; existing transcripts need no backfill.
      db.exec(`
        CREATE TABLE channel_inbound_receipts (
          user_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          PRIMARY KEY (user_id, message_id)
        );
      `);
    },
  },
  {
    version: 29,
    name: "conversation_reactions",
    up(db) {
      // Pi message ids are unique within a session, not across conversations.
      db.exec(`
        ALTER TABLE message_reactions RENAME TO message_reactions_legacy;
        CREATE TABLE message_reactions (
          user_id TEXT NOT NULL DEFAULT 'owner',
          bot_id TEXT,
          room_id TEXT,
          message_id TEXT NOT NULL,
          emoji TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          CHECK ((bot_id IS NULL) <> (room_id IS NULL))
        );
        INSERT INTO message_reactions SELECT * FROM message_reactions_legacy;
        DROP TABLE message_reactions_legacy;
        CREATE UNIQUE INDEX idx_message_reactions_bot
          ON message_reactions (user_id, bot_id, message_id, emoji) WHERE room_id IS NULL;
        CREATE UNIQUE INDEX idx_message_reactions_room
          ON message_reactions (user_id, room_id, message_id, emoji) WHERE bot_id IS NULL;
      `);
    },
  },
  {
    version: 30,
    name: "timer_calendar_anchor",
    up(db) {
      db.exec(`
        ALTER TABLE timers ADD COLUMN calendar_anchor_at INTEGER;
        UPDATE timers SET calendar_anchor_at = due_at
          WHERE (days IS NOT NULL AND days <> '') OR repeat_ms = 86400000;
      `);
    },
  },
  {
    version: 31,
    name: "usage_images",
    up(db) {
      db.exec("ALTER TABLE usage ADD COLUMN images INTEGER NOT NULL DEFAULT 0;");
    },
  },
  {
    version: 32,
    name: "memories_without_source_or_about_me",
    up(db) {
      // 关于我 was a second place for facts about the owner; it becomes one shared note.
      db.exec(`
        INSERT INTO memories (id, user_id, scope, bot_id, text, kind, author_bot_id, created_at, updated_at, source)
          SELECT lower(hex(randomblob(16))), user_id, 'user', NULL, substr(trim(about_me), 1, 300), 'note', NULL,
                 created_at, created_at, 'manual'
          FROM owner WHERE trim(about_me) <> '';
        ALTER TABLE owner DROP COLUMN about_me;
        ALTER TABLE memories DROP COLUMN source;
      `);
    },
  },
  {
    version: 33,
    name: "owner_totp",
    up(db) {
      db.exec(`
        ALTER TABLE owner ADD COLUMN totp_secret TEXT;
        ALTER TABLE owner ADD COLUMN totp_last_used_step INTEGER;
      `);
    },
  },
  {
    version: 34,
    name: "host_profile",
    up(db) {
      db.exec(`
        ALTER TABLE hosts ADD COLUMN profile TEXT;
        ALTER TABLE hosts ADD COLUMN login_path TEXT;
      `);
    },
  },
  {
    version: 35,
    name: "host_via",
    up(db) {
      db.exec("ALTER TABLE hosts ADD COLUMN via TEXT;");
    },
  },
];

const CREATE_MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )
`;

/**
 * The slice of a SQLite connection the version reader needs. Kept structural so
 * the admin CLI can pass its narrow DatabaseSync mirror without importing it.
 */
export interface MigrationReader {
  prepare(sql: string): {
    all(): Array<Record<string, unknown>>;
    get(): Record<string, unknown> | undefined;
  };
}

export function readAppliedVersions(db: MigrationReader): number[] {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (table === undefined) {
    return [];
  }
  return db
    .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
    .all()
    .map((row) => {
      const version = row["version"];
      if (typeof version !== "number") {
        throw new TypeError(`schema_migrations.version: expected number, got ${typeof version}`);
      }
      return version;
    });
}

/**
 * Applies every migration that has not been recorded yet. Each migration runs
 * in its own transaction together with its schema_migrations row, so a failure
 * leaves neither partial DDL nor a false "applied" mark. Returns the highest
 * applied version (0 for an empty database and an empty migration list).
 */
export function migrate(
  db: DatabaseSync,
  migrationList: readonly Migration[] = migrations,
): number {
  validateMigrations(migrationList);
  db.exec(CREATE_MIGRATIONS_TABLE);

  const applied = readAppliedVersions(db);
  const appliedSet = new Set(applied);
  let highest = applied.reduce((max, version) => (version > max ? version : max), 0);
  const highestApplied = highest;
  const highestKnown = migrationList[migrationList.length - 1]?.version ?? 0;
  if (highestApplied > highestKnown) {
    throw new Error(
      `数据库来自更新版本的 BadBot（迁移 ${highestApplied}），当前版本只认识到 ${highestKnown}。请升级 BadBot，或用升级前的备份恢复。`,
    );
  }

  for (const migration of migrationList) {
    if (appliedSet.has(migration.version)) {
      continue;
    }
    if (migration.version < highestApplied) {
      throw new Error(
        `migration ${migration.version} (${migration.name}) is missing but a newer migration ` +
          `(${highestApplied}) has already been applied`,
      );
    }
    inTransaction(db, () => {
      migration.up(db);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, Date.now());
    });
    appliedSet.add(migration.version);
    if (migration.version > highest) {
      highest = migration.version;
    }
  }

  return highest;
}

function validateMigrations(migrationList: readonly Migration[]): void {
  const seen = new Set<number>();
  let previous = 0;
  for (const migration of migrationList) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(
        `migration ${migration.name}: version must be a positive integer, got ${String(migration.version)}`,
      );
    }
    if (seen.has(migration.version)) {
      throw new Error(`duplicate migration version: ${migration.version}`);
    }
    if (migration.version <= previous) {
      throw new Error(
        `migrations must be listed in ascending version order: ` +
          `${migration.version} (${migration.name}) followed ${previous}`,
      );
    }
    seen.add(migration.version);
    previous = migration.version;
  }
}
