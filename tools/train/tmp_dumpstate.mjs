// 一次性勘察：把 env.stateAt[0] 的真实字段印出来，供工具链撰写 replay 快照时对齐字段名。
// 只跑 3 步就退出，不参与任何评测。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[130];
const oppDeck = lib.decks[11];

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: 20260101,
  maxTurns: 40, deckMode: 'vsPool',
});
await env.observe();
const st = env.stateAt[0];

const slim = (o, depth = 0) => {
  if (o === null || o === undefined) return o;
  if (Array.isArray(o)) return o.slice(0, 3).map((x) => slim(x, depth + 1));
  if (typeof o === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (depth >= 3 && (Array.isArray(v) || (v && typeof v === 'object'))) { out[k] = `[${Array.isArray(v) ? 'arr' : 'obj'}×${Array.isArray(v) ? v.length : Object.keys(v).length}]`; continue; }
      out[k] = slim(v, depth + 1);
    }
    return out;
  }
  return o;
};

console.log('=== state 顶层 ===');
console.log(JSON.stringify(Object.keys(st)));
console.log('=== state 顶层（瘦身） ===');
console.log(JSON.stringify(slim({ ...st, deck: undefined, me: undefined, opponent: undefined }), null, 2));
console.log('=== me.keys ===', JSON.stringify(Object.keys(st.me ?? {})));
console.log('=== me（不含 hand/board） ===');
console.log(JSON.stringify(slim({ ...st.me, hand: undefined, board: undefined }), null, 2));
console.log('=== me.hand[0] ===');
console.log(JSON.stringify(st.me?.hand?.[0], null, 2));
console.log('=== me.board 长度 =', (st.me?.board ?? []).length);
console.log('=== opponent.keys ===', JSON.stringify(Object.keys(st.opponent ?? {})));
console.log('=== opponent（不含 board） ===');
console.log(JSON.stringify(slim({ ...st.opponent, board: undefined }), null, 2));
console.log('=== actions[0..5] ===');
console.log(JSON.stringify(env.actions[0].slice(0, 6), null, 2));

// 推进到 t4 左右，好让双方场上有随从，看 board 项字段
let firstBoard = null;
for (let i = 0; i < 40 && !firstBoard; i += 1) {
  const s = env.stateAt[0];
  if ((s?.me?.board ?? []).length || (s?.opponent?.board ?? []).length) { firstBoard = s; break; }
  const acts = env.actions[0];
  const ai = acts.findIndex((x) => x?.type === 'END_TURN');
  await env.step([ai >= 0 ? ai : 0]);
  await env.observe();
}
const fb = firstBoard ?? env.stateAt[0];
console.log('=== 首个有随从的回合 turn =', fb?.turn, ' activePlayer =', fb?.activePlayer);
console.log('=== me.board[0] ===');
console.log(JSON.stringify(fb?.me?.board?.[0], null, 2));
console.log('=== opponent.board[0] ===');
console.log(JSON.stringify(fb?.opponent?.board?.[0], null, 2));
console.log('=== 该回合我手牌数量 =', (fb?.me?.hand ?? []).length, ' 敌方 handCount =', fb?.opponent?.handCount);
