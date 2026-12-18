import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DB_PATH = process.env.LEARN_DB ?? join(ROOT, "data", "learn.db");

/** Half of the servable AMC problems are reserved for tests. The split is fixed per problem. */
export function amcPool(id) {
  return parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16) % 100 < 50 ? "assessment" : "practice";
}

export const SUBJECTS = ["Prealgebra", "Algebra", "Counting & Probability", "Number Theory", "Geometry"];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS problems (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_ref TEXT,
  subject TEXT NOT NULL,
  level INTEGER NOT NULL,
  problem_latex TEXT NOT NULL,
  solution_latex TEXT NOT NULL,
  answer TEXT NOT NULL,
  answer_kind TEXT NOT NULL,          -- numeric | expression
  has_diagram INTEGER NOT NULL DEFAULT 0,
  pool TEXT NOT NULL,                 -- assessment | practice
  choices TEXT,                       -- JSON {A..E} for multiple-choice problems, NULL for free response
  url TEXT,                           -- source page (AoPS wiki for AMC problems)
  figure TEXT                          -- JSON [{src, alt}] image files shown with the problem, when rendered
);
CREATE INDEX IF NOT EXISTS idx_problems_pool ON problems(pool, subject, level);
CREATE INDEX IF NOT EXISTS idx_problems_source ON problems(pool, source);

CREATE TABLE IF NOT EXISTS assessments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                 -- full | quick
  duration_min INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  submitted_at TEXT,
  score REAL
);
CREATE TABLE IF NOT EXISTS assessment_items (
  assessment_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  problem_id TEXT NOT NULL,
  PRIMARY KEY (assessment_id, position)
);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  problem_id TEXT NOT NULL,
  context TEXT NOT NULL,              -- test | homework
  context_id INTEGER NOT NULL,
  answer TEXT,
  correct INTEGER,                    -- 1, 0, NULL (blank)
  time_sec INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_attempts_ctx ON attempts(context, context_id);

CREATE TABLE IF NOT EXISTS exposures (
  problem_id TEXT PRIMARY KEY,
  context TEXT NOT NULL,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS diagnoses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id INTEGER,
  problem_id TEXT NOT NULL,
  cause TEXT NOT NULL,                -- concept | strategy | execution | timing | uncertain
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS error_log (
  problem_id TEXT PRIMARY KEY,
  cause TEXT,
  next_review_at TEXT NOT NULL,
  review_count INTEGER NOT NULL DEFAULT 0,
  resolved INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER,
  start_date TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active | superseded
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS plan_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  week INTEGER NOT NULL,
  day INTEGER NOT NULL,
  date TEXT NOT NULL,
  type TEXT NOT NULL,                 -- lesson | homework | review | checkin | test
  subject TEXT,
  topic TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'todo' -- todo | done
);

CREATE TABLE IF NOT EXISTS homework (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_item_id INTEGER,
  subject TEXT NOT NULL,
  topic TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  submitted_at TEXT,
  score REAL
);
CREATE TABLE IF NOT EXISTS homework_items (
  homework_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  problem_id TEXT NOT NULL,
  PRIMARY KEY (homework_id, position)
);

CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,                 -- review | lesson | homework_review | topic_review
  ref_id INTEGER,
  title TEXT NOT NULL,
  sdk_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  role TEXT NOT NULL,                 -- user | assistant | tool
  content TEXT NOT NULL,
  args TEXT,                          -- tool arguments (JSON), for role = tool
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS generated_numbers (
  value REAL PRIMARY KEY,             -- a number used in a problem the tutor wrote
  range TEXT NOT NULL,                -- the range it was drawn from, e.g. 1..20 step 1
  used_words INTEGER NOT NULL,        -- the tutor's word count when it was last used (reuse after COOLDOWN_WORDS)
  level INTEGER,                      -- difficulty of the problem it was used in (1-5)
  chat_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS diagrams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER,
  spec TEXT NOT NULL,                 -- the tutor's description of the figure
  svg TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                 -- preference | weakness | strength | note
  content TEXT NOT NULL,
  origin TEXT NOT NULL,               -- tutor | learner
  chat_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

// Columns added after the first release, for databases created before them.
const MIGRATIONS = [
  ["problems", "choices", "TEXT"],
  ["problems", "url", "TEXT"],
  ["problems", "figure", "TEXT"],
  ["generated_numbers", "level", "INTEGER"],
  ["chat_messages", "args", "TEXT"],
];

function migrate(db) {
  for (const [table, column, type] of MIGRATIONS) {
    const has = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export function openDb(path = DB_PATH) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export function tx(db, fn) {
  db.exec("BEGIN");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
