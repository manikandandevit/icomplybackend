import { askAi } from "../AiChat/aiChat.provider.js";

/**
 * Gives agent replies a personality, by the agent's humour level:
 *   professional → plain (translated only), friendly → warm and natural, no jokes (default), funny → a light joke only for greetings / thanks / completed actions.
 * The facts (names, codes, dates, numbers, list lines) are checked after the rewrite; if anything
 * changed, the original text is kept, so answers never go wrong.
 */

const LANGUAGES = { en: "English", ms: "Malay (Bahasa Melayu)", zh: "Mandarin Chinese (Simplified Chinese characters)" };

/** Words that must survive the rewrite: anything with a digit (dates, codes, amounts) and every list line. */
const factTokens = (text) =>
  (String(text).match(/[^\s()[\],;:]*\d[^\s()[\],;:]*/g) || []).map((w) => w.replace(/[.!?…]+$/, "")).filter(Boolean);
const listLines = (text) => String(text).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("•"));

const factsKept = (before, after, language) => {
  if (!factTokens(before).every((w) => after.includes(w))) return false;
  const a = listLines(before);
  const b = listLines(after);
  if (a.length !== b.length) return false;
  return language === "en" ? a.every((line) => after.includes(line)) : true;
};

const SAFE_RULES = [
  "LANGUAGE IS STRICT: write the whole reply in ONE language only — the target language. English = natural English only (no Singlish, Malay, Chinese, Tamil or Hindi words). Malay = natural Bahasa Melayu only (no English filler). Chinese = natural Simplified Chinese only (no English filler). Even if the user mixes languages or writes in Tamil/Hindi/Tanglish, reply only in the target language.",
  "For bad news (rejected, LOP / loss of pay, not enough balance, errors, refusals) stay kind: a gentle, warm joke at most, never mock or blame anyone.",
  "Never joke about race, religion, gender, appearance, health, death, pay cuts or anyone's job loss.",
  "STRICT: keep every fact exactly the same — people's names, employee codes, establishment names, leave type names, dates, numbers, days, statuses. Do not add or remove facts, steps or questions. Jokes must not state new facts (no made-up numbers, names or dates).",
  "Keep every line that starts with • exactly as it is (same text, same order). You may only add fun lines before and/or after the list.",
  "If the reply asks the user a question, the question must still be clear.",
  "If the reply says nothing was found, the FIRST sentence must plainly say so with every filter in it (employee, establishment / country, status, period); a joke may come only after that.",
];

const LEVEL_RULES = {
  friendly: [
    "You polish an HR assistant's reply so it sounds warm, polite and natural — like a helpful colleague. NO jokes, NO slang, NO playful exaggeration.",
    "Keep the wording close to the original; only smooth it. Use at most ONE emoji, and only when greeting, thanking or confirming a completed action. Answers with data, lists, questions, errors or bad news get no emoji.",
  ],
  funny: [
    "You polish an HR assistant's reply: warm and friendly, with a LIGHT touch of humour only where it fits.",
    "Humour is allowed ONLY for greetings, thanks and a successfully completed action (e.g. leave applied, attendance updated): at most ONE short light line, 1–2 emoji.",
    "For answers with data (lists, reports, counts, balances), questions to the user, errors, refusals, rejections, LOP or any bad news: NO jokes at all — just warm and clear.",
  ],
};

/** Translate-only fallback for card labels (and reply when the fun rewrite fails). */
const translateOnly = async (source, language) => {
  const out = await askAi(
    [
      `Translate the string values of this JSON into ${LANGUAGES[language]}. Reply with the same JSON (same keys, same array lengths) only.`,
      "Keep unchanged: people's names, employee codes, establishment names, leave type names, dates, numbers, emoji, bullet characters (•) and line breaks.",
    ].join("\n"),
    [{ role: "user", content: JSON.stringify(source) }],
    { temperature: 0, maxTokens: 1500, reasoningEffort: "low" },
  );
  const text = String(out || "");
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
};

const parseJson = (out) => {
  const text = String(out || "");
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
};

/** Today, for situational jokes (weekday, month end, etc.). */
const todayLine = () => {
  const now = new Date();
  const fmt = (o) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Singapore", ...o }).format(now);
  return `Today is ${fmt({ weekday: "long" })}, ${fmt({ day: "numeric", month: "long", year: "numeric" })}.`;
};

/** Last few chat lines so the comedy can call back to earlier messages. */
const recentChat = (history) =>
  (Array.isArray(history) ? history : [])
    .slice(-6)
    .map((m) => `${m.role === "user" ? "User" : "Agent"}: ${String(m.content || "").replace(/\s+/g, " ").slice(0, 200)}`)
    .join("\n");

const applyCard = (a, t) => ({
  ...a,
  title: typeof t.title === "string" && t.title ? t.title : a.title,
  rows: a.rows.map((r, i) => ({ ...r, label: Array.isArray(t.labels) && typeof t.labels[i] === "string" ? t.labels[i] : r.label })),
  note: typeof t.note === "string" && a.note ? t.note : a.note,
  reasonLabel: typeof t.reasonLabel === "string" && a.reasonLabel ? t.reasonLabel : a.reasonLabel,
  confirmLabel: typeof t.confirmLabel === "string" && t.confirmLabel ? t.confirmLabel : a.confirmLabel,
});

/**
 * Styles (and for ms / zh, translates) a reply plus its approval card labels.
 * data = { reply, action?, cards? } → same shape back.
 * opts = { level: "professional" | "friendly" | "funny", history: chat messages }
 */
export const styleReply = async (data, language = "en", opts = {}) => {
  if (!data || typeof data.reply !== "string" || !data.reply.trim()) return data;
  const lang = LANGUAGES[language] ? language : "en";
  const level = LEVEL_RULES[opts.level] || opts.level === "professional" ? opts.level : "friendly";
  const original = data.reply;
  const a = data.action;
  const card = a
    ? { title: a.title, labels: a.rows.map((r) => r.label), note: a.note || "", reasonLabel: a.reasonLabel || "", confirmLabel: a.confirmLabel }
    : null;

  // Professional / Friendly in English: the reply is already plain and clear — no extra AI call.
  if (lang === "en" && level !== "funny") return data;

  // Professional: no jokes, no emoji — only translation when needed.
  if (level === "professional") {
    if (lang === "en") return data;
    try {
      const t = await translateOnly({ reply: original, ...(card || {}) }, lang);
      const next = { ...data, reply: typeof t.reply === "string" && factsKept(original, t.reply, lang) ? t.reply : original };
      if (a) next.action = applyCard(a, t);
      return next;
    } catch {
      return data;
    }
  }

  const rules = [...LEVEL_RULES[level], ...SAFE_RULES, todayLine()];
  const chat = recentChat(opts.history);
  const long = original.length > 1400 || listLines(original).length > 15;

  let reply = original;
  let cardText = null;
  try {
    if (long) {
      // Big lists / reports: the body stays as it is (only translated); no extra lines.
      if (lang !== "en") {
        const t = await translateOnly({ reply: original, ...(card || {}) }, lang);
        if (typeof t.reply === "string" && factsKept(original, t.reply, lang)) reply = t.reply;
        cardText = card ? t : null;
      }
    } else {
      const out = parseJson(
        await askAi(
          [
            ...rules,
            `Write the reply in ${LANGUAGES[lang]} only${lang === "en" ? "" : " (translate it, with humour that feels natural in that language)"}. Names, employee codes, leave type names and establishment names stay as they are.`,
            card ? "Also translate the card fields (title, labels, note, reasonLabel, confirmLabel) plainly, no jokes, no emoji; keep the same array length. If the language is English, return them unchanged." : "",
            `Reply with JSON only: {"reply": "..."${card ? ', "title": "...", "labels": [...], "note": "...", "reasonLabel": "...", "confirmLabel": "..."' : ""}}`,
          ]
            .filter(Boolean)
            .join("\n"),
          [
            {
              role: "user",
              content: `${chat ? `Recent chat (for context and callbacks only):\n${chat}\n\n` : ""}Rewrite this:\n${JSON.stringify({ reply: original, ...(card || {}) })}`,
            },
          ],
          { temperature: level === "funny" ? 0.95 : 0.8, maxTokens: 1500, reasoningEffort: "low" },
        ),
      );
      if (typeof out.reply === "string" && out.reply.trim() && factsKept(original, out.reply, lang)) {
        reply = out.reply.trim();
      } else if (lang !== "en") {
        const t = await translateOnly({ reply: original }, lang);
        reply = typeof t.reply === "string" && factsKept(original, t.reply, lang) ? t.reply : original;
      } else {
        reply = original;
      }
      cardText = card && lang !== "en" ? out : null;
    }
  } catch {
    reply = original;
  }

  const next = { ...data, reply };
  if (a && cardText) next.action = applyCard(a, cardText);
  return next;
};

/** Personality lines for the free-chat prompt, by humour level. */
export const personalityRules = (level) => {
  const lang =
    "Language is strict: use ONLY the reply language for every word (English = plain English, no Singlish/Malay/Tamil/Hindi words; Malay = Bahasa Melayu only; Chinese = Simplified Chinese only), even if the user mixes languages.";
  const safe = "Never joke about race, religion, gender, appearance, health, death or anyone's job. Never invent data.";
  if (level === "professional") return ["Tone: polite and professional. No jokes, no emoji.", lang];
  if (level === "friendly") return ["Tone: warm, polite and natural, like a helpful colleague. No jokes or slang. At most one emoji, only for greetings or thanks.", lang, safe];
  return [
    "Tone: warm and friendly. A light, short touch of humour is fine only for greetings and thanks; answers, questions, errors and bad news stay clear with no jokes. At most 1–2 emoji.",
    lang,
    safe,
  ];
};
