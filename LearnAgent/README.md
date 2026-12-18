# AMC 10 Learning Agent (POC)

A personal AMC 10 tutor built on the GitHub Copilot SDK. It uses the SDK's agent loop with custom tools; scoring and learner data are handled deterministically in SQLite. See `design.html` for the design.

## Run
```bash
npm install          # once
npm run ingest       # once: downloads the MATH dataset and builds data/learn.db
npm run ingest:amc   # once: adds the past AMC 10/12 problems from data/raw/amc/ to the bank
npm start            # http://localhost:3000
```
The tutor needs a model backend. Either:
- be logged in to GitHub Copilot (the SDK uses your Copilot CLI login), or
- use your own OpenAI-compatible API key: copy `.env.example` to `.env` and set `DASHSCOPE_API_KEY` (Alibaba DashScope/Qwen) or `TUTOR_BASE_URL` + `TUTOR_API_KEY` for any other endpoint. Optional `TUTOR_MODEL` picks the model (`qwen-max` by default with DashScope).

## Flow
Dashboard → **Take test** (quick 10 / full 25) → **Review with tutor**, which diagnoses your mistakes and saves a 4-week plan → open a plan item to start a **lesson chat**, where you can ask questions and get homework; **review** items open a tutor chat that has you re-solve past mistakes from your error log, then gives fresh problems. Reopening a lesson or review continues the same chat. → **Homework** → review → retest.

## Problem bank
Two sources share one SQLite bank:

| Source | Problems | Notes |
| --- | --- | --- |
| AMC 10/12 past papers (2000–2025) | 2,510 | Multiple choice (A–E) with an answer key. No worked solutions: the tutor solves them itself, and results pages link to AoPS. |
| MATH dataset (Hendrycks et al.) | 9,906 | Free response, with worked solutions. |

Tests, homework and lesson examples use AMC problems first and fall back to the MATH dataset when no unseen AMC
problem fits. On the dashboard you can choose another source for a test. Half of the AMC problems that can be
served are reserved for tests and half for homework and lessons.

`npm run ingest:amc` reads `data/raw/amc/all_problems.jsonl` and `data/raw/amc/amc10_atlas.json`, produced by the
`amc-scraper` project. Running it again is safe: it only replaces the AMC rows and never touches progress.

Things to know about the AMC data:
- **Subjects are guessed.** The dataset has no topic labels, so `ingest/classify-subject.mjs` assigns one of the
  five subjects by keyword. From spot-checking samples, about one label in five looks wrong, mostly on problems
  that mix topics, which blurs the per-subject mastery estimates. Edit the rules there to correct a pattern.
- **Difficulty is estimated from the problem number** (1–5 → level 1, …, 21–25 → level 5; AMC 12 is shifted
  because its problems run harder).
- **296 of the 2,510 problems need a figure.** Another 14 were skipped for having no usable choices or corrupted text.
  `npm run figures` makes figure problems servable (see **Figures**): 2,479 AMC and 9,882 MATH problems are usable,
  and only 55 problems still lack a figure.

## Homework and practice problems
Practice and homework problems come from the problem bank and are chosen to match the topic of the plan item:
- **In a lesson**, the tutor calls `find_topic_problems`, reads the candidates, keeps the ones that genuinely test the topic,
  and passes their ids to `assign_homework`. Reading candidates does not use them up; only assigned problems do.
  If you ask for a narrower topic inside the lesson, the tutor searches for that instead and uses it as the homework title.
  A search ranks every unseen problem in the subject and difficulty range, about 100 ms per search.
- **From the dashboard** ("Get problems" on a homework item), the server picks the unseen problems whose rare words
  overlap most with the topic. That is a keyword match only: for a topic it cannot recognise it falls back to random
  problems of the same subject, so the tutor's choice is the more reliable of the two.
- When a topic is given, relevance decides: AMC and MATH problems compete on equal terms instead of AMC going first.
- If the tutor writes a problem itself (only when the bank cannot supply one), it must draw its numbers with the
  `fresh_numbers` tool. A number is not handed out again until about 10,000 words of tutoring have been written since it
  was last used, so the same values do not come back in the same session. `FRESH_NUMBERS_COOLDOWN_WORDS` overrides that.
- The tutor also passes the difficulty of its problem (level 1–5) and matches it to what the learner is training on: the
  level of the homework, test or set being reviewed, or the subject's `working_level` from `get_learner_summary` (the
  average level of the last 10 attempts, or the mastery estimate when there are none). Hard training gets hard generated
  problems; easy training gets easy ones.

## Figures
The tutor can draw a diagram, and stored problems can show their real figure.

**Diagrams the tutor draws.** In any chat the tutor can call `draw_diagram`, which describes a figure with points,
lines, circles, arcs and angle marks. The server draws it as an image and returns the coordinates of every point
and any problems it found, because the tutor cannot see what it drew. For common figures it supplies only the
measures and helpers do the geometry: a triangle from its angles or sides, a regular polygon, parallel lines with
a transversal, tangent lines to a circle, a midpoint, the foot of a perpendicular, or the intersection of two lines.

**Figures of stored problems.** `npm run figures` handles problems that need a figure:
- AMC 10 problems: the figure is downloaded from AoPS's image host using `data/raw/amc/amc10_atlas.json`.
- Problems whose source kept Asymptote drawing code: compiled to SVG. This needs Asymptote (`brew install asymptote`)
  and TeX Live (`brew install --cask basictex`, then `sudo tlmgr install dvisvgm`) plus Ghostscript
  (`brew install ghostscript`). Drawing code that calls the system or reads files is never compiled.
- Much of the stored drawing code was written for AoPS's Olympiad package, which no longer ships with Asymptote; the
  script downloads it once to `data/asy/olympiad.asy` and adds the imports those blocks assume.

A problem becomes servable once every one of its figures exists, and the image appears with the problem on tests,
homework and in the tutor's results. The files are in `data/figures/`, which is not committed. Running the script
again only processes problems that still lack a figure.

The tutor cannot see a stored figure either. When the source kept the drawing code it receives that; otherwise it
should ask you what the figure shows.

## Memory
The tutor keeps a long-term memory that every conversation can read:
- **What the tutor saves.** During a chat it can call `save_memory` with a preference, a weakness, a strength or a
  note (goals, background, constraints), and `forget_memory` when a weakness is resolved. Near-duplicate notes are
  merged, and the memory holds at most 40 entries.
- **What you save.** The dashboard card **What your tutor remembers** lists every entry. Add one there (for
  example "I haven't learned logarithms yet") or delete anything that is wrong.
- **How it is used.** Each new tutor session gets the memory, plus a short digest of the five most recent
  conversations, in its system prompt. `get_learner_summary` returns the same memory during a chat.

`check_answer` only grades an answer the learner has submitted; the tutor is told to do its own arithmetic. Tool
calls are also capped per message in case a model loops: `check_answer` refuses after 20 calls, and a turn is
aborted after 40 tool calls or 8 identical ones.

## Dev
- `npm run figures` downloads or compiles the figures of stored problems
- `npm test` runs the unit tests (grading, test assembly, plan, homework, AMC import, memory, tool limits, diagrams)
- `npm run reset` wipes your progress (tests, plans, homework, chats, memory) but keeps the problem bank, after saving a backup in `data/`
- `node scripts/e2e.mjs http://localhost:3000` runs a full flow against a running server (uses the real LLM, takes about 3 min, and writes to the DB; set `LEARN_DB` to a copy if you want)

## POC limitations
No way to sit a whole past paper as one test; AMC problems have no stored solutions; 55 problems still lack a figure; the tutor cannot see images; JS answer checker instead of SymPy; native tools only (no MCP servers yet); vanilla JS UI.
