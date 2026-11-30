// 「卡组级进化倾向」链路自检（只读，不改任何文件）。
//
// 验三件事：
//  1. `phi` 里写 `evolveBias` 能不能穿过 ALLOWED/toNum 进到 resolvePhi 的结果里；
//  2. 含「回复进化点」卡的卡组会不会被 ×EP_REFUND_EVOLVE_MULT 放大；
//  3. 不含的卡组保持原值（默认关闭时全 0，既有基线不受影响）。
//
// 用法：node tools/train/tmp_phi_bias_check.mjs [deckIndex=63]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { resolvePhi, deckHasEpRefund, EP_REFUND_EVOLVE_MULT } from '../../src/decide/deck-phi.js';

const idx = Number(process.argv[2] ?? 63);
const lib = loadDecks();
await Promise.resolve(loadCards()).catch(() => {});

const deck = lib.decks[idx];
if (!deck) {
  console.error(`卡组 ${idx} 不存在`);
  process.exit(1);
}

const base = resolvePhi({ ...deck, phi: {} });
const own = resolvePhi(deck);
const refund = deckHasEpRefund(deck);

const keys = ['evolveBias', 'evolvedUnitWeight', 'superEvolvedUnitWeight', 'evolveEffectWeight'];
console.log(`deck ${idx} ${deck.name ?? deck.id}  回EP卡=${refund}  EP放大倍数=${EP_REFUND_EVOLVE_MULT}`);
for (const k of keys) {
  console.log(`  ${k.padEnd(24)} base=${base[k] ?? 0}  phi=${own[k] ?? 0}`);
}

// 合成用例：同一 decklist 换 phi，验证「插值=OVER」与「回EP放大」两条规则。
const REFUND_DECK = 66; // 已知含回 EP 卡的卡组
for (const [tag, dl] of [['deck63(无回EP)', deck.decklist], [`deck${REFUND_DECK}(回EP)`, lib.decks[REFUND_DECK]?.decklist]]) {
  if (!Array.isArray(dl)) continue;
  for (const v of [6, 0]) {
    const syn = { decklist: dl, phi: { evolveBias: v } };
    const r = resolvePhi(syn);
    console.log(`合成 ${tag} phi.evolveBias=${v} ⇒ ${r.evolveBias}（回EP=${deckHasEpRefund(syn)}）`);
  }
}

// 全库扫描：哪些卡组带「回复进化点」的卡（用于将来给它们调 bias）。
const hits = [];
for (let i = 0; i < lib.decks.length; i += 1) {
  const d = lib.decks[i];
  if (!d || !Array.isArray(d.decklist) || d.decklist.length === 0) continue;
  if (deckHasEpRefund(d)) hits.push(`${i}:${d.name ?? d.id}`);
}
console.log(`\n含回复进化点的卡组（${hits.length} 套）：${hits.join(' · ') || '无'}`);
