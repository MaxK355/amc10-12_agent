import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";
import { findPracticeProblems, createHomework, getHomework, rankByTopic, topicKeywords } from "../server/learning.mjs";
import { sharedTools } from "../server/tutor.mjs";

/** A practice bank where each problem's text names its own topic. */
function seed() {
  const db = openDb(":memory:");
  const ins = db.prepare(`INSERT INTO problems (id, source, subject, level, problem_latex, solution_latex, answer, answer_kind, pool)
    VALUES (?, ?, ?, ?, ?, '\\boxed{1}', '1', 'numeric', 'practice')`);
  let n = 0;
  const add = (source, subject, text, level) => ins.run(`P${++n}`, source, subject, level, text);
  for (let i = 0; i < 4; i++) add("MATH", "Geometry", `What is the volume of a cylinder with radius ${i + 1} and height 3?`, 2);
  for (let i = 0; i < 4; i++) add("AMC", "Geometry", `Triangles $ABC$ and $DEF$ are similar. If $AB = ${i + 1}$, find $DE$.`, 3);
  for (let i = 0; i < 4; i++) add("MATH", "Geometry", `A regular hexagon has side length ${i + 1}$. What is its area?`, 3);
  for (let i = 0; i < 4; i++) add("MATH", "Algebra", `Solve the linear equation $${i + 1}x + 2 = 10$.`, 2);
  return db;
}

test("practice problems are ranked by topic, and the best matches win over the preferred source", () => {
  const db = seed();
  const rows = findPracticeProblems(db, { subject: "Geometry", topic: "Volume of a cylinder", count: 3 });
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => /volume of a cylinder/.test(r.problem_latex)));
  assert.equal(rows[0].source, "MATH"); // relevance decides, not the AMC-first default
  assert.ok(rows[0].relevance > 0 && rows[0].relevance >= rows[1].relevance);

  const similar = findPracticeProblems(db, { subject: "Geometry", topic: "similar triangles", count: 5 });
  assert.equal(similar.filter((r) => /similar/.test(r.problem_latex)).length, 4);
  assert.equal(similar[4].relevance, 0); // the remaining slot is filled with an unmatched problem
});

test("topic keywords skip glue words and tutoring words, and match singular with plural", () => {
  assert.deepEqual(topicKeywords("Timed set: divisors, GCD, and remainders"), ["divisor", "gcd", "remainder"]);
  assert.deepEqual(topicKeywords("Geometry error log: revisit every missed problem"), ["geometry"]);
  const ranked = rankByTopic([{ id: "a", problem_latex: "How many triangles are congruent?" }, { id: "b", problem_latex: "Find the remainder." }], "Remainders");
  assert.deepEqual(ranked.map((r) => r.id), ["b", "a"]);
});

test("homework matches its topic, including for Mixed items, or uses the problems the tutor chose", () => {
  const db = seed();
  const hw = getHomework(db, createHomework(db, { subject: "Geometry", topic: "Similar triangles", count: 4 }));
  assert.equal(hw.items.length, 4);
  assert.ok(hw.items.every((i) => /similar/.test(i.problem)));

  const mixed = getHomework(db, createHomework(db, { subject: "Mixed", topic: "Linear equations", count: 3 }));
  assert.equal(mixed.subject, "Mixed");
  assert.ok(mixed.items.every((i) => /linear equation/.test(i.problem)));

  // Problems chosen by id keep the tutor's order.
  const ids = ["P10", "P2", "P1"];
  const picked = getHomework(db, createHomework(db, { subject: "Geometry", topic: "Cylinders and hexagons", problem_ids: ids }));
  assert.deepEqual(picked.items.map((i) => i.problem_id), ids);

  assert.throws(() => createHomework(db, { topic: "x", problem_ids: ["P10"] }), /cannot be assigned/); // already used above
  assert.throws(() => createHomework(db, { topic: "x", problem_ids: ["nope"] }), /cannot be assigned/);
  assert.throws(() => createHomework(db, { subject: "Geometry", topic: "x", problem_ids: ["P13"] }), /cannot be assigned/); // another subject
});

test("find_topic_problems offers candidates without using them; assign_homework accepts the chosen ids", () => {
  const db = seed();
  const tools = sharedTools(db, { chatId: 1 });
  const { candidates } = JSON.parse(tools.find_topic_problems.handler({ subject: "Mixed", topic: "Volume of a cylinder", count: 4 }));
  assert.ok(candidates.every((c) => /volume/.test(c.problem)));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM exposures").get().n, 0); // reading candidates consumes nothing

  const hwId = createHomework(db, { topic: "Cylinders", problem_ids: candidates.slice(0, 3).map((c) => c.id) });
  assert.equal(getHomework(db, hwId).items.length, 3);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM exposures").get().n, 3); // only the assigned ones count as used
});
