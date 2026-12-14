// Long-term memory about the learner, shared by every tutor chat.
// Entries are written by the tutor (save_memory tool) or the learner (dashboard) and
// injected into the system prompt of each new tutor session.
import { tx } from "./db.mjs";

export const MEMORY_KINDS = {
  preference: "how the learner likes to be taught",
  weakness: "a misconception or skill that still needs work",
  strength: "a skill that is now solid",
  note: "anything else worth remembering (goals, background, constraints)",
};
const MAX_MEMORIES = 40;
const MAX_LENGTH = 300;
const RECENT_CHATS = 5;

export function listMemories(db) {
  const order = Object.keys(MEMORY_KINDS);
  return db.prepare("SELECT id, kind, content, origin, chat_id, updated_at FROM memories").all()
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.id - a.id);
}

const words = (s) => new Set(s.toLowerCase().match(/[a-z0-9']+/g) ?? []);

/** True when two notes of the same kind say the same thing in different words. */
function sameNote(a, b) {
  const x = words(a), y = words(b);
  if (x.size < 3 || y.size < 3) return [...x].every((w) => y.has(w)) && [...y].every((w) => x.has(w));
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.min(x.size, y.size) >= 0.75 && shared / Math.max(x.size, y.size) >= 0.5;
}

/** Adds a memory, or refreshes an existing one that says the same thing. */
export function saveMemory(db, { kind, content, origin = "tutor", chat_id = null }) {
  if (!MEMORY_KINDS[kind]) throw new Error(`kind must be one of ${Object.keys(MEMORY_KINDS).join(", ")}`);
  const text = String(content ?? "").replace(/\s+/g, " ").trim();
  if (text.length < 5) throw new Error("The memory text is too short");
  if (text.length > MAX_LENGTH) throw new Error(`The memory text is longer than ${MAX_LENGTH} characters`);
  return tx(db, () => {
    const duplicate = listMemories(db).find((m) => m.kind === kind && sameNote(m.content, text));
    if (duplicate) {
      db.prepare("UPDATE memories SET content = ?, origin = ?, chat_id = ?, updated_at = datetime('now') WHERE id = ?")
        .run(text, origin, chat_id, duplicate.id);
      return { id: duplicate.id, action: "updated an existing memory" };
    }
    if (listMemories(db).length >= MAX_MEMORIES) throw new Error(`Memory is full (${MAX_MEMORIES} entries). Forget an outdated memory first.`);
    const { lastInsertRowid } = db.prepare("INSERT INTO memories (kind, content, origin, chat_id) VALUES (?, ?, ?, ?)").run(kind, text, origin, chat_id);
    return { id: Number(lastInsertRowid), action: "saved a new memory" };
  });
}

export function forgetMemory(db, id) {
  const r = db.prepare("DELETE FROM memories WHERE id = ?").run(id);
  if (!r.changes) throw new Error("Memory not found");
  return { id, forgotten: true };
}

/** The memory and recent-session context appended to every tutor system prompt. */
export function memoryBlock(db, currentChatId) {
  const memories = listMemories(db);
  const recent = db.prepare(`SELECT c.id, c.mode, c.title, c.created_at,
      (SELECT content FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'assistant' ORDER BY m.id DESC LIMIT 1) AS last_reply
    FROM chats c WHERE c.id != ? ORDER BY c.id DESC LIMIT ?`).all(currentChatId ?? 0, RECENT_CHATS);
  const lines = ["Long-term memory about this learner (from earlier sessions):"];
  lines.push(...(memories.length ? memories.map((m) => `- [${m.kind}] ${m.content}`) : ["- (nothing saved yet)"]));
  lines.push("", "Most recent sessions (title, date, last reply):");
  lines.push(...(recent.length ? recent.map((c) => {
    const snippet = (c.last_reply ?? "").replace(/\s+/g, " ").slice(0, 240);
    return `- ${c.title} (${c.created_at.slice(0, 10)}): ${snippet}${c.last_reply && c.last_reply.length > 240 ? "…" : ""}`;
  }) : ["- (none)"]));
  return lines.join("\n");
}
