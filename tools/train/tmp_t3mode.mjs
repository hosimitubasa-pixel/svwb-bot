// T3 虫风花模式选择的单变量实验。
//
// 背景：连击妖 T3 打出「虫风花·魅禄」时引擎暴露三个候选（modeIndex 0/1/2）：
//   0 = 加 2 张妖精　1 = 回复自己 2 点能量点　2 = 对敌方全场分配 3 点伤害
// A4/A7/planClear 在 seed 20260202 局#2 的 T3 全部选 modeIndex 2（AOE 清场），
// 清场后 PP 归零，导致 T5 起点只有 5 PP —— 而 T5 的「连击妖线路」实测需要 7 PP。
//
// 本脚本只改一个变量：**当 A4 自己决定打出虫风花并选 modeIndex 2 时，替换成 modeIndex 1**。
// 其它一切（出牌、攻击、进化、对手策略、种子派生）逐位不变。
//
// 用法：
//   node tools/train/tmp_t3mode.mjs --seed 20260101 --games 40 --deck 142 --opp-deck 39
//   node tools/train/tmp_t3mode.mjs --from 2 --to 1   # 指定替换前后（--from -1 表示不替换）
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { loadDeployModel, buildDeployOpts, pickDeployAction } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d;
};

const SEED = Number(arg('seed', 20260101));
const SEEDS = (() => {
  const raw = String(arg('seeds', ''));
  if (!raw) return [SEED];
  const m = raw.match(/^(\d+)\.\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return Array.from({ length: Math.abs(b - a) + 1 }, (_, i) => a + (b >= a ? i : -i));
  }
  return raw.split(',').map(Number).filter(Number.isFinite);
})();
const GAMES = Number(arg('games', 40));
const DECK = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const FROM = Number(arg('from', 2));       // -1 = 不接管（纯 A4 基线）
const TO = Number(arg('to', 1));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
const CHRYS = '10514120';                  // 虫风花·魅禄

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[DECK];
const oppDeck = lib.decks[OPP];

const PHI_MODEL = loadDeployModel(DECK).model;
const a4Opts = buildDeployOpts(deck, PHI_MODEL);
const pickA4 = (st) => pickDeployAction(st, ruleset, a4Opts)?.action ?? { type: 'END_TURN' };
const oppWeights = resolvePhi(oppDeck);
const oppPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { weights: oppWeights, phi: oppWeights });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const mkEnv = (seed) => new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed, maxTurns: MAXT,
  deckMode: 'vsPool', seatMode: 'alternate',
  opponentDecider: oppPick,
});

// 只替换「A4 自己选了虫风花 + modeIndex===FROM」这一种情况。
const trySwap = (st, acts, a4Act) => {
  if (FROM < 0 || !a4Act || a4Act.type !== 'PLAY_CARD') return -1;
  if (String(a4Act.cardId) !== CHRYS || Number(a4Act.modeIndex) !== FROM) return -1;
  return acts.findIndex((a) => a.type === 'PLAY_CARD'
    && String(a.cardId) === CHRYS
    && a.handIndex === a4Act.handIndex
    && Number(a.modeIndex) === TO);
};

const runArm = async (label, swapOn) => {
  let win = 0; let lose = 0; let draw = 0; let swaps = 0; let hpDiff = 0;
  for (const seed of SEEDS) {
  const env = mkEnv(seed);
  await env.observe();
  for (let g = 0; g < GAMES; g += 1) {
    let overInfo = null; let lastR = 0;
    for (let n = 0; n < MAX_STEPS; n += 1) {
      const st = env.stateAt[0];
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
      let act = st.activePlayer === 'me' ? pickA4(st) : oppPick(st);
      if (swapOn && st.activePlayer === 'me') {
        const si = trySwap(st, acts, act);
        if (si >= 0) { act = acts[si]; swaps += 1; }
      }
      let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(act));
      if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
      if (ai < 0) ai = acts.length - 1;
      const sres = await env.step([ai]);
      // termInfo 必须在 _resetOne 之前取：step 返回时 vec_env 已经把终局局面冲掉了。
      const done = Number(sres?.dones?.[0] ?? 0) === 1;
      if (done) {
        overInfo = sres?.termInfo?.[0] ?? null;
        lastR = Number(sres?.rewards?.[0] ?? 0);
      }
      await env.observe();
      if (done) break;
    }
    const w = String(overInfo?.winner ?? '').toLowerCase();
    if (w === 'me' || (w === '' && lastR > 0)) win += 1;
    else if (w === 'opponent' || w === 'opp' || (w === '' && lastR < 0)) lose += 1;
    else draw += 1;
    const h = overInfo?.health;
    const mh = Number(h?.me ?? h?.scores?.me ?? NaN);
    const oh = Number(h?.opponent ?? h?.scores?.opponent ?? NaN);
    if (Number.isFinite(mh) && Number.isFinite(oh)) hpDiff += mh - oh;
  }
  }
  const total = win + lose + draw;
  const wr = total > 0 ? (win / total) * 100 : 0;
  const hpMean = total > 0 ? hpDiff / total : 0;
  console.log(`${label}　胜 ${win} 负 ${lose} 平 ${draw}（${total} 局）`
    + `　胜率 ${wr.toFixed(2)}%　净血差 ${hpMean.toFixed(2)}　替换 ${swaps} 次`);
  return { label, win, lose, draw, wr, swaps, hpMean, total };
};

console.log(`seeds ${SEEDS[0]}..${SEEDS[SEEDS.length - 1]}（${SEEDS.length} 个）× ${GAMES} 局`
  + `　deck ${DECK} vs ${OPP}　替换 modeIndex ${FROM} → ${TO}\n`);
const base = await runArm('基线 A4（不接管）', false);
const arms = [base];
if (FROM >= 0) arms.push(await runArm(`接管：虫风花 modeIndex ${FROM}→${TO}`, true));

console.log('');
for (const a of arms) {
  const d = a.wr - base.wr;
  console.log(`${a.label.padEnd(24)} ${a.wr.toFixed(2).padStart(6)}%　${d >= 0 ? '+' : ''}${d.toFixed(2)}pp`);
}
