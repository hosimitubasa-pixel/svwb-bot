import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { gzipSync } from 'node:zlib';

const cards = JSON.parse(readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const names = new Map(cards.map(c => [String(c.id), c.name]));
const nameOf = id => names.get(String(id)) ?? id;

// Keep the engine payload intact for scoring, pairing and fitting.
export function namedBattle(payload) {
  const game = structuredClone(payload);
  for (const key of ['openingIds', 'drawnIds', 'playedIds']) {
    if (game[key]) game[key] = game[key].map(nameOf);
  }
  for (const step of game.decisions) {
    for (const view of [step.before, step.after]) {
      for (const rows of [view.hand, view.actor.board, view.actor.amulets, view.foe.board, view.foe.amulets]) {
        for (const row of rows) row[0] = nameOf(row[0]);
      }
    }
    for (const entry of [step.chosen, ...step.legal, ...(step.keyForecast ?? [])]) {
      if (entry.cardId != null) entry.cardId = nameOf(entry.cardId);
    }
  }
  return game;
}

export function writeBattle(path, payload) {
  // Distinct cards can share the same Chinese name. Keep raw data outside traces.
  const raw = join('logs', 'train_v', 'raw-battles', basename(dirname(path)));
  mkdirSync(raw, { recursive: true });
  const pack = game => gzipSync(JSON.stringify(game), { level: 1 });
  writeFileSync(join(raw, basename(path)), pack(payload));
  writeFileSync(path, pack(namedBattle(payload)));
}
