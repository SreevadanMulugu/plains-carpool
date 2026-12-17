// Provider-agnostic route parser. Picks provider from AI_PROVIDER, calls it,
// retries once on 429, and always returns the same shape regardless of provider.
//
// Model names in this space go stale fast (gemini-2.0-flash was deprecated
// June 2026 mid-project). So: discover the live model at runtime instead of
// hardcoding one, and let env vars override when a hardcode is unavoidable.

import { geocodeCandidates } from './geocode.js';
import { resolveRoadExit } from './exit-table.js';

const HOME_CITY = process.env.HOME_CITY || 'Hyderabad, Telangana, India';

// Region comes from the user's one-time city/state/country selection — place names
// repeat across the country (two TCS campuses 30km apart, a "Hitech City" in Coimbatore),
// so the region anchors both the AI's resolution and the geocoder's bounding box.
function parseInstruction(region) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD in IST
  return `You extract commute details from a casual message (often vague, WhatsApp-style, sometimes with typos).
Today's date is ${today} — resolve "tomorrow", "tonight", weekday names, etc. against it (found in testing: without this, "tomorrow" resolved to a training-data date a year off).
Numeric dates are DD/MM/YYYY (Indian convention), not MM/DD.
The user's home region is: ${region}. All places are in or near this region unless the message clearly says otherwise.
Return ONLY JSON, no prose, no markdown fences. Shape:
{"origin":"<place name or null>","destination":"<place name or null>","time":"<HH:MM 24h or null>","date":"<YYYY-MM-DD or null>","days":"<e.g. weekdays, or null>","via":"<a specific road/route/landmark the message says the trip goes via/through, or null>","vehicle":"<car make/model/color mentioned by a driver, or null>","confidence":"high|medium|low"}

"vehicle" is only relevant for a driver (giver) message — capture whatever
car/model/color detail they mention (e.g. "swift dzire", "white i20", "grey sedan")
so a matched rider can recognize the car at pickup without needing the driver's
phone number. Leave it null for rider (taker) messages or if nothing is mentioned.

"via" is for when the message states part of the ACTUAL PATH taken, not just the
endpoints — e.g. "full ORR", "via Gachibowli flyover", "through the airport road".
This matters because the default route between two points isn't always the one a
real person actually takes (fastest-by-default routing can differ from someone's
stated real path), so capture it whenever the message names one, in whatever words
it uses — don't require an exact phrase like "via"; recognize the intent generally
the way you'd read it as a person, not by matching a fixed keyword list. Leave it
null if the message only states origin/destination with no route detail.

If the message references a numbered highway/ring-road exit or junction (e.g. "Exit 19",
"ORR Exit 12", "exit no 4") instead of a place name, resolve it yourself to the actual
place/area name that exit corresponds to, using your own knowledge of the roads in
${region} — do not just pass the raw "Exit N" text through, since a geocoder has no idea
what that means and will match on the wrong "exit" entirely. If you can't confidently
resolve which road an exit number belongs to, leave that field null rather than guessing.

Times like "6:30" with no am/pm: use message context (words like evening/morning, office
commute patterns) to pick; if truly ambiguous, prefer the upcoming commute-hour reading.
If a date is written (any format), normalize it to YYYY-MM-DD.

If the message doesn't contain a clear commute, set all fields null and confidence "low".`;
}

let cachedGeminiModel = null;

// Newest-first ordering that compares version numbers numerically: a plain string
// sort ranks "gemini-3.5-flash" above "gemini-3.10-flash", silently pinning an older
// model whenever a two-digit minor version appears.
function newestModelFirst(names) {
  const key = n => (n.match(/\d+(?:\.\d+)*/g) || []).flatMap(v => v.split('.').map(Number));
  return [...names].sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
      const d = (kb[i] ?? 0) - (ka[i] ?? 0);
      if (d) return d;
    }
    return b.localeCompare(a);
  });
}

async function discoverGeminiModel(key) {
  if (process.env.GEMINI_MODEL) return process.env.GEMINI_MODEL; // explicit override always wins
  if (cachedGeminiModel) return cachedGeminiModel;

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}`);
  if (!res.ok) return 'gemini-3.5-flash'; // last-resort fallback if discovery itself fails
  const data = await res.json();

  const candidates = (data.models || [])
    .filter(m => m.supportedGenerationMethods?.includes('generateContent'))
    .map(m => m.name.replace('models/', ''))
    .filter(name => /flash/i.test(name) && !/vision|embedding|tts|image|thinking/i.test(name));

  // Flash-Lite and mainline Flash don't share a version number (e.g. "3.1 Flash-Lite"
  // next to "3.5 Flash") — Lite is its own product line, not just "3.5 but smaller".
  // Google's own guidance points Flash-Lite at exactly this job (classification /
  // instruction-following / high-volume simple tasks), so prefer ANY Flash-Lite,
  // newest version first, over mainline Flash regardless of which has the bigger
  // version number — don't let "3.5 > 3.1" bias the pick toward the wrong product line.
  const anyLite = newestModelFirst(candidates.filter(n => /lite/i.test(n)));
  const pick = anyLite[0] || newestModelFirst(candidates)[0] || 'gemini-3.5-flash';

  cachedGeminiModel = pick;
  return pick;
}

let cachedGemini25Model = null;

// Pinned to the 2.5 series specifically — Maps/Search grounding is free-tier-eligible
// (500 req/day) on Gemini 2.5 Flash/Flash-Lite/2.0 Flash, but requires the PAID tier on
// every 3.x model (confirmed via research, not assumed) — so the grounded fallback below
// must stay on 2.5, not drift onto whatever discoverGeminiModel/discoverGemini35Flash pick.
async function discoverGemini25Model(key) {
  if (process.env.GEMINI_GROUNDING_MODEL) return process.env.GEMINI_GROUNDING_MODEL;
  if (cachedGemini25Model) return cachedGemini25Model;

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}`);
  if (!res.ok) return 'gemini-2.5-flash';
  const data = await res.json();

  const names = (data.models || [])
    .filter(m => m.supportedGenerationMethods?.includes('generateContent'))
    .map(m => m.name.replace('models/', ''))
    .filter(n => /2\.5|2\.0/.test(n) && /flash/i.test(n) && !/vision|embedding|tts|image|thinking/i.test(n));

  const pick = names.find(n => /2\.5/.test(n)) || names[0] || 'gemini-2.5-flash';
  cachedGemini25Model = pick;
  return pick;
}

// Real coordinates for a place, verified via Google Maps grounding rather than the
// model's own memory — used as a LAST-RESORT fallback when our free Nominatim geocoder
// can't resolve a name (confirmed real gap: Indian place names get multiple valid
// transliterated spellings — "Bongloor"/"Bongulur"/"Bonguluru" for the same place this
// session — and OSM simply doesn't have every variant tagged). Weaker verification tier
// than a hard Nominatim match (the coordinate isn't in the citeable groundingMetadata,
// just stated in the model's prose) but still citation-backed by a real Maps place
// lookup, not a blind guess — flagged as such in the returned object.
//
// Cached: Gemini calls are the scarce resource (confirmed 20 req/day on this project) —
// this can now be reached both from a tool call inside the Ollama/Gemini loops AND from
// server.js's resolvePoint() fallback for the same lookup, so avoid paying for it twice.
const groundedCache = new Map();

export async function groundedGeocode(placeName, region, context) {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !placeName) return null;
  const cacheKey = `${(region || HOME_CITY).toLowerCase()}|${placeName.toLowerCase()}|${(context || '').toLowerCase()}`;
  if (groundedCache.has(cacheKey)) return groundedCache.get(cacheKey);
  try {
    const model = await discoverGemini25Model(key);
    // Format example uses an arbitrary mid-latitude/mid-longitude pair, not a real place —
    // an earlier version of this accidentally used the real Exit-19 coordinate discovered
    // during testing as the example, which is a subtle leak worth avoiding even though the
    // example is just illustrating number format, not feeding an answer.
    // `context` matters: confirmed real bug where a bare re-lookup with no context ("Yamjal,
    // Secunderabad") landed on a different real place than the one the original message's
    // route context ("full ORR") implied. Pass along whatever disambiguating detail is
    // available from the caller's message instead of resolving the name in isolation.
    const contextLine = context ? ` Context from the original message that may disambiguate this: "${context}".` : '';
    const prompt = `Using real map data, what is the exact latitude and longitude of "${placeName}" in ${region || HOME_CITY}?${contextLine} Note: common short place names are sometimes NOT unique — check whether another real, differently-located place shares this name, and prefer whichever is consistent with the given context. Answer with ONLY the two numbers, comma-separated, nothing else (e.g. "40.712800, -74.006000"). If you cannot find this place on the map, answer exactly: NOT_FOUND`;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_maps: {} }],
        generationConfig: { temperature: 0 },
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') ?? '';
    if (/NOT_FOUND/.test(text)) return null;

    const m = text.match(/(-?\d{1,3}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
    if (!m) return null;

    const point = { lat: parseFloat(m[1]), lon: parseFloat(m[2]), displayName: placeName, source: 'grounded-fallback' };
    groundedCache.set(cacheKey, point); // only cache real successes — a null could just be a transient rate-limit, not "doesn't exist" (same lesson as the geocode.js cache-poisoning bug earlier)
    return point;
  } catch {
    return null; // never let this fallback itself throw — caller just gets null and stays with no point
  }
}

// Primary parser: Gemini 2.5 Flash with google_maps grounding does the extraction AND
// resolves ambiguous/exit-shorthand references to real place NAMES *and coordinates* in
// ONE contextualized call — no custom function-calling loop needed (grounding is
// single-call; the API handles real-map-data retrieval internally).
//
// IMPORTANT, confirmed via a real bug: coordinates are resolved HERE, in the same call
// that has the full original message as context, rather than via a separate later
// lookup on just the resolved name. A decoupled second call ("where is Yamjal,
// Secunderabad?") loses the context that let THIS call disambiguate correctly in the
// first place — the message says "full ORR", which correctly points to the Yamjal near
// ORR Exit 12, but a bare "Yamjal, Secunderabad" re-query (missing that context) can
// legitimately land on a *different real place* that also happens to be named "Yamjal"
// with its own real Google Maps place ID — not a hallucination, genuine ambiguity that
// only the original context resolves. So: don't decouple, resolve coordinates in-context.
//
// Also confirmed not worth pursuing further: trying to catch this class of error with
// our own Nominatim-side heuristics (place_rank comparisons, distrust "highway"-class
// matches) — those are guesses about OSM feature metadata that don't reliably signal
// anything about correctness, they just chase symptoms. Google's Maps grounding already
// has the real answer when given real context; lean on it directly instead.
export async function parseCommuteWithMapsGrounding(text, region) {
  const reg = region || HOME_CITY;
  try {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('GEMINI_API_KEY not set');
    const model = await discoverGemini25Model(key);

    const instruction = `${parseInstruction(reg)}

You have access to real Google Maps data. Use it to resolve any place, exit number, or
junction reference to its actual real-world name and location — never guess from memory.
This matters especially for numbered highway/ring-road exits, which are not reliably
known from memory but ARE individually mapped as named places in real map data.

Include the real coordinates you find for origin/destination directly in your answer —
add "originLat", "originLon", "destLat", "destLon" (numbers, or null if not resolved) to
the JSON shape.

MANDATORY CHECK before answering: common short place names are frequently NOT unique —
real map data can have more than one distinct real place with the same short name in
different parts of the region (confirmed real case: "Yamjal" — one real place near ORR
Exit 12/Bongulur in the south, a DIFFERENT real place near Secunderabad in the north, both
genuinely exist). So for every place you resolve: explicitly search for whether another
real, differently-located place shares that short name, BEFORE committing to one. If the
message gives route/road context (e.g. "full ORR", a via-point, another leg of the trip),
you MUST use it to check which candidate is actually consistent with that route — a
destination that is nowhere near a road the message says the trip takes is the wrong
candidate, even if it's a real place with that name. Do not pick the more prominent/
default database entry just because it ranks first — pick the one consistent with the
message's own stated route.

If, after this check, you still cannot tell which of several real, meaningfully different
places the message means, do not guess — return a top-level "needsClarification" field
instead: {"field":"origin"|"destination","options":[{"label":<string>,"lat":<number>,"lon":<number>}, ...]}`;

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `${instruction}\n\nMessage: """${text}"""` }] }],
        tools: [{ google_maps: {} }],
        generationConfig: { temperature: 0 }, // no responseMimeType — not combinable with tools
      }),
    });
    if (res.status === 429) throw new Error('rate_limited');
    if (!res.ok) throw new Error(`gemini maps-grounded (model=${model}) ${res.status}: ${await res.text()}`);

    const data = await res.json();
    const text_ = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') ?? '';
    const parsed = JSON.parse(extractJson(stripFences(text_)));

    // Fold the in-context-resolved coordinates into the same shape server.js already
    // expects from geocode()/groundedGeocode() — origin/destPoint as {lat,lon,displayName}.
    const originPoint = (parsed.originLat != null && parsed.originLon != null)
      ? { lat: parsed.originLat, lon: parsed.originLon, displayName: parsed.origin, source: 'maps-grounded' } : null;
    const destPoint = (parsed.destLat != null && parsed.destLon != null)
      ? { lat: parsed.destLat, lon: parsed.destLon, displayName: parsed.destination, source: 'maps-grounded' } : null;

    return { ok: true, provider: 'gemini-maps', ...parsed, originPoint, destPoint };
  } catch (err) {
    // Same discipline as the other tool-based parsers: no silent fallback to a
    // memory-only path — a real failure surfaces as one instead of degrading quietly.
    return { ok: false, provider: 'gemini-maps', error: err.message };
  }
}

let cachedGemini35FlashModel = null;

// Parallel to discoverGeminiModel above, but for the tool-calling loop. This used to be
// pinned to mainline Flash 3.5 for agentic/tool-use strength, but mainline Flash's free
// tier is the tightest quota in the family, so prefer the newest Flash-Lite like the
// single-shot path does: far higher free-tier limits and the same long context window.
// There is no silent fallback if Lite can't drive the tools (failures surface honestly),
// so GEMINI_TOOL_MODEL stays as the escape hatch to pin a stronger model.
async function discoverGemini35Flash(key) {
  if (process.env.GEMINI_TOOL_MODEL) return process.env.GEMINI_TOOL_MODEL; // explicit override always wins
  if (cachedGemini35FlashModel) return cachedGemini35FlashModel;

  // Reuse the single-shot pick when it is a Lite model (it normally is, and it already
  // knows how to rank Lite versions newest-first across product lines).
  const lite = await discoverGeminiModel(key).catch(() => null);
  if (lite && /lite/i.test(lite)) { cachedGemini35FlashModel = lite; return lite; }

  let data;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}`);
    if (!res.ok) return 'gemini-3.5-flash'; // last-resort fallback if discovery itself fails
    data = await res.json();
  } catch {
    return 'gemini-3.5-flash'; // network failure reaching the model list — same last-resort fallback
  }

  const candidates = (data.models || [])
    .filter(m => m.supportedGenerationMethods?.includes('generateContent'))
    .map(m => m.name.replace('models/', ''))
    .filter(name => /flash/i.test(name) && /3[.\-]5/.test(name) && !/lite/i.test(name));

  const pick = newestModelFirst(candidates)[0] || 'gemini-3.5-flash';

  cachedGemini35FlashModel = pick;
  return pick;
}

async function callGemini(text, instruction) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY not set');
  const model = await discoverGeminiModel(key);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: `${instruction}\n\nMessage: """${text}"""` }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`gemini (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
}

async function callOpenRouter(text, instruction) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY not set');
  // openrouter/free is OpenRouter's own auto-router across whatever's free right now —
  // no hardcoded model name needed unless you want a specific one via OPENROUTER_MODEL.
  const model = process.env.OPENROUTER_MODEL || 'openrouter/free';
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: text },
      ],
    }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`openrouter (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '{}';
}

async function callGLM(text, instruction) {
  const key = process.env.GLM_API_KEY;
  if (!key) throw new Error('GLM_API_KEY not set');
  // GLM model names move fast (4.7-Flash → 5.2 within the same year) — always override
  // via GLM_MODEL if this default has gone stale by the time you read this.
  const model = process.env.GLM_MODEL || 'glm-4.7-flash';
  const res = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: text },
      ],
    }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`glm (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '{}';
}

let cachedGroqModel = null;

async function discoverGroqModel(key) {
  if (process.env.GROQ_MODEL) return process.env.GROQ_MODEL;
  if (cachedGroqModel) return cachedGroqModel;

  const res = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) return 'llama-3.3-70b-versatile'; // last-resort fallback if discovery fails
  const data = await res.json();

  const names = (data.data || []).map(m => m.id);
  const isTextModel = n => !/whisper|tts|guard|vision|-8b-|-instant/i.test(n);
  // "versatile|instruct" was Llama-3.3's naming convention specifically — don't assume the
  // next model uses the same words (llama-3.3-70b-versatile is deprecated 2026-08-16, its
  // recommended replacements are gpt-oss-120b / qwen3.6-27b, neither of which say "versatile").
  // So: prefer a large-parameter model by size hint in the name, any naming convention.
  const pick = names.find(n => /120b|70b|32b|27b/.test(n) && isTextModel(n))
    || names.find(isTextModel)
    || 'llama-3.3-70b-versatile';

  cachedGroqModel = pick;
  return pick;
}

async function callGroq(text, instruction) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY not set');
  const model = await discoverGroqModel(key);
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: text },
      ],
    }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`groq (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '{}';
}

let cachedCerebrasModel = null;

async function discoverCerebrasModel(key) {
  if (process.env.CEREBRAS_MODEL) return process.env.CEREBRAS_MODEL;
  if (cachedCerebrasModel) return cachedCerebrasModel;

  const res = await fetch('https://api.cerebras.ai/v1/models', {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) return 'llama-3.3-70b'; // last-resort fallback if discovery fails
  const data = await res.json();

  const names = (data.data || []).map(m => m.id);
  const pick = names.find(n => /instruct|versatile|70b/i.test(n) && !/whisper|tts|guard|vision/i.test(n))
    || names[0]
    || 'llama-3.3-70b';

  cachedCerebrasModel = pick;
  return pick;
}

async function callCerebras(text, instruction) {
  const key = process.env.CEREBRAS_API_KEY;
  if (!key) throw new Error('CEREBRAS_API_KEY not set');
  const model = await discoverCerebrasModel(key);
  const res = await fetch('https://api.cerebras.ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: text },
      ],
    }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`cerebras (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '{}';
}

// Exit/junction shorthand ("exit 19 toll") needs live knowledge — parametric memory
// of exit numbers is wrong across model tiers (verified: Flash-Lite AND full Flash
// each mis-mapped ORR exit numbers). Grounded search fixes it, but grounded requests
// have a tight free-tier quota — so this is opt-in per message and falls back cleanly.
export const EXIT_SHORTHAND = /\bexit\s*(no\.?)?\s*\d{1,2}\b|\bjunction\b|\btoll\b/i;

async function callGeminiGrounded(text, instruction) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY not set');
  // Search grounding requires the paid tier on 3.x; stay on 2.5 (see discoverGemini25Model).
  const model = await discoverGemini25Model(key);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: `${instruction}\n\nUse web search to resolve any highway/ring-road exit numbers or toll plaza references to their real locality names before answering.\n\nMessage: """${text}"""` }] }],
      tools: [{ google_search: {} }],
      generationConfig: { temperature: 0 }, // no responseMimeType — not combinable with tools on all models
    }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`gemini grounded (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') ?? '{}';
}

const PROVIDERS = { gemini: callGemini, openrouter: callOpenRouter, glm: callGLM, groq: callGroq, cerebras: callCerebras };

function stripFences(s) {
  // Reasoning models (Nemotron, others) wrap their chain-of-thought in <think>...</think>
  // before the actual answer — confirmed real bug: extractJson's indexOf('{') can match a
  // brace mentioned INSIDE the thinking block (e.g. discussing the JSON shape) rather than
  // the real final answer, producing a slice that includes stray "</think>" text and fails
  // to parse. Strip any such reasoning block first, whatever's left is the real answer.
  const noThink = s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  return noThink.replace(/^```(json)?/i, '').replace(/```$/, '').trim();
}

// Grounded responses are free text (no responseMimeType) — pull the first JSON object out.
function extractJson(s) {
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  return start !== -1 && end > start ? s.slice(start, end + 1) : s;
}

export async function parseCommuteText(text, region) {
  const provider = process.env.AI_PROVIDER || 'gemini';
  const fn = PROVIDERS[provider];
  if (!fn) throw new Error(`Unknown AI_PROVIDER "${provider}" — use gemini, openrouter, glm, groq, or cerebras`);
  const instruction = parseInstruction(region || HOME_CITY);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let raw;
      // Grounded pass first for exit-shorthand messages (gemini only); any failure —
      // rate limit, API error, un-parseable output — falls through to the normal parse.
      if (provider === 'gemini' && EXIT_SHORTHAND.test(text)) {
        try {
          raw = await callGeminiGrounded(text, instruction);
          JSON.parse(extractJson(stripFences(raw))); // validate it produced JSON
          raw = extractJson(stripFences(raw));
        } catch { raw = null; }
      }
      if (raw == null) raw = await fn(text, instruction);
      const parsed = JSON.parse(stripFences(raw));
      return { ok: true, provider, ...parsed };
    } catch (err) {
      if (err.rateLimited && attempt === 0) {
        await new Promise(r => setTimeout(r, 1500));
        continue;
      }
      return { ok: false, provider, error: err.message };
    }
  }
}

// --- Tool-calling loop (Gemini 3.5 Flash only) -----------------------------------------
//
// The single-shot parse above asks the model to resolve places/exits from its own memory,
// which is exactly the failure mode found in testing: parametric recall of exit numbers
// is wrong across every Gemini tier, grounded search included. The fix is to make the
// model actually call tools to verify places/exits rather than guess — and when a place
// resolves to more than one plausible real match, hand the choice back to the user instead
// of silently picking one.

const TOOLS = [{
  functionDeclarations: [
    {
      name: 'geocode_place',
      description: 'Resolve a place name to real-world coordinates. Returns up to 5 candidate matches — call this to verify ANY place before including it in your final answer, never rely on memory alone.',
      parameters: {
        type: 'object',
        properties: {
          place: { type: 'string', description: 'the place name to resolve, as best interpreted from the message' },
        },
        required: ['place'],
      },
    },
    {
      name: 'resolve_road_exit',
      description: 'Resolve a numbered highway/ring-road exit or junction (e.g. "Exit 19") to the real locality it corresponds to. Always call this instead of guessing from memory — exit numbers are not reliably known parametrically.',
      parameters: {
        type: 'object',
        properties: {
          road: { type: 'string', description: 'the road/highway/ring-road name, e.g. "ORR" or "Outer Ring Road"' },
          exit_number: { type: 'integer', description: 'the exit or junction number' },
        },
        required: ['road', 'exit_number'],
      },
    },
    {
      name: 'resolve_via_maps',
      description: 'Resolve a place to real coordinates using Google Maps grounding (real map data, not memory). PREFER THIS over geocode_place/resolve_road_exit for: numbered highway/ring-road exits, ambiguous short/company-style names, or anything geocode_place returned nothing or an implausible result for — Maps grounding has real exit-tagged and business-tagged data that free geocoding does not. This costs a real API call, so only use it for cases that actually need it, not every place.',
      parameters: {
        type: 'object',
        properties: {
          place: { type: 'string', description: 'the place/exit/junction reference to resolve, as written or your best interpretation' },
          context: { type: 'string', description: 'a short relevant detail from the original message that could help disambiguate (e.g. a mentioned road name, route, or via-point) — omit if nothing relevant' },
        },
        required: ['place'],
      },
    },
  ],
}];

// Same framing as parseInstruction(), plus the tool-use rules — kept as a wrapper around
// the existing instruction (DRY) rather than a forked copy that can drift out of sync.
function toolInstruction(region) {
  return `${parseInstruction(region)}

You have tools to resolve places and highway exits. You MUST call a tool to verify any
place or exit number before including it in your final answer — never state a location
from memory alone.

CRITICAL: call geocode_place with the place name EXACTLY as the user wrote it first (e.g.
bare "TCS", not a guess like "TCS Deccan Park"). Real bug found in testing: the model
silently guessed one specific campus from its own knowledge and geocoded only that, so the
tool never saw the raw ambiguous term and the genuine ambiguity (multiple real, distinct
campuses with the same short name) never surfaced.

The verbatim geocoder search alone is NOT enough to catch this, though — it only finds
things literally tagged with that exact short name in the map data, so a single match
back does not mean there is only one real place. For short/generic/company-style names
(confirmed real case: "TCS" — a company with several distinct real campuses in Hyderabad,
each tagged under its own fuller name like "TCS Deccan Park" or "TCS Synergy Park", not
"TCS"), if you know of other real, differently-located places that share this short name,
call geocode_place AGAIN with each specific full name you know of as a SEPARATE call, and
compare the coordinates that come back. If those calls resolve to genuinely different
locations (not just formatting variants of the same spot), return needsClarification with
ALL of them as options — do not silently keep only the one from the verbatim call. Every
option you offer must come from an actual geocode_place result, never a name you stated
without geocoding it.

If geocode_place returns multiple meaningfully different candidates (different areas of
the city, not just formatting variants of the same spot) and nothing in the message lets
you pick one confidently, do not guess — instead return a final answer with a top-level
"needsClarification" field: {"field":"origin"|"destination","options":[{"label":<string>,"lat":<number>,"lon":<number>}, ...]}
instead of committing to one.

COST NOTE: geocode_place is free and unlimited — call it first, for everything. resolve_via_maps
uses a paid/rate-limited API — reserve it for the specific cases it's actually needed:
numbered highway/ring-road exits (geocode_place has no concept of these), or when
geocode_place returned nothing or something clearly wrong for a place. Don't call
resolve_via_maps for ordinary place names geocode_place already resolved confidently.

If you extracted a non-null "via", verify it the same way as origin/destination —
call geocode_place with it before including it in your final answer. Never state a
via-point from memory alone, same discipline as everywhere else.`;
}

// OpenAI-style equivalent of TOOLS above — same two tools, different declaration shape.
// Used by any OpenAI-compatible provider (Ollama Cloud, Groq, GLM direct, OpenRouter).
const TOOLS_OPENAI = TOOLS[0].functionDeclarations.map(fn => ({
  type: 'function',
  function: { name: fn.name, description: fn.description, parameters: fn.parameters },
}));

// Shared by both the Gemini (functionCall) and OpenAI-style (tool_calls) loops so the
// tool behavior/discipline can't drift between the two — one definition of what each
// tool actually does.
async function executeTool(name, args, reg, askModel) {
  if (name === 'geocode_place') {
    const candidates = await geocodeCandidates(args.place, reg, 5);
    return { candidates: candidates.map(c => ({ label: c.displayName, lat: c.lat, lon: c.lon })) };
  }
  if (name === 'resolve_road_exit') {
    const hit = await resolveRoadExit(args.road, args.exit_number, reg, askModel);
    return hit
      ? { found: true, ...hit }
      : { found: false, note: 'could not resolve this exit confidently — leave the field null rather than guessing' };
  }
  if (name === 'resolve_via_maps') {
    const point = await groundedGeocode(args.place, reg, args.context);
    return point
      ? { found: true, lat: point.lat, lon: point.lon, label: point.displayName }
      : { found: false, note: 'Maps grounding could not confidently resolve this place either — leave the field null rather than guessing' };
  }
  return { error: `unknown tool "${name}"` };
}

// One plain-text call to Gemini — no tools, no JSON mode — used as the "ask the model a
// question, get plain text back" callback that lib/exit-table.js needs to build its bulk
// exit list. Keeping this here (instead of exit-table.js calling ai.js's exports directly)
// is what avoids a circular import between the two modules.
async function askGeminiText(key, model, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0 },
    }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`gemini text-ask (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') ?? '';
}

export async function parseCommuteWithTools(text, region) {
  const reg = region || HOME_CITY;
  try {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('GEMINI_API_KEY not set'); // no key at all — drop straight to the fallback below

    const model = await discoverGemini35Flash(key);
    const instruction = toolInstruction(reg);
    let contents = [{ role: 'user', parts: [{ text: `${instruction}\n\nMessage: """${text}"""` }] }];

    const MAX_TURNS = 5; // caps the loop so a confused model can't spin forever
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents,
          tools: TOOLS,
          generationConfig: { temperature: 0 }, // no responseMimeType — not combinable with tools on all models
        }),
      });
      if (res.status === 429) throw new Error('rate_limited'); // no in-loop retry — the fallback below covers it
      if (!res.ok) throw new Error(`gemini tool-loop (model=${model}) ${res.status}: ${await res.text()}`);

      const data = await res.json();
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const calls = parts.filter(p => p.functionCall);

      if (!calls.length) {
        // No function call — this is the final answer.
        const raw = parts.map(p => p.text || '').join('');
        const parsed = JSON.parse(extractJson(stripFences(raw)));
        return { ok: true, provider: 'gemini', ...parsed };
      }

      contents = [...contents, { role: 'model', parts }];

      const askModel = prompt => askGeminiText(key, model, prompt);
      const responseParts = [];
      for (const call of calls) {
        const { name, args } = call.functionCall;
        const response = await executeTool(name, args, reg, askModel);
        responseParts.push({ functionResponse: { name, response } });
      }
      contents = [...contents, { role: 'user', parts: responseParts }];
    }

    throw new Error('tool loop exceeded max turns without a final answer');
  } catch (err) {
    // User's explicit instruction: no silent fallback to the memory-only single-shot
    // path. That fallback used to catch failures here, but it reintroduces exactly the
    // guessing problem this tool loop exists to eliminate — a real failure should
    // surface as a real failure, not silently degrade to a possibly-wrong answer.
    return { ok: false, provider: 'gemini', error: err.message };
  }
}

// One plain-text call to whichever OpenAI-compatible model is configured — the
// askModel callback exit-table.js needs, same role as askGeminiText above but for the
// Ollama/OpenAI-style request shape.
async function askOpenAICompatText(baseUrl, key, model, prompt) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, temperature: 0, messages: [{ role: 'user', content: prompt }] }),
  });
  if (res.status === 429) { const e = new Error('rate_limited'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`openai-compat text-ask (model=${model}) ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}

// Same tool-verification discipline as parseCommuteWithTools, but against any
// OpenAI-compatible endpoint (tools/tool_calls shape) instead of Gemini's
// functionDeclarations/functionCall shape. Currently wired to Ollama Cloud, chosen
// (2026-07-03) over Gemini 3.5 Flash purely because Gemini's free tier caps at
// 20 requests/DAY for that model — verified via its own 429 response — which the
// multi-call-per-message tool loop burns through almost immediately. Ollama Cloud's
// free models tested clean for tool-calling and haven't hit an equivalent wall yet.
export async function parseCommuteWithOpenAITools(text, region) {
  const reg = region || HOME_CITY;
  try {
    const key = process.env.OLLAMA_API_KEY;
    if (!key) throw new Error('OLLAMA_API_KEY not set');
    const model = process.env.OLLAMA_MODEL || 'gemma4:cloud';
    const baseUrl = process.env.OLLAMA_BASE_URL || 'https://ollama.com/v1';

    const instruction = toolInstruction(reg);
    let messages = [
      { role: 'system', content: instruction },
      { role: 'user', content: text },
    ];

    // HARD RULE, enforced in code, not just requested in the prompt: a place must never
    // reach the final answer without having been verified by an actual tool call. Prompt
    // instructions alone don't work — confirmed real bug: gemma4 sometimes just answers
    // directly with no tool call at all, and no keyword-based pre-check generalizes (a
    // regex for "exit"/"toll" catches that one pattern, but the actual rule is broader —
    // ANY unverified place claim is a violation, whatever the message says). So: count
    // real tool calls made during this conversation, and if the model tries to end with
    // zero of them despite claiming an origin/destination, don't trust it — escalate to
    // the parser proven to always resolve in-context via real map grounding instead of
    // silently accepting an unverified guess.
    let toolCallsMade = 0;

    const MAX_TURNS = 5; // same cap as the Gemini loop, same reasoning
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages, tools: TOOLS_OPENAI, temperature: 0 }),
      });
      if (res.status === 429) throw new Error('rate_limited'); // no in-loop retry, same as the Gemini loop
      if (!res.ok) throw new Error(`ollama tool-loop (model=${model}) ${res.status}: ${await res.text()}`);

      const data = await res.json();
      const message = data.choices?.[0]?.message ?? {};
      const calls = message.tool_calls ?? [];

      if (!calls.length) {
        // No tool call — this is the final answer.
        const parsed = JSON.parse(extractJson(stripFences(message.content ?? '')));
        if (toolCallsMade === 0) {
          // Violated the hard rule, unconditionally — zero tool calls this whole turn.
          // Real bug found in testing: the model doesn't just falsely CLAIM a place with
          // no verification, it can ALSO just give up (nulls, low confidence) without ever
          // trying a tool at all — giving up without attempting verification is exactly as
          // untrustworthy as answering without it, so there is no exception here for "but
          // it didn't claim anything." Escalate to the parser that always resolves through
          // real map grounding, rather than accept either outcome from an unverified turn.
          return await parseCommuteWithMapsGrounding(text, reg);
        }
        return { ok: true, provider: 'ollama', ...parsed };
      }

      toolCallsMade += calls.length;
      messages = [...messages, message]; // assistant turn, including its tool_calls

      const askModel = prompt => askOpenAICompatText(baseUrl, key, model, prompt);
      for (const call of calls) {
        const name = call.function.name;
        const args = JSON.parse(call.function.arguments || '{}');
        const response = await executeTool(name, args, reg, askModel);
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(response) });
      }
    }

    throw new Error('tool loop exceeded max turns without a final answer');
  } catch (err) {
    // Same discipline as parseCommuteWithTools: no silent fallback to memory-only parsing.
    return { ok: false, provider: 'ollama', error: err.message };
  }
}

// Unified entry point used by server.js. Honors AI_PROVIDER instead of hardcoding
// one vendor: gemini -> Gemini tool loop, ollama -> OpenAI-compatible tool loop,
// anything else -> the provider-agnostic single-shot parser. Tool-loop failures
// (quota exhausted, provider billing wall) fall back to the Maps-grounded parser,
// which still resolves places against real map data in a single call — never to
// memory-only guessing. server.js additionally re-resolves every place through
// Google Places/Nominatim after parsing.
export async function parseCommute(text, region) {
  const provider = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
  const reg = region || HOME_CITY;

  if (provider === 'ollama') {
    const result = await parseCommuteWithOpenAITools(text, reg);
    if (result.ok) return result;
    if (process.env.GEMINI_API_KEY) {
      const grounded = await parseCommuteWithMapsGrounding(text, reg);
      if (grounded.ok) return grounded;
    }
    return result;
  }

  if (provider === 'gemini') {
    const result = await parseCommuteWithTools(text, reg);
    if (result.ok) return result;
    const grounded = await parseCommuteWithMapsGrounding(text, reg);
    if (grounded.ok) return grounded;
    // Never fall back to the memory-only single-shot parser here: it invents place
    // claims without checking the map, which is exactly what the tool loop exists
    // to prevent. A real failure is better than a confident guess.
    return result;
  }

  return parseCommuteText(text, reg);
}
