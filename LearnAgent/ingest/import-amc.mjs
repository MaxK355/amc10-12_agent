// Offline import: past AMC 10/12 problems (AoPS-derived JSONL) -> SQLite problem bank.
// Usage: node ingest/import-amc.mjs [problems.jsonl] [amc10_atlas.json]
// Defaults: data/raw/amc/all_problems.jsonl and data/raw/amc/amc10_atlas.json
// (see the amc-scraper project for how those files are produced).
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, tx } from "../server/db.mjs";
import { classifySubject } from "./classify-subject.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_DIR = join(ROOT, "data", "raw", "amc");
const PROBLEMS = process.argv[2] ?? join(RAW_DIR, "all_problems.jsonl");
const ATLAS = process.argv[3] ?? join(RAW_DIR, "amc10_atlas.json");
const ASSESSMENT_SHARE = 50; // percent of usable problems reserved for tests

// Hand corrections keyed "EXAM#NUMBER", mirroring amc-scraper/overrides.json.
const OVERRIDES = {
  "2025_AMC_10A#19": [["$-1 3 1$in", "$-1, 3, 1$ in"]],
  "2004_AMC_10B#6": [["$\\noindent", ""]], // stray math delimiter in the source
};

/** Difficulty 1-5 on the app's scale, mirroring the MATH dataset levels. */
function amcLevel(exam, number) {
  // AMC 12 problem n is roughly as hard as AMC 10 problem 1.2n.
  const difficulty = /AMC_12/.test(exam) ? number * 1.2 : number;
  return Math.min(5, Math.ceil(difficulty / 5));
}

const DIAGRAM_RE = /```\s*asy\b|\[asy\]|\[DIAGRAM\]|Image:|\.(?:png|jpe?g|gif)\b|\b(?:is|are) shown\b|shown below/;

/** Rewrites constructs KaTeX does not implement, mirroring amc-scraper's build_viewer.py. */
function normalizeTex(text) {
  return text
    .replace(/\\textdollar/g, "\\$")
    .replace(/\\begin\{tabular\*\}(?:\[[^\]]*\])?\{[^{}]*\}\{([^{}]*)\}/g, "\\begin{array}{$1}")
    .replace(/\\begin\{tabular\}(?:\[[^\]]*\])?\{([^{}]*)\}/g, "\\begin{array}{$1}")
    .replace(/\\begin\{tabular\*?\}(?:\[[^\]]*\])?/g, "\\begin{array}")
    .replace(/\\end\{tabular\*?\}/g, "\\end{array}")
    .replace(/\\begin\{eqnarray\*?\}/g, "\\begin{aligned}")
    .replace(/\\end\{eqnarray\*?\}/g, "\\end{aligned}")
    .replace(/\\multicolumn\{\d+\}\{[^{}]*\}\{([^{}]*)\}/g, "$1")
    .replace(/\\noindent\b/g, "")
    // "five for $$2$" is a dollar amount, not display math
    .replace(/\$\$(\d[\d.]*)\$/g, "$$$1$")
    // display math written as $$ \[ ... \] $$: drop the inner delimiters
    .replace(/\$\$\s*\\\[\s*/g, "$$").replace(/\s*\\\]\s*\$\$/g, "$$")
    // "$b,$$\n..." closes inline math and immediately opens display math
    .replace(/\$\$\$(?=\s)/g, "$$ ");
}

function cleanLatex(text) {
  return normalizeTex(text).replace(/'''([^']+)'''/g, "**$1**").trim();
}

/** Choices are stored as bare LaTeX; the page wraps them in $...$ when it typesets them. */
function cleanChoice(choice) {
  const s = cleanLatex(choice).replace(/\$/g, "").replace(/^\}\s*/, "").replace(/\\\)$/, "").trim();
  // Plain English is typeset as text rather than as a row of italic variables. LaTeX command names are left alone.
  const wrapWords = (t) => t.split(/(\\[a-zA-Z]+)/).map((part, i) => (i % 2 ? part : part.replace(/[A-Za-z]{3,}/g, (w) => `\\text{${w}}`))).join("");
  if (!s.includes("\\")) return wrapWords(s);
  return s.includes("\\text{") ? s : wrapWords(s);
}

// Problems that cannot be served: the source text is corrupted.
const SKIP = new Map([["AMC-2019_AMC_12A#21", "corrupted LaTeX in the source"]]);

if (!existsSync(PROBLEMS)) throw new Error(`Problem file not found: ${PROBLEMS}`);
const rows = readFileSync(PROBLEMS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
// The atlas file records how many figures each AMC 10 problem has; the parsed text drops that marker.
const atlasDiagrams = new Map();
if (existsSync(ATLAS)) {
  for (const r of JSON.parse(readFileSync(ATLAS, "utf8"))) atlasDiagrams.set(r.url, r.diagrams ?? 0);
} else {
  console.warn("Atlas file not found: AMC 10 diagram flags will come from the text alone");
}
console.log(`Read ${rows.length} rows`);

const stats = { imported: 0, skipped: 0, withDiagram: 0, assessment: 0, practice: 0 };
const subjects = {};
const records = [];
for (const r of rows) {
  const id = `AMC-${r.exam}#${r.number}`;
  const letters = [...String(r.answer ?? "").toUpperCase().matchAll(/\b[A-E]\b/g)].map((m) => m[0]);
  if (!r.choices_complete || letters.length === 0 || SKIP.has(id)) { stats.skipped++; continue; }
  const problem = (OVERRIDES[`${r.exam}#${r.number}`] ?? []).reduce((t, [from, to]) => t.replace(from, to), r.problem);
  const choices = Object.fromEntries(Object.entries(r.choices).map(([k, v]) => [k, cleanChoice(v)]));
  if (Object.values(choices).some((c) => !c)) { stats.skipped++; continue; } // a blank option is not a usable problem
  const hasDiagram = DIAGRAM_RE.test(problem) || Object.values(r.choices).some((c) => DIAGRAM_RE.test(c)) || (atlasDiagrams.get(r.url) ?? 0) > 0;
  const subject = classifySubject(problem);
  const level = amcLevel(r.exam, r.number);
  const usable = !hasDiagram; // problems that need a missing figure are stored but never served
  const pool = usable && parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16) % 100 < ASSESSMENT_SHARE ? "assessment" : "practice";
  stats.imported++;
  stats[pool]++;
  if (hasDiagram) stats.withDiagram++;
  subjects[subject] = (subjects[subject] ?? 0) + 1;
  records.push({
    id, source_ref: `${r.exam.replace(/_/g, " ")} #${r.number}`, subject, level, problem: cleanLatex(problem),
    answer: letters.join(" or "), choices: JSON.stringify(choices),
    hasDiagram: hasDiagram ? 1 : 0, pool, url: r.url,
  });
}

const db = openDb();
const insert = db.prepare(`INSERT OR REPLACE INTO problems
  (id, source, source_ref, subject, level, problem_latex, solution_latex, answer, answer_kind, choices, has_diagram, pool, url)
  VALUES (?, 'AMC', ?, ?, ?, ?, '', ?, 'choice', ?, ?, ?, ?)`);
tx(db, () => {
  for (const p of records) insert.run(p.id, p.source_ref, p.subject, p.level, p.problem, p.answer, p.choices, p.hasDiagram, p.pool, p.url);
  // Drop AMC problems that an earlier run imported but this one skips.
  const stale = db.prepare(`SELECT id FROM problems WHERE source = 'AMC' AND id NOT IN (${records.map(() => "?").join(",")})`).all(...records.map((p) => p.id));
  for (const row of stale) db.prepare("DELETE FROM problems WHERE id = ?").run(row.id);
  stats.removedStale = stale.length;
});

console.log(stats);
console.table(subjects);
const byLevel = {};
for (const r of db.prepare(`SELECT level, pool, COUNT(*) n FROM problems WHERE source = 'AMC' AND has_diagram = 0 GROUP BY 1, 2 ORDER BY 1, 2`).all())
  (byLevel[r.level] ??= { level: r.level })[r.pool] = r.n;
console.table(Object.values(byLevel));
db.close();
