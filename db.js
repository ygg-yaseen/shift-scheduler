import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(ROOT, 'data', 'shifts.db');
mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

// Per-week settings for an employee. No row = defaults (any start time, 2 days off together).
const WEEK_PREFS_SQL = `CREATE TABLE IF NOT EXISTS week_prefs (
  team_id      INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  week_start   TEXT NOT NULL,
  employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  start_from   TEXT,                       -- shifts start in [start_from, start_to), may wrap midnight; NULL = any time
  start_to     TEXT,
  adjacent_off INTEGER NOT NULL DEFAULT 1, -- 1 = the 2 days off this week must be consecutive
  PRIMARY KEY (team_id, week_start, employee_id)
);`;

db.exec(`
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Per-week team options. coverage: '247' = round-the-clock coverage (default),
-- 'priority' = everyone works during priority time only, no 24/7 requirement.
CREATE TABLE IF NOT EXISTS week_settings (
  team_id    INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  coverage   TEXT NOT NULL DEFAULT '247' CHECK (coverage IN ('247', 'priority')),
  PRIMARY KEY (team_id, week_start)
);

CREATE TABLE IF NOT EXISTS super_admins (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS teams (
  id                INTEGER PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  priority_start    TEXT NOT NULL DEFAULT '10:00',
  priority_end      TEXT NOT NULL DEFAULT '19:00',
  priority_days     INTEGER NOT NULL DEFAULT 127, -- weekdays with priority time, bit 0 = Sunday ... bit 6 = Saturday
  shift_hours       REAL NOT NULL DEFAULT 9,
  start_step        INTEGER NOT NULL DEFAULT 60,  -- shifts may start at any multiple of this many minutes
  min_rest_hours    REAL NOT NULL DEFAULT 11,     -- minimum rest between two shifts of one employee
  min_per_slot      INTEGER NOT NULL DEFAULT 1,
  week_start_day    INTEGER NOT NULL DEFAULT 1,   -- 0 = Sunday, 1 = Monday ... 6 = Saturday
  week_start_time   TEXT NOT NULL DEFAULT '00:00', -- the week and each of its days start at this time
  default_coverage  TEXT NOT NULL DEFAULT '247',   -- '247' or 'priority'; weeks can override it (week_settings)
  -- The single employee allowed to configure this team.
  admin_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS employees (
  id            INTEGER PRIMARY KEY,
  team_id       INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  priority      INTEGER NOT NULL DEFAULT 1,  -- 0 = must work mostly inside priority time
  adjacent_off  INTEGER NOT NULL DEFAULT 1,  -- 1 = the 2 weekly days off must be consecutive
  active        INTEGER NOT NULL DEFAULT 1,
  username      TEXT UNIQUE,
  password_hash TEXT
);

CREATE TABLE IF NOT EXISTS schedules (
  id           INTEGER PRIMARY KEY,
  team_id      INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  week_start   TEXT NOT NULL,               -- Monday, YYYY-MM-DD
  locked       INTEGER NOT NULL DEFAULT 0,
  locked_by    TEXT,
  locked_at    TEXT,
  generated_at TEXT,
  start_time   TEXT NOT NULL DEFAULT '00:00', -- the team's week start time when this week was created
  UNIQUE (team_id, week_start)
);

CREATE TABLE IF NOT EXISTS assignments (
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  day         INTEGER NOT NULL CHECK (day BETWEEN 0 AND 6),  -- 0 = Monday
  shift_start TEXT,                                          -- NULL = day off
  pinned      INTEGER NOT NULL DEFAULT 0,                    -- 1 = set manually; kept when regenerating
  PRIMARY KEY (schedule_id, employee_id, day)
);

${WEEK_PREFS_SQL}

-- Login accounts. Everyone signs in with a password plus an authenticator-app code.
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name           TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('super', 'lead', 'user')),
  team_id        INTEGER REFERENCES teams(id) ON DELETE SET NULL,            -- the team a lead configures
  employee_id    INTEGER UNIQUE REFERENCES employees(id) ON DELETE SET NULL, -- "me" on the schedule
  totp_secret    TEXT,                -- NULL = 2FA not set up yet; required at next sign-in
  totp_pending   TEXT,                -- secret being set up, not yet confirmed
  totp_last_step INTEGER NOT NULL DEFAULT -1,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at  TEXT
);
-- At most one team lead per team.
CREATE UNIQUE INDEX IF NOT EXISTS one_lead_per_team ON users (team_id) WHERE role = 'lead' AND active = 1;

CREATE TABLE IF NOT EXISTS backup_codes (
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at   TEXT,
  PRIMARY KEY (user_id, code_hash)
);

-- One-time links: invites for new users, and resets (new password + new 2FA) for existing ones.
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('invite', 'reset')),
  user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,       -- reset only
  name        TEXT,                                                 -- invite only
  role        TEXT,
  team_id     INTEGER REFERENCES teams(id) ON DELETE CASCADE,
  employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires     INTEGER NOT NULL,
  used_at     TEXT
);

-- Session ids are stored hashed. stage: 'mfa' = password ok, waiting for the 2FA code;
-- 'enroll' = must set up 2FA first; 'full' = signed in.
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stage      TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires    INTEGER NOT NULL
);

-- A user's suggested change to one of their own cells on an unlocked week.
CREATE TABLE IF NOT EXISTS suggestions (
  id          INTEGER PRIMARY KEY,
  team_id     INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  week_start  TEXT NOT NULL,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  day         INTEGER NOT NULL CHECK (day BETWEEN 0 AND 6),
  shift_start TEXT,                 -- NULL = day off
  note        TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS suggestions_week ON suggestions (team_id, week_start, status);
`);

// Upgrade databases created by older versions.
const teamCols = new Set(db.prepare('PRAGMA table_info(teams)').all().map((c) => c.name));
if (!teamCols.has('start_step')) db.exec('ALTER TABLE teams ADD COLUMN start_step INTEGER NOT NULL DEFAULT 60');
if (!teamCols.has('week_start_day')) db.exec('ALTER TABLE teams ADD COLUMN week_start_day INTEGER NOT NULL DEFAULT 1');
if (!teamCols.has('priority_days')) db.exec('ALTER TABLE teams ADD COLUMN priority_days INTEGER NOT NULL DEFAULT 127');
if (!teamCols.has('default_coverage')) db.exec("ALTER TABLE teams ADD COLUMN default_coverage TEXT NOT NULL DEFAULT '247'");
if (!teamCols.has('week_start_time')) db.exec("ALTER TABLE teams ADD COLUMN week_start_time TEXT NOT NULL DEFAULT '00:00'");
const scheduleCols = new Set(db.prepare('PRAGMA table_info(schedules)').all().map((c) => c.name));
if (!scheduleCols.has('start_time')) db.exec("ALTER TABLE schedules ADD COLUMN start_time TEXT NOT NULL DEFAULT '00:00'");
if (!teamCols.has('min_rest_hours')) db.exec('ALTER TABLE teams ADD COLUMN min_rest_hours REAL NOT NULL DEFAULT 11');

const assignmentCols = new Set(db.prepare('PRAGMA table_info(assignments)').all().map((c) => c.name));
if (!assignmentCols.has('pinned')) db.exec('ALTER TABLE assignments ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');

// week_prefs from an older version: start times were required and days-off-together lived on the employee.
const prefCols = new Set(db.prepare('PRAGMA table_info(week_prefs)').all().map((c) => c.name));
if (!prefCols.has('adjacent_off')) {
  db.exec(`BEGIN;
    ALTER TABLE week_prefs RENAME TO week_prefs_old;
    ${WEEK_PREFS_SQL}
    INSERT INTO week_prefs (team_id, week_start, employee_id, start_from, start_to)
      SELECT team_id, week_start, employee_id, start_from, start_to FROM week_prefs_old;
    DROP TABLE week_prefs_old;
    COMMIT;`);
}

// Accounts from the previous version (super admins and one admin employee per team) become users.
// Their passwords still work; they set up 2FA at their next sign-in.
const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
if (userCount === 0) {
  const legacySupers = db.prepare('SELECT username, password_hash FROM super_admins').all();
  const legacyLeads = db
    .prepare('SELECT e.id, e.name, e.username, e.password_hash, e.team_id FROM employees e JOIN teams t ON t.admin_employee_id = e.id WHERE e.username IS NOT NULL AND e.password_hash IS NOT NULL AND e.active = 1')
    .all();
  if (legacySupers.length || legacyLeads.length) {
    db.exec('BEGIN');
    const ins = db.prepare('INSERT OR IGNORE INTO users (username, name, password_hash, role, team_id, employee_id) VALUES (?, ?, ?, ?, ?, ?)');
    for (const s of legacySupers) ins.run(s.username, s.username, s.password_hash, 'super', null, null);
    for (const e of legacyLeads) ins.run(e.username, e.name, e.password_hash, 'lead', e.team_id, e.id);
    db.exec('COMMIT');
  }
}
db.exec('DROP TABLE IF EXISTS sessions');

export function tx(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
