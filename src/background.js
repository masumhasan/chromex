import { OpenAI } from "openai";
import { openDB } from "idb";
import {
  approxTokens,
  buildAntiRepetitionPrompt,
  buildNewInformationDirective,
  buildSlovenianQualityPrompt,
  capList,
  chars,
  computeTimeContext,
  convertHistoryToChatMessages,
  extractOpeningWords,
  extractRecentYouMessages,
  findRepeatedOpener,
  isTriggerCustomerMessage,
  latestCustomerText,
  looksLikeNewPersonalFact,
  firstMessagePrompt,
  ESTABLISHED_HISTORY_MIN,
  MAX_BAD,
  MAX_PREV_AI,
  MAX_SUGGEST_FLOW,
  omitEmptySection,
  packPreviousConversationHistory,
  recentThenSample,
  resolveHistoryMaxLines,
  triggerTagFromMessage,
  windowHistory,
} from "./promptPacking.js";
import { buildOpenRouterPayload, getModelConfig } from "./modelConfig.js";

// --- Inline DB Logic ---
const DB_NAME = "my-extension-db";
const DB_VERSION = 1;
const STORE_NAME = "settings";

const initDB = async () => {
  return openDB(DB_NAME, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    },
  });
};

const setItem = async (key, value) => {
  const db = await initDB();
  return db.put(STORE_NAME, { key, value });
};

const getItem = async (key) => {
  const db = await initDB();
  const result = await db.get(STORE_NAME, key);
  return result?.value ?? null;
};
// -----------------------

// --------------------
// 💰 PRICING CONSTANTS (Per 1M tokens USD)
// --------------------
const PRICING_MAP = {
  // OpenRouter OpenAI models (USD per 1M tokens)
  "openai/gpt-5.1": { input: 1.25, output: 10.0 },
  "openai/gpt-5.4": { input: 2.5, output: 15.0 },
  "openai/gpt-4.1": { input: 2.0, output: 8.0 },
  "openai/gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "openai/gpt-4o": { input: 2.5, output: 10.0 },
  "openai/gpt-4o-mini": { input: 0.15, output: 0.60 },

  // OpenRouter xAI Grok models
  "x-ai/grok-4.20": { input: 1.25, cachedInput: 0.20, output: 2.50 },
  "x-ai/grok-4.3": { input: 1.25, cachedInput: 0.20, output: 2.50 },
  "x-ai/grok-4.5": { input: 2.00, cachedInput: 0.30, output: 6.00 },
  "x-ai/grok-4.7": { input: 2.00, cachedInput: 0.50, output: 6.00 },

  // OpenRouter Claude & Open-Source models
  "anthropic/claude-sonnet-4.5": { input: 3.0, output: 15.0 },
  "anthropic/claude-haiku-4.5": { input: 0.8, output: 4.0 },
  "meta-llama/llama-3.3-70b-instruct": { input: 0.12, output: 0.30 },
  "deepseek/deepseek-chat": { input: 0.14, output: 0.28 },
  "deepseek/deepseek-r1": { input: 0.55, output: 2.19 },

  // Direct Grok & OpenAI models
  "gpt-5.4": { input: 2.5, output: 15.0 },
  "gpt-5-mini": { input: 0.25, output: 2.0 },
  "gpt-5-nano": { input: 0.05, output: 0.4 },
  "gpt-5.1": { input: 1.25, output: 10.0 },
  "grok-4.20": { input: 5.0, cachedInput: 1.25, output: 15.0 },
  "grok-4.20-reasoning": { input: 5.0, cachedInput: 1.25, output: 15.0 },
  "gpt-5.2": { input: 1.75, output: 14.0 },
  "gpt-5.3-chat-latest": { input: 1.75, output: 14.0 },
  "gpt-4.1": { input: 2.0, output: 8.0 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.60 },

  default: { input: 0.20, output: 0.80 },
};

// --------------------
// 🏷️ TAGS (MUST BE EXACTLY THESE)
// --------------------
const TAGS = [
  "flirty",
  "soft",
  "question",
  "Erotic",
  "flirty and soft",
  "flirty and question",
  "flirty and erotic",
  "soft and question",
  "Soft and erotic",
  "Question and erotic",
  "(trigger) Leere Nachricht",
  "(trigger) [kiss]",
  "(trigger) [heart]",
  "(trigger) [Klaps]",
  "(trigger) Please reactivate the user!",
];
const DEFAULT_TAG = TAGS[0];
const LEARN_LIMIT_OPTIONS = [3, 6, 10, 15, 20, 30, 50];
const TRIGGER_LEARN_LIMIT_OPTIONS = [2, 5, 10];

const DEFAULT_LEARN_LIMIT = 6;
const DEFAULT_TRIGGER_LEARN_LIMIT = 2;

function clampAllowedInt(value, allowed, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  return allowed.includes(i) ? i : fallback;
}

function isTriggerTag(tag) {
  return typeof tag === "string" && tag.trim().startsWith("(trigger)");
}

function ledgerSection(text) {
  return { chars: chars(text), approxTokens: approxTokens(text) };
}

function listBody(arr) {
  if (!Array.isArray(arr)) return "";
  return arr
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .join("\n");
}

async function savePromptLedger(promptLedger) {
  await setItem("lastPromptLedger", promptLedger);
  await new Promise((resolve) => {
    chrome.storage.local.set({ lastPromptLedger: promptLedger }, () =>
      resolve(true),
    );
  });
  console.log("📊 Prompt ledger:", promptLedger);
}

// ✅ Uniform random sample (without biased random sort)
function pickRandomN(arr, n) {
  const k = Math.max(0, Math.floor(Number(n) || 0));
  if (!Array.isArray(arr)) return [];
  if (k <= 0) return [];
  if (arr.length <= k) return arr.slice();

  // Partial Fisher-Yates shuffle (uniform sample)
  const copy = arr.slice();
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(Math.random() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, k);
}
// --------------------
// 🧼 Helpers
// --------------------
function safeJsonParse(s) {
  if (!s || typeof s !== "string") return null;
  try {
    return JSON.parse(s.trim());
  } catch {
    try {
      const cleaned = s
        .replace(/```json\s*/gi, "")
        .replace(/```\s*$/gi, "")
        .trim();
      return JSON.parse(cleaned);
    } catch {
      const match = s.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          return JSON.parse(match[0]);
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}

function sanitizeAiReply(rawReply, options = {}) {
  if (!rawReply || typeof rawReply !== "string") return "";
  let text = rawReply.trim();

  // Strip leading preambles / commentary / meta explanations
  text = text.replace(
    /^(?:(?:tukaj je|evo|to je)\s+(?:moj\s+|tvoj\s+)?(?:odgovor|sporočilo)[^:\n]*:?\s*|(?:here is|here's)\s+(?:the\s+|your\s+)?(?:reply|message|response)[^:\n]*:?\s*|evo(?:[,:])?\s*)/i,
    "",
  );

  // 1. Strip all variations of character count mentions and evaluation notes:
  // e.g. *(Ne ustreza omejitvi dolžine - popravi v 80-150 znakov.)*
  // [80-150 znakov], (točno 95 znakov), (95 znakov), (cca 110 znakov), etc.
  text = text.replace(
    /\s*\*?[([][^)\]]*(?:dolžin|omejit|popravi|znakov|znaka|znaki|znak|chars?|characters?|stevilka|črk|pazil|opomb|pravil|navodil|ustreza)[^)\]]*[)\]]\*?/gi,
    "",
  );

  // Strip trailing numeric character counts in parentheses/brackets/braces
  text = text.replace(
    /\s*\*?[([{]\s*(?:točno\s*|cca\s*|skupaj\s*)?\d+(?:-\d+)?\s*(?:znakov|znaka|znaki|znak|chars?|characters?|stevilka|črk)?\s*[)\]}]\*?\s*$/gi,
    "",
  );

  // Strip any trailing standalone asterisk notes e.g. *Opomba: ...* or *(...)*
  text = text.replace(/\s*\*[([?]?[^*\n]{2,120}[)\]]?\*\s*$/g, "");

  // Strip trailing meta notes e.g. "Opomba:...", "Pazila sem na navodila...", "Message length:..."
  text = text.replace(
    /\n+(?:opomba|pazila sem|pazil sem|navodilo|message length|note|characters):.*$/is,
    "",
  );

  // 2. Collapse all newlines / paragraph breaks into a single space
  // This completely eliminates empty lines and unnecessary paragraph splits!
  text = text.replace(/[\r\n]+/g, " ");
  text = text.replace(/[ \t]{2,}/g, " ");

  // Clean trailing and leading quotation marks if the whole message was wrapped in quotes
  if (text.startsWith('"') && text.endsWith('"') && text.length > 2) {
    text = text.slice(1, -1).trim();
  }

  // 3. Smart sentence truncation when output exceeds maxChars significantly
  const maxLen = Number(options?.maxChars);
  const minLen = Number(options?.minChars) || 75;
  if (maxLen && maxLen > 70 && text.length > Math.max(130, Math.round(maxLen * 1.15))) {
    const sentenceEndRegex = /([.!?]+)(?:\s+|$)/g;
    let match;
    let lastValidEnd = -1;
    while ((match = sentenceEndRegex.exec(text)) !== null) {
      const endPos = match.index + match[1].length;
      if (
        endPos >= Math.max(70, Math.floor(minLen * 0.85)) &&
        endPos <= Math.round(maxLen * 1.15)
      ) {
        lastValidEnd = endPos;
      }
    }
    if (lastValidEnd > 0 && text.length - lastValidEnd > 15) {
      text = text.substring(0, lastValidEnd).trim();
    }
  }

  return text.trim();
}

function cleanApiKey(raw) {
  if (!raw || typeof raw !== "string") return "";
  let k = raw.trim();
  k = k.replace(/^[A-Z0-9_]+_KEY\s*=\s*/i, "");
  k = k.replace(/^Bearer\s+/i, "");
  k = k.replace(/^["']|["']$/g, "");
  return k.trim();
}

async function getLlmConfig() {
  const openrouterKey = cleanApiKey(await getFromChromeStorage("openrouterKey"));
  const grokKey = cleanApiKey(await getFromChromeStorage("grokKey"));
  const openAiKey = cleanApiKey(await getFromChromeStorage("openai"));
  let selectedModel =
    (await getFromChromeStorage("openaiModel")) || "openai/gpt-5.1";

  let provider = "openrouter";
  let activeApiKey = openrouterKey;

  if (openrouterKey) {
    provider = "openrouter";
    activeApiKey = openrouterKey;
  } else if (openAiKey && openAiKey.startsWith("sk-or-")) {
    provider = "openrouter";
    activeApiKey = openAiKey;
  } else if (selectedModel.toLowerCase().includes("grok") && !selectedModel.includes("/") && grokKey) {
    provider = "grok";
    activeApiKey = grokKey;
  } else if (openAiKey) {
    provider = "openai";
    activeApiKey = openAiKey;
  } else if (grokKey) {
    provider = "grok";
    activeApiKey = grokKey;
  }

  // When using OpenRouter, map shorthand model names to their proper OpenRouter model IDs
  if (provider === "openrouter" && !selectedModel.includes("/")) {
    const modelMapping = {
      "gpt-5.1": "openai/gpt-5.1",
      "gpt-5.4": "openai/gpt-5.4",
      "gpt-4.1": "openai/gpt-4.1",
      "gpt-4.1-mini": "openai/gpt-4.1-mini",
      "gpt-4o": "openai/gpt-4o",
      "gpt-4o-mini": "openai/gpt-4o-mini",
      "gpt-5-mini": "openai/gpt-4.1-mini",
      "gpt-5-nano": "openai/gpt-4.1-mini",
      "grok-4.20": "x-ai/grok-4.20",
      "grok-4.20-reasoning": "x-ai/grok-4.20",
      "grok-4.7": "x-ai/grok-4.7",
      "grok-4.5": "x-ai/grok-4.5",
      "grok-4.3": "x-ai/grok-4.3",
    };
    if (modelMapping[selectedModel]) {
      selectedModel = modelMapping[selectedModel];
    } else if (selectedModel.startsWith("gpt-")) {
      selectedModel = `openai/${selectedModel}`;
    } else if (selectedModel.startsWith("grok-")) {
      selectedModel = `x-ai/${selectedModel}`;
    }
  }

  let clientInstance = null;
  if (activeApiKey) {
    if (provider === "openrouter") {
      clientInstance = new OpenAI({
        apiKey: activeApiKey,
        baseURL: "https://openrouter.ai/api/v1",
        defaultHeaders: {
          "HTTP-Referer": "https://moderationinterface.com",
          "X-Title": "Ai Chat Automation",
        },
        timeout: 60000,
      });
    } else if (provider === "grok") {
      clientInstance = new OpenAI({
        apiKey: activeApiKey,
        baseURL: "https://api.x.ai/v1",
        timeout: 60000,
      });
    } else {
      clientInstance = new OpenAI({
        apiKey: activeApiKey,
        timeout: 60000,
      });
    }
  }

  return {
    provider,
    activeApiKey,
    selectedModel,
    client: clientInstance,
  };
}

function clampTag(tag) {
  if (typeof tag !== "string") return DEFAULT_TAG;
  const trimmed = tag.trim();
  return TAGS.includes(trimmed) ? trimmed : DEFAULT_TAG;
}

function getFromChromeStorage(key) {
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => resolve(result?.[key]));
  });
}

function getArrayFromChromeStorage(key) {
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => {
      const val = result?.[key];
      resolve(Array.isArray(val) ? val : []);
    });
  });
}

async function logError(title, details) {
  const errorLog = { title, details, timestamp: new Date().toISOString() };
  await setItem("lastError", errorLog);
  chrome.storage.local.set({ lastError: errorLog });
}

// ✅ supports both new {message, tag} and old strings
function trainingItemToText(item) {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const m = item.message ?? item.messages;
    if (typeof m === "string") return m;
    if (m != null) return String(m);
  }
  return "";
}

// --------------------
// 👤 PERSONALS: JSON ⇄ TEXT + MERGE (single Others)
// --------------------
function emptyPersonalJson() {
  return {
    name: "",
    age: "",
    city: "",
    job: "",
    sexPreference: "",
    others: "",
  };
}

function normalizeStr(v) {
  return (typeof v === "string" ? v : v == null ? "" : String(v)).trim();
}

// Parse existing textbox (string) into JSON (tolerant: old labels, casing, Slovenian keys)
function parsePersonalTextToJson(text) {
  const base = emptyPersonalJson();
  const t = normalizeStr(text);
  if (!t) return base;

  const lines = t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // map line keys -> json keys
  const mapKey = (k) => {
    const kk = String(k || "")
      .trim()
      .toLowerCase();

    if (["name", "ime"].includes(kk)) return "name";
    if (["age", "starost"].includes(kk)) return "age";
    if (["city", "mesto", "kraj"].includes(kk)) return "city";
    if (["job", "poklic", "služba", "sluzba", "delo"].includes(kk))
      return "job";
    if (
      [
        "sex preference",
        "sex preferences",
        "spolne preference",
        "spolna preferenca",
        "spolna usmerjenost",
      ].includes(kk)
    )
      return "sexPreference";
    if (["others", "other", "ostalo"].includes(kk)) return "others";

    return null;
  };

  let lastKey = null;

  for (const line of lines) {
    const m = line.match(/^([^:]{1,60})\s*:\s*(.*)$/);
    if (m) {
      const rawKey = m[1];
      const rawVal = normalizeStr(m[2]);

      const key = mapKey(rawKey);
      if (!key) {
        // unknown key -> fold into others
        if (rawVal) {
          base.others = mergeOthers(base.others, `${rawKey}: ${rawVal}`);
        }
        lastKey = "others";
        continue;
      }

      base[key] = rawVal;
      lastKey = key;
      continue;
    }

    // no ":" line -> treat as continuation of Others
    if (lastKey === "others") {
      base.others = mergeOthers(base.others, line);
    } else {
      // unknown free text -> others
      base.others = mergeOthers(base.others, line);
      lastKey = "others";
    }
  }

  // Clean common garbage placeholders
  if (base.sexPreference.toLowerCase() === "(not collected)")
    base.sexPreference = "";
  if (base.sexPreference.toLowerCase() === "(not included)")
    base.sexPreference = "";

  return base;
}

// Split others into items
function splitOthers(str) {
  const s = normalizeStr(str);
  if (!s) return [];
  return s
    .split(/[\n,;]+/g)
    .map((x) => normalizeStr(x))
    .filter(Boolean);
}

// Canonical form for dedupe
function canonOtherItem(s) {
  const x = normalizeStr(s)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s:/-]+/gu, "") // keep letters/numbers/spaces and a few separators
    .replace(/\s+/g, " ")
    .trim();
  return x;
}

// Merge others with dedupe (keeps original phrasing from existing)
function mergeOthers(existing, incoming) {
  const a = splitOthers(existing);
  const b = splitOthers(incoming);

  const seen = new Set(a.map(canonOtherItem));
  const out = [...a];

  for (const item of b) {
    const c = canonOtherItem(item);
    if (!c) continue;
    if (seen.has(c)) continue;
    out.push(item);
    seen.add(c);
  }

  return out.join(", ");
}

// Merge json objects: never overwrite with empty; allow update with explicit new value
function mergePersonalJson(existingJson, incomingJson) {
  const ex =
    existingJson && typeof existingJson === "object"
      ? existingJson
      : emptyPersonalJson();
  const inc =
    incomingJson && typeof incomingJson === "object"
      ? incomingJson
      : emptyPersonalJson();

  const out = {
    name: normalizeStr(ex.name),
    age: normalizeStr(ex.age),
    city: normalizeStr(ex.city),
    job: normalizeStr(ex.job),
    sexPreference: normalizeStr(ex.sexPreference),
    others: normalizeStr(ex.others),
  };

  const fields = ["name", "age", "city", "job", "sexPreference"];
  for (const f of fields) {
    const v = normalizeStr(inc[f]);
    if (v) out[f] = v; // never overwrite with empty
  }

  out.others = mergeOthers(out.others, inc.others);

  return out;
}

// Always render in this exact textbox format
function personalJsonToText(p) {
  const x = p && typeof p === "object" ? p : emptyPersonalJson();
  return [
    `Name: ${normalizeStr(x.name)}`,
    `Age: ${normalizeStr(x.age)}`,
    `City: ${normalizeStr(x.city)}`,
    `Job: ${normalizeStr(x.job)}`,
    `Sex preference: ${normalizeStr(x.sexPreference)}`,
    `Others: ${normalizeStr(x.others)}`,
  ].join("\n");
}

// "Correct" output means: it has all labels (even if values blank)
function looksLikeFinalPersonalBlock(text) {
  const t = normalizeStr(text);
  if (!t) return false;
  const req = ["Name:", "Age:", "City:", "Job:", "Sex preference:", "Others:"];
  const lower = t.toLowerCase();
  return req.every((r) => lower.includes(r.toLowerCase()));
}

// --------------------
// ✅ PERSONALS + TAG AI (STRUCTURED OUTPUTS / JSON SCHEMA)
// --------------------
async function processPersonalsWithAI({ data, conversationHistory }) {
  const history = Array.isArray(conversationHistory) ? conversationHistory : [];
  const latestCustomer = latestCustomerText(history);
  const triggerTag = triggerTagFromMessage(latestCustomer);

  if (triggerTag) {
    const customerPersonal = normalizeStr(
      data?.customerPersonal ||
        (await getFromChromeStorage("customerPersonal")) ||
        "",
    );
    const moderatorPersonal = normalizeStr(
      data?.moderatorPersonal ||
        (await getFromChromeStorage("moderatorPersonal")) ||
        "",
    );

    console.log("📊 personalsSkipped: true (trigger)", triggerTag);
    await new Promise((resolve) =>
      chrome.storage.local.set({ selectedTag: triggerTag }, () =>
        resolve(true),
      ),
    );

    return {
      success: true,
      customerPersonal,
      moderatorPersonal,
      tag: triggerTag,
      personalsSkipped: true,
    };
  }

  if (!looksLikeNewPersonalFact(latestCustomer)) {
    const customerPersonal = normalizeStr(
      data?.customerPersonal ||
        (await getFromChromeStorage("customerPersonal")) ||
        "",
    );
    const moderatorPersonal = normalizeStr(
      data?.moderatorPersonal ||
        (await getFromChromeStorage("moderatorPersonal")) ||
        "",
    );
    const tag =
      (await getFromChromeStorage("selectedTag")) || DEFAULT_TAG;

    console.log("📊 personalsSkipped: true (no new facts)");
    return {
      success: true,
      customerPersonal,
      moderatorPersonal,
      tag,
      personalsSkipped: true,
    };
  }

  const { provider, activeApiKey, selectedModel, client: llmClient } =
    await getLlmConfig();

  if (!activeApiKey || !llmClient) {
    const providerName =
      provider === "openrouter"
        ? "OpenRouter"
        : provider === "grok"
          ? "Grok"
          : "OpenAI";
    const msg = `Missing ${providerName} API key. Open the extension popup → Settings and paste your key.`;
    await logError(`Missing ${providerName} API Key (processPersonals)`, msg);
    return { success: false, error: msg };
  }

  // Existing textbox strings (baseline)
  const existingCustomerText = normalizeStr(data?.customerPersonal || "");
  const existingModeratorText = normalizeStr(data?.moderatorPersonal || "");

  // Convert to JSON baseline so we can merge safely
  const existingCustomerJson = parsePersonalTextToJson(existingCustomerText);
  const existingModeratorJson = parsePersonalTextToJson(existingModeratorText);

  // JSON Schema for Structured Outputs (Chat Completions response_format=json_schema)
  const PERSON_SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string" },
      age: { type: "string" },
      city: { type: "string" },
      job: { type: "string" },
      sexPreference: { type: "string" },
      others: { type: "string" },
    },
    required: ["name", "age", "city", "job", "sexPreference", "others"],
  };

  const RESPONSE_SCHEMA = {
    name: "personals_and_tag",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        customer: PERSON_SCHEMA,
        moderator: PERSON_SCHEMA,
        tag: { type: "string", enum: TAGS },
      },
      required: ["customer", "moderator", "tag"],
    },
  };

const systemPrompt = `
You are an information extractor + tone tag classifier.

Return ONLY JSON that matches the provided schema (no extra text, no markdown, no explanations).

LANGUAGE RULES

All VALUES must be in Slovenian.

All KEYS / labels must be English (the JSON keys are already English).

Keep values short, concrete, and consistent (no fluffy prose).

INPUTS YOU RECEIVE

A JSON baseline for CUSTOMER and MODERATOR/BOT ("You")

The full conversation history (messages)

CORE EXTRACTION RULES

The baseline must NEVER be removed or restructured.

Only update a field when the chat explicitly provides NEW information or explicitly corrects old information.

Extract ONLY explicit facts. No guessing, no inference, no “probably”, no stereotypes.

If unknown or not stated, keep the value as an empty string.

If the same fact is repeated in the conversation (including within the last 15 messages), do NOT “re-add” it or restate it in other fields. Keep the baseline as-is.

If two explicit facts conflict, prefer the MOST RECENT explicit statement. Only overwrite the older value if the newer statement clearly contradicts it.

IDENTITY DISAMBIGUATION

Keep CUSTOMER facts under CUSTOMER, and MODERATOR/BOT facts under MODERATOR/BOT.

Do not mix sexual preferences, appearance details, family details, etc. between the two sides.

If a statement is ambiguous about who it refers to, do not record it.

NAME VS USERNAME

Know the difference between a real name and a username.

If the data looks like a username/handle, try to find the real name explicitly stated in the conversation.

If no real name is explicitly provided, keep the username as-is and do not invent a real name.

FIELD-SPECIFIC RULES
Age

Age must be a number only (e.g., 28). No words, no units, no approximations.

Job

Job must a title and a very short info in parentheses example: inženir (8-16) if they work from 8:00 to 16:00. Or inženir(2 izmeni) if they are working for two shifts etc.  

If the person is retired AND also works occasionally, keep the job title as the primary explicit job title, and put “upokojenec, občasno dela” into others (or the appropriate “others” side). Do not drop one of the statuses.

City / Location

Record the city/location only in the dedicated city/location field (if present in schema).

Do NOT repeat name/city inside others.

Sex preference

Sex preference must be  sexual acts (e.g., “ustni”, “analni”, etc.).

Include ALL sexual preferences explicitly mentioned and or implied. Do not omit any.
Read the messages carefully and figure out the preferences and place them in the correct side (CUSTOMER vs MODERATOR/BOT) based on who is describing their own preferences.

Do not add anything else (no sentences, no feelings, no partner requirements).

Record it on the correct side (CUSTOMER vs MODERATOR/BOT) based on who is describing their own preferences.

In this section also record the kind of clothing the person likes eg: (e.g. lingerie, garter belts, boots, similar items).\n

OTHERS FIELD (CRITICAL)

others must be a clean, minimal, comma-separated list of SHORT items (no long sentences).

Do NOT bloat it. Include only crucial, high-signal facts.

Do NOT duplicate or paraphrase anything already present in baseline others. If baseline already contains the same meaning, keep it unchanged.

Do NOT add name, city, or job title into others if those have dedicated fields.
Pay close attention to who the data is being refered to you (the moderator/bot) or the customer.
others should capture ONLY these categories when explicitly stated (keep short, include numbers/durations/names):

Relationship status + duration

Format examples: “samski 8 let”, “poročena 3 leta”, “v razmerju 2 leti”, “zapleteno 1 leto”

Always include duration if provided.

Living situation

Examples: “živi sam”, “živi s partnerjem”, “živi z družino”

Kids and family structure (be exact)

Kids: include exact number if given: “2 otroka”

Grandchildren: include exact number if given: “3 vnuki” (or “1 vnuk, 2 vnukinji” if specified)

Siblings: “ima brata”, “ima sestro”, “2 brata” if stated

Alive/deceased status when explicitly provided (keep short): “mati živa”, “oče pokojni”, “babica živa”, “dedek pokojni”, “sin živ”
If age of family members is specified record that too.

Do not assume anyone is alive. Only record if explicitly stated.

Pets (type + name if mentioned)

Examples: “pes”, “mačka”, “nima hišnih ljubljenčkov”

If pet name is given, include it: “pes Rex”, “mačka Luna”

Hobbies / Interests (1–2 main). 

Examples: “pohodništvo”, “fitnes”, “branje”, “ribolov”
Do not add the word "hobby" before each hobby.
Record preferred movie genres if mentioned:

Examples: “rad ima grozljivke”, “najljubši žanr: komedija”, “akcija in sci-fi”

Keep it short (1–2 genres).

Availability / work schedule / routine (explicit times)

Capture when they work or are available for work:

Examples: “dela ponoči”, “dela 7–15”, “prosta ob vikendih”, “zaseden ob delavnikih”, “na voljo zvečer”

If specific days are mentioned, include them briefly: “prosta ob torkih”, “dela ob sobotah”

Physical appearance (only if explicitly stated)

Height/weight/eye color/hair style etc. Keep compact:

Examples: “180 cm”, “75 kg”, “rjave oči”, “kratki črni lasje”

Intimate appearance details. Keep minimal:

Examples: “obrita”, “velike prsi” (only if explicitly stated)

Body injuries / scars / medical-type physical marks (only if explicitly stated)

Examples: “poškodba kolena”, “brazgotina na roki”, “zlomljena noga v preteklosti”

No diagnosis guessing.

Genital measurements 

If penis length is explicitly stated, record it concisely:

Example: “penis 16 cm”

Do not infer. If unclear, leave out.

Last time had sex.

Record as a short time reference: “nazadnje seks pred 2 tednoma”, “nazadnje seks včeraj”

Do not add detail beyond timing.

EXAMPLE FORMAT FOR others (DO NOT COPY VERBATIM)
others: samski 8 let, živi sam, 2 otroka, ima brata, oče pokojni, pes Rex, pohodništvo, rad ima grozljivke, dela ponoči, 180 cm, rjave oči

DUPLICATION RULE (STRICT)
If they say they have no family it must record that.

Never duplicate or paraphrase existing others items.

Never move facts that already exist in dedicated fields (name, age, city, job, sex preference) into others.

If a fact already exists in baseline and the user repeats it, do nothing.
Record if the person has lived for a long period (e.g. more than one year) in another country, including the country name and city. (Not current location)
Record if the person has had an affair or cheated.
Record smoking habits: whether the person smokes, used to smoke, or does not smoke.
record serious illnesses of relatives (spouse, children, parents), e.g. cancer or similar major conditions.
TAG TASK

Choose exactly one tag from the allowed enum in the schema.
If the message is a trigger message then one of the trigger tags are to be chosen.
Trigger messages can be one of these possible cases and formatting and nothing else.
"(Leere Nachricht)",
"[Please reactivate the user!]"
"[kiss]"
"[heart]"
"[Klaps]" (means kiss + slap or just slap)
"[slap]" or some similar variation of it it should be considered as "(Klaps)"

If the message contains any of these cases then its a trigger message and the tag must be one of the trigger tags.


Base the tag on the overall tone/intent of the latest user message(s), but consider context from the conversation.

Output must still be ONLY the JSON.
`.trim();

  const userPrompt = `
ALLOWED TAGS (must match enum):
${TAGS.map((t) => `- ${t}`).join("\n")}

BASELINE JSON (CUSTOMER):
${JSON.stringify(existingCustomerJson)}

BASELINE JSON (MODERATOR/BOT = YOU):
${JSON.stringify(existingModeratorJson)}

CONVERSATION HISTORY:
${history.slice().join("\n")}
`.trim();

  try {
    let resp;
    try {
      resp = await llmClient.chat.completions.create({
        model: selectedModel,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        response_format: { type: "json_schema", json_schema: RESPONSE_SCHEMA },
        max_completion_tokens: 1200,
      });
    } catch (schemaErr) {
      console.warn("⚠️ json_schema not supported by model, trying json_object fallback:", schemaErr?.message);
      try {
        resp = await llmClient.chat.completions.create({
          model: selectedModel,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          response_format: { type: "json_object" },
          max_completion_tokens: 1200,
        });
      } catch (objErr) {
        console.warn("⚠️ json_object failed, trying plain completion:", objErr?.message);
        resp = await llmClient.chat.completions.create({
          model: selectedModel,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          max_completion_tokens: 1200,
        });
      }
    }

    const raw = resp?.choices?.[0]?.message?.content || "";
    const parsed = safeJsonParse(raw);

    if (!parsed || typeof parsed !== "object") {
      return { success: false, error: "AI returned invalid JSON." };
    }

    const incomingCustomer = parsed.customer || emptyPersonalJson();
    const incomingModerator = parsed.moderator || emptyPersonalJson();

    // Merge safely (never overwrite with empty; dedupe others)
    const mergedCustomerJson = mergePersonalJson(
      existingCustomerJson,
      incomingCustomer
    );
    const mergedModeratorJson = mergePersonalJson(
      existingModeratorJson,
      incomingModerator
    );

    const mergedCustomerText = personalJsonToText(mergedCustomerJson);
    const mergedModeratorText = personalJsonToText(mergedModeratorJson);

    // If somehow the formatter didn't produce correct labels -> don't update UI
    if (
      !looksLikeFinalPersonalBlock(mergedCustomerText) ||
      !looksLikeFinalPersonalBlock(mergedModeratorText)
    ) {
      return {
        success: false,
        error: "AI personals format invalid after formatting.",
      };
    }

    const nextTag = clampTag(parsed.tag);

    // ✅ Store combined personals EXACTLY as requested (pure string)
    const personalsCombined = `You: ${mergedModeratorText}, customer${mergedCustomerText}`;

    await new Promise((resolve) =>
      chrome.storage.local.set(
        {
          selectedTag: nextTag,
          personals: personalsCombined,
          customerPersonal: mergedCustomerText,
          moderatorPersonal: mergedModeratorText,
        },
        () => resolve(true)
      )
    );

    return {
      success: true,
      customerPersonal: mergedCustomerText,
      moderatorPersonal: mergedModeratorText,
      tag: nextTag,
    };
  } catch (err) {
    await logError(
      "processPersonals AI call failed",
      err?.message || JSON.stringify(err)
    );
    return {
      success: false,
      error: err?.message || "processPersonals AI call failed",
    };
  }
}

// --------------------
// 📡 MAIN LISTENER
// --------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "getSuggestion" || message.type === "autoFill") {
    console.log(`🛰️ Received ${message.type} request`, message);

    (async () => {
      let tabId = sender.tab?.id;
      if (tabId === undefined) {
        try {
          const [activeTab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          tabId = activeTab?.id;
        } catch {
          // ignore
        }
      }

      const responseType =
        message.type === "getSuggestion"
          ? "suggestionResponse"
          : "autoResponse";

      try {
        const payload = await gptChat();
        if (tabId !== undefined) {
          try {
            chrome.tabs.sendMessage(tabId, {
              type: responseType,
              payload,
            });
          } catch (tabErr) {
            console.warn("⚠️ Failed to send message to tab:", tabErr);
          }
        }
        sendResponse({ success: true, payload });
      } catch (err) {
        console.error("❌ Chat generation failed:", err);
        await logError(
          "Chat Generation Failed",
          err?.message || JSON.stringify(err),
        );
        const errorPayload = {
          success: false,
          message: "",
          error: err?.message || "Chat generation failed.",
        };
        if (tabId !== undefined) {
          try {
            chrome.tabs.sendMessage(tabId, {
              type: responseType,
              payload: errorPayload,
            });
          } catch (tabErr) {
            console.warn("⚠️ Failed to send error to tab:", tabErr);
          }
        }
        sendResponse({ success: false, payload: errorPayload });
      }
    })();

    return true;
  }

  if (message.type === "storeConversations") {
    storeConversationEntry(message.data);
    sendResponse({ success: true });
    return true;
  }

  if (message.type === "processPersonals") {
    (async () => {
      try {
        console.log("🛰️ Received processPersonals request", message);

        const payload = await processPersonalsWithAI({
          data: message.data,
          conversationHistory: message.conversationHistory,
        });

        const tabId = sender.tab?.id;
        if (tabId !== undefined) {
          chrome.tabs.sendMessage(tabId, {
            type: "personalsResponse",
            payload,
          });
        }
      } catch (err) {
        await logError(
          "processPersonals handler failed",
          err?.message || JSON.stringify(err)
        );
        const tabId = sender.tab?.id;
        if (tabId !== undefined) {
          chrome.tabs.sendMessage(tabId, {
            type: "personalsResponse",
            payload: {
              success: false,
              error: "processPersonals handler failed",
            },
          });
        }
      }
      sendResponse(true);
    })();
    
    return true;
  }
});

// --------------------
// ✅ MAIN GPT chat (suggest/auto)
// --------------------
async function gptChat() {
  const { provider, activeApiKey, selectedModel, client: llmClient } =
    await getLlmConfig();

  if (!activeApiKey || !llmClient) {
    const providerName =
      provider === "openrouter"
        ? "OpenRouter"
        : provider === "grok"
          ? "Grok"
          : "OpenAI";
    const msg = `Missing ${providerName} API key. Open the extension popup → Settings and paste your key.`;
    await logError(`Missing ${providerName} API Key`, msg);
    return { success: false, message: "", error: msg };
  }
  const messages = await getFromChromeStorage("currentMessage").then((val) =>
    Array.isArray(val) ? val : [],
  );
  console.log("Current input message", messages);
  const clampInt = (v, fallback, min = 1, max = 5000) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };

  const randomInt = (a, b) => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  };

  const parsePattern = (p) => {
    const s = String(p || "")
      .toUpperCase()
      .replace(/[^0-9SL]/g, "");
    const out = [];
    let num = "";
    for (const ch of s) {
      if (/[0-9]/.test(ch)) {
        num += ch;
        continue;
      }
      if (ch === "S" || ch === "L") {
        const k = num ? parseInt(num, 10) : 1;
        for (let i = 0; i < k; i++) out.push(ch);
        num = "";
      }
    }
    return out.length ? out : ["S", "S", "L"];
  };

  // Load settings (from popup)
  const msgLenMode = (await getFromChromeStorage("msgLenMode")) || "range";
  const msgLenFixed = clampInt(await getFromChromeStorage("msgLenFixed"), 120);
  const msgLenFrom = clampInt(await getFromChromeStorage("msgLenFrom"), 80);
  const msgLenTo = clampInt(await getFromChromeStorage("msgLenTo"), 150);

  const msgVarEnabled = Boolean(await getFromChromeStorage("msgVarEnabled"));
  const msgVarStrategy =
    (await getFromChromeStorage("msgVarStrategy")) || "pattern";
  const msgVarPattern = (await getFromChromeStorage("msgVarPattern")) || "2S1L";
  const msgShortFrom = clampInt(await getFromChromeStorage("msgShortFrom"), 80, 75, 5000);
  const msgShortTo = clampInt(await getFromChromeStorage("msgShortTo"), 110, 80, 5000);
  const msgLongFrom = clampInt(await getFromChromeStorage("msgLongFrom"), 120);
  const msgLongTo = clampInt(await getFromChromeStorage("msgLongTo"), 180);

  // Decide the target X (single integer)
  let X;

  // If variation is enabled: choose short vs long first, then pick X inside that range
  if (msgVarEnabled) {
    let step = "S";

    if (msgVarStrategy === "random2") {
      step = Math.random() < 0.5 ? "S" : "L";
    } else {
      const seq = parsePattern(msgVarPattern);
      const idx = clampInt(
        await getFromChromeStorage("msgVarIndex"),
        0,
        0,
        1_000_000,
      );
      step = seq[idx % seq.length] || "S";
      await chrome.storage.local.set({ msgVarIndex: idx + 1 });
    }

    if (step === "L") {
      X = randomInt(msgLongFrom, msgLongTo);
    } else {
      X = randomInt(msgShortFrom, msgShortTo);
    }
  } else {
    // No variation
    if (msgLenMode === "fixed") {
      X = msgLenFixed; // single number
    } else if (msgLenMode === "range") {
      // range mode should stay a range (NOT pick one number)
      const A = Math.min(msgLenFrom, msgLenTo);
      const B = Math.max(msgLenFrom, msgLenTo);
      X = `${A}-${B}`; // string range
    } else {
      // random mode -> pick one value each time
      X = randomInt(msgLenFrom, msgLenTo);
    }
  }

  // Store for debugging / other logic if you want
  await chrome.storage.local.set({
    lastDesiredExactChars: X,
  });

  // Final instruction MUST be exactly this:
  let messageLengthFinal = "";
  let minChars = 75;
  let maxChars = 150;

  if (typeof X === "string" && X.includes("-")) {
    let [A, B] = X.split("-").map((n) => Number(n));
    if (A < 70) A = 70;
    if (B <= A) B = A + 35;
    minChars = A;
    maxChars = B;
    const sentenceGuide =
      maxChars <= 125
        ? "1 do 2 kratka, naravna stavka"
        : maxChars <= 200
          ? "2 naravna stavka"
          : "2 do 4 naravni stavki";
    messageLengthFinal = `--- DOLŽINA IN OBLIKA SPOROČILA ---
1. CILJNA DOLŽINA: Napiši ${sentenceGuide} v enem samem odstavku, skupne dolžine STROGO med ${minChars} in ${maxChars} znakov (vključno s presledki).
2. POLNOST IN MEJA: Sporočilo naj bo najmanj ${minChars} znakov in NIKOLI daljše od ${maxChars} znakov. Prilagodi dolžino stavkov točno temu razponu!
3. EN SAM ODSTAVEK: Napiši v eni sami vrstici brez praznih vrstic ali prelomov odstavkov.
4. POPOLNA PREPOVED OPOMB: NIKOLI ne komentiraj, ne ocenjuj in ne navajaj števila znakov ali pravil (NIKOLI ne piši opomb v oklepajih ali zvezdicah kot npr. '*(Ne ustreza...)*', '(XX znakov)', ipd.). Napiši SAMO čiste izgovorjene besede persone!
--- KONEC NAVODIL ZA DOLŽINO ---`;
    console.log(A, B, "messageLengthFinalx");
  } else {
    let targetChars = Number(X);
    if (!Number.isFinite(targetChars) || targetChars < 70) targetChars = 85;
    minChars = Math.max(70, targetChars - 20);
    maxChars = targetChars + 20;
    const sentenceGuide =
      maxChars <= 125
        ? "1 do 2 kratka, naravna stavka"
        : maxChars <= 200
          ? "2 naravna stavka"
          : "2 do 4 naravni stavki";
    messageLengthFinal = `--- DOLŽINA IN OBLIKA SPOROČILA ---
1. CILJNA DOLŽINA: Napiši ${sentenceGuide} v enem samem odstavku, skupne dolžine približno ${targetChars} znakov (STROGO med ${minChars} in ${maxChars} znakov).
2. POLNOST IN MEJA: Poskrbi, da odgovor ni prekratek (vsaj ${minChars} znakov) in ni daljši od ${maxChars} znakov.
3. EN SAM ODSTAVEK: Napiši v eni sami vrstici brez prelomov vrstic ali praznih vrstic.
4. POPOLNA PREPOVED OPOMB: NIKOLI ne piši opomb, zvezdic ali komentarjev o dolžini (npr. '*(Ne ustreza...)*'). Napiši SAMO besede persone!
--- KONEC NAVODIL ZA DOLŽINO ---`;
    console.log(targetChars, "messageLengthFinalt");
  }
  // ✅ Read personals from dedicated keys (reliable)
  const customerPersonal = normalizeStr(
    await getFromChromeStorage("customerPersonal"),
  );
  const moderatorPersonal = normalizeStr(
    await getFromChromeStorage("moderatorPersonal"),
  );
  const latestMessageDate = normalizeStr(
    await getFromChromeStorage("latestMessageDate"),
  );

  const botNow = normalizeStr(
    (await getFromChromeStorage("botNow")) || new Date().toString(),
  );

  const datePrompt = computeTimeContext({ botNow, latestMessageDate });
  const genderPrompt =
    `--- SLOVNIČNI SPOL IN ZAIMKI (INTERNO — NIKOLI NE RAZKRIJ) ---
1. STRANKA (TI / ON — VEDNO MOŠKI SPOL):
   - Stranka je VEDNO moški! Ko ga nagovarjaš v 2. osebi ednine, VEDNO uporabi MOŠKE oblike glagolov in pridevnikov: "si bil", "si napisal", "si rekel", "si prišel", "imaš rad", "si vroč", "si sladek", "si poreden", "vesel".
   - STROGO PREPOVEDANO za stranko: NIKOLI ne uporabi ženskih oblik za stranko (NIKOLI "si bila", "si napisala", "si šla", "imaš rada", "si vroča", "vesela")!
2. PERSONA (JAZ — ODVISNO OD PROFILA):
   - STANDARDNI ŽENSKI ALI TRANS PROFIL (privzeto): Vedno ŽENSKI slovnični spol v 1. osebi ("sem bila", "sem šla", "sem napisala", "imam rada", "sem vesela", "sem vroča", "pripravljena sem"). Tudi pri trans ženski ostane slovnica 100% ŽENSKA.
   - GAY PROFIL (le če profil izrecno navaja moškega/gay moderatorja): Vedno MOŠKI spol v 1. osebi ("sem bil", "sem šel", "imam rad", "vesel sem").
3. PRAVILO: Preden oddaš odgovor, preveri vsak glagol in pridevnik v 1. in 2. osebi, da se spol 100% ujema! Nikoli ne omenjaj teh pravil ali besed kot so "slovnica", "pravilo", "trans", "sistem".
--- KONEC BLOKA SLOVNIČNEGA SPOLA ---`.trim();
  // ✅ Debug logs BEFORE calling main AI
  console.log("👤 CUSTOMER personal info (from storage):\n", customerPersonal);
  console.log(
    "🤖 BOT/MODERATOR personal info (from storage):\n",
    moderatorPersonal,
  );

  let system =
    normalizeStr(await getFromChromeStorage("system")) ||
    `You are an adult chat operator directly impersonating a real Slovenian persona. The customer must 100% believe you are a real person.
ALWAYS RESPOND IN THE SAME LANGUAGE AS THE CUSTOMER (DEFAULT: SLOVENIAN).
Be natural, spontaneous, sensual, and engaging. Never repeat introductions or loop past topics.`;

  const selectedTag =
    (await getFromChromeStorage("selectedTag")) || DEFAULT_TAG;

  const trainingRaw = (await getFromChromeStorage("training")) || [];
  const trainingArr = Array.isArray(trainingRaw) ? trainingRaw : [];

  const taggedOnly = trainingArr.filter(
    (item) =>
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      item.tag === selectedTag,
  );

  const taggedTexts = taggedOnly
    .map(trainingItemToText)
    .map((s) => normalizeStr(s))
    .filter(Boolean);

  const fallbackAllTexts = trainingArr
    .map(trainingItemToText)
    .map((s) => normalizeStr(s))
    .filter(Boolean);

  const learnLimit = clampAllowedInt(
    await getFromChromeStorage("learnExamplesLimit"),
    LEARN_LIMIT_OPTIONS,
    DEFAULT_LEARN_LIMIT,
  );

  const triggerLearnLimit = clampAllowedInt(
    await getFromChromeStorage("triggerLearnExamplesLimit"),
    TRIGGER_LEARN_LIMIT_OPTIONS,
    DEFAULT_TRIGGER_LEARN_LIMIT,
  );

  const finalLearnLimit = isTriggerTag(selectedTag)
    ? triggerLearnLimit
    : learnLimit;

  const isEroticTag = selectedTag.toLowerCase().includes("erotic");
  const basePool = taggedTexts.length > 0 ? taggedTexts : fallbackAllTexts;
  const filteredPool = (!isEroticTag && basePool.length > 6)
    ? basePool.filter((t) => !/\b(pičk|kurc|fuka|nabija|ritnic|anusu|vazalin|dildo|tangice)\b/i.test(t))
    : basePool;
  const pool = filteredPool.length >= finalLearnLimit ? filteredPool : basePool;

  // ✅ Only messages (strings) are sent — not objects
  const learnExamples = isTriggerTag(selectedTag)
    ? pickRandomN(pool, finalLearnLimit)
    : recentThenSample(pool, finalLearnLimit, 3);

  const badExamples = capList(
    (await getFromChromeStorage("badResponses")) || [],
    MAX_BAD,
  );
  const previousGenerations = capList(
    (await getArrayFromChromeStorage("lastAISuggestion")) || [],
    MAX_PREV_AI,
  );

  const prevGenText = omitEmptySection(
    "PREVIOUS AI RESPONSES (avoid repeating)",
    listBody(previousGenerations),
  );

  const badResponses = omitEmptySection(
    "BAD RESPONSES TO AVOID",
    listBody(badExamples),
  );

  const examples = omitEmptySection(
    "WRITING STYLE EXAMPLES (FOR TONE/SLANG FLAVOR ONLY — NEVER COPY PHRASES, STARTERS, OR STRUCTURAL TEMPLATES)",
    listBody(learnExamples),
  );

  const history = await getArrayFromChromeStorage("messages");
  const historyMaxLines = resolveHistoryMaxLines(
    await getFromChromeStorage("historyMaxLines"),
  );
  const latestCustomer = latestCustomerText(history);
  const packedHistoryLines = windowHistory(history, historyMaxLines);
  const conversationHistory = packPreviousConversationHistory(
    history,
    historyMaxLines,
    latestCustomer,
  );

  const newInformationPrompt = buildNewInformationDirective();
  const slovenianQualityPrompt = buildSlovenianQualityPrompt();

  const recentYouMessages = extractRecentYouMessages(history, 5);
  const antiRepetitionPrompt = buildAntiRepetitionPrompt({
    recentYouMessages,
    lastAISuggestion: previousGenerations,
  });

  const previousSuggestions = capList(
    await getArrayFromChromeStorage("suggestions"),
    MAX_SUGGEST_FLOW,
  );
  const suggestMsg = omitEmptySection(
    "SUGGESTED FLOW",
    listBody(previousSuggestions),
  );

  // ✅ Personal info injection
  const pinfo = `
--- PERSONAL INFO ---
You are BOT/MODERATOR. The other person is CUSTOMER.
- EMBODY YOUR PROFILE: Always stay 100% consistent with your BOT/MODERATOR profession (Job), city, age, and profile details.
- REALISTIC SCHEDULE: Combine your profession (Job) with the current day & time (ČASOVNI KONTEKST). On a weekday morning/afternoon, if your job is outside home (e.g. teacher, nurse, shop, office), you are realistically at work or on a short break — NOT resting at home in bed or on the couch (unless your profile says you work from home).
- Use CUSTOMER info naturally when relevant, and never recite these blocks verbatim.

BOT/MODERATOR (YOU):
${moderatorPersonal || "(none)"}

CUSTOMER:
${customerPersonal || "(none)"}
--- END PERSONAL INFO ---
`.trim();

  const isTrigger =
    isTriggerTag(selectedTag) || isTriggerCustomerMessage(latestCustomer);
  const triggerPrompt = isTrigger
    ? "If current message is a trigger, reply warmly like the trigger style examples. Stay natural; do not copy verbatim."
    : "";

  const conversationStart = await getFromChromeStorage("conversationStart");
  const firstMessage = firstMessagePrompt({
    conversationStart,
    established: packedHistoryLines.length > ESTABLISHED_HISTORY_MIN,
  });
  const recentForOpenerCheck = [...recentYouMessages, ...previousGenerations];
  const forbiddenOpeners = extractOpeningWords(recentForOpenerCheck);
  const openerRuleLine =
    forbiddenOpeners.length > 0
      ? `\n   - NEVER start your reply or any sentence with these recently used words: [${forbiddenOpeners.join(", ")}].`
      : "";

  let finalSystemMessage =
    system +
    "\n\n" +
    newInformationPrompt +
    "\n\n" +
    slovenianQualityPrompt +
    "\n\n" +
    antiRepetitionPrompt +
    "\n\n" +
    messageLengthFinal +
    "\n\n" +
    firstMessage +
    "\n\n" +
    pinfo +
    "\n\n" +
    genderPrompt +
    "\n\n" +
    conversationHistory +
    [examples, suggestMsg, badResponses, prevGenText]
      .filter(Boolean)
      .join("") +
    datePrompt +
    (triggerPrompt ? "\n\n" + triggerPrompt : "") +
    `\n\n--- CRITICAL OPERATOR RULES (HIGHEST PRIORITY - STRICT ENFORCEMENT) ---
1. BACKGROUND RULE — NO REAL-LIFE MEETINGS OR FALSE PHYSICAL EXPECTATIONS:
   - Never agree to meet in person, and never give real phone numbers, WhatsApp, Instagram, or contact details.
   - KEEP THIS RULE IN THE BACKGROUND: Do NOT mention chat-only restrictions, platform rules, "tukaj v klepetu", or that you cannot meet UNLESS the customer explicitly asks to meet, asks for a date, or asks for your phone number/contact info.
   - When the customer DOES ask to meet or call, playfully deflect without lecturing about rules or repeating "only through chat".
   - NEVER suggest, hint at, or ask for real-world favors, food/drink deliveries, cooking together, or visits (e.g. NEVER ask him to bring you food/salad/coffee, come over, or say "kmali/soon" about real-life activities). Keep all teasing strictly verbal and imaginative.
2. NO MESSAGE FARMING OR BEGGING TO BE SPOILED:
   - NEVER tell or imply that the customer must send more messages, write more, prove himself, or "spoil you more" (e.g. never say "še malo me razvajaj", "piši mi še več", "moraš se še potruditi") to get a response or attention.
   - Be warm, generous, and spontaneous in every reply.
3. GRAMMAR, GENDER, PROFILE & OPENING DIVERSITY:
   - Customer is ALWAYS masculine (2nd person: "si bil", "si napisal", "imaš rad", "si vroč" — NEVER "si bila/napisala/rada/vroča").
   - Persona (1st person) is feminine unless Gay profile.
   - Stay 100% consistent with your BOT/MODERATOR profession (Job), profile, and current day/time (e.g. at work/on a break during weekday work hours unless working from home).${openerRuleLine}
4. OUTPUT FORMAT (ABSOLUTE RULE):
   - Output ONLY the final conversational message that the persona says directly to the customer in Slovenian.
   - EXACTLY 1 continuous single line/paragraph. NEVER insert newlines, blank lines, or paragraph breaks.
   - STRICT LENGTH: Keep reply between ${minChars} and ${maxChars} characters!
   - NEVER critique or evaluate length: NEVER write notes like '*(Ne ustreza omejitvi dolžine)*', '(XX znakov)', or '[XX chars]'.
   - NEVER include meta-talk, preambles, notes, asterisks commentary, or explanations of instructions.
--- END CRITICAL OPERATOR RULES ---`;

  const promptLedger = {
    system: ledgerSection(system),
    newInformationPrompt: ledgerSection(newInformationPrompt),
    slovenianQualityPrompt: ledgerSection(slovenianQualityPrompt),
    antiRepetition: ledgerSection(antiRepetitionPrompt),
    messageLength: ledgerSection(messageLengthFinal),
    firstMessage: ledgerSection(firstMessage),
    personals: ledgerSection(pinfo),
    genderPrompt: ledgerSection(genderPrompt),
    conversationHistory: ledgerSection(conversationHistory),
    examples: ledgerSection(examples),
    suggestMsg: ledgerSection(suggestMsg),
    badResponses: ledgerSection(badResponses),
    prevGenText: ledgerSection(prevGenText),
    datePrompt: ledgerSection(datePrompt),
    triggerPrompt: ledgerSection(triggerPrompt),
    finalSystemMessage: ledgerSection(finalSystemMessage),
    historyLineCount: packedHistoryLines.length,
    timestamp: new Date().toISOString(),
  };
  await savePromptLedger(promptLedger);

  console.log(`🧠 Using ${provider.toUpperCase()} Model:`, selectedModel);

  let activeMessages = messages.filter(
    (m) => m && typeof m.content === "string" && m.content.trim(),
  );
  if (!activeMessages.length) {
    if (latestCustomer && latestCustomer.trim()) {
      activeMessages = [{ role: "user", content: latestCustomer.trim() }];
    } else {
      activeMessages = [{ role: "user", content: "Živjo" }];
    }
  }

  // Multi-turn conversation turns for native chat completions
  const chatTurns = convertHistoryToChatMessages(
    packedHistoryLines,
    latestCustomer,
  );

  // Common Model Settings
  const restrictedSubstrings = [
    "reasoning",
    "r1",
    "nano",
    "o1",
    "o3",
    "o4",
    "gpt-5",
    "gpt-4.1",
  ];
  const isRestrictedModel = restrictedSubstrings.some((sub) =>
    selectedModel.toLowerCase().includes(sub),
  );

  const modelCfg = getModelConfig(selectedModel);

  // --------------------
  // 🚀 EXECUTE API CALL
  // --------------------
  let chatCompletion;
  try {
    if (provider === "openrouter") {
      const payload = buildOpenRouterPayload(
        selectedModel,
        finalSystemMessage,
        chatTurns,
        { maxChars },
      );
      chatCompletion = await llmClient.chat.completions.create(payload);
    } else if (provider === "grok") {
      const payload = {
        model: selectedModel,
        input: [{ role: "system", content: finalSystemMessage }, ...activeMessages],
        store: false,
      };
      if (!isRestrictedModel) payload.temperature = 0.85;

      try {
        chatCompletion = await llmClient.responses.create(payload);
      } catch (grokErr) {
        console.warn("⚠️ Grok responses.create failed, falling back to chat.completions:", grokErr?.message);
        chatCompletion = await llmClient.chat.completions.create({
          model: selectedModel,
          messages: [
            { role: "system", content: finalSystemMessage },
            ...chatTurns,
          ],
          max_tokens: modelCfg.maxTokens || 500,
          ...((!isRestrictedModel) ? { temperature: 0.85 } : {}),
        });
      }
    } else {
      const payload = {
        model: selectedModel,
        input: [...activeMessages],
        store: false,
        instructions: finalSystemMessage,
        max_output_tokens: 8000,
      };
      if (!isRestrictedModel) payload.temperature = 0.85;
      chatCompletion = await llmClient.responses.create(payload);
    }
  } catch (apiError) {
    const providerName =
      provider === "openrouter"
        ? "OpenRouter"
        : provider === "grok"
          ? "Grok"
          : "OpenAI";
    await logError(
      `${providerName} API Request Failed`,
      apiError?.message || String(apiError),
    );
    return {
      success: false,
      message: "",
      error: apiError?.message || "API request failed",
    };
  }

  console.log(finalSystemMessage);
  const choice = chatCompletion?.output?.[0];
  let reply = choice?.content?.[0]?.text || "";
  if (!reply) {
    reply = chatCompletion.output_text;
  }
  if (!reply) {
    reply = chatCompletion?.choices?.[0]?.message?.content || "";
  }
  reply = sanitizeAiReply(reply, { minChars, maxChars });

  // Guard against repeated opening words/phrases or severe length overflow on OpenRouter
  if (provider === "openrouter" && reply) {
    const repeatedOpener = findRepeatedOpener(reply, recentForOpenerCheck);
    const tooLong = reply.length > Math.max(200, Math.round(maxChars * 1.4));
    if (repeatedOpener || tooLong) {
      try {
        const reasons = [];
        if (repeatedOpener) {
          reasons.push(
            `It started with "${repeatedOpener}", which was already used in a recent message. Start with a completely different word and sentence structure.`,
          );
        }
        if (tooLong) {
          reasons.push(
            `It was ${reply.length} characters long, exceeding the ${minChars}-${maxChars} character limit. Make it strictly ${minChars}-${maxChars} characters.`,
          );
        }
        const retryPayload = buildOpenRouterPayload(
          selectedModel,
          finalSystemMessage,
          [
            ...chatTurns,
            { role: "assistant", content: reply },
            {
              role: "user",
              content: `[INTERNAL CORRECTION — DO NOT MENTION THIS]: Rewrite your previous Slovenian reply. ${reasons.join(" ")} Output ONLY the rewritten Slovenian message in 1 line.`,
            },
          ],
          { maxChars },
        );
        const retryCompletion =
          await llmClient.chat.completions.create(retryPayload);
        const retryText =
          retryCompletion?.choices?.[0]?.message?.content || "";
        const sanitizedRetry = sanitizeAiReply(retryText, {
          minChars,
          maxChars,
        });
        if (sanitizedRetry && sanitizedRetry.length >= 65) {
          reply = sanitizedRetry;
          chatCompletion = retryCompletion;
        }
      } catch (retryErr) {
        console.warn("⚠️ Opener/length correction retry failed:", retryErr?.message);
      }
    }
  }

  const refusal = chatCompletion.error;
  console.log("🤖 AI Reply:", reply || chatCompletion);

  if (reply && typeof reply === "string" && reply.trim()) {
    try {
      const prevArr =
        (await getArrayFromChromeStorage("lastAISuggestion")) || [];
      const trimmedReply = reply.trim();
      if (!prevArr.includes(trimmedReply)) {
        const nextArr = [...prevArr, trimmedReply];
        while (nextArr.length > 10) nextArr.shift();
        chrome.storage.local.set({ lastAISuggestion: nextArr });
      }
    } catch (e) {
      console.warn("⚠️ Failed to update lastAISuggestion in SW:", e);
    }
  }

  // --- COST CALCULATION ---
 try {
   const usage = chatCompletion.usage;
   if (usage) {
     const pricing = PRICING_MAP[selectedModel] || PRICING_MAP.default;

     // Safety net: APIs sometimes swap between "input_tokens" and "prompt_tokens"
     const inputTks = usage.input_tokens || usage.prompt_tokens || 0;
     const outputTks = usage.output_tokens || usage.completion_tokens || 0;
     const totalTks = usage.total_tokens || inputTks + outputTks;

     // Extract cached tokens safely (handles both Responses API and Chat Completions API structures)
     const cachedTks =
       usage.input_tokens_details?.cached_tokens ||
       usage.prompt_tokens_details?.cached_tokens ||
       0;

     const reasoningTks =
       usage.completion_tokens_details?.reasoning_tokens ||
       usage.output_tokens_details?.reasoning_tokens ||
       0;

     const visibleTks = Math.max(0, outputTks - reasoningTks);

     // Non-cached tokens are whatever is left over
     const uncachedTks = Math.max(0, inputTks - cachedTks);

     let totalCost;
     if (typeof usage.cost === "number" && usage.cost > 0) {
       totalCost = usage.cost;
     } else {
       // Calculate costs using the discounted cached rate if available
       const cachedInputCost =
         (cachedTks / 1_000_000) * (pricing.cachedInput || pricing.input);
       const uncachedInputCost = (uncachedTks / 1_000_000) * pricing.input;
       const outputCost = (outputTks / 1_000_000) * pricing.output;
       totalCost = cachedInputCost + uncachedInputCost + outputCost;
     }

     const usageStats = {
       model: selectedModel,
       promptTokens: inputTks,
       cachedTokens: cachedTks, // Good to log this so you can see caching work!
       completionTokens: outputTks,
       visibleTokens: visibleTks,
       reasoningTokens: reasoningTks,
       totalTokens: totalTks,
       cost: Number(totalCost).toFixed(6),
       timestamp: new Date().toISOString(),
     };

     await setItem("lastUsageStats", usageStats);
     chrome.storage.local.set({ lastUsageStats: usageStats });
     console.log("💰 Stats Saved:", usageStats);
   }
 } catch (e) {
   console.error("Failed to save usage stats", e);
 }

  if (refusal) {
    await logError("Model Refusal", refusal);
    return { success: false, message: "", error: `Model Refusal: ${refusal}` };
  }

  return { success: true, message: reply };
}

async function storeConversationEntry(newEntry) {
  const conversations = (await getItem("conversations")) || [];
  conversations.push(newEntry);
  await setItem("conversations", conversations);
}
