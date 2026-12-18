import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, amcPool } from "../server/db.mjs";
import { renderDiagram, DiagramError } from "../server/diagram.mjs";
import { problemText } from "../server/learning.mjs";
import { asyBlocks, isSafeAsy, fileStem, renderStoredFigures } from "../ingest/render-figures.mjs";
import { sharedTools, TurnBudget, DRAW_LIMIT } from "../server/tutor.mjs";

const svgOf = (elements) => renderDiagram({ elements });

test("helpers build correct figures from measures", () => {
  const tri = svgOf([{ type: "triangle", right_at: "C", sides: { a: 3, b: 4 } }]); // a 3-4-5 triangle
  const { A, B, C } = tri.points;
  assert.ok(Math.abs((A[0] - C[0]) * (B[0] - C[0]) + (A[1] - C[1]) * (B[1] - C[1])) < 1e-9); // the right angle is at C
  assert.ok(Math.abs(Math.hypot(A[0] - B[0], A[1] - B[1]) - 5) < 1e-9);
  const square = svgOf([{ type: "regular_polygon", sides: 4, radius: 1 }]);
  assert.deepEqual(square.points, { A: [0, 1], B: [1, 0], C: [0, -1], D: [-1, 0] });
  const altitude = svgOf([{ type: "triangle", sides: { a: 5, b: 4, c: 6 } }, { type: "foot", name: "H", from: "A", to: ["B", "C"] }]);
  const [hx, hy] = altitude.points.H, [cx, cy] = altitude.points.C;
  // AH is perpendicular to BC (so (H - A) . (C - B) = 0).
  assert.ok(Math.abs(hx * (cx - altitude.points.B[0]) + hy * (cy - altitude.points.B[1])) < 0.05); // coordinates are rounded to 2 decimals
  const tang = svgOf([{ type: "tangents", radius: 1, point: { x: 3, y: 0 }, names: ["T", "U"] }]);
  for (const t of [tang.points.T, tang.points.U]) assert.ok(Math.abs(Math.hypot(t[0], t[1]) - 1) < 0.02); // on the circle (coordinates are rounded)
  const mid = svgOf([{ type: "triangle", angles: { A: 60, B: 60 } }, { type: "midpoint", name: "M", of: ["A", "B"] }]);
  assert.deepEqual(mid.points.M, [2, 0]);
});

test("the image contains every element and escapes text", () => {
  const { svg } = svgOf([
    { type: "point", name: "A", x: 0, y: 0 }, { type: "point", name: "B", x: 4, y: 0 }, { type: "point", name: "C", x: 1, y: 2 },
    { type: "polygon", points: ["A", "B", "C"], fill: true },
    { type: "circle", center: { x: 0, y: 0 }, radius: 1 }, { type: "segment", from: "A", to: "B", length: "4" },
    { type: "angle", points: ["B", "A", "C"], label: "<b>&</b>" },
  ]);
  assert.ok(svg.startsWith("<svg") && svg.endsWith("</svg>"));
  assert.ok(!svg.includes("<b>")); assert.ok(svg.includes("&lt;b&gt;&amp;&lt;/b&gt;"));
  assert.ok(svg.includes("<circle") && svg.includes("<polygon") && svg.includes("<line"));
  for (const name of ["A", "B", "C"]) assert.ok(svg.includes(`>${name}</text>`)); // every vertex is named
});

test("descriptions that cannot be drawn are rejected with a reason", () => {
  const bad = (elements, re) => assert.throws(() => svgOf(elements), (e) => e instanceof DiagramError && re.test(e.message));
  bad([], /at least one element/);
  bad([{ type: "segment", from: "A", to: "B" }], /Point 'A' used by segment is not defined/);
  bad([{ type: "triangle", angles: { A: 100, B: 90 } }], /add up to 190 degrees/);
  bad([{ type: "triangle", angles: { A: 50 } }], /needs two angles/);
  bad([{ type: "point", name: "A", x: 0, y: 0 }, { type: "point", name: "B", x: 1, y: 0 }, { type: "point", name: "C", x: 2, y: 0 }, { type: "angle", points: ["A", "B", "C"] }], /lie on one line/);
  bad([{ type: "tangents", radius: 2, point: { x: 1, y: 0 } }], /not outside the circle/);
  bad([{ type: "scribble" }], /Unknown element type/);
  bad([{ type: "point", name: "A", x: "0", y: 0 }], /must be a number/);
});

test("the tutor is warned about points outside the axes and overlapping labels", () => {
  const outside = svgOf([{ type: "axes", xmax: 2 }, { type: "point", name: "P", x: 9, y: 0 }]);
  assert.match(outside.warnings.join(" "), /outside the axes/);
  const crowded = svgOf([{ type: "point", name: "P", x: 0, y: 0 }, { type: "label", text: "Q", at: "P" }]); // two labels on one spot
  assert.match(crowded.warnings.join(" "), /overlap/);
});

test("a problem statement shows its rendered figures and notes a missing one", () => {
  const withFigure = problemText({ problem_latex: "Square $ABCD$ as shown.\n```asy\ndraw((0,0)--(1,0));\n```\nFind the area.", figure: '[{"src":"/figures/a.svg"}]' });
  assert.ok(withFigure.includes("![figure](/figures/a.svg)") && !withFigure.includes("asy") && !withFigure.includes("draw("));
  const noMarker = problemText({ problem_latex: "The figure shows a triangle.", figure: '[{"src":"/figures/b.png"}]' });
  assert.match(noMarker, /triangle\.\s+!\[figure\]\(\/figures\/b\.png\)/); // appended when the source dropped the marker
  assert.match(problemText({ problem_latex: "As shown. ```asy draw((0,0)--(1,0)); ```" }), /diagram omitted/);
});

test("stored figures are downloaded or compiled, and only then is a problem served", async () => {
  const dir = mkdtempSync(join(tmpdir(), "figures-"));
  const db = openDb(":memory:");
  const ins = db.prepare("INSERT INTO problems (id, source, subject, level, problem_latex, solution_latex, answer, answer_kind, has_diagram, pool) VALUES (?, ?, 'Geometry', 2, ?, '', 'A', 'choice', 1, 'practice')");
  ins.run("AMC-2025_AMC_10B#12", "AMC", "As shown below. ```asy draw((0,0)--(1,1)); ``` Find x.");
  ins.run("AMC-2024_AMC_12B#8", "AMC", "As shown. ```asy draw((0,0)--(1,1)); ``` Find y.");
  ins.run("MATH-1", "MATH", "Triangle. [asy] draw((0,0)--(1,0)); [/asy] Area?");
  ins.run("MATH-2", "MATH", "Bad. [asy] system(\"ls\"); [/asy]");
  ins.run("AMC-2001_AMC_10#3", "AMC", "No source kept.");
  const atlas = join(dir, "atlas.json");
  writeFileSync(atlas, JSON.stringify([{ test: "2025_AMC_10B", num: 12, label: "2025 AMC 10B", html: '<p><img src="https://img.example/a.png"></p>' }]));
  const fakeFetch = async () => ({ ok: true, arrayBuffer: async () => new Uint8Array(300).fill(1).buffer });
  // A stand-in for Asymptote: it writes a small SVG to the path after "-o".
  const asy = join(dir, "fake-asy");
  writeFileSync(asy, '#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done; printf "<svg xmlns=\\"http://www.w3.org/2000/svg\\">%s</svg>" "$(head -c 300 /dev/zero | tr "\\\\0" " ")" > "$2.svg"\n');
  spawnSync("chmod", ["+x", asy]);

  const stats = await renderStoredFigures(db, { asy, atlasPath: atlas, figuresDir: join(dir, "figures"), fetchImpl: fakeFetch, hasDvisvgm: true, modulesDir: join(dir, "asy"), log: (m) => console.log("   log:", m) });
  assert.equal(stats.downloaded, 1);
  assert.equal(stats.compiled, 2); // the other AMC problem and the safe MATH one; the first was solved by the download
  assert.equal(stats.skippedUnsafe, 1);
  const row = (id) => db.prepare("SELECT has_diagram, pool, figure FROM problems WHERE id = ?").get(id);
  assert.deepEqual({ ...row("AMC-2025_AMC_10B#12") }, { has_diagram: 0, pool: amcPool("AMC-2025_AMC_10B#12"), figure: '[{"src":"/figures/' + fileStem("AMC-2025_AMC_10B#12") + '.png","alt":"Figure for 2025 AMC 10B #12"}]' });
  assert.equal(row("MATH-1").pool, "practice"); // MATH problems stay where they were
  assert.equal(row("AMC-2024_AMC_12B#8").has_diagram, 0);
  assert.equal(row("MATH-2").has_diagram, 1); // unsafe code is never compiled
  assert.equal(row("AMC-2001_AMC_10#3").has_diagram, 1); // nothing to render from
  // A second run has nothing left to do.
  const again = await renderStoredFigures(db, { asy, atlasPath: atlas, figuresDir: join(dir, "figures"), hasDvisvgm: true, modulesDir: join(dir, "asy") });
  assert.equal(again.compiled + again.downloaded, 0);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Asymptote blocks are extracted and checked for unsafe calls", () => {
  assert.deepEqual(asyBlocks("a ```asy\n draw((0,0)--(1,0));\n``` b [asy]label(\"x\",(0,0));[/asy]"), ["draw((0,0)--(1,0));", 'label("x",(0,0));']);
  assert.equal(isSafeAsy("draw((0,0)--(1,0));"), true);
  assert.equal(isSafeAsy('system("ls");'), false);
  assert.equal(isSafeAsy("import graph;"), true); // standard modules are needed to draw
  assert.match(fileStem("AMC-2024_AMC_12B#8"), /^[0-9a-f]{16}$/);
});

test("draw_diagram stores the image, returns a line to include, and refuses invalid descriptions", () => {
  const db = openDb(":memory:");
  const budget = new TurnBudget();
  const { draw_diagram } = sharedTools(db, { chatId: 4, budget });
  const ok = JSON.parse(draw_diagram.handler({ elements: [{ type: "triangle", angles: { A: 60, B: 60 } }] }));
  assert.equal(ok.include, "![diagram](diagram:1)");
  assert.match(ok.points.A.join(","), /^0,0$/);
  assert.deepEqual(ok.warnings, []);
  const stored = db.prepare("SELECT chat_id, svg FROM diagrams WHERE id = 1").get();
  assert.equal(stored.chat_id, 4);
  assert.match(stored.svg, /^<svg/);
  const bad = JSON.parse(draw_diagram.handler({ elements: [{ type: "circle", center: "O", radius: 2 }] }));
  assert.match(bad.error, /Point 'O' used by circle 'center' is not defined/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM diagrams").get().n, 1); // nothing stored for a failed description
  let last;
  for (let i = 0; i <= DRAW_LIMIT; i++) last = JSON.parse(draw_diagram.handler({ elements: [{ type: "point", name: "A", x: 1, y: 1 }] }));
  assert.match(last.error, /Stop drawing/);
});

test("length labels sit beside their side, do not double point names, and polygon sides can carry values", () => {
  // A point is labelled once even when a label element repeats its name at it.
  const once = svgOf([
    { type: "point", name: "A", x: 0, y: 0 }, { type: "point", name: "B", x: 4, y: 0 },
    { type: "segment", from: "A", to: "B", length: "4" },
    { type: "label", text: "A", at: "A", dx: -18, dy: 14 },
  ]);
  assert.equal((once.svg.match(/>A<\/text>/g) ?? []).length, 1);
  assert.equal((once.svg.match(/>4<\/text>/g) ?? []).length, 1);
  assert.ok(once.svg.includes('paint-order=\"stroke\"')); // white halo keeps lines off the text
  // The length label is offset from the line's midpoint, not on it.
  const midY = Math.round(((once.svg.match(/<line[^>]*y1="([\d.]+)"[^>]*y2="([\d.]+)"/) ?? []).slice(1)).reduce((s, v) => s + Number(v), 0) / 2);
  const lenY = Number((once.svg.match(/<text x="[\d.]+" y="([\d.]+)"[^>]*>4<\/text>/) ?? [])[1]);
  assert.ok(Math.abs(lenY - midY) >= 8);

  // A polygon can label its sides; an unknown side is rejected.
  const quad = svgOf([{ type: "regular_polygon", sides: 4 }, { type: "polygon", points: ["A", "B", "C", "D"], labels: { AB: "7", CD: "12" } }]);
  assert.ok(quad.svg.includes(">7</text>") && quad.svg.includes(">12</text>"));
  assert.throws(() => svgOf([{ type: "regular_polygon", sides: 4 }, { type: "polygon", points: ["A", "B", "C", "D"], labels: { AE: "3" } }]), /must be a side written as its two point names/);
});
