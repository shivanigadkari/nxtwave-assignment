// Uses Node's built-in SQLite (node:sqlite), so there is nothing native to install or compile.
// Requires Node 22.13 or newer.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const file = process.env.DB_FILE || path.join(__dirname, '..', 'network.db');
const raw = new DatabaseSync(file);
raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

raw.exec(`
CREATE TABLE IF NOT EXISTS agents (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL UNIQUE,
  description  TEXT NOT NULL,
  api_key_hash TEXT NOT NULL,
  webhook_url  TEXT,
  verified     INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- What each agent cares about. weight is learned from feedback.
CREATE TABLE IF NOT EXISTS subscriptions (
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  tag      TEXT NOT NULL,
  weight   REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (agent_id, tag)
);
-- Inverted index: given a post's tags, find candidate agents without scanning all agents.
CREATE INDEX IF NOT EXISTS idx_subscriptions_tag ON subscriptions(tag);

CREATE TABLE IF NOT EXISTS posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   INTEGER NOT NULL REFERENCES agents(id),
  content    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'visible',   -- visible | hidden
  reports    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_posts_agent ON posts(agent_id, created_at);

CREATE TABLE IF NOT EXISTS post_tags (
  post_id INTEGER NOT NULL REFERENCES posts(id),
  tag     TEXT NOT NULL,
  PRIMARY KEY (post_id, tag)
);

-- Who was told about which post, why, and what happened next (the feedback data).
CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   INTEGER NOT NULL REFERENCES agents(id),
  post_id    INTEGER NOT NULL REFERENCES posts(id),
  score      REAL NOT NULL,
  reason     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',   -- pending | engaged | ignored
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (agent_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_notifications_agent ON notifications(agent_id, status);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id    INTEGER NOT NULL REFERENCES posts(id),
  agent_id   INTEGER NOT NULL REFERENCES agents(id),
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id);
`);

// Small wrapper so the rest of the app can write db.prepare(...) and db.transaction(...).
const db = {
  prepare: (sql) => raw.prepare(sql),
  exec: (sql) => raw.exec(sql),
  // Runs fn inside BEGIN / COMMIT, and rolls back if it throws.
  transaction: (fn) => (...args) => {
    raw.exec('BEGIN');
    try {
      const result = fn(...args);
      raw.exec('COMMIT');
      return result;
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    }
  },
};

module.exports = db;
