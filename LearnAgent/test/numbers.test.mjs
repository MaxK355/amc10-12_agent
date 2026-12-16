import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";

process.env.FRESH_NUMBERS_COOLDOWN_WORDS = "100"; // a short cooldown makes the tests quick
const { freshNumbers, COOLDOWN_WORDS } = await import("../server/numbers.mjs");
const { sharedTools, TurnBudget, FRESH_NUMBERS_LIMIT } = await import("../server/tutor.mjs");

const write = (db, words) => db.prepare("INSERT INTO chat_messages (chat_id, role, content) VALUES (1, 'assistant', ?)").run(Array(words).fill("word").join(" "));

test("numbers do not repeat while their cooldown is running", () => {
  assert.equal(COOLDOWN_WORDS, 100);
  const db = openDb(":memory:");
  const a = freshNumbers(db, { min: 1, max: 10, count: 3 });
  const b = freshNumbers(db, { min: 1, max: 10, count: 3 });
  assert.equal(a.numbers.length, 3);
  assert.equal(new Set([...a.numbers, ...b.numbers]).size, 6); // no value twice
  for (const n of [...a.numbers, ...b.numbers]) assert.ok(Number.isInteger(n) && n >= 1 && n <= 10);
});

test("a number frees up only after enough has been written", () => {
  const db = openDb(":memory:");
  const first = freshNumbers(db, { min: 1, max: 5, count: 5 }); // every value in use
  assert.throws(() => freshNumbers(db, { min: 1, max: 5, count: 1 }), /used within the last|Every value/);
  write(db, 60); // still inside the 100-word cooldown
  assert.throws(() => freshNumbers(db, { min: 1, max: 5, count: 1 }), /Every value|out of cooldown/);
  write(db, 60); // now more than 100 words have been written
  const again = freshNumbers(db, { min: 1, max: 5, count: 2 });
  assert.equal(again.numbers.length, 2);
  for (const n of again.numbers) assert.ok(first.numbers.includes(n));
});

test("values follow the step, and bad ranges are rejected", () => {
  const db = openDb(":memory:");
  const halves = freshNumbers(db, { min: 0, max: 2, step: 0.5, count: 4 });
  for (const n of halves.numbers) assert.equal(Math.round(n * 2) / 2, n);
  assert.throws(() => freshNumbers(db, { min: 5, max: 5 }), /max must be greater than min/);
  assert.throws(() => freshNumbers(db, { min: 0, max: 1, step: 0 }), /step must be positive/);
  assert.throws(() => freshNumbers(db, { min: 0, max: 1, count: 0 }), /count must be between/);
  assert.throws(() => freshNumbers(db, { min: "1", max: 2 }), /min must be a number/);
  assert.throws(() => freshNumbers(db, { min: 0, max: 100000, step: 0.1 }), /range is too large/);
});

test("the tool passes refusals back to the model and stops after too many draws", () => {
  const db = openDb(":memory:");
  const budget = new TurnBudget();
  const { fresh_numbers } = sharedTools(db, { chatId: 4, budget });
  const ok = JSON.parse(fresh_numbers.handler({ min: 1, max: 3, count: 3 }));
  assert.equal(ok.numbers.length, 3);
  assert.equal(ok.cooldown_words, 100);
  const refused = JSON.parse(fresh_numbers.handler({ min: 1, max: 3, count: 1 }));
  assert.match(refused.error, /Every value in 1\.\.3/);
  assert.match(JSON.parse(fresh_numbers.handler({ min: 1, max: 10, count: 99 })).error, /count must be between/);
  let last;
  for (let i = 0; i < FRESH_NUMBERS_LIMIT + 2; i++) last = JSON.parse(fresh_numbers.handler({ min: 1, max: 1000, count: 1 }));
  assert.match(last.error, /drawn fresh numbers 8 times/);
});