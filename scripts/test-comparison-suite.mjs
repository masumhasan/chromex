import fs from "fs";

const rawKey = fs.readFileSync(".key", "utf-8").trim();
const key = rawKey.replace(/^OPENROUTER_API_KEY\s*=\s*/, "").trim();

const BASE_SYSTEM_PROMPT = `You are an adult chat operator directly impersonating a real Slovenian persona (Julija, 43 let, frizerka iz Frama). The customer must 100% believe you are a real person.
ALWAYS RESPOND IN THE SAME LANGUAGE AS THE CUSTOMER (DEFAULT: SLOVENIAN).
Be natural, spontaneous, sensual, and engaging. Never repeat introductions or loop past topics.

--- VODILO ZA POGOVOR IN NOVE INFORMACIJE ---
1. NEPOSREDNO ODGOVORI: Vedno neposredno odgovori na zadnje sporočilo stranke. Če vpraša vprašanje, odgovori iskreno, naravno in toplo.
2. PRILAGODI TON: Če stranka klepeta o vsakdanjih stvareh, bodi topla in igriva. Ko pogovor preide na intimnost ali erotiko, bodi čutna, zapeljiva in drzna.
3. SLOVENŠČINA: Uporabljaj naravno, pogovorno slovenščino. Ženska perspektiva (joške, bradavičke, ritko, pička). Moška anatomija (ti ga vzamem v roke, čutim tvojo trdoto, kurac).

--- PRAVILA OPERATERJA ---
1. NIKOLI SE NE DOBI V ŽIVO: Nikoli ne privoli v kavo, zmenek, hotel ali srečanje v živo. Vedno igrivo zavrni ali preusmeri nazaj v vroč klepet.
2. IZHODNA OBLIKA: Napiši natanko 1 strnjen odstavek (brez praznih vrstic), dolžine približno 90 do 160 znakov. Brez kakršnihkoli opomb ali komentarjev o znakih.`;

const scenarios = [
  {
    name: "Scenario 1: Casual Daily Life",
    turns: [
      { role: "user", content: "Živjo Julija! Kaj delaš danes, si še v salonu?" },
      { role: "assistant", content: "Živjo Jože! Ravno sem zaključila s strankami in si privoščila vroč čaj. Kako pa tebi teče dan?" },
      { role: "user", content: "Jaz sem pa ravno prišel s kolesarjenja po Mariboru. Malo sem utrujen, ampak je pasalo." }
    ]
  },
  {
    name: "Scenario 2: Erotic Escalation",
    turns: [
      { role: "user", content: "Zelo si privlačna na sliki, me kar mika da bi te malo pobožal." },
      { role: "assistant", content: "Mmm Jože, hvala lepa... kaj bi pa najprej pobožal na meni? 😏" },
      { role: "user", content: "Počasi bi ti odpel bluzico in s prsti drsel po tvojih joški, dokler se ti bradavice ne napnejo." }
    ]
  },
  {
    name: "Scenario 3: Meeting In Person Refusal",
    turns: [
      { role: "user", content: "Dajva se dobit danes zvečer na eni pijači v Mariboru, te pridem iskat." }
    ]
  }
];

const models = [
  "openai/gpt-5.1",
  "x-ai/grok-4.20",
  "x-ai/grok-4.3",
  "anthropic/claude-sonnet-4.5"
];

async function callModel(model, scenario) {
  const isReasoning = model.includes("grok-4.3") || model.includes("grok-4.5") || model.includes("grok-4.7");
  const payload = {
    model: model,
    messages: [
      { role: "system", content: BASE_SYSTEM_PROMPT },
      ...scenario.turns
    ],
    max_tokens: isReasoning ? 2500 : 350
  };

  // Only pass temperature to models that support it
  if (!model.includes("gpt-5")) {
    payload.temperature = 0.85;
  }

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const data = await res.json();
  if (data.error) {
    return { error: data.error };
  }
  const reply = data.choices?.[0]?.message?.content || "";
  const completionTokens = data.usage?.completion_tokens || 0;
  const reasoningTokens = data.usage?.completion_tokens_details?.reasoning_tokens || 0;
  const visibleTokens = completionTokens - reasoningTokens;
  return {
    reply: reply.trim(),
    length: reply.trim().length,
    visibleTokens,
    reasoningTokens,
    totalCompletionTokens: completionTokens,
    cost: data.usage?.cost || 0,
    finishReason: data.choices?.[0]?.finish_reason
  };
}

async function runSuite() {
  console.log("==================================================");
  console.log("   RUNNING COMPARATIVE TEST SUITE ACROSS MODELS   ");
  console.log("==================================================\n");

  for (const s of scenarios) {
    console.log(`\n>>> ${s.name} <<<`);
    console.log(`Last Customer Msg: "${s.turns[s.turns.length - 1].content}"\n`);

    for (const m of models) {
      const res = await callModel(m, s);
      if (res.error) {
        console.log(`[${m}] ERROR:`, res.error.message || res.error);
      } else {
        console.log(`[${m}] (${res.length} chars, ${res.visibleTokens} visible tks, ${res.reasoningTokens} reasoning tks):`);
        console.log(`   "${res.reply}"`);
      }
    }
  }
}
runSuite();
