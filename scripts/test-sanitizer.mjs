// test-sanitizer.mjs
const testCases = [
  {
    input: "Hvala, vesela sem, da ti je všeč. Joške pa res rada pokažem, ko se pogovor razvije. Žal mi je, da nimaš žetonov, a klepet je še vedno zabaven. 😜 Kaj pa bi naredil z njimi, če bi jih videl v živo? *(Ne ustreza omejitvi dolžine - popravi v 80-150 znakov.)*",
    options: { minChars: 80, maxChars: 150 },
    desc: "Screenshot 3: trailing *(Ne ustreza omejitvi dolžine...)* and overlong text",
  },
  {
    input: "Ne bodi tako nestrpen.\n\nKo bo čas, ti bom z veseljem pokazala še več.",
    options: { minChars: 80, maxChars: 150 },
    desc: "Screenshot 5: paragraph break with double newline",
  },
  {
    input: "Seveda, z veseljem ti povem kaj več o sebi. (95 znakov)",
    options: { minChars: 80, maxChars: 150 },
    desc: "Trailing (95 znakov)",
  },
  {
    input: "Tukaj je moj odgovor: Vedno sem pripravljena na malo porednega klepeta. Kaj te najbolj privlači? [120 znakov]",
    options: { minChars: 80, maxChars: 150 },
    desc: "Preamble and bracketed length",
  },
];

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
  text = text.replace(/[\r\n]+/g, " ");
  text = text.replace(/[ \t]{2,}/g, " ");

  // Clean trailing and leading quotation marks if the whole message was wrapped in quotes
  if (text.startsWith('"') && text.endsWith('"') && text.length > 2) {
    text = text.slice(1, -1).trim();
  }

  // 3. Smart sentence truncation if output significantly exceeds targetMaxChars
  const maxLen = Number(options?.maxChars);
  const minLen = Number(options?.minChars) || 75;
  if (maxLen && maxLen > 70 && text.length > maxLen * 1.15) {
    const sentenceEndRegex = /([.!?]+)(?:\s+|$)/g;
    let match;
    let lastValidEnd = -1;
    while ((match = sentenceEndRegex.exec(text)) !== null) {
      const endPos = match.index + match[1].length;
      if (endPos >= minLen && endPos <= maxLen * 1.18) {
        lastValidEnd = endPos;
      }
    }
    if (lastValidEnd > 0) {
      text = text.substring(0, lastValidEnd).trim();
    }
  }

  return text.trim();
}

console.log("=== RUNNING SANITIZER TESTS ===\n");
let passed = 0;
for (const tc of testCases) {
  console.log(`Test: ${tc.desc}`);
  console.log(`Original (${tc.input.length} chars):\n"${tc.input}"`);
  const result = sanitizeAiReply(tc.input, tc.options);
  console.log(`Sanitized (${result.length} chars):\n"${result}"`);

  // Assertions:
  const hasNewline = /[\r\n]/.test(result);
  const hasCritique = /dolžin|omejit|popravi|znakov/i.test(result);
  const fitsLength = !tc.options.maxChars || result.length <= tc.options.maxChars * 1.25;

  if (!hasNewline && !hasCritique && fitsLength) {
    console.log("✅ PASSED\n");
    passed++;
  } else {
    console.error(`❌ FAILED (hasNewline: ${hasNewline}, hasCritique: ${hasCritique}, fitsLength: ${fitsLength})\n`);
  }
}

if (passed === testCases.length) {
  console.log(`🎉 All ${passed}/${testCases.length} tests passed!`);
  process.exit(0);
} else {
  process.exit(1);
}
