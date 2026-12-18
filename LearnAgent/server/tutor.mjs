// Copilot SDK integration: one session per learning activity, with mode-specific tools.
import { CopilotClient, defineTool } from "@github/copilot-sdk";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SUBJECTS } from "./db.mjs";
import {
  getAssessment, subjectBreakdown, skillEstimates, recordDiagnosis, savePlan, getActivePlan,
  findPracticeProblems, useAsExample, createHomework, getHomework, getErrorLog, recordErrorReview, stripAsy, problemText,
} from "./learning.mjs";
import { gradeAnswer } from "./grade.mjs";
import { MEMORY_KINDS, listMemories, saveMemory, forgetMemory, memoryBlock } from "./memory.mjs";
import { renderDiagram, DiagramError, ELEMENT_TYPES, DIAGRAM_REFERENCE } from "./diagram.mjs";
import { freshNumbers } from "./numbers.mjs";

// Per-message limits. A model that loops on tools is told to stop, then cut off.
export const CHECK_ANSWER_LIMIT = 20;
export const MAX_TOOL_CALLS = 40;
export const MAX_IDENTICAL_CALLS = 8;
export const FIND_TOPIC_LIMIT = 6;
export const DRAW_LIMIT = 15; // diagrams drawn per message before the tool tells the model to stop
export const FRESH_NUMBERS_LIMIT = 8; // fresh-number draws per message // topic searches per message before the tool tells the model to stop

const COMMON_RULES = `
You are an encouraging, rigorous AMC 10 coach for a single learner.
Formatting: write math in LaTeX using $...$ inline and $$...$$ for display. Keep replies focused and readable; use short paragraphs and lists.
Integrity rules:
- Scores, correctness and answer keys come only from tools. Never invent problem data, scores or answers.
- Use problems from the problem bank (find_example_problems, find_topic_problems, error log): their answers are verified.
  Practice and homework must be about the topic of the lesson or plan item; pick problems that test that topic.
  Write your own problem only when the bank cannot provide one, and only when you are certain of its answer without tools.
  A problem you write yourself must take its numbers from fresh_numbers (and pass its level); it only hands out values that have not been used recently.
  Match the difficulty of a problem you write to what the learner is training on: hard problems when the material is hard
  (level 4-5: several steps, larger numbers, a less obvious first move), easy problems when it is easy (level 1-2: one step,
  small numbers). Take the level from the homework, test or set you are reviewing; otherwise from the subject's working_level
  in get_learner_summary.
- Do your own arithmetic and show the steps. check_answer grades an answer the learner has submitted: call it once per learner
  answer, and never to verify your own computations.
- Prefer the stored solutions returned by tools. AMC past problems have an answer key but no stored solution: solve them yourself.
- Multiple-choice problems (choices A-E) are answered with a letter; the learner may also type the value.
- Problems solved with heavy hints are "assisted", not mastered; say so honestly.
Diagrams:
- Draw a diagram whenever you explain a geometry idea or state a geometry problem, including problems you write yourself
  and practice sets: call draw_diagram and copy the line it returns into your reply. Default to drawing whenever a figure
  would help the learner see the setup.
- The explanation itself gets a figure too: when you explain a geometric fact or formula, draw it before or alongside the explanation, not only for the problems.
- In a problem set, draw one diagram for every geometry problem that has a figure, not just for the first one.
- Do not redraw a problem from the bank that already shows a figure (it arrives with an image or with its drawing code).
- You cannot see the image: judge it by the coordinates and summary returned, and fix any error or warning (redraw at most twice).
- Prefer the helpers (triangle, regular_polygon, parallel_lines, tangents, midpoint, foot, intersection) to typing coordinates.
- When you show a problem from the bank (in a lesson, review, problem set or homework), keep its statement exactly as the tool gave it,
  including any ![figure](...) line: that line displays the figure. Never drop it; a geometry problem that refers to a figure is incomplete without it.
- When a stored problem's figure is missing, ask the learner what the figure shows instead of guessing.
Memory:
- Your system prompt and get_learner_summary hold your long-term memory (preferences, weaknesses, strengths, notes) and a digest of recent sessions.
  Rely on it: do not re-teach strengths, adapt to preferences, and watch for listed weaknesses.
- When you learn something durable, call save_memory: a goal or constraint ("has not learned logarithms yet"), a teaching preference,
  a persistent misconception (weakness), or a weakness that is now solid (strength). Save at most 2 per session and only what is new.
  When a listed weakness is resolved, call forget_memory on it. Never store single-problem details; the error log tracks those.`;

const json = (o) => JSON.stringify(o);

// --- Model provider -------------------------------------------------------
// By default the SDK authenticates as the logged-in GitHub Copilot user.
// Alternatively, route model calls through any OpenAI-compatible provider
// (BYOK). DashScope (Alibaba Qwen) is supported out of the box via
// DASHSCOPE_API_KEY; any other endpoint works via TUTOR_BASE_URL + TUTOR_API_KEY.
// Values may live in a .env file in the project root (KEY=VALUE lines).
function loadDotEnv() {
  try {
    const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".env"), "utf8");
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch { /* no .env file */ }
}
loadDotEnv();

export function providerConfig() {
  if (process.env.TUTOR_BASE_URL) {
    const p = { type: process.env.TUTOR_PROVIDER_TYPE ?? "openai", baseUrl: process.env.TUTOR_BASE_URL };
    if (process.env.TUTOR_BEARER_TOKEN) p.bearerToken = process.env.TUTOR_BEARER_TOKEN;
    else if (process.env.TUTOR_API_KEY) p.apiKey = process.env.TUTOR_API_KEY;
    return p;
  }
  if (process.env.DASHSCOPE_API_KEY) {
    return { type: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: process.env.DASHSCOPE_API_KEY };
  }
  return null; // use the logged-in Copilot user
}

export const DEFAULT_MODEL = process.env.DASHSCOPE_API_KEY && !process.env.TUTOR_BASE_URL ? "qwen-max" : null;
const obj = (properties, required = []) => ({ type: "object", properties, required });
const subjectEnum = { type: "string", enum: SUBJECTS };

/** Per-chat state for one user message: counts tool calls so a looping model can be stopped. */
export class TurnBudget {
  constructor() {
    this.checkAnswer = 0;
    this.findTopic = 0;
    this.draw = 0;
    this.fresh = 0;
  }
  /** Counts one fresh_numbers call; returns an error object for the model once the limit is passed. */
  spendFreshNumbers() {
    if (++this.fresh <= FRESH_NUMBERS_LIMIT) return null;
    return { error: `You have drawn fresh numbers ${FRESH_NUMBERS_LIMIT} times in this message. Write the problems from the numbers you already have, or offer problems from the bank instead.` };
  }
  /** Counts one draw_diagram call; returns an error object for the model once the limit is passed. */
  spendDraw() {
    if (++this.draw <= DRAW_LIMIT) return null;
    return { error: `You have drawn ${DRAW_LIMIT} diagrams in this message. Stop drawing and reply with the diagrams you have.` };
  }
  /** Counts one find_topic_problems call; returns an error object for the model once the limit is passed. */
  spendFindTopic() {
    if (++this.findTopic <= FIND_TOPIC_LIMIT) return null;
    return { error: `You have already searched ${FIND_TOPIC_LIMIT} times in this message. Stop searching: choose from the candidates you have and call assign_homework, or tell the learner that few problems on this topic are left.` };
  }
  /** Counts one check_answer call; returns an error object for the model once the limit is passed. */
  spendCheckAnswer() {
    if (++this.checkAnswer <= CHECK_ANSWER_LIMIT) return null;
    return { error: `check_answer limit (${CHECK_ANSWER_LIMIT}) reached for this message. Do not call any tool again in this message: reply to the learner now.` };
  }
}
const NO_BUDGET = { spendCheckAnswer: () => null, spendFindTopic: () => null, spendDraw: () => null, spendFreshNumbers: () => null };

/** A problem as the tutor sees it: statement, choices, verified answer, and the solution when one is stored. */
const showProblem = (p) => ({
  id: p.id, subject: p.subject, source: p.source, level: p.level, problem: problemText(p),
  ...(p.choices ? { choices: JSON.parse(p.choices) } : {}),
  answer: p.answer, ...(p.solution_latex ? { solution: stripAsy(p.solution_latex) } : {}), ...(p.url ? { url: p.url } : {}),
  ...(p.url ? { url: p.url } : {}),
  ...(p.relevance ? { relevance: p.relevance } : {}),
  ...(p.figure ? { figures: JSON.parse(p.figure).length } : {}),
  ...(figureSource(p.problem_latex) ? { figure_source: figureSource(p.problem_latex) } : {}),
});

/** The drawing code behind a stored figure, if the source kept it: the tutor reads it in place of seeing the image. */
function figureSource(latex) {
  const blocks = [...String(latex ?? "").matchAll(/```\s*asy\b([\s\S]*?)(?:```|$)|\[asy\]([\s\S]*?)\[\/asy\]/g)].map((m) => (m[1] ?? m[2]).trim());
  return blocks.length ? blocks.slice(0, 2).join("\n").slice(0, 900) : null;
}
const anySubject = { type: "string", enum: ["Mixed", ...SUBJECTS], description: "Subject to search; Mixed searches every subject" };

/** `ctx` carries the chat id and the per-message budget when the tools belong to a live chat. */
export function sharedTools(db, ctx = {}) {
  const budget = ctx.budget ?? NO_BUDGET;
  return {
    get_learner_summary: defineTool("get_learner_summary", {
      description: "Get the learner's estimated mastery per subject (0-1), recent test scores, the active study plan, and your long-term memory entries (with ids).",
      parameters: obj({}),
      skipPermission: true,
      handler: () => {
        const plan = getActivePlan(db);
        return json({
          skills: skillEstimates(db),
          recent_tests: db.prepare("SELECT id, kind, score, submitted_at FROM assessments WHERE submitted_at IS NOT NULL ORDER BY id DESC LIMIT 5").all(),
          active_plan: plan && { summary: plan.summary, start_date: plan.start_date, items: plan.items.map((i) => ({ week: i.week, day: i.day, type: i.type, subject: i.subject, topic: i.topic, status: i.status })) },
          memory: listMemories(db).map((m) => ({ id: m.id, kind: m.kind, content: m.content })),
        });
      },
    }),
    check_answer: defineTool("check_answer", {
      description: "Grade ONE answer the learner has submitted. Call it once per learner answer, never to check your own arithmetic. Pass problem_id when the problem came from a tool (its answer key is looked up), or correct_answer for a problem you wrote yourself. Accepts a choice letter (A-E) or a value.",
      parameters: obj({
        learner_answer: { type: "string" },
        problem_id: { type: "string" },
        correct_answer: { type: "string" },
      }, ["learner_answer"]),
      skipPermission: true,
      handler: ({ learner_answer, problem_id, correct_answer }) => {
        const given = String(learner_answer ?? "").trim();
        const row = problem_id ? db.prepare("SELECT answer, choices FROM problems WHERE id = ?").get(problem_id) : null;
        if (problem_id && !row) return json({ error: `Unknown problem_id '${problem_id}'. Pass correct_answer instead.` });
        const expected = row ?? { answer: correct_answer };
        if (expected.answer == null || expected.answer === "") return json({ error: "Pass problem_id or correct_answer." });
        if (given !== "") {
          const limit = budget.spendCheckAnswer();
          if (limit) return json(limit);
        }
        const choices = row?.choices ? JSON.parse(row.choices) : null;
        const keys = [...new Set(String(expected.answer).toUpperCase().match(/\b[A-E]\b/g) ?? [])];
        return json({
          learner_answer: given,
          correct: gradeAnswer(expected, given),
          correct_answer: choices ? keys.map((k) => `${k} (${choices[k]})`).join(" or ") : expected.answer,
        });
      },
    }),
    draw_diagram: defineTool("draw_diagram", {
      description: "Draw a geometry diagram for the learner and get back the coordinates of every named point plus any problems found. After a successful call, copy the 'include' line into your reply to show the diagram. You cannot see the image, so check the returned points, summary and warnings. If it reports an error, fix the description and call again.\n\n" + DIAGRAM_REFERENCE,
      parameters: obj({
        elements: {
          type: "array", minItems: 1, maxItems: 40,
          items: { type: "object", properties: { type: { type: "string", enum: ELEMENT_TYPES } }, required: ["type"], additionalProperties: true },
        },
      }, ["elements"]),
      skipPermission: true,
      handler: (args) => {
        const limit = budget.spendDraw();
        if (limit) return json(limit);
        try {
          const { svg, warnings, points, summary } = renderDiagram(args);
          const { lastInsertRowid } = db.prepare("INSERT INTO diagrams (chat_id, spec, svg) VALUES (?, ?, ?)").run(ctx.chatId ?? null, JSON.stringify(args.elements).slice(0, 8000), svg);
          const id = Number(lastInsertRowid);
          return json({ diagram_id: id, include: `![diagram](diagram:${id})`, summary, points, warnings });
        } catch (e) {
          if (e instanceof DiagramError) return json({ error: e.message });
          throw e;
        }
      },
    }),
    fresh_numbers: defineTool("fresh_numbers", {
      description: "Draw the numbers for a problem you write yourself. Returns values between min and max (in steps of step) that have not been used recently in a problem you wrote, and marks them used; a value frees up again only after you have written thousands of words, so the learner does not see the same numbers twice in a session. Call it before writing the problem and build the problem from exactly the values it returns, using only the values the problem needs. Pass level: the difficulty of the problem you are writing, matched to what the learner is training at.",
      parameters: obj({
        min: { type: "number" },
        max: { type: "number" },
        step: { type: "number", description: "Spacing between allowed values (default 1; use 0.5 or 0.25 for quarters)" },
        count: { type: "integer", minimum: 1, maximum: 10, description: "How many values (default 2)" },
        level: { type: "integer", minimum: 1, maximum: 5, description: "Difficulty of the problem being written: 1 easiest, 5 hardest. Use the level the learner is training at." },
      }, ["min", "max", "level"]),
      skipPermission: true,
      handler: (args) => {
        const limit = budget.spendFreshNumbers();
        if (limit) return json(limit);
        try {
          return json(freshNumbers(db, { ...args, chat_id: ctx.chatId ?? null }));
        } catch (e) {
          return json({ error: e.message });
        }
      },
    }),
    save_memory: defineTool("save_memory", {
      description: "Keep something durable about this learner for all future sessions. kinds: preference (how they like to be taught), weakness (a persistent misconception or gap), strength (a skill now solid), note (goal, background, constraint). Save at most 2 per session and only what is new.",
      parameters: obj({
        kind: { type: "string", enum: Object.keys(MEMORY_KINDS) },
        content: { type: "string", description: "One sentence." },
      }, ["kind", "content"]),
      skipPermission: true,
      handler: (args) => json(saveMemory(db, { ...args, chat_id: ctx.chatId ?? null })),
    }),
    forget_memory: defineTool("forget_memory", {
      description: "Delete an outdated memory by its id (ids are listed in get_learner_summary), e.g. a weakness the learner has overcome.",
      parameters: obj({ id: { type: "integer" } }, ["id"]),
      skipPermission: true,
      handler: ({ id }) => json(forgetMemory(db, id)),
    }),
    record_diagnosis: defineTool("record_diagnosis", {
      description: "Save the diagnosed cause of a missed problem: concept (missing idea), strategy (could not find approach), execution (careless/arithmetic error), timing (too slow), uncertain (guessed / unclear reasoning).",
      parameters: obj({
        problem_id: { type: "string" },
        cause: { type: "string", enum: ["concept", "strategy", "execution", "timing", "uncertain"] },
        note: { type: "string", description: "One sentence: the specific skill or misconception" },
      }, ["problem_id", "cause"]),
      skipPermission: true,
      handler: (args) => json(recordDiagnosis(db, args)),
    }),
    find_example_problems: defineTool("find_example_problems", {
      description: "Get unseen practice problems for worked examples or guided practice, the most relevant to `topic` first. Every answer is verified. source=amc (default) returns past AMC problems: they have choices and an answer key (a letter) but no stored solution, so solve them yourself. source=math returns MATH-dataset problems that include a worked solution. Returned problems are marked as seen.",
      parameters: obj({
        subject: anySubject,
        topic: { type: "string", description: "The topic the problems should be about" },
        level_min: { type: "integer", minimum: 1, maximum: 5 },
        level_max: { type: "integer", minimum: 1, maximum: 5 },
        count: { type: "integer", minimum: 1, maximum: 5 },
        source: { type: "string", enum: ["amc", "math", "mixed"] },
      }, ["subject"]),
      skipPermission: true,
      handler: (args) => {
        const probs = findPracticeProblems(db, { subject: args.subject === "Mixed" ? null : args.subject, topic: args.topic ?? null, level_min: args.level_min ?? 1, level_max: args.level_max ?? 5, count: args.count ?? 3, source: args.source ?? "amc" });
        probs.forEach((p) => useAsExample(db, p.id));
        return json(probs.map(showProblem));
      },
    }),
    find_topic_problems: defineTool("find_topic_problems", {
      description: "Find unseen practice problems for a homework set on a topic. Returns candidates (problem, choices, answer and solution when stored). They are ordered by a keyword match with the topic, which is only a first pass: a low relevance does not mean off-topic. Read them, keep the ones that genuinely test the topic, and pass those ids to assign_homework. Call again for different candidates. Nothing counts as used until it is assigned.",
      parameters: obj({
        subject: anySubject,
        topic: { type: "string" },
        level_min: { type: "integer", minimum: 1, maximum: 5 },
        level_max: { type: "integer", minimum: 1, maximum: 5 },
        count: { type: "integer", minimum: 3, maximum: 20, description: "How many candidates to read (default 12)" },
      }, ["subject", "topic"]),
      skipPermission: true,
      handler: (args) => {
        const limit = budget.spendFindTopic();
        if (limit) return json(limit);
        const probs = findPracticeProblems(db, { subject: args.subject === "Mixed" ? null : args.subject, topic: args.topic, level_min: args.level_min ?? 1, level_max: args.level_max ?? 5, count: args.count ?? 12 });
        return json({ candidates: probs.map(showProblem) });
      },
    }),
  };
}

function reviewMode(db, assessmentId, ctx) {
  const t = sharedTools(db, ctx);
  return {
    title: `Test #${assessmentId} review & study plan`,
    kickoff: "I just submitted my test. Please review my results, help me understand my mistakes, and then build my study plan.",
    system: `${COMMON_RULES}
Current activity: REVIEW of simulated test #${assessmentId} (already submitted) and creating a one-month study plan.
Workflow:
1. Call get_test_results. Give a short overview: score out of 150 (AMC scoring: +6 correct, +1.5 blank, 0 wrong), strengths, weak subjects.
2. Pick the 2-4 most important missed problems. For each, briefly ask what the learner tried OR explain the key idea, then call record_diagnosis with your best judgment.
   Do not walk through every problem unless asked. Keep the conversation moving.
3. When the learner is ready (or after the diagnosis), call propose_study_plan with a 4-week plan:
   Week 1 repair biggest gaps, Week 2 strategies, Week 3 mixed + timed practice, Week 4 consolidate + retest.
   About 4-5 items per week (lessons and homework mostly; one checkin per week; final week ends with a 'test' item). Use subjects exactly: ${SUBJECTS.join(", ")} (or "Mixed").
   Topics should be specific (e.g. "Complementary counting", "Modular arithmetic: remainders").
4. Summarize the plan and tell the learner to start from the Dashboard.`,
    tools: [
      t.get_learner_summary, t.check_answer, t.record_diagnosis, t.save_memory, t.forget_memory, t.draw_diagram, t.fresh_numbers,


      defineTool("get_test_results", {
        description: "Get the submitted test: score, per-subject breakdown, and every problem with the learner's answer, correctness, time spent, correct answer and official solution.",
        parameters: obj({}),
        skipPermission: true,
        handler: () => {
          const a = getAssessment(db, assessmentId, { includeSolutions: true });
          return json({ id: a.id, kind: a.kind, score: a.score, max: a.items.length * 6, by_subject: subjectBreakdown(a), problems: a.items });
        },
      }),
      defineTool("propose_study_plan", {
        description: "Save the learner's study plan. The backend validates it and replaces any active plan.",
        parameters: obj({
          summary: { type: "string", description: "2-4 sentences: diagnosis and goals for the month" },
          weeks: {
            type: "array",
            items: obj({
              week: { type: "integer" },
              focus: { type: "string" },
              items: {
                type: "array",
                items: obj({
                  day: { type: "integer", description: "1-7 within the week" },
                  type: { type: "string", enum: ["lesson", "homework", "review", "checkin", "test"] },
                  subject: { type: "string", enum: [...SUBJECTS, "Mixed"] },
                  topic: { type: "string" },
                  description: { type: "string" },
                }, ["day", "type", "topic"]),
              },
            }, ["week", "items"]),
          },
        }, ["summary", "weeks"]),
        skipPermission: true,
        handler: (args) => json(savePlan(db, { ...args, assessment_id: assessmentId })),
      }),
    ],
  };
}

function lessonMode(db, planItemId, ctx) {
  const t = sharedTools(db, ctx);
  const item = db.prepare("SELECT * FROM plan_items WHERE id = ?").get(planItemId);
  if (!item) throw new Error("Plan item not found");
  const subject = SUBJECTS.includes(item.subject) ? item.subject : null;
  return {
    title: `Lesson: ${item.topic}`,
    kickoff: `Let's start today's lesson on "${item.topic}".`,
    system: `${COMMON_RULES}
Current activity: LESSON. Plan item #${item.id}: type=${item.type}, subject=${item.subject ?? "Mixed"}, topic="${item.topic}". ${item.description ?? ""}
Workflow (interactive; one step per message, wait for the learner):
1. Check get_learner_summary, then explain the core concept(s) of the topic concisely with key formulas and when to use them.
2. Worked example: call find_example_problems with the lesson topic and choose one that is about the topic; present the problem, then walk through the solution step by step, explaining WHY each step works. Base it on the stored solution.
3. Invite questions and answer them. Offer another example if helpful.
4. Guided practice: give one more problem from find_example_problems (with the lesson topic) WITHOUT the answer. Let the learner try. Give progressive hints only when asked (nudge -> approach -> key step). Check their answer with check_answer (one call).
5. When the learner is ready, build the homework: call find_topic_problems with this lesson's topic (count 12), read the candidates and
   keep the 5 that genuinely test the topic, in increasing difficulty. The search covers the whole problem bank, so repeating the same search returns the same problems: search at most 3 times, with different wording only if the first candidates do not fit, and if fewer than 5 fit, assign those that do and say so. Then call assign_homework with their problem_ids.
   If the learner asks for a narrower topic within the lesson, search for that narrower topic instead and use it as the homework topic.
   The homework must be about the lesson topic: never assign a problem that is unrelated to it.`,
    tools: [
      t.get_learner_summary, t.check_answer, t.find_example_problems, t.find_topic_problems, t.save_memory, t.forget_memory, t.draw_diagram, t.fresh_numbers,


      defineTool("assign_homework", {
        description: "Create the homework set for this lesson. Pass problem_ids: the ids of problems from find_topic_problems that genuinely test the lesson topic (about 5, increasing difficulty, easiest first). Without problem_ids the server picks by keyword match, which can be off-topic.",
        parameters: obj({
          subject: anySubject,
          topic: { type: "string" },
          problem_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "Ids chosen from find_topic_problems" },
          count: { type: "integer", minimum: 3, maximum: 10 },
          level_min: { type: "integer", minimum: 1, maximum: 5 },
          level_max: { type: "integer", minimum: 1, maximum: 5 },
          source: { type: "string", enum: ["amc", "math", "mixed"] },
        }, ["topic"]),
        skipPermission: true,
        handler: (args) => {
          const id = createHomework(db, { ...args, count: args.problem_ids ? undefined : args.count, subject: args.subject ?? subject ?? "Mixed", plan_item_id: planItemId, source: args.source ?? "amc" });
          db.prepare("UPDATE plan_items SET status = 'done' WHERE id = ? AND type = 'lesson'").run(planItemId);
          return json({ homework_id: id, message: "Homework created. The learner can open it from the Dashboard." });
        },
      }),
    ],
  };
}

function homeworkReviewMode(db, homeworkId, ctx) {
  const t = sharedTools(db, ctx);
  const hw = db.prepare("SELECT topic FROM homework WHERE id = ?").get(homeworkId);
  return {
    title: `Homework #${homeworkId} review`,
    kickoff: "I submitted my homework. Can you go over it with me?",
    system: `${COMMON_RULES}
Current activity: HOMEWORK REVIEW of homework #${homeworkId} (already submitted).
Call get_homework_results. Celebrate what went well, explain each mistake clearly using the stored solution (solve it yourself when none is stored), record_diagnosis for each missed problem, and answer questions. Suggest what to focus on next.
If you offer extra practice, give problems from find_example_problems (with topic set to "${hw?.topic ?? ""}") rather than writing your own. Check each learner answer with check_answer (one call per answer).`,
    tools: [
      t.get_learner_summary, t.check_answer, t.record_diagnosis, t.find_example_problems, t.save_memory, t.forget_memory, t.draw_diagram, t.fresh_numbers,


      defineTool("get_homework_results", {
        description: "Get the submitted homework with answers, correctness and solutions.",
        parameters: obj({}),
        skipPermission: true,
        handler: () => json(getHomework(db, homeworkId, { includeSolutions: true })),
      }),
    ],
  };
}

function topicReviewMode(db, planItemId, ctx) {
  const t = sharedTools(db, ctx);
  const item = db.prepare("SELECT * FROM plan_items WHERE id = ?").get(planItemId);
  if (!item) throw new Error("Plan item not found");
  const subject = SUBJECTS.includes(item.subject) ? item.subject : null;
  return {
    title: `Review: ${item.topic}`,
    kickoff: `Let's do my review session on "${item.topic}".`,
    system: `${COMMON_RULES}
Current activity: TOPIC REVIEW. Plan item #${item.id}: subject=${item.subject ?? "Mixed"}, topic="${item.topic}". ${item.description ?? ""}
Goal: revisit the learner's past mistakes, then confirm the skill with fresh problems. Interactive; one problem at a time, wait for the learner.
1. Call get_error_log (subject ${subject ? `"${subject}"` : "omitted for mixed review"}). Pick up to 3 entries most related to the topic.
   If there are none, say so briefly and skip to step 3.
2. For each picked mistake: show the problem and remind the learner what they answered (do NOT reveal the correct answer). Ask them to re-solve it.
   Check with check_answer (one call). Give progressive hints only if asked. Then walk through the key idea of the stored solution.
   Call record_error_review: solved=true only if they got it right without hints; otherwise false.
3. Give 2 fresh problems from find_example_problems (pass topic "${item.topic}") WITHOUT answers, one at a time; check each with check_answer (one call per answer).
4. Summarize what is now solid and what still needs work, then call complete_review.`,
    tools: [
      t.get_learner_summary, t.check_answer, t.find_example_problems, t.save_memory, t.forget_memory, t.draw_diagram, t.fresh_numbers,


      defineTool("get_error_log", {
        description: "Get the learner's unresolved past mistakes (problem, their answer, correct answer, stored solution, diagnosis).",
        parameters: obj({ subject: subjectEnum, limit: { type: "integer", minimum: 1, maximum: 20 } }),
        skipPermission: true,
        handler: (args) => json(getErrorLog(db, { subject: args.subject ?? null, limit: args.limit ?? 10 })),
      }),
      defineTool("record_error_review", {
        description: "Record the result of re-solving a past mistake. solved=true (unaided) removes it from the error log; false schedules it again in 7 days.",
        parameters: obj({ problem_id: { type: "string" }, solved: { type: "boolean" } }, ["problem_id", "solved"]),
        skipPermission: true,
        handler: ({ problem_id, solved }) => json(recordErrorReview(db, problem_id, solved)),
      }),
      defineTool("complete_review", {
        description: "Mark this review item in the study plan as done. Call at the end of the session.",
        parameters: obj({}),
        skipPermission: true,
        handler: () => {
          db.prepare("UPDATE plan_items SET status = 'done' WHERE id = ?").run(planItemId);
          return json({ ok: true });
        },
      }),
    ],
  };
}

export const MODES = { review: reviewMode, lesson: lessonMode, homework_review: homeworkReviewMode, topic_review: topicReviewMode };

export class Tutor {
  constructor(db) {
    this.db = db;
    this.client = new CopilotClient();
    this.sessions = new Map();
    this.busy = new Set();
    this.budgets = new Map(); // chat id -> TurnBudget, reset for each message the tutor answers
  }

  async start() {
    await this.client.start();
  }

  async stop() {
    await this.client.stop();
  }

  /** Reopens the existing chat for this activity unless `fresh` is set. */
  startChat(mode, refId, { fresh = false } = {}) {
    const build = MODES[mode];
    if (!build) throw new Error(`Unknown mode ${mode}`);
    const spec = build(this.db, refId);
    if (!fresh) {
      const existing = this.db.prepare("SELECT id FROM chats WHERE mode = ? AND ref_id = ? ORDER BY id DESC LIMIT 1").get(mode, refId);
      if (existing) return { id: existing.id, title: spec.title, kickoff: spec.kickoff, resumed: true };
    }
    const { lastInsertRowid } = this.db.prepare("INSERT INTO chats (mode, ref_id, title) VALUES (?, ?, ?)").run(mode, refId, spec.title);
    return { id: Number(lastInsertRowid), title: spec.title, kickoff: spec.kickoff };
  }

  getChat(id) {
    const chat = this.db.prepare("SELECT * FROM chats WHERE id = ?").get(id);
    if (!chat) return null;
    chat.messages = this.db.prepare("SELECT role, content, args FROM chat_messages WHERE chat_id = ? ORDER BY id").all(id);
    chat.kickoff = MODES[chat.mode](this.db, chat.ref_id).kickoff;
    return chat;
  }

  async #session(chat) {
    if (this.sessions.has(chat.id)) return this.sessions.get(chat.id);
    const budget = this.budgets.get(chat.id);
    const spec = MODES[chat.mode](this.db, chat.ref_id, { chatId: chat.id, budget });
    const provider = providerConfig();
    const model = process.env.TUTOR_MODEL ?? DEFAULT_MODEL;
    const config = {
      // A custom provider (BYOK) requires an explicit model.
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      streaming: true,
      tools: spec.tools,
      availableTools: ["custom:*"],
      // The tutor's long-term memory and recent sessions ride along with the mode instructions.
      systemMessage: { mode: "append", content: `${spec.system}\n\n${memoryBlock(this.db, chat.id)}` },
      onPermissionRequest: () => ({ kind: "reject" }),
    };
    let session;
    if (chat.sdk_session_id) {
      try {
        session = await this.client.resumeSession(chat.sdk_session_id, config);
      } catch {
        session = null;
      }
    }
    if (!session) {
      session = await this.client.createSession(config);
      this.db.prepare("UPDATE chats SET sdk_session_id = ? WHERE id = ?").run(session.sessionId, chat.id);
    }
    this.sessions.set(chat.id, session);
    return session;
  }

  /** Sends a user message and streams events via onEvent({type, ...}). Resolves when the turn ends. */
  async send(chatId, text, onEvent) {
    const chat = this.db.prepare("SELECT * FROM chats WHERE id = ?").get(chatId);
    if (!chat) throw new Error("Chat not found");
    if (this.busy.has(chatId)) throw new Error("The tutor is still answering the previous message");
    this.busy.add(chatId);
    const unsubs = [];
    try {
      // A fresh budget for this message. Tools built earlier for this chat count against the same object.
      const budget = this.budgets.get(chatId) ?? new TurnBudget();
      budget.checkAnswer = 0;
      budget.findTopic = 0;
      budget.draw = 0;
      budget.fresh = 0;
      this.budgets.set(chatId, budget);
      const session = await this.#session(chat);
      this.db.prepare("INSERT INTO chat_messages (chat_id, role, content) VALUES (?, 'user', ?)").run(chatId, text);
      const parts = [];
      const toolCalls = new Map(); // "name args" -> count, to spot a model repeating itself
      let toolCallsTotal = 0;
      const done = new Promise((resolve, reject) => {
        unsubs.push(session.on("assistant.message_delta", (e) => onEvent({ type: "delta", text: e.data.deltaContent ?? "" })));
        unsubs.push(session.on("assistant.message", (e) => {
          if (e.data.content) {
            parts.push(e.data.content);
            this.db.prepare("INSERT INTO chat_messages (chat_id, role, content) VALUES (?, 'assistant', ?)").run(chatId, e.data.content);
            onEvent({ type: "message", text: e.data.content });
          }
        }));
        unsubs.push(session.on("tool.execution_start", (e) => {
          const name = e.data.toolName ?? "tool";
          const args = e.data.arguments === undefined ? null : JSON.stringify(e.data.arguments).slice(0, 300);
          onEvent({ type: "tool", name, args });
          this.db.prepare("INSERT INTO chat_messages (chat_id, role, content, args) VALUES (?, 'tool', ?, ?)").run(chatId, name, args);
          const key = `${name} ${args}`;
          toolCalls.set(key, (toolCalls.get(key) ?? 0) + 1);
          if (++toolCallsTotal === MAX_TOOL_CALLS || toolCalls.get(key) === MAX_IDENTICAL_CALLS) {
            // The model is stuck in a tool loop: stop this turn instead of letting it run to the timeout.
            const repeats = toolCalls.get(key);
            const what = toolCallsTotal === MAX_TOOL_CALLS ? `made ${MAX_TOOL_CALLS} tool calls` : `called ${name} ${repeats} times in a row`;
            session.abort().catch(() => {});
            reject(new Error(`The tutor was stopped: it ${what} without replying. Please try again.`));
          }
        }));
        unsubs.push(session.on("session.idle", () => resolve()));
        unsubs.push(session.on("session.error", (e) => reject(new Error(e.data?.message ?? "Session error"))));
      });
      await session.send({ prompt: text });
      let timer;
      try {
        await Promise.race([done, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("Tutor timed out")), 5 * 60_000); })]);
      } finally {
        clearTimeout(timer); // otherwise the pending timeout keeps the process alive for 5 minutes
      }
      if (!parts.length) throw new Error("The tutor ended its reply without writing anything. Please send your message again.");
      return parts.join("\n\n");
    } finally {
      unsubs.forEach((u) => u());
      this.busy.delete(chatId);
    }
  }
}
