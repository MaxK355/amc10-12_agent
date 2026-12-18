import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, SUBJECTS } from "../server/db.mjs";
import { createAssessment, getAssessment, submitAssessment, createHomework, getHomework, submitHomework, findPracticeProblems, dashboard } from "../server/learning.mjs";
import { classifySubject } from "../ingest/classify-subject.mjs";
import { listMemories, saveMemory, forgetMemory, memoryBlock } from "../server/memory.mjs";
import { sharedTools, TurnBudget, CHECK_ANSWER_LIMIT } from "../server/tutor.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Free-response problems ("MATH") and multiple-choice problems ("AMC"), spread over subjects, levels and pools. */
function seed() {
  const db = openDb(":memory:");
  const math = db.prepare(`INSERT INTO problems (id, source, subject, level, problem_latex, solution_latex, answer, answer_kind, pool)
    VALUES (?, 'MATH', ?, ?, ?, ?, ?, 'numeric', ?)`);
  const amc = db.prepare(`INSERT INTO problems (id, source, subject, level, problem_latex, solution_latex, answer, answer_kind, choices, pool, url)
    VALUES (?, 'AMC', ?, ?, ?, '', ?, 'choice', ?, ?, ?)`);
  let n = 0, k = 0;
  for (const pool of ["assessment", "practice"])
    for (const s of SUBJECTS)
      for (let level = 1; level <= 5; level++)
        for (let i = 0; i < 3; i++) {
          n++; k++;
          math.run(`M${n}`, s, level, `What is ${n}?`, `\\boxed{${n}}`, String(n), pool);
          amc.run(`AMC-${k}`, s, level, `Pick a number ${k}`, "B", JSON.stringify({ A: String(k), B: String(k + 1), C: "7" }), pool, "https://example.invalid/p");
        }
  return db;
}

test("subject classifier always returns a known subject and gets clear cases right", () => {
  const cases = [
    ["What is the probability that a fair coin flipped 3 times shows heads each time?", "Counting & Probability"],
    ["What is the remainder when $7^{100}$ is divided by $5$?", "Number Theory"],
    ["In $\\triangle ABC$, $AB = 3$ and $AC = 5$. What is the area of the triangle?", "Geometry"],
    ["A store discounts a $40$ shirt by $25\\%$. What is the sale price in dollars?", "Prealgebra"],
    ["How many real solutions does the equation $x^2 - 5x + 3 = 0$ have?", "Algebra"],
  ];
  for (const [text, subject] of cases) assert.equal(classifySubject(text), subject, text);
  assert.ok(SUBJECTS.includes(classifySubject("A problem with no keywords at all.")));
});

test("importer loads AMC problems with choices, diagram flags and pools", () => {
  const dir = mkdtempSync(join(tmpdir(), "amc-import-"));
  const dbPath = join(dir, "learn.db");
  const rows = [
    { exam: "2023_AMC_10A", number: 3, problem: "What is $1+1$?", choices: { A: "1", B: "2" }, answer: "B", url: "https://a/1", choices_complete: true },
    { exam: "2023_AMC_12B", number: 20, problem: "As shown. ```asy draw((0,0)--(1,1)); ```", choices: { A: "1", B: "2" }, answer: "A", url: "https://a/2", choices_complete: true },
    { exam: "2024_AMC_10B", number: 5, problem: "Triangle $ABC$ is shown.", choices: { A: "1", B: "2" }, answer: "A", url: "https://a/3", choices_complete: true },
    { exam: "2015_AMC_10B", number: 8, problem: "No choices here", choices: {}, answer: "E", url: "https://a/4", choices_complete: false },
    { exam: "2012_AMC_12B", number: 12, problem: "Two answers accepted", choices: { A: "1", B: "2", D: "3", E: "4" }, answer: "D or E (both were accepted)", url: "https://a/5", choices_complete: true },
  ];
  writeFileSync(join(dir, "p.jsonl"), rows.map((r) => JSON.stringify({ year: 2023, sitting: "A", source: "x", ...r })).join("\n"));
  writeFileSync(join(dir, "atlas.json"), JSON.stringify([{ url: "https://a/3", diagrams: 1 }]));
  const run = spawnSync(process.execPath, [join(ROOT, "ingest", "import-amc.mjs"), join(dir, "p.jsonl"), join(dir, "atlas.json")], {
    env: { ...process.env, LEARN_DB: dbPath }, encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const db = openDb(dbPath);
  const all = db.prepare("SELECT * FROM problems ORDER BY id").all();
  assert.equal(all.length, 4); // the problem without choices is skipped
  const byId = Object.fromEntries(all.map((p) => [p.id, p]));
  assert.equal(byId["AMC-2023_AMC_10A#3"].answer, "B");
  assert.deepEqual(JSON.parse(byId["AMC-2023_AMC_10A#3"].choices), { A: "1", B: "2" });
  assert.equal(byId["AMC-2023_AMC_12B#20"].has_diagram, 1); // asy block in the text
  assert.equal(byId["AMC-2024_AMC_10B#5"].has_diagram, 1); // figure recorded only in the atlas
  assert.ok(["assessment", "practice"].includes(byId["AMC-2023_AMC_10A#3"].pool));
  assert.equal(byId["AMC-2012_AMC_12B#12"].answer, "D or E");
  assert.equal(byId["AMC-2023_AMC_12B#20"].level, 5); // AMC 12 #20 is as hard as AMC 10 #24
  assert.equal(byId["AMC-2023_AMC_10A#3"].level, 1);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("tests prefer AMC problems, fall back to MATH, and grade choices", () => {
  const db = seed();
  const t = getAssessment(db, createAssessment(db, "quick"));
  assert.ok(t.items.every((i) => i.problem_id.startsWith("AMC-") && i.choices && i.answer === undefined));

  // When no unseen AMC problem can fill a slot, the MATH bank fills it instead.
  const db2 = seed();
  db2.exec("UPDATE problems SET pool = 'practice' WHERE source = 'AMC'");
  const t2 = getAssessment(db2, createAssessment(db2, "quick"));
  assert.equal(t2.items.length, 10);
  assert.ok(t2.items.some((i) => i.problem_id.startsWith("M")));

  const mathOnly = getAssessment(db2, createAssessment(db2, "quick", { source: "math" }));
  assert.ok(mathOnly.items.every((i) => i.problem_id.startsWith("M")));
  assert.throws(() => createAssessment(db2, "quick", { source: "nope" }), /Unknown problem source/);

  const [a, b, c] = t.items;
  const result = submitAssessment(db, t.id, { [a.problem_id]: { answer: "B" }, [b.problem_id]: { answer: "C" }, [c.problem_id]: { answer: String(c.problem_id.match(/\d+/)[0] * 1 + 1) } });
  // a: correct letter. b: wrong letter. c: typed the value of the correct choice.
  assert.equal(result.items[0].correct, 1);
  assert.equal(result.items[1].correct, 0);
  assert.equal(result.items[2].correct, 1);
  assert.equal(result.score, 12 + 7 * 1.5);
  assert.equal(result.items[0].url, "https://example.invalid/p");
});

test("homework serves AMC problems and accepts choice letters", () => {
  const db = seed();
  const hwId = createHomework(db, { subject: "Geometry", topic: "T", count: 4 });
  const hw = getHomework(db, hwId);
  assert.equal(hw.items.length, 4);
  assert.ok(hw.items.every((i) => i.problem_id.startsWith("AMC-") && i.choices));
  assert.equal(findPracticeProblems(db, { subject: "Geometry", count: 3, source: "math" }).every((p) => p.id.startsWith("M")), true);
  const answers = Object.fromEntries(hw.items.map((i, k) => [i.problem_id, { answer: k < 2 ? "B" : "A" }]));
  assert.equal(submitHomework(db, hwId, answers).score, 0.5);
});

test("memory is saved once per idea, can be forgotten, and is included in the tutor context", () => {
  const db = seed();
  const first = saveMemory(db, { kind: "weakness", content: "Confuses rotating a rectangle with rolling it into a cylinder.", chat_id: 6 });
  const again = saveMemory(db, { kind: "weakness", content: "Confuses rolling a rectangle into a cylinder with rotating it." });
  assert.equal(again.id, first.id);
  assert.equal(listMemories(db).length, 1);
  saveMemory(db, { kind: "preference", content: "Prefers short explanations with one idea at a time." });
  saveMemory(db, { kind: "note", content: "Has not learned logarithms yet.", origin: "learner" });
  assert.equal(listMemories(db).length, 3);
  assert.equal(listMemories(db)[0].kind, "preference"); // grouped in kind order
  assert.throws(() => saveMemory(db, { kind: "rumor", content: "x" }), /kind must be one of/);
  assert.throws(() => saveMemory(db, { kind: "note", content: "" }), /too short/);

  const block = memoryBlock(db, 1);
  assert.match(block, /\[weakness\] Confuses rolling a rectangle into a cylinder with rotating it\./); // newest wording
  assert.ok(!block.includes("Confuses rotating a rectangle with rolling"));
  assert.match(block, /\[note\] Has not learned logarithms yet\./);
  assert.match(block, /Most recent sessions/);

  forgetMemory(db, first.id);
  assert.equal(listMemories(db).length, 2);
  assert.throws(() => forgetMemory(db, first.id), /not found/);
  assert.equal(dashboard(db).memory.memories.length, 2);
});

test("check_answer grades a learner answer and refuses to loop", () => {
  const db = seed();
  const budget = new TurnBudget();
  const { check_answer } = sharedTools(db, { chatId: 1, budget });
  const row = db.prepare("SELECT id FROM problems WHERE source = 'AMC' AND level = 1").get();
  const call = (args) => JSON.parse(check_answer.handler(args));

  assert.deepEqual(call({ problem_id: row.id, learner_answer: "B" }), { learner_answer: "B", correct: 1, correct_answer: "B (2)" });
  assert.equal(call({ problem_id: row.id, learner_answer: "2" }).correct, 1);
  assert.equal(call({ problem_id: row.id, learner_answer: "C" }).correct, 0);
  assert.equal(call({ problem_id: row.id, learner_answer: "" }).correct, null);
  assert.equal(call({ problem_id: "nope", learner_answer: "B" }).error.includes("Unknown problem_id"), true);
  assert.equal(call({ correct_answer: "\\frac{1}{2}", learner_answer: "0.5" }).correct, 1);
  assert.ok(!("correct_answer" in call({ learner_answer: "1" })));

  // Past the per-message limit the tool tells the model to stop.
  let last;
  for (let i = 0; i <= CHECK_ANSWER_LIMIT; i++) last = call({ correct_answer: "1", learner_answer: "1" });
  assert.match(last.error, /limit \(20\) reached/);
  budget.checkAnswer = 0; // a new message resets the budget
  assert.equal(call({ correct_answer: "1", learner_answer: "1" }).correct, 1);
});

test("memory tools write from a chat and report ids through the learner summary", () => {
  const db = seed();
  const tools = sharedTools(db, { chatId: 9 });
  JSON.parse(tools.save_memory.handler({ kind: "strength", content: "Solid on complementary counting." }));
  const [{ id }] = JSON.parse(tools.get_learner_summary.handler()).memory;
  assert.equal(id, 1);
  assert.deepEqual(JSON.parse(tools.forget_memory.handler({ id })), { id, forgotten: true });
  assert.equal(JSON.parse(tools.get_learner_summary.handler()).memory.length, 0);
});

/** A stand-in for an SDK session: records listeners and lets the test emit events in order. */
function fakeSession(tutor, chatId) {
  const listeners = new Map();
  const session = {
    aborted: 0,
    send: async () => {
      for (const [name, args] of session.script) {
        for (const fn of listeners.get("tool.execution_start") ?? []) fn({ data: { toolName: name, arguments: args } });
        if (session.aborted) return;
      }
      for (const fn of listeners.get("assistant.message") ?? []) fn({ data: { content: "Here is my reply." } });
      for (const fn of listeners.get("session.idle") ?? []) fn({});
    },
    abort: async () => { session.aborted++; },
    on: (event, fn) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); return () => {}; },
  };
  tutor.sessions.set(chatId, session);
  return session;
}

test("a turn that repeats the same tool call is aborted, logged, and the chat stays usable", async () => {
  const { Tutor, MAX_IDENTICAL_CALLS } = await import("../server/tutor.mjs");
  const db = seed();
  db.prepare("INSERT INTO chats (id, mode, ref_id, title) VALUES (1, 'lesson', NULL, 't')").run();
  db.prepare("INSERT INTO plan_items (id, plan_id, week, day, date, type, topic) VALUES (5, 1, 1, 1, '2026-01-01', 'lesson', 'Volumes')").run();
  db.exec("UPDATE chats SET ref_id = 5 WHERE id = 1");
  const tutor = new Tutor(db);
  const session = fakeSession(tutor, 1);
  const emitted = [];

  session.script = Array.from({ length: MAX_IDENTICAL_CALLS + 5 }, () => ["check_answer", { learner_answer: "5", correct_answer: "5" }]);
  await assert.rejects(tutor.send(1, "test the tool", (e) => emitted.push(e)), /was stopped: it called check_answer 8 times/);
  assert.equal(session.aborted, 1);
  assert.equal(emitted.filter((e) => e.type === "tool").length, MAX_IDENTICAL_CALLS);
  assert.equal(db.prepare("SELECT args FROM chat_messages WHERE role = 'tool' LIMIT 1").get().args, '{"learner_answer":"5","correct_answer":"5"}');
  assert.ok(!tutor.busy.has(1));

  // A normal turn on the same chat afterwards completes without being aborted again.
  session.aborted = 0;
  session.script = [["get_learner_summary", {}]];
  assert.equal(await tutor.send(1, "hello again", () => {}), "Here is my reply.");
  assert.equal(session.aborted, 0);
});

test("a turn that ends without any reply text is reported as an error", async () => {
  const { Tutor } = await import("../server/tutor.mjs");
  const db = seed();
  db.prepare("INSERT INTO plan_items (id, plan_id, week, day, date, type, topic) VALUES (5, 1, 1, 1, '2026-01-01', 'lesson', 'Volumes')").run();
  db.prepare("INSERT INTO chats (id, mode, ref_id, title) VALUES (1, 'lesson', 5, 't')").run();
  const tutor = new Tutor(db);
  // A session that ends the turn after a tool call without ever writing a message.
  const listeners = new Map();
  tutor.sessions.set(1, {
    send: async () => { for (const fn of listeners.get("tool.execution_start") ?? []) fn({ data: { toolName: "get_learner_summary", arguments: {} } }); for (const fn of listeners.get("session.idle") ?? []) fn({}); },
    abort: async () => {},
    on: (ev, fn) => { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); return () => {}; },
  });
  await assert.rejects(tutor.send(1, "hello", () => {}), /ended its reply without writing anything/);
  assert.ok(!tutor.busy.has(1));
});
