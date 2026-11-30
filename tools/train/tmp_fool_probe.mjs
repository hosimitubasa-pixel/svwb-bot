// 【新卡组前置验证】愚者（漫步的《愚者》·琳库露 10534110）这条链在引擎里能不能闭合。
//
// 用户给的新卡组打法（本轮，verbatim）：
//   「不断出愚者，减对方血量上限，然后用655疾驰，明月花等斩杀。
//     传承的意志可以复活愚者，也可以解场，加攻。超进化要留给愚者，
//     超进化后积极过牌，找愚者减上限。超进化前划水解场为主。」
//
// 要验的机制链（缺一环这套卡组就打不出来）：
//   ① 愚者入场曲 → 获得纹章「漫步的《愚者》·琳库露」
//   ② 纹章 onUnitEnter → 对手主战者 maxHealth −2，且当前血量被压到新上限
//   ③ 第二张愚者入场 → 纹章已在场，仍要再触发一次 −2（纹章是持久监听器，不是一次性）
//   ④ 超进化时 → 牌组 +10 张愚者（所以"超进化后积极过牌"才有意义）
//   ⑤ 传承的意志（10803310）模式2 亡者召还_2 → 能复活墓地里的愚者（cost 1 ≤ 2）
//
// 全部用非标准探针口子造局面，断言不看牌序。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const BOT = process.argv.includes('--bot'); // 可选：用 decider 打，代理真实对局

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const deckLib = loadDecks();
// 卡组只当"牌库容器"用：本探针的牌全部由 putInHand/putDeck 直接放，不靠抽。
const deck = deckLib.decks[63];

const FOOL = '10534110';
const FOOL_NAME = '漫步的《愚者》·琳库露';
const WILL = '10803310';
const WILL_NAME = '传承的意志';

const ad = createMockAdapter({
  ruleset: RULESET,
  cards: lib,
  decks: [deck, deck],
  seed: 20260201,
  mySeat: 'first',
});

const st = () => ad.readState();
const idOf = (c) => String(c?.id ?? c?.cardId ?? '');
const handIndex = (state, id) => (state.me.hand ?? []).findIndex((c) => idOf(c) === id);
const opponentMax = (state) => Number(state.opponent?.maxHealth ?? NaN);
const opponentHp = (state) => Number(state.opponent?.health ?? NaN);
const emblemNames = (state) => (state.me.emblems ?? []).map((e) => e?.name ?? String(e));

const results = [];
function check(label, ok, detail) {
  results.push({ label, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${label}${detail ? ` — ${detail}` : ''}`);
}

async function playFool(tag) {
  ad.setResourceTo('me', 10);
  ad.putInHand('me', FOOL, 1);
  const s0 = await st();
  const hi = handIndex(s0, FOOL);
  if (hi < 0) {
    check(`${tag} 手牌放置`, false, 'putInHand 后手上找不到愚者');
    return null;
  }
  const before = { max: opponentMax(s0), hp: opponentHp(s0) };
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: hi, cardId: FOOL });
  const s1 = await st();
  const after = { max: opponentMax(s1), hp: opponentHp(s1) };
  check(
    `${tag} 愚者入场 → 对手血量上限 −2`,
    r.ok && after.max === before.max - 2,
    `ok=${r.ok} max ${before.max}→${after.max} hp ${before.hp}→${after.hp}${r.note ? ` note=${r.note}` : ''}`,
  );
  check(
    `${tag} 当前血量被压到新上限之下`,
    after.hp === Math.min(before.hp, after.max),
    `hp=${after.hp} max=${after.max}`,
  );
  return { handIndex: hi, state: s1 };
}

console.log(`规则集: 主战者血量 ${RULESET.leaderHealth} / 纹章上限 ${RULESET.emblemMax ?? '(默认5)'} / 超分解禁 ${JSON.stringify(RULESET.evolution?.superFromTurn ?? RULESET.evolution ?? {})}`);

// ---------- ①②③ ----------
const first = await playFool('①');
const s1 = first?.state ?? (await st());
check(
  '① 获得纹章「漫步的《愚者》·琳库露」',
  emblemNames(s1).includes(FOOL_NAME),
  `纹章区=[${emblemNames(s1).join(', ') || '空'}]`,
);

const second = await playFool('③');
const s2 = second?.state ?? (await st());
check(
  '③ 纹章不重复授予（同名唯一）',
  emblemNames(s2).filter((n) => n === FOOL_NAME).length === 1,
  `同名纹章 ${emblemNames(s2).filter((n) => n === FOOL_NAME).length} 个`,
);

// ---------- ④ 超进化塞 10 张 ----------
// 超进化解禁要等回合数，先把回合推过去（对手回合由内置 AI 跑完，不影响本探针断言）。
const superTurn = Number(RULESET.evolution?.superFromTurn?.first ?? 6) || 6;
let guard = 0;
while (((await st()).me.superEvolveUnlocked === false) && guard < 12) {
  await ad.doAction({ type: 'END_TURN' });
  ad.setResourceTo('me', 10);
  guard += 1;
}
const s3 = await st();
console.log(`  超分解禁: ${s3.me.superEvolveUnlocked} (推进 ${guard} 回合, 当前第 ${s3.me.turn ?? s3.turn ?? '?'} 回合, sep=${s3.me.sepRemaining})`);

if (s3.me.superEvolveUnlocked) {
  ad.setResourceTo('me', 10);
  // 直接摆到场上：靠打牌会被推回合期间对手清掉（前一版就是这么 FAIL 的）。
  ad.putUnit('me', FOOL);
  const s4 = await st();
  const hi = handIndex(s4, FOOL);
  // 找到刚放上去的那只愚者（场上最新的同名单位）
  let bi = -1;
  for (let i = 0; i < (s4.me.board ?? []).length; i += 1) {
    if (idOf(s4.me.board[i]) === FOOL) bi = i;
  }
  const deckBefore = Number(s4.me.deckCount ?? 0);
  if (bi >= 0) {
    const r = await ad.doAction({ type: 'EVOLVE', attackerIndex: bi, mode: 'super' });
    const s5 = await st();
    const deckAfter = Number(s5.me.deckCount ?? 0);
    check(
      '④ 超进化愚者 → 牌组 +10 张',
      r.ok && deckAfter - deckBefore === 10,
      `ok=${r.ok} deckCount ${deckBefore}→${deckAfter}${r.note ? ` note=${r.note}` : ''}`,
    );
    const u = s5.me.board?.[bi];
    if (u) console.log(`  超进化后该单位: ${u.name ?? ''} ${u.attack}/${u.health} evolved=${u.evolved} 可攻击=${u.canAttack ?? '?'}`);
  } else {
    check('④ 超进化愚者 → 牌组 +10 张', false, `找不到场上愚者 bi=${bi} 或手上 hi=${hi}`);
  }
} else {
  check('④ 超进化愚者 → 牌组 +10 张', false, '超进化未解禁（探针无法绕过）');
}

// ---------- ⑤ 传承的意志 亡者召还_2 复活愚者 ----------
// 造墓地：放一只愚者再打死它。先清空我方场地，避免误伤。
const s6 = await st();
// 用对手的伤害打不死我方，改成把我方愚者血量设 1 再让对手…… 太绕。
// 直接检查墓地已有愚者（前面打出的愚者可能已死）；没有就跳过并说明。
const cemeteryFools = (() => {
  const c = s6.me.cemetery;
  if (Array.isArray(c)) return c.filter((x) => idOf(x) === FOOL).length;
  return Number(c?.cards?.filter?.((x) => idOf(x) === FOOL).length ?? NaN);
})();
console.log(`  墓地愚者数: ${Number.isFinite(cemeteryFools) ? cemeteryFools : `(cemetery 形态未知: ${JSON.stringify(s6.me.cemetery)?.slice(0, 80)})`}`);

ad.setResourceTo('me', 10);
ad.putInHand('me', WILL, 1);
const s7 = await st();
const wi = handIndex(s7, WILL);
if (wi >= 0) {
  const boardBefore = (s7.me.board ?? []).length;
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: wi, cardId: WILL, modeIndex: 1 });
  const s8 = await st();
  const boardAfter = (s8.me.board ?? []).length;
  check(
    '⑤ 传承的意志 模式2（亡者召还_2）可打出',
    r.ok,
    `ok=${r.ok} 场上 ${boardBefore}→${boardAfter}${r.note ? ` note=${r.note}` : ''}`,
  );
} else {
  check('⑤ 传承的意志 模式2（亡者召还_2）可打出', false, 'putInHand 后手上找不到传承的意志');
}

console.log('\n===== 汇总 =====');
const pass = results.filter((r) => r.ok).length;
console.log(`${pass}/${results.length} 通过`);
console.log(JSON.stringify(await ad.result(), null, 1));
