// Highway/ring-road exit numbers ("Exit 19") are not place names — asking the model
// "what is exit 19?" per-message fails at every tier tested (confirmed: Flash-Lite,
// full Flash 3.5, and grounded search all mis-mapped Hyderabad ORR exit numbers).
// What DOES work: a single bulk-list retrieval per road ("list every exit of X with
// its locality"), done ONCE and cached — proven reliable in testing. Not hardcoded:
// this table is built by the AI itself, on demand, for any region/road — generalizes
// beyond Hyderabad automatically.
//
// No dependency on lib/ai.js here (avoids a circular import, since ai.js is the one
// that calls into this module) — the caller passes in `askModel`, a plain
// "text in, text out" callback to whichever AI provider/model it already has wired up.

import { geocodeCandidates, sleep } from './geocode.js';

const exitTables = new Map(); // "region|road" (lowercased) -> Promise<{ [exitNumber]: {lat,lon,name} }>

export async function resolveRoadExit(road, exitNumber, region, askModel) {
  const key = `${region.trim().toLowerCase()}|${road.trim().toLowerCase()}`;
  if (!exitTables.has(key)) {
    // Cache the in-flight promise (concurrent lookups build once) and drop empty
    // tables so a transient AI failure doesn't poison the key forever.
    const pending = buildExitTable(road, region, askModel).then(table => {
      if (!table || !Object.keys(table).length) exitTables.delete(key);
      return table;
    }).catch(() => { exitTables.delete(key); return {}; });
    exitTables.set(key, pending);
  }
  const table = await exitTables.get(key);
  const n = Number(exitNumber);
  if (!Number.isInteger(n)) return null;
  return Object.hasOwn(table, n) ? table[n] : null;
}

const EXIT_LINE = /^\s*(\d{1,2})\s*[:.\-]\s*(.+)$/;

async function buildExitTable(road, region, askModel) {
  const prompt = `List every named exit/junction number of ${road} in ${region}, in the format ` +
    `one per line: <number>: <locality name>. If you are not confident this is a real, complete, ` +
    `accurate list, say so instead of guessing — do not invent exits.`;

  let raw;
  try {
    raw = await askModel(prompt);
  } catch {
    return {}; // couldn't even get the bulk list — every lookup against this table degrades to null
  }

  const entries = [];
  for (const line of raw.split('\n')) {
    const m = line.match(EXIT_LINE);
    if (m) entries.push({ number: Number(m[1]), locality: m[2].trim() });
  }

  const table = {};
  for (let i = 0; i < entries.length; i++) {
    const { number, locality } = entries[i];
    if (i > 0) await sleep(350); // stay under Nominatim's 1 req/sec usage-policy limit across this loop

    // Toll-plaza bias first — locality centroids land ~2km off the real interchange
    // (confirmed via testing), the toll plaza/junction itself sits on the actual corridor.
    let candidates = await geocodeCandidates(`${locality} toll plaza`, region, 1);
    if (!candidates.length) {
      await sleep(350);
      candidates = await geocodeCandidates(locality, region, 1);
    }
    if (candidates.length) {
      table[number] = { lat: candidates[0].lat, lon: candidates[0].lon, name: locality };
    }
  }

  return table;
}
