/**
 * 探针：琪可纹章在场时，0 费『玛纳利亚魔弹』算不算「刷空气」？
 *
 * 病灶假设：琪可超进化给的纹章是「自己使用玛纳利亚·法术时，对对手主战者造成 1 点伤害」。
 * 若该纹章已在纹章区，则敌场空时打魔弹**不是**空过（白拿 1 点脸伤）。
 * 但 `isWastePlay`（rollout.js:493）判空过靠的是「浅模拟里局面有可观测变化」，
 * 只有当浅模拟真的结算了 `onSpellCast` 纹章时才会看到 oppHp -1。若浅模拟不结算，
 * 就会把这类「有收益」的打法误判成空过、罚 40 分压到 END_TURN 之下，
 * 等于每张 0 费魔弹白扔 1 点脸伤。
 *
 * 三条对照：
 *   A 有纹章 + 敌空场 —— 期望：oppHp 应该 -1、isWastePlay=false
 *   B 无纹章 + 敌空场 —— 期望：真空过，isWastePlay=true
 *   C 无纹章 + 敌有随从 —— 期望：真解场，isWastePlay=false
 */
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { isWastePlay, WASTE_STATS } from '../../src/decide/rollout.js';

const BULLET = '90031310';
const KIKO_EMBLEM = '玛纳利亚文书官·琪可';

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];

/** 造一个局面：手牌只有 1 张魔弹，10 PP，敌场按 foeUnits 铺 2/2。 */
function buildCase({ emblem, foeUnits }) {
  const m = createMockAdapter({
    ruleset,
    cards,
    decks: [deck, deck],
    seed: 20260801,
    mySeat: 0,
    maxTurns: 20,
  });
  if (emblem) {
    const r = m.grantEmblemTo('me', KIKO_EMBLEM);
    if (!r?.gained) throw new Error(`授予纹章失败：${JSON.stringify(r)}`);
  }
  m.clearHand('me');
  m.putInHand('me', BULLET, 1);
  m.setResourceTo('me', 10);
  if (typeof m.clearBoard === 'function') m.clearBoard('opponent');
  for (let i = 0; i < foeUnits; i += 1) {
    m.putUnit('opponent', '10001110');
  }
  return m;
}

async function run(m) {
  const st = await m.readState();
  const acts = enumerateActions(st, ruleset);
  const idx = acts.findIndex((a) => a?.type === 'PLAY_CARD' && String(a?.cardId) === BULLET);
  if (idx < 0) return { skip: true, n: acts.length };
  const act = acts[idx];
  const after = applyActionLocally(st, act, ruleset);
  const oppHpBefore = Number(st?.opponent?.health);
  const oppHpAfter = Number(after?.opponent?.health);
  const foeBefore = (st?.opponent?.board ?? []).length;
  const foeAfter = (after?.opponent?.board ?? []).length;
  const waste = isWastePlay(st, act, after, {});
  // 判定链逐条打点，定位是哪一条早退了
  const hc = (st?.me?.hand ?? [])[Number(act?.handIndex)] ?? null;
  const handBefore = (st?.me?.hand ?? []).length;
  const handAfter = (after?.me?.hand ?? []).length;
  const diag = {
    handIndex: act?.handIndex,
    playedType: hc?.type,
    playedName: hc?.name,
    handBefore,
    handAfter,
    sameRef: after === st,
    resourceTextHit: typeof hc?.text === 'string' ? /抽取|加入手牌|加入自己的手牌|从牌组|从牌库|洗回/.test(hc.text) : null,
    spellboostPayoff: (st?.me?.hand ?? []).some(
      (h) => Number(h?.counters?.spellboost) > 0 || (typeof h?.text === 'string' && h.text.includes('魔力增幅')),
    ),
    myTraceSame: trace(st?.me) === trace(after?.me),
    oppTraceSame: trace(st?.opponent) === trace(after?.opponent),
  };
  return { oppHpBefore, oppHpAfter, foeBefore, foeAfter, waste, n: acts.length, diag };
}

/** 与 rollout.js 的 traceOf 同口径，仅在探针里复算以便定位。 */
function trace(side) {
  const b = Array.isArray(side?.board) ? side.board : [];
  const a = Array.isArray(side?.amulets) ? side.amulets : [];
  return `${side?.health ?? 0}#`
    + b.map((u) => `${u?.uid ?? u?.cardId}:${u?.attack ?? u?.atk ?? 0}:${u?.health ?? u?.hp ?? 0}`).join('|')
    + '#'
    + a.map((x) => `${x?.uid ?? x?.cardId}:${x?.health ?? 0}:${x?.stack ?? 0}:${x?.counters?.earthSigil ?? 0}`).join('|')
    + `#${side?.maxResource ?? 0}`;
}

const cases = [
  { tag: 'A 纹章在场 + 敌空场', emblem: true, foeUnits: 0 },
  { tag: 'B 无纹章   + 敌空场', emblem: false, foeUnits: 0 },
  { tag: 'C 无纹章   + 敌1随从', emblem: false, foeUnits: 1 },
];

const rows = [];
for (const c of cases) {
  let r;
  try {
    r = await run(buildCase(c));
  } catch (e) {
    console.log(`${c.tag}: 构造/执行失败 ${e?.message ?? e}`);
    continue;
  }
  if (r.skip) {
    console.log(`${c.tag}: 未枚举到魔弹（动作数 ${r.n}）`);
    continue;
  }
  rows.push({ tag: c.tag, ...r });
  console.log(`${c.tag}: oppHp ${r.oppHpBefore}→${r.oppHpAfter}  敌随从 ${r.foeBefore}→${r.foeAfter}  isWastePlay=${r.waste}`);
  console.log(`   diag=${JSON.stringify(r.diag)}`);
}

const a = rows.find((x) => x.tag.startsWith('A'));
const b = rows.find((x) => x.tag.startsWith('B'));
console.log('');
if (!a) {
  console.log('【结论】A 组没跑到，无法判定。');
} else if (a.oppHpAfter < a.oppHpBefore) {
  console.log(`【结论】浅模拟已结算纹章（oppHp ${a.oppHpBefore}→${a.oppHpAfter}）⇒ 有纹章时不会被误判为空过，无缺陷。`);
} else if (a.waste) {
  console.log('【结论】有纹章但 oppHp 未变、且判成空过 ⇒ 浅模拟未结算 onSpellCast 纹章，误罚。');
} else {
  console.log('【结论】有纹章但 oppHp 未变、却未判空过 ⇒ 另有豁免在生效，需人工看。');
}
if (b) console.log(`对照 B（无纹章空场）isWastePlay=${b.waste}（预期 true）`);
console.log(`WASTE_STATS.hits=${WASTE_STATS.hits}`);
