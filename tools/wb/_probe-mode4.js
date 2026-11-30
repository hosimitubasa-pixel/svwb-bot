// 分解：卡组覆盖里有多少来自【模式】，以及模式卡共有几张进了卡组。
import fs from 'node:fs';
import path from 'node:path';

const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const byName = new Map(cards.map((c) => [c.name, c]));

const index = JSON.parse(fs.readFileSync('data/decks/_index.json', 'utf8'));
const weight = new Map();
for (const meta of index) {
  const p = path.join('data/decks', meta.file);
  if (!fs.existsSync(p)) continue;
  const deck = JSON.parse(fs.readFileSync(p, 'utf8'));
  for (const { name, count } of deck.cards ?? []) {
    weight.set(name, (weight.get(name) ?? 0) + (meta.prior ?? 0) * count);
  }
}

const covered = (name) => {
  const c = byName.get(name);
  return c && c.effects && Object.keys(c.effects).length > 0;
};

const totalW = [...weight.values()].reduce((a, b) => a + b, 0);
const covW = [...weight].filter(([n]) => covered(n)).reduce((a, [, w]) => a + w, 0);
const names = [...weight.keys()];

console.log(`卡名 ${names.length}，加权覆盖 ${((covW / totalW) * 100).toFixed(1)}%`);

const modeCards = cards.filter((c) => Array.isArray(c.effects?.onPlay?.modes));
const inDecks = modeCards.filter((c) => weight.has(c.name));
const modeW = inDecks.reduce((a, c) => a + weight.get(c.name), 0);

console.log(`\n带 modes 的卡 ${modeCards.length} 张，其中进了天梯卡组 ${inDecks.length} 张`);
console.log(`这些卡的权重合计 ${modeW.toFixed(3)}（占总权重 ${((modeW / totalW) * 100).toFixed(1)}%）`);
console.log('\n卡名                     权重   分支数  各分支 op');
for (const c of inDecks.sort((a, b) => weight.get(b.name) - weight.get(a.name))) {
  const modes = c.effects.onPlay.modes;
  const sig = modes
    .map((m, i) => `[${i}]${Object.keys(m).length ? Object.keys(m).join('+') : '空'}`)
    .join(' ');
  console.log(`${c.name.padEnd(24)} ${weight.get(c.name).toFixed(3).padStart(6)}   ${String(modes.length).padStart(2)}    ${sig}`);
}

// 进了卡组但 modes 全空 / 完全没 modes 的【模式】卡
const withRidx = cards.filter((c) => /【模式】|<ridx=/.test(c.text ?? ''));
console.log(`\n原文含【模式】或 <ridx=> 的卡共 ${withRidx.length} 张`);
const missing = withRidx.filter((c) => !Array.isArray(c.effects?.onPlay?.modes) && weight.has(c.name));
console.log(`其中进了卡组但没提出 modes 的 ${missing.length} 张：`);
for (const c of missing.sort((a, b) => weight.get(b.name) - weight.get(a.name))) {
  console.log(`  ${weight.get(c.name).toFixed(3)}  ${c.name} | ${(c.text ?? '').replace(/\n/g, ' ').slice(0, 90)}`);
}
