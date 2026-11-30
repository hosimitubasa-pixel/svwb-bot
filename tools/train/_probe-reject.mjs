// 一次性探针：抓「枚举出的动作被结算层拒绝」的现场。
// 拒绝意味着 legality 的合法集与 mock-game 的结算判定分叉——这是真 bug，
// 但光看计数无从定位，必须把那一刻的守卫/目标状态打出来。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const deckPool = [...byClass.values()];

const K = 48;
const env = new VectorEnv({ ruleset, cards, deckPool, cardIdx, numEnvs: K, seed: 7, maxTurns: 40 });

let rs = 999;
const rnd = () => ((rs = (Math.imul(rs, 1664525) + 1013904223) >>> 0) / 4294967296);

let found = 0;
for (let round = 0; round < 400 && found < 6; round += 1) {
  await env.observe();
  const choice = new Int32Array(K);
  for (let i = 0; i < K; i += 1) {
    const n = env.actions[i].length;
    choice[i] = n ? Math.floor(rnd() * Math.min(n, 64)) : -1;
  }
  // 手动复刻 step 的判定，只为在失败时拿到上下文
  for (let i = 0; i < K; i += 1) {
    const ad = env.envs[i];
    if (ad.isOver()) continue;
    const acts = env.actions[i];
    const ci = choice[i];
    if (!acts || ci < 0 || ci >= acts.length) continue;
    const act = acts[ci];
    const st = await ad.readState();
    const r = await ad.doAction(act);
    if (!r.ok) {
      found += 1;
      const me = st.me;
      const op = st.opponent;
      console.log(`\n[${found}] note=${r.note} turn=${st.turn} seat=${st.mySeat}`);
      console.log('  action =', JSON.stringify(act));
      console.log('  op.board =', JSON.stringify(op.board.map((u, ix) => ({ ix, name: u.name, grants: u.grants, tempGrants: u.tempGrants, keywords: u.keywords }))));
      const atk = me.board[act.attackerIndex];
      console.log('  attacker =', JSON.stringify(atk && { name: atk.name, attack: atk.attack, canAttack: atk.canAttack, grants: atk.grants, tempGrants: atk.tempGrants, hasKeys: Object.keys(atk) }));
      if (found >= 6) break;
    }
  }
}
console.log(`\n抓到 ${found} 例`);
process.exit(0);
