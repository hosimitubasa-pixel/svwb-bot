// 连击妖（deck 142）Trace 决策缺陷分析器
//
// 用法：node tools/train/analyze-comboelf-traces.mjs [trace.jsonl]
//
// 数据源为 native/cardbot-core 的 DebugTraceStep（collect-vs-royal-traces.mjs 输出）：
//   turn / meHp / oppHp / meRes / meMaxRes / meHand / meBoard / oppBoard /
//   meEmblems / oppEmblems / meEp / meSep / action
// 注意：引擎 trace 没有 pp/hand/board/foeBoard/emblems 这些别名，本脚本按真实字段读取。
// 另外后手额外 PP 是显式动作 USE_EXTRA_PP（且使用时 meRes 会临时 > meMaxRes），
// 旧草案「首个 step 的 pp0 > maxPp0」在决策前快照上恒为假，这里改为扫描整个回合。
//
// 回合末连击口径：引擎 counters.combo = 打出的卡牌数 + 卡面 onPlay.counter(combo) 额外增量
// （本卡组仅操量的安纳提玛 10714110 入场 +1），因此不能只数 PLAY_CARD。

import { readFileSync } from 'node:fs';

const FILE = process.argv[2] || 'logs/traces/comboelf-vs-pool-20261212.jsonl';
const CARDS_PATH = 'data/cards/sv-cards.json';
const DECK_PATH = 'data/decks/z-meta-精灵-连击妖终极4.json';
const ANA_ID = '10714110';
const EMBLEM_RE = /操量的安纳提玛|冰界鹿王/;
const FINISHER_RE = /离合有终|冰界鹿王/;
const EXAMPLES_PER_ISSUE = 3;

const nameOf = (s) => String(s ?? '').replace(/@\d+$/, '').replace(/:\d+\/\d+$/, '');
const costOf = (s) => {
  const m = /@(\d+)$/.exec(String(s ?? ''));
  return m ? Number(m[1]) : null;
};
const atkOf = (u) => {
  const m = /:(\d+)\/\d+$/.exec(String(u ?? ''));
  return m ? Number(m[1]) : null;
};
const minCostOf = (hand) => hand.reduce((acc, h) => {
  const c = costOf(h);
  return c == null ? acc : Math.min(acc, c);
}, 99);
const foeAtkSum = (board) => board.reduce((acc, u) => acc + (atkOf(u) ?? 0), 0);
const short = (arr, n = 8) => {
  const names = (arr ?? []).slice(0, n).map(nameOf);
  return `[${names.join(',')}${(arr ?? []).length > n ? ',…' : ''}]`;
};

// 卡面「入场曲 +连击」增量，用于还原回合末真实连击数
const comboBonus = new Map();
try {
  const raw = JSON.parse(readFileSync(CARDS_PATH, 'utf8'));
  const list = Array.isArray(raw) ? raw : (raw.cards ?? Object.values(raw));
  for (const c of list) {
    const counters = c?.effects?.onPlay?.counter;
    if (!Array.isArray(counters)) continue;
    let amt = 0;
    for (const k of counters) if (k?.name === 'combo') amt += Number(k.amount || 0);
    if (amt) comboBonus.set(String(c.id), amt);
  }
} catch {
  console.warn(`[warn] 无法读取 ${CARDS_PATH}，连击数将只按出牌数估算（安娜 +1 会漏计）`);
}

function endComboOf(steps) {
  let combo = 0;
  for (const s of steps) {
    if (s?.action?.type !== 'PLAY_CARD') continue;
    combo += 1 + (comboBonus.get(String(s.action.cardId)) ?? 0);
  }
  return combo;
}

const ISSUES = [
  { id: 'earlyExtraPp', title: '① 后手 T1–T3 手握安娜仍烧额外 PP', hint: '对应 ⑧-b/⑧-c 与后手 T4 4+1 拍安娜路线' },
  { id: 'anaEvoNoTrigger', title: '② 安娜进化当回合连击 < 3，纹章未触发', hint: '对应 ⑯ 进化前保弹药 / T4 进化回合节奏' },
  { id: 'emblemMissedTrigger', title: '③ 已有纹章但回合末连击 < 3，白白错过触发', hint: '对应 ⑭-b emblemTrigW 的正向驱动不足' },
  { id: 'emblemOverCombo', title: '④ 无威胁仍把连击打到 ≥5，过量消耗弹药', hint: '对应 ⑰ emblemOverComboW 防过冲' },
  { id: 't8HoldFinisher', title: '⑤ T8+ 手握鹿王/赛德斯且 PP 够却没打', hint: '对应 D-1 缺口：终局收尾偏好' },
  { id: 'idleTurn', title: '⑥ 能出牌却整回合空过', hint: '对应 ③ 过牌/节奏与 ⑪ 省弹药的边界' },
];

const count = new Map(ISSUES.map((i) => [i.id, 0]));
const gameHits = new Map(ISSUES.map((i) => [i.id, 0]));
const lossHits = new Map(ISSUES.map((i) => [i.id, 0]));
const examples = new Map(ISSUES.map((i) => [i.id, []]));


function playedCardsOf(steps) {
  const out = [];
  for (const s of steps) {
    if (s?.action?.type !== 'PLAY_CARD') continue;
    const h = (s.meHand ?? [])[s.action.handIndex];
    out.push({ name: nameOf(h), cost: costOf(h) });
  }
  return out;
}

const byOpp = new Map();
const bySeat = { first: { games: 0, wins: 0 }, second: { games: 0, wins: 0 } };
// 卡牌使用率：把「从不见光」的牌揪出来（如 1 费吟唱护符在叶面上价值为 0 ⇒ 永远与 END_TURN 同分被丢弃）。
const cardStat = new Map();
let deckNames = [];
try {
  const deck = JSON.parse(readFileSync(DECK_PATH, 'utf8'));
  deckNames = (deck.cards ?? []).map((c) => String(c.name));
  for (const n of deckNames) cardStat.set(n, { plays: 0, games: 0, wins: 0 });
} catch {
  console.warn(`[warn] 无法读取 ${DECK_PATH}，跳过卡牌使用率统计`);
}
let total = 0;
let badLines = 0;
let totalTurns = 0;
let losses = 0;

for (const [idx, rawLine] of readFileSync(FILE, 'utf8').split(/\r?\n/).entries()) {
  const line = rawLine.trim();
  if (!line) continue;
  let g;
  try {
    g = JSON.parse(line);
  } catch {
    badLines += 1;
    continue;
  }
  const meta = g.meta ?? {};
  const gid = meta.gameIdx ?? idx;
  const opp = String(meta.oppDeck ?? '?');
  const seat = meta.mySeat === 'second' ? 'second' : 'first';
  const winner = g.result?.winner ?? '?';
  const score = winner === 'me' ? 1 : winner === 'draw' || winner === 'tie' ? 0.5 : 0;
  total += 1;
  if (winner !== 'me') losses += 1;
  bySeat[seat].games += 1;
  bySeat[seat].wins += score;
  if (!byOpp.has(opp)) byOpp.set(opp, { games: 0, wins: 0 });
  const om = byOpp.get(opp);
  om.games += 1;
  om.wins += score;

  const turns = [];
  let curTurn = null;
  for (const s of g.myTrace ?? []) {
    if (!curTurn || curTurn.turn !== s.turn) {
      curTurn = { turn: s.turn, steps: [] };
      turns.push(curTurn);
    }
    curTurn.steps.push(s);
  }
  totalTurns += turns.length;

  const playsThisGame = new Map();
  for (const t of turns) {
    for (const c of playedCardsOf(t.steps)) playsThisGame.set(c.name, (playsThisGame.get(c.name) ?? 0) + 1);
  }
  for (const [n, k] of playsThisGame) {
    const s = cardStat.get(n);
    if (!s) continue;
    s.plays += k;
    s.games += 1;
    if (winner === 'me') s.wins += 1;
  }

  // 每局同一类问题只计一次「涉及对局」，但出现次数逐回合累加
  const hit = new Set();
  const flag = (id, detail) => {
    count.set(id, count.get(id) + 1);
    hit.add(id);
    const arr = examples.get(id);
    if (arr.length < EXAMPLES_PER_ISSUE) arr.push(detail);
  };

  for (const t of turns) {
    const st = t.steps;
    if (st.length === 0) continue;
    const first = st[0];
    const last = st[st.length - 1];
    const endedNaturally = last?.action?.type === 'END_TURN';
    const combo = endComboOf(st);
    const hand0 = first.meHand ?? [];
    const handEnd = last.meHand ?? [];
    const board0 = first.meBoard ?? [];
    const foeBoard0 = first.oppBoard ?? [];
    const pp0 = Number(first.meRes ?? 0);
    const oppHp = Number(last.oppHp ?? first.oppHp ?? 99);
    const base = `gid#${gid} vs ${opp} [${seat === 'first' ? '先手' : '后手'}] T${t.turn} combo=${combo}`;
    const hasAna = hand0.some((h) => nameOf(h).includes('安纳提玛'));

    // ① 后手 T1–T3 手握安娜仍动用额外 PP（显式动作或资源临时超上限）
    if (seat === 'second' && Number(t.turn) <= 3 && hasAna) {
      let resMax = 0;
      let capMax = 0;
      for (const s of st) {
        resMax = Math.max(resMax, Number(s.meRes ?? 0));
        capMax = Math.max(capMax, Number(s.meMaxRes ?? 0));
      }
      const usedExtra = st.some(
        (s) => s.action?.type === 'USE_EXTRA_PP' || Number(s.meRes ?? 0) > Number(s.meMaxRes ?? 0),
      );
      if (usedExtra) {
        flag('earlyExtraPp', `${base} pp=${pp0} res峰值=${resMax}/${capMax} hand=${short(hand0)}`);
      }
    }

    // 回合未自然结束（当回合直接终局）不计回合末类问题
    if (!endedNaturally) continue;

    // ② 安娜进化当回合连击 < 3，纹章效果未触发
    const evolves = st.filter((s) => s.action?.type === 'EVOLVE');
    const evolvedAna = evolves.some((s) => {
      const u = (s.meBoard ?? [])[s.action.attackerIndex];
      return u && nameOf(u).includes('安纳提玛');
    });
    const played = playedCardsOf(st);
    if (evolvedAna && combo < 3) {
      const anaPlayed = played.some((c) => c.name.includes('安纳提玛'));
      flag(
        'anaEvoNoTrigger',
        `${base} 本回合拍安娜=${anaPlayed ? '是' : '否'} hand=${short(handEnd)} board=${short(board0, 5)}`,
      );
    }

    // ③ 已有纹章但回合末连击 < 3
    const emb0 = first.meEmblems ?? [];
    const hasTriggerEmblem = emb0.some((e) => EMBLEM_RE.test(String(e)));
    if (hasTriggerEmblem && combo < 3) {
      flag('emblemMissedTrigger', `${base} emblems=${short(emb0, 3)} hand=${short(handEnd)}`);
    }

    // ④ 有纹章且无大怪威胁，仍把连击打到 ≥5（过度消耗低费弹药）
    if (hasTriggerEmblem && combo >= 5 && foeAtkSum(foeBoard0) <= 4 && oppHp > 10) {
      const cheap = played.filter((c) => c.cost != null && c.cost <= 1).length;
      flag(
        'emblemOverCombo',
        `${base} foeAtk=${foeAtkSum(foeBoard0)} oppHp=${oppHp} 低费弹药=${cheap} played=${short(played.map((c) => c.name), 10)}`,
      );
    }

    // ⑤ T8+ 手握鹿王/赛德斯且 PP 足够却没打出（D-1 收尾缺口）
    if (
      Number(t.turn) >= 8
      && pp0 >= 7
      && oppHp > 0
      && handEnd.some((h) => FINISHER_RE.test(nameOf(h)))
      && !played.some((c) => FINISHER_RE.test(c.name))
    ) {
      flag(
        't8HoldFinisher',
        `${base} pp=${pp0} oppHp=${oppHp} hand=${short(handEnd, 10)} board=${short(board0, 5)}`,
      );
    }

    // ⑥ 能出牌却整回合空过
    if (st.length === 1 && first.action?.type === 'END_TURN' && hand0.length > 0 && pp0 >= 1) {
      const mc = minCostOf(hand0);
      if (mc <= pp0 && board0.length < 5) {
        flag('idleTurn', `${base} pp=${pp0} 最低费=${mc} 场面=${board0.length} hand=${short(hand0)}`);
      }
    }
  }

  if (winner !== 'me') {
    for (const id of hit) lossHits.set(id, lossHits.get(id) + 1);
  }
  for (const id of hit) gameHits.set(id, gameHits.get(id) + 1);
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;
if (total === 0) {
  console.error(`未从 ${FILE} 读到任何对局`);
  process.exit(1);
}

console.log('=== 连击妖 Trace 决策缺陷分析 ===');
console.log(`文件: ${FILE}`);
console.log(
  `对局: ${total} 局${badLines > 0 ? ` (坏行 ${badLines})` : ''} | ` +
  `先手 ${pct(bySeat.first.wins / Math.max(1, bySeat.first.games))} (n=${bySeat.first.games}) | ` +
  `后手 ${pct(bySeat.second.wins / Math.max(1, bySeat.second.games))} (n=${bySeat.second.games}) | ` +
  `平均决策回合 ${(totalTurns / total).toFixed(1)}`,
);

for (const it of ISSUES) {
  const n = count.get(it.id);
  const gn = gameHits.get(it.id);
  const ln = lossHits.get(it.id);
  console.log(`\n--- ${it.title} ---`);
  console.log(`  口径: ${it.hint}`);
  console.log(
    `  出现 ${n} 次 | 涉及对局 ${gn}/${total} (${pct(gn / total)}) | ` +
    `其中输局 ${ln} (占本类 ${gn > 0 ? pct(ln / gn) : '-'}，占全部输局 ${losses > 0 ? pct(ln / losses) : '-'})`,
  );
  const arr = examples.get(it.id);
  if (arr.length === 0) {
    console.log('  (无)');
  } else {
    for (const e of arr) console.log(`  - ${e}`);
  }
}

console.log('\n--- 对手胜率 ---');
for (const [opp, s] of [...byOpp.entries()].sort((a, b) => a[1].wins / a[1].games - b[1].wins / b[1].games)) {
  console.log(`  ${opp.padEnd(16)} n=${String(s.games).padStart(3)}  胜率 ${pct(s.wins / s.games)}`);
}

if (deckNames.length) {
  console.log('\n--- 卡牌使用率（按出场对局升序；出场=0 或极低的牌即为叶面盲区） ---');
  const rows = deckNames.map((n) => [n, cardStat.get(n)]).sort((a, b) => a[1].games - b[1].games);
  for (const [n, s] of rows) {
    console.log(
      `  ${n.padEnd(24)} 出场 ${String(s.games).padStart(3)}/${total} ${pct(s.games / total).padStart(6)}` +
      `  张数 ${String(s.plays).padStart(3)}  出场局胜率 ${s.games ? pct(s.wins / s.games) : '-'}`,
    );
  }
}

console.log('\n判定说明:');
console.log('  · 回合末连击 = PLAY_CARD 数 + 卡面 onPlay.counter(combo) 额外增量（安娜 +1），非引擎内部计数直读。');
console.log('  · ②③④⑤ 只统计以 END_TURN 自然结束的回合；当回合直接终局不计。');
console.log('  · ① 同时识别动作 USE_EXTRA_PP 与「决策快照 meRes > meMaxRes」两种表现。');


