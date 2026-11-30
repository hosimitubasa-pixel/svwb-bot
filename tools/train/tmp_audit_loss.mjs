// 输局运行逻辑审计：把「这局输在哪」拆成可核对的量，而不是看结论。
//
// 用户口径（必须按这个口径验）：
//   · 制胜线 = 安娜纹章【回合结束时【连击_3】牌组所有随从 +1/+1】把疾驰养大
//   · 一局应该 buff 3-6 次；只有 buff 之后才抽上来的疾驰才算「吃到」
//   · 塞德斯（10814110，7费4/6疾驰守护）被养几次就该有几次的身材；细剑（10712110）同理
//   · 曲千代（10914110）的超进化给【疾驰】，是第三条收头线
//   · 3 张被养过的疾驰打到脸 ≈ 20 点 ⇒ 伤害不该是瓶颈
//
// 用法：
//   node tools/train/tmp_audit_loss.mjs --deck 130 --opp-deck 19 --games 24 --seed 20260101
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 19));
const MAXT = Number(arg('max-turns', 40));
const GAMES = Number(arg('games', 24));
const BASE = Number(arg('seed', 20260101));
const ONLY_LOSS = process.argv.includes('--only-loss');
const PHI_JSON = String(arg('phi-model', 'data/phi-learned-d130-pw.json'));
const MAX_STEPS = Number(arg('max-steps', 4000));

const ANA = '10714110';        // 操量的安纳提玛·达斯特迪兹（纹章来源）
const SETAS = '10814110';      // 离合有终·赛德斯&梅希亚（7费疾驰守护）
const RAPIER = '10712110';     // 绿风细剑师（2费，连击3 获疾驰）
const MAGA = '10914110';       // 烟管的罪人·曲千代（超进化给疾驰）
const WOLF = '10612120';       // 咆哮狼人（6费5/3疾驰）
const STORM_IDS = new Set([SETAS, RAPIER, MAGA, WOLF]);
// 卡面基础身材（用来判断「这张有没有被牌组 buff 过」）。读卡库，不写死。
const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
// 卡库是**数组**，字段是 id/atk/life（不是 cardId/attack/health）。
// 读错字段会让 BASE_BODY 全空 ⇒ 「每张牌都被 buff 过」的假阳性，务必核对。
const BASE_BODY = new Map();
for (const c of cards.cards ?? []) {
  const id = String(c?.id ?? '');
  if (id) BASE_BODY.set(id, { atk: Number(c.atk) || 0, hp: Number(c.life) || 0 });
}
if (BASE_BODY.size === 0) throw new Error('BASE_BODY 为空：卡库字段名又变了');

const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel(PHI_JSON);
// 以前这里有一行 `delete TUNE.evolveKeyCards`，是错的：deck130 的 actionTuning 配了
// evolveKeyCards=["10714120","10914110"]（＝用户口径「超进化优先鹿王、曲千代」）+ superKeyBias=10，
// 而 deck-phi.js L355 明确写了「没有 evolveKeyCards 就把 superKeyBias 一起丢掉」。
// 删掉 evolveKeyCards 却留着 superKeyBias ⇒ 白名单为空、superKeyBias 变成死值 ⇒ 超进化目标退化成瞎选。
// 实测后果：24 局 47 次超进化里 17 次给了「离合有终·赛德斯&梅希亚」（该牌没有 onSuperEvolve，纯浪费），
// 只有 5 次给了鹿王/曲千代。审计里超进化相关的结论当时全部无效，现已修正。
const TUNE = { ...resolveActionTuning(deck) };
const MIX_LAMBDA = 3;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...TUNE,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurOpts = { keywords: KEYWORD_VALUE };
const heurPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myPick = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const hasEmblem = (side, needle) =>
  (side?.emblems ?? []).some((e) => String(e?.name ?? '').includes(needle));
const comboOf = (side) => Number(side?.counters?.combo ?? 0) || 0;

const rows = [];
for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurPick,
  });
  await env.observe();

  const ev = {
    seed,
    anaPlayed: null, anaEvolved: null,
    emblemFirst: null,          // 纹章首次出现的回合
    buffTurns: 0,               // 「回合结束时连击>=3 且纹章在场」的回合数 = 实际 buff 次数
    missedBuff: 0,              // 纹章在场、连击正好 2、还有牌可打却结束回合的次数
    comboAtEnd: [],             // 每回合我方结束时的连击
    emblemTurns: [],
    magaSuper: 0,               // 曲千代超进化次数
    magaPlayed: 0,
    stormPlayed: [],            // 打出的疾驰牌及其身材（看有没有吃到 buff）
    stormToFace: 0,             // 疾驰随从打脸次数
    totalFace: 0,               // 我方对敌方主战者的总伤害
    oppHealGuess: 0,            // 敌方血量回升的累计量（回血/治疗）
    maxBuffedBody: 0,           // 手牌/场上见到过的最大「基础值溢出」
    result: 'draw',
    endTurn: 0, endMyHp: 0, endOpHp: 0,
  };

  let prevOpHp = null;
  let prevMe = null;

  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const picked = st.activePlayer === 'me' ? myPick(st) : heurPick(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];

    // —— 动作层计数 ——
    if (st.activePlayer === 'me') {
      const turn = Number(st.turn) || 0;
      if (act.type === 'PLAY_CARD' && String(act.cardId) === ANA) {
        if (ev.anaPlayed == null) ev.anaPlayed = turn;
      }
      if (act.type === 'EVOLVE') {
        const bid = st.me?.board?.[act.attackerIndex]?.cardId;
        if (String(bid) === ANA && ev.anaEvolved == null) ev.anaEvolved = turn;
        if (String(bid) === MAGA && act.mode === 'super') ev.magaSuper += 1;
      }
      if (act.type === 'PLAY_CARD' && String(act.cardId) === MAGA) ev.magaPlayed += 1;
      if (act.type === 'PLAY_CARD' && STORM_IDS.has(String(act.cardId))) {
        // 打出前后的身材差 = 这张牌在牌库里被养大的量
        const h = st.me?.hand?.[act.handIndex];
        const base = BASE_BODY.get(String(act.cardId)) ?? { atk: 0, hp: 0 };
        const gainAtk = (Number(h?.attack) || 0) - base.atk;
        const gainHp = (Number(h?.health) || 0) - base.hp;
        ev.stormPlayed.push({ turn, id: String(act.cardId), gainAtk, gainHp });
        ev.maxBuffedBody = Math.max(ev.maxBuffedBody, gainAtk);
      }
      if (act.type === 'ATTACK') {
        const u = st.me?.board?.[act.attackerIndex];
        if (act.targetKind === 'LEADER') {
          ev.totalFace += Number(u?.attack) || 0;
          const gr = u?.grants ?? [];
          if (gr.includes('canHitLeader') || (u?.keywords ?? []).includes('疾驰')) ev.stormToFace += 1;
        }
      }
      // 敌方血量回升 ⇒ 对手在治疗/吸血
      const oHp = Number(st.opponent?.health);
      if (prevOpHp != null && Number.isFinite(oHp) && oHp > prevOpHp) ev.oppHealGuess += oHp - prevOpHp;
      prevOpHp = oHp;
    }

    if (hasEmblem(st.me, '安纳提玛')) {
      const turn = Number(st.turn) || 0;
      if (ev.emblemFirst == null) ev.emblemFirst = turn;
    }

    const term = await env.step([ai]);
    const reason = term?.termReason?.[0] ?? null;
    if (reason) { ev.result = String(reason); break; }
    await env.observe();
    const after = env.stateAt[0];
    if (!after) break;

    // —— 我方回合结束时：连击读数 + 纹章是否在场 ——
    if (st.activePlayer === 'me' && act.type === 'END_TURN') {
      const turn = Number(st.turn) || 0;
      const combo = comboOf(st.me);
      const emblem = hasEmblem(st.me, '安纳提玛');
      // 「差一张就能触发 buff」却被结算成结束回合：连击正好 2、纹章在场、
      // 手上还有可打出的牌、PP 也够 ⇒ 这一回合白白漏掉一次 +1/+1。
      // 这是唯一能同时用「伤害够用」和「buff 次数不足」两个口径判定为错的量。
      const playable = acts.filter((a) => a?.type === 'PLAY_CARD').length;
      const pp = Number(st.me?.resource) || 0;
      const missed = emblem && combo === 2 && playable > 0 && pp > 0 ? 1 : 0;
      ev.comboAtEnd.push({ turn, combo, emblem, playable, pp, missed });
      if (emblem) {
        ev.emblemTurns.push(turn);
        if (combo >= 3) ev.buffTurns += 1;
        ev.missedBuff += missed;
      }
      ev.endTurn = turn;
      ev.endMyHp = Number(after.me?.health) || 0;
      ev.endOpHp = Number(after.opponent?.health) || 0;
    }
    if (after.turn) prevMe = after;
  }
  if (prevMe) {
    ev.endMyHp = Number(prevMe.me?.health) || ev.endMyHp;
    ev.endOpHp = Number(prevMe.opponent?.health) || ev.endOpHp;
  }
  rows.push(ev);
}

const RES = { me: '胜', opponent: '负', draw: '平' };
const kept = ONLY_LOSS ? rows.filter((r) => r.result === 'opponent') : rows;

const pad = (s, n) => String(s).padEnd(n);
const num = (v) => (v == null ? '—' : String(v));
console.log(`deck ${MAIN} (${deck.name}) vs deck ${OPP} — ${rows.length} 局，保留 ${kept.length} 局`);
console.log('');
console.log(
  pad('seed', 11) + pad('果', 3) + pad('安娜出/进', 11) + pad('纹章t', 7) + pad('buff次', 7)
  + pad('曲千代', 9) + pad('疾驰出', 7) + pad('吃到buff', 10) + pad('疾驰打脸', 9)
  + pad('总打脸', 8) + pad('敌回血', 7) + pad('末回合', 8) + '我/敌血',
);
console.log('-'.repeat(122));
const stat = { buff: [], eaten: [], stormFace: [], face: [], heal: [], magaSuper: 0, anaEvo: 0, n: kept.length, missed: [] };
for (const r of kept) {
  const eaten = r.stormPlayed.filter((s) => s.gainAtk > 0).length;
  stat.buff.push(r.buffTurns);
  stat.eaten.push(eaten);
  stat.stormFace.push(r.stormToFace);
  stat.face.push(r.totalFace);
  stat.heal.push(r.oppHealGuess);
  stat.magaSuper += r.magaSuper;
  stat.missed.push(r.missedBuff ?? 0);
  if (r.anaEvolved != null) stat.anaEvo += 1;
  console.log(
    pad(r.seed, 11) + pad(RES[r.result] ?? r.result, 3)
    + pad(`${num(r.anaPlayed)}/${num(r.anaEvolved)}`, 11)
    + pad(num(r.emblemFirst), 7) + pad(r.buffTurns, 7)
    + pad(`${r.magaPlayed}出${r.magaSuper}超`, 9)
    + pad(r.stormPlayed.length, 7) + pad(eaten, 10)
    + pad(r.stormToFace, 9) + pad(r.totalFace, 8) + pad(r.oppHealGuess, 7)
    + pad(r.endTurn, 8) + `${r.endMyHp}/${r.endOpHp}`,
  );
}
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
console.log('');
console.log('=== 汇总（保留局的平均） ===');
console.log(`局数 ${stat.n}`);
console.log(`安娜进化率 ${(100 * stat.anaEvo / Math.max(1, stat.n)).toFixed(0)}%  曲千代超进化合计 ${stat.magaSuper} 次`);
console.log(`实际 buff 次数 平均 ${mean(stat.buff).toFixed(2)}（纹章是【吟唱_3】，上限 3 次）`);
console.log(`「连击差1、还有牌可打却结束回合」 平均 ${mean(stat.missed).toFixed(2)} 次/局`);
console.log(`打出的疾驰里吃到 buff 的 平均 ${mean(stat.eaten).toFixed(2)} 张`);
console.log(`疾驰打脸次数 平均 ${mean(stat.stormFace).toFixed(2)}（用户口径 3 张就够）`);
console.log(`总打脸伤害 平均 ${mean(stat.face).toFixed(2)}`);
console.log(`对手回血 平均 ${mean(stat.heal).toFixed(2)}`);

writeFileSync('tmp_audit_loss.json', JSON.stringify(rows, null, 1), 'utf8');
console.log('\n明细 → tmp_audit_loss.json');
