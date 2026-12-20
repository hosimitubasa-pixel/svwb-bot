// 连击妖（deck 142）回归守卫：① T1~T3「大游戏世界 (10503210) 是唯一可出牌」时不得空过；
// ② 该卡组的 te profile 必须开启 worldEarlyW（否则 ㉜ 规则在连击妖上恒为死代码）。
//
// 用法: node tools/train/verify-comboelf-t1-world.mjs [--games 40] [--cap 8000]
// 退出码 0 = 通过（含「未出现可判定局面」的跳过说明）；1 = 出现回归。
import { loadDeckFile, normalizeDeck } from './meta-pool.mjs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { rememberEffects } from '../../src/core/effects.js';
import { buildRustDeciderSpec, buildRustMulliganSpec, serializeDeckForRust } from './decider-factory.mjs';
import { rustSimulateGameDebug } from './rust-bridge.mjs';
import { teProfileForDeck } from './te-defaults.mjs';

const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i < 0 || i + 1 >= process.argv.length ? d : process.argv[i + 1];
};
const GAMES = Number(arg('--games', 40));
const CAP = Number(arg('--cap', 8000));
const WORLD_ID = '10503210';
const costOf = (h) => {
  const m = /@(\d+)$/.exec(String(h ?? ''));
  return m ? Number(m[1]) : null;
};
const failures = [];

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deck = normalizeDeck(loadDeckFile('data/decks/z-meta-精灵-连击妖终极4.json'), '连击妖终极4');

// ① 配置守卫：profile 必须带 worldEarlyW
const prof = teProfileForDeck(deck);
if (!(Number(prof.worldEarlyW) > 0)) {
  failures.push(`teProfileForDeck(连击妖终极4).worldEarlyW=${prof.worldEarlyW ?? 'undefined'}，㉜ 早拍大游戏世界规则不会生效`);
}

// ② 行为守卫：T1~T3 世界是唯一可出牌时必须打出
const me = {
  dec: buildRustDeciderSpec('te', { deck, ruleset, cards, modelPath: 'auto', teNodeCap: CAP, useTurnCache: false }),
  mull: buildRustMulliganSpec('auto', deck),
};
const oppDeck = normalizeDeck(loadDeckFile('data/decks/svwb-龟-证据皇家-01.json'), '证据皇2');
const oppDec = buildRustDeciderSpec('te', { deck: oppDeck, ruleset, cards, modelPath: 'auto', teNodeCap: CAP, useTurnCache: false });

let checked = 0;
for (let i = 0; i < GAMES; i++) {
  const seat = i % 2 === 0 ? 'first' : 'second';
  const seed = 20271600 + i * 131;
  const res = rustSimulateGameDebug({
    myDeck: serializeDeckForRust(deck),
    oppDeck: serializeDeckForRust(oppDeck),
    myDecider: me.dec,
    oppDecider: oppDec,
    mulligan: me.mull,
    seat,
    seed,
    maxTurns: 45,
    captureTrace: true,
  });
  const trace = res.trace ?? [];
  const seenTurn = new Set();
  for (const st of trace) {
    if (!seenTurn.has(st.turn)) {
      seenTurn.add(st.turn);
      if (st.turn < 1 || st.turn > 3) continue;
      const hand = st.meHand ?? [];
      const res0 = Number(st.meRes ?? 0);
      const worldInHand = hand.some((h) => String(h).startsWith('大游戏世界'));
      if (!worldInHand || res0 < 1) continue;
      const amuletOnBoard = (st.meAmulets ?? []).some((a) => String(a).includes('大游戏世界'));
      if (amuletOnBoard) continue;
      const affordableOthers = hand.filter((h) => {
        if (String(h).startsWith('大游戏世界')) return false;
        const c = costOf(h);
        return c != null && c <= res0;
      });
      if (affordableOthers.length > 0) continue; // 有更该出的牌，不强制
      checked += 1;
      const act = st.action ?? {};
      if (act.type !== 'PLAY_CARD' || String(act.cardId) !== WORLD_ID) {
        failures.push(
          `gid#${i} ${seat} T${st.turn} 世界是唯一可出牌却选了 ${act.type}` +
          `${act.cardId ? '(' + act.cardId + ')' : ''}；hand=[${hand.join(',')}] meRes=${res0}`,
        );
      }
    }
  }
}

if (failures.length) {
  console.error(`[FAIL] ${failures.length} 项回归：`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(
  checked > 0
    ? `[PASS] worldEarlyW=${prof.worldEarlyW}，${checked} 个「世界唯一可出牌」局面全部正确打出（${GAMES} 局采样）`
    : `[PASS] worldEarlyW=${prof.worldEarlyW}，但 ${GAMES} 局采样中没有出现「世界唯一可出牌」局面（行为守卫跳过）`,
);
