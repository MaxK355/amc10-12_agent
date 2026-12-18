// Numbers used in problems the tutor wrote itself. A number may be reused, but only after
// enough new material has been written since it last appeared: the cooldown is measured in
// words of the tutor's own messages, so "recent" means recent in the conversation, not clock time.
import { tx } from "./db.mjs";

const MAX_COUNT = 10;
/** How many words the tutor must have written since a number was used before it may be used again. */
export const COOLDOWN_WORDS = Number(process.env.FRESH_NUMBERS_COOLDOWN_WORDS ?? 10_000);

/** Rough word count of everything the tutor has written (spaces + 1 per message). */
function writtenWords(db) {
  return db.prepare(`SELECT COALESCE(SUM(CASE WHEN content = '' THEN 0 ELSE length(content) - length(replace(content, ' ', '')) + 1 END), 0) n
    FROM chat_messages WHERE role = 'assistant'`).get().n;
}

function validate({ min, max, step = 1 }) {
  for (const [name, v] of [["min", min], ["max", max], ["step", step]]) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${name} must be a number`);
  }
  if (max <= min) throw new Error("max must be greater than min");
  if (step <= 0) throw new Error("step must be positive");
}

/** Every value min, min+step, ... up to max (at most a few thousand). */
function grid({ min, max, step = 1 }) {
  if ((max - min) / step > 100000) throw new Error("That range is too large; use a smaller max-min or a larger step");
  const out = [];
  for (let v = min; v <= max + step / 1e6; v += step) out.push(Math.round(v / step) * step);
  return out;
}

/**
 * Returns `count` numbers from [min, max] in steps of `step` that are not in their cooldown: a value is free
 * when it was never used, or the tutor has written COOLDOWN_WORDS words since it was last used. Marks the
 * returned values as used. `level` (1-5) is the difficulty of the problem being written; it is recorded with the
 * values so the tutor's own problems can be checked against what the learner is training on.
 * Throws when the range has too few free values.
 */
export function freshNumbers(db, { min, max, step = 1, count = 2, level, chat_id = null }) {
  validate({ min, max, step });
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) throw new Error(`count must be between 1 and ${MAX_COUNT}`);
  if (!Number.isInteger(level) || level < 1 || level > 5) throw new Error("Pass level: the difficulty of this problem, 1 (easiest) to 5 (hardest). Match the level the learner is training at.");
  return tx(db, () => {
    const words = writtenWords(db);
    const lastUsed = new Map(db.prepare("SELECT value, used_words FROM generated_numbers").all().map((r) => [r.value, r.used_words]));
    const available = grid({ min, max, step }).filter((v) => {
      const at = lastUsed.get(v);
      return at === undefined || words - at >= COOLDOWN_WORDS;
    });
    if (available.length < count) {
      throw new Error(
        available.length
          ? `Only ${available.length} value(s) in ${min}..${max} (step ${step}) are out of cooldown (the tutor must write ${COOLDOWN_WORDS} more words before the others free up). Ask for fewer, or widen the range.`
          : `Every value in ${min}..${max} (step ${step}) was used within the last ${COOLDOWN_WORDS} words. Widen the range or pick a different kind of problem.`,
      );
    }
    const picked = [];
    for (let i = 0; i < count; i++) {
      const j = Math.floor(Math.random() * available.length);
      picked.push(available.splice(j, 1)[0]);
    }
    const save = db.prepare(`INSERT INTO generated_numbers (value, range, chat_id, used_words, level) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(value) DO UPDATE SET range = excluded.range, chat_id = excluded.chat_id, used_words = excluded.used_words, level = excluded.level`);
    for (const v of picked) save.run(v, `${min}..${max} step ${step}`, chat_id, words, level);
    return { numbers: picked, range: `${min}..${max}`, step, level, cooldown_words: COOLDOWN_WORDS, free_left: available.length };
  });
}