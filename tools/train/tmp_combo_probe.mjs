// 探针：安娜(10714110) 的「使自己的【连击】+1」是否真的让 发芽组员(10911110) 的
// 【连击_3】抽取生效。
//
// 用户报的现象：T5 手上有安娜 + 发芽，AI 先打发芽（连击 2）→ 不抽牌。
// 他要求「应该安娜 → 发芽。安娜自带 1，所以能触发效果」。
// 要判两件事：
//   1. 引擎侧：安娜的 combo+1 有没有落到 player.counters.combo 上、发芽的门槛是否读到 3；
//   2. 决策侧：如果引擎是对的，那就是搜索/评估没把这条组合排到前面。
//
// 本脚本只回答第 1 件：脚本驱动我方，凑出「同回合先安娜后发芽」，逐步打印 combo。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';

const ANA = '10714110';
const HATSU = '10911110';
const GAMES = Number(process.argv[2] ?? 40);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[130];
const oppDeck = lib.decks[0];

const oppDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const handIds = (st) => (st.me?.hand ?? []).map((c) => String(c.cardId ?? c.id));
const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0);
const bd = (st) => (st.me?.board ?? []).map((u) => `${u.name}(${u.attack}/${u.health})`).join(' ') || '-';
const hd = (st) => (st.me?.hand ?? []).map((c) => `${c.name}(${c.cost})`).join(' ') || '-';

const pickPlay = (acts, id) => acts.findIndex((x) => x?.type === 'PLAY_CARD' && String(x.cardId) === id);
const pickEnd = (acts) => acts.findIndex((x) => x?.type === 'END_TURN');

let reported = 0;
for (let gi = 0; gi < GAMES && reported === 0; gi += 1) {
  const seed = (20260101 + gi * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: [deck, oppDeck],
    cardIdx,
    numEnvs: 1,
    seed,
    maxTurns: 40,
    deckMode: 'vsPool',
    opponentDecider: oppDecide,
  });
  await env.observe();
  // armed：本回合已经打过安娜，等着打发芽；armedTurn 记住是哪一回合。
  let armedTurn = -1;
  for (let s = 0; s < 3000; s += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const ids = handIds(st);
    const myTurn = st.activePlayer === 'me';
    let idx = -1;
    let note = '';

    if (myTurn && armedTurn !== st.turn && ids.includes(ANA) && ids.includes(HATSU)) {
      const ai = pickPlay(acts, ANA);
      if (ai >= 0) {
        idx = ai;
        note = '  <<打安娜';
      }
    } else if (myTurn && armedTurn === st.turn) {
      const hi = pickPlay(acts, HATSU);
      if (hi >= 0) {
        idx = hi;
        note = '  <<打发芽';
      }
    }
    if (idx < 0) idx = pickEnd(acts);

    const before = { combo: comboOf(st), hand: ids.length };
    const act = acts[idx];
    console.log(`t${st.turn} ${myTurn ? '我' : '敌'} combo=${before.combo} 手${before.hand}`
      + ` PP${st.me.resource}/${st.me.maxResource} 场[${bd(st)}] 手[${hd(st)}]`
      + ` → ${act?.type}${act?.cardId ? `:${act.cardId}` : ''}${note}`);
    const res = await env.step([idx]);
    // step 之后必须 observe 才把新状态写进 stateAt[0]；否则读到的还是打之前的投影
    // （上一版就是因此把「打完安娜」读成了打之前的 combo=0）。
    await env.observe();
    const stN = env.stateAt[0];
    if (note.includes('打安娜')) {
      console.log(`   ⟹ 打完安娜：combo=${comboOf(stN)} 手${stN.me.hand.length} 场[${bd(stN)}]`);
      armedTurn = st.turn;
    } else if (note.includes('打发芽')) {
      console.log(`   ⟹ 打完发芽：combo=${comboOf(stN)} 手${stN.me.hand.length}`
        + `（若组合生效，手牌数应是 ${before.hand - 1 + 1}=原数-1+抽1） 场[${bd(stN)}]`);
      console.log(`   ⟹ 判定：combo 打到 3 且抽到牌 = 引擎正确；否则引擎漏了安娜的 +1`);
      reported += 1;
      break;
    }
    if (res?.termReason?.[0] != null) break;
  }
  if (reported === 0) {
    // 没凑出「同回合安娜+发芽」，继续下一局
  }
}
if (reported === 0) console.log(`[探针] ${GAMES} 局内没凑出同回合安娜+发芽的局面`);
