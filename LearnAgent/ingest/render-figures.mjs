// Renders the figures of stored problems so that those problems can be served.
//   - AMC 10 problems: the figure is an image on AoPS's image host (recorded in the atlas file); it is downloaded.
//   - Problems whose source kept Asymptote drawing code (AMC 12, MATH): compiled to SVG when Asymptote is installed
//     (`brew install asymptote`). Without it those problems are skipped with a message.
// Usage: node ingest/render-figures.mjs      (npm run figures)
// Running it again only processes problems that still lack a figure.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, tx, amcPool } from "../server/db.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIGURES = join(ROOT, "data", "figures");
const ATLAS = join(ROOT, "data", "raw", "amc", "amc10_atlas.json");
const ASY_MODULES = join(ROOT, "data", "asy");
// The Olympiad package (Maria Monks / AoPS community, 2007) is used by much of the stored drawing code but no
// longer ships with Asymptote. It is fetched once; its macros are pure geometry helpers with no system access.
const OLYMPIAD_URLS = [
  "https://math.berkeley.edu/~monks/images/olympiad.asy",
  "https://raw.githubusercontent.com/jrjohansson/ipython-asymptote/master/examples/olympiad.asy",
];
// Names the stored drawing code often uses without importing them.
const ASY_PREAMBLE = "import graph;\nimport geometry;\nimport markers;\n";

const ASY_RE = /```\s*asy\b([\s\S]*?)(?:```|$)|\[asy\]([\s\S]*?)\[\/asy\]/g;
/** Drawing code that touches the system or files is never compiled. */
const UNSAFE_RE = /\b(system|input|output|file|pipe|popen|unlink|call)\s*\(/; // standard `import` of drawing modules is fine; these are not

/** The Asymptote blocks of a problem statement, in order. */
export function asyBlocks(latex) {
  return [...String(latex ?? "").matchAll(ASY_RE)].map((m) => (m[1] ?? m[2]).trim()).filter(Boolean);
}

export function isSafeAsy(code) {
  return !UNSAFE_RE.test(code);
}

/** File name stem for a problem's figures: stable whatever the problem id contains. */
export function fileStem(id) {
  return createHash("sha1").update(id).digest("hex").slice(0, 16);
}

const figureList = (files, alt) => JSON.stringify(files.map((src) => ({ src, alt })));

/**
 * Compiles one Asymptote block to an SVG file. Resolves to the file, or null when compilation fails.
 * `-o` takes a prefix: Asymptote appends the format's extension itself.
 */
async function compileAsy(asy, code, index, tmpDir) {
  const stem = `figure-${index}`;
  // Blocks that set no size would be drawn at the default, very small.
  const source = ASY_PREAMBLE + (/\b(size|unitsize|scale)\s*\(/.test(code) ? code : `size(240);\n${code}`);
  const src = join(tmpDir, `${stem}.asy`);
  const prefix = join(tmpDir, stem), out = `${prefix}.svg`;
  writeFileSync(src, source);
  rmSync(out, { force: true });
  await new Promise((resolve) => {
    // -safe disables system calls and file access from the drawing code.
    const child = spawn(asy, ["-safe", "-f", "svg", "-o", prefix, src], { cwd: tmpDir, stdio: "ignore" });
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on("close", () => { clearTimeout(timer); resolve(); });
    child.on("error", () => { clearTimeout(timer); resolve(); });
  });
  return existsSync(out) && readFileSync(out).length > 200 ? out : null;
}

/** Makes the extra Asymptote modules available: uses data/asy/, downloading the Olympiad package if missing. */
async function ensureModules(modulesDir, fetchImpl = fetch, log = () => {}) {
  mkdirSync(modulesDir, { recursive: true });
  const olympiad = join(modulesDir, "olympiad.asy");
  if (!existsSync(olympiad)) {
    for (const url of OLYMPIAD_URLS) {
      try {
        await download(url, olympiad, fetchImpl);
        log(`downloaded olympiad.asy from ${url}`);
        break;
      } catch (e) {
        log(`could not download olympiad.asy from ${url}: ${e.message}`);
      }
    }
  }
  return existsSync(olympiad) ? ["olympiad.asy"] : [];
}

async function download(url, dest, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length < 200) throw new Error("empty response");
  writeFileSync(dest, body);
}

/**
 * Renders figures for every stored problem that needs one and does not have it yet.
 * Returns counts. `log` receives one line per step.
 */
export async function renderStoredFigures(db, { asy = null, atlasPath = ATLAS, figuresDir = FIGURES, log = () => {}, fetchImpl = fetch, hasDvisvgm = null, modulesDir = ASY_MODULES } = {}) {
  mkdirSync(figuresDir, { recursive: true });
  const stats = { downloaded: 0, downloadFailed: 0, compiled: 0, compileFailed: 0, skippedUnsafe: 0, withoutAsy: 0 };
  const needs = db.prepare("SELECT id, source, problem_latex FROM problems WHERE has_diagram = 1 AND figure IS NULL").all();

  // --- 1. AMC 10: download the figure recorded in the atlas.
  if (existsSync(atlasPath)) {
    const atlas = JSON.parse(readFileSync(atlasPath, "utf8"));
    const wanted = new Map(needs.filter((r) => r.source === "AMC").map((r) => [r.id, r]));
    const downloads = [];
    for (const row of atlas) {
      const id = `AMC-${row.test}#${row.num}`;
      const src = row.html?.match(/<img[^>]+src="(https?:\/\/[^"]+)"/)?.[1];
      if (wanted.has(id) && src) downloads.push({ id, src, label: `${row.label} #${row.num}` });
    }
    log(`AMC 10 figures to download: ${downloads.length}`);
    const done = new Map();
    let cursor = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let i = cursor++; i < downloads.length; i = cursor++) {
        const d = downloads[i];
        const dest = join(figuresDir, `${fileStem(d.id)}.png`);
        try {
          if (!existsSync(dest)) await download(d.src, dest, fetchImpl);
          done.set(d.id, figureList([`/figures/${fileStem(d.id)}.png`], `Figure for ${d.label}`));
          stats.downloaded++;
        } catch (e) {
          stats.downloadFailed++;
          log(`  could not download ${d.label}: ${e.message}`);
        }
      }
    }));
    for (const [id, figure] of done) db.prepare("UPDATE problems SET figure = ?, has_diagram = 0, pool = ? WHERE id = ?").run(figure, amcPool(id), id);
  }

  // --- 2. Problems with Asymptote source.
  const withAsy = db.prepare("SELECT id, source, problem_latex FROM problems WHERE has_diagram = 1 AND figure IS NULL").all()
    .map((r) => ({ ...r, blocks: asyBlocks(r.problem_latex) }));
  const pending = withAsy.filter((r) => r.blocks.length);
  stats.withoutAsy = withAsy.length - pending.length;
  stats.skippedUnsafe = pending.filter((r) => r.blocks.some((b) => !isSafeAsy(b))).length;
  const compilable = pending.filter((r) => r.blocks.every(isSafeAsy));
  if (!compilable.length) return stats;
  if (!asy) {
    log(`${compilable.length} problems keep Asymptote drawing code but Asymptote is not installed; skipped.`);
    return stats;
  }
  if (!(hasDvisvgm ?? (spawnSync("dvisvgm", ["--version"], { stdio: "ignore" }).status === 0))) {
    log(`${compilable.length} problems keep Asymptote drawing code but dvisvgm is missing (part of TeX Live); skipped. Install it with: sudo tlmgr install dvisvgm`);
    return stats;
  }
  log(`Asymptote figures to compile: ${compilable.length}`);
  const tmpDir = mkdtempSync(join(figuresDir, ".asy-"));
  try {
    // Module files are found next to the drawing code, so `import olympiad;` works.
    for (const name of await ensureModules(modulesDir, fetchImpl, log)) copyFileSync(join(modulesDir, name), join(tmpDir, name));
    let cursor = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let i = cursor++; i < compilable.length; i = cursor++) {
        const r = compilable[i];
        const files = [];
        for (let b = 0; b < r.blocks.length; b++) {
          const out = await compileAsy(asy, r.blocks[b], i * 10 + b, tmpDir);
          if (!out) break;
          const name = `${fileStem(r.id)}-${b}.svg`;
          copyFileSync(out, join(figuresDir, name));
          files.push(`/figures/${name}`);
        }
        if (files.length === r.blocks.length) {
          // Solved only when every block rendered; AMC problems then take their place in the pools.
          db.prepare("UPDATE problems SET figure = ?, has_diagram = 0, pool = COALESCE(?, pool) WHERE id = ?")
            .run(figureList(files, "Figure"), r.source === "AMC" ? amcPool(r.id) : null, r.id);
          stats.compiled++;
        } else stats.compileFailed++;
      }
    }));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  return stats;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Asymptote needs latex (and dvisvgm for SVG output) from TeX Live; its bin directory is not always on PATH.
  // dvisvgm needs Ghostscript's library to finish the drawing; it finds it through LIBGS.
  if (!process.env.LIBGS) {
    for (const lib of ["/opt/homebrew/lib/libgs.dylib", "/usr/local/lib/libgs.dylib"])
      if (existsSync(lib)) { process.env.LIBGS = lib; break; }
  }
  for (const dir of ["/Library/TeX/texbin", "/opt/homebrew/bin", "/usr/local/bin"])
    if (existsSync(dir) && !process.env.PATH.split(":").includes(dir)) process.env.PATH = `${dir}:${process.env.PATH}`;
  const asy = process.env.ASY ?? ["/opt/homebrew/bin/asy", "/usr/local/bin/asy", "asy"].find((p) => spawnSync(p, ["--version"], { stdio: "ignore" }).status === 0) ?? null;
  const db = openDb();
  const stats = await renderStoredFigures(db, { asy, log: (l) => console.log(l) });
  console.log(stats);
  const left = db.prepare("SELECT COUNT(*) n FROM problems WHERE has_diagram = 1").get().n;
  console.log(`Problems still waiting for a figure: ${left}. Figures are in data/figures/.`);
  db.close();
}
