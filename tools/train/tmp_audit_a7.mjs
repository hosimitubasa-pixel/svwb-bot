// A7 决策体检器：把 `tmp_pairdiff.mjs` 输出的 JSON 逐局过一遍「用户口述的策略硬约束」，
// 打印违规清单。目的是换 seed 自测时不用人肉读 40 局日志。
//
// 用法：
//   node tools/train/tmp_audit_a7.mjs --in logs/tmp_pd_s01.json [--arm a7] [--only-diff 1]
//
// 检查项 ⇄ 策略意图（见 AGENTS.md「卡组 142 的对局计划」与 STATUS.md §8.37/§8.45）：
//   R1 额外 PP 早用：后手 T4 前 / 先手 T5 前就 `USE_EXTRA_PP`（⑧-b 想治的事）
//   R2 进化回合没进化安娜提玛：进化回合当回合手牌里有安娜提玛，却把进化/超进化给了别人（⑮）
//   R3 安娜提玛过期：进化回合结束后安娜提玛还躺在手里（T6 起算，进化回合已过 ⇒ 只能超进化）
//   R4 没斩杀却不清场：T>=6 且敌方总场攻*2 >= 我血，回合结束敌方还有随从（⑬）
//   R5 T8 后没有终局手段：T>=8 的整回合里没打出 `冰界鹿王` / `离合有终·赛德斯&梅希亚`
//
// 这些是**启发式**：R3 会把「故意留着等纹章消失后再进化第二只」也算进去（那是合法打法），
// 所以 R3 只提示不判定；R1/R2/R4 命中就是硬错。
import fs from 'node:fs';
import path from 'node:path';

function arg(name, def) {
  const key = `--${name}`;
  const i = process.argv.indexOf(key);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return def;
}

const ANA = '操量的安纳提玛·达斯特迪兹';
const KING = '冰界鹿王';
const FINISHER = '离合有终·赛德斯&梅希亚';
const IN = arg('in', 'logs/pairdiff.json');
const ARM = String(arg('arm', 'a7')).toLowerCase();
const ONLY_DIFF = Number(arg('only-diff', 1)) === 1;

const raw = JSON.parse(fs.readFileSync(path.resolve(IN), 'utf8'));
const games = Object.values(raw);
console.log(`== 体检 ${path.basename(IN)}：${games.length} 局（arm=${ARM}, only-diff=${ONLY_DIFF ? 1 : 0}）==`);

const count = { R1: 0, R1w: 0, R2: 0, R3: 0, R4: 0, R5: 0 };
const byRule = { R1: [], R1w: [], R2: [], R3: [], R4: [], R5: [] };

function parseUnits(boardStr) {
  // `根延潜伏者(2/2) 妖精(1/1)` → [{name, atk, hp}]
  if (!boardStr || boardStr === '空') return [];
  const out = [];
  const re = /([^()\s]+)\((\d+)\/(\d+)\)/g;
  let m;
  while ((m = re.exec(boardStr)) !== null) out.push({ name: m[1], atk: Number(m[2]), hp: Number(m[3]) });
  return out;
}
const atkOf = (boardStr) => parseUnits(boardStr).reduce((s, u) => s + u.atk, 0);

for (const g of games) {
  if (ONLY_DIFF && g.tag === '都赢' ) continue;
  if (ONLY_DIFF && g.tag === '都输' ) continue;
  const log = g[ARM + 'log'] ?? g.a7log ?? g.a4log;
  if (!log || !log.length) continue;
  const seat = log[0].seat;
  const evoTurn = seat === 'second' ? 4 : 5;

  // 按回合分组
  const byTurn = new Map();
  for (const e of log) {
    if (!byTurn.has(e.turn)) byTurn.set(e.turn, []);
    byTurn.get(e.turn).push(e);
  }

  const hits = [];
  // R1：额外 PP 在进化回合之前就被**用光**（§8.45 的口径：整局只有 2 次，
  //   `refreshAtOwnTurn: 6` 之前用不完就浪费，所以 T1 花掉 1 次**不一定违规**；
  //   真正致命的是进化回合之前就把 2 次都烧掉 ⇒ 进化回合没有 +1 PP 可用）。
  {
    const earlyUses = log.filter((e) => /USE_EXTRA_PP/.test(e.act) && e.turn < evoTurn);
    if (earlyUses.length >= 2) {
      hits.push({
        rule: 'R1', turn: earlyUses[1].turn, act: earlyUses.map((e) => `T${e.turn}`).join(','),
        why: `进化回合 T${evoTurn} 之前就把 ${earlyUses.length} 次额外 PP 用光`,
      });
    } else if (earlyUses.length === 1) {
      hits.push({
        rule: 'R1w', turn: earlyUses[0].turn, act: 'USE_EXTRA_PP',
        why: `T${earlyUses[0].turn} 早用 1 次额外 PP（还剩 1 次，算提示）`,
      });
    }
  }
  // R2：进化回合当回合，手里有安娜提玛却没把进化给它
  {
    const evo = (byTurn.get(evoTurn) ?? []);
    const playedAna = evo.some((e) => e.act.includes(`出牌 ${ANA}`));
    const hasAnaBefore = evo.length && evo[0].hand.includes(ANA);
    const usedEvo = evo.some((e) => /进化/.test(e.act));
    if (hasAnaBefore && usedEvo && !playedAna) {
      hits.push({
        rule: 'R2', turn: evoTurn,
        act: evo.filter((e) => /进化/.test(e.act)).map((e) => e.act).join(' / '),
        why: `T${evoTurn} 手牌有安娜提玛却把进化给了别人`,
      });
    }
  }
  // R3：进化回合过去后安娜提玛还在手里（提示项）
  {
    const later = log.filter((e) => e.turn > evoTurn && e.hand.includes(ANA));
    const everEvolved = log.some((e) => /进化/.test(e.act) && /安纳提玛/.test(e.act));
    const playedAnaAny = log.some((e) => e.act.includes(`出牌 ${ANA}`));
    if (later.length && !playedAnaAny) {
      hits.push({
        rule: 'R3', turn: later[0].turn, act: later[0].act,
        why: `T${later[0].turn} 安娜提玛仍在手里，全程没打出（everEvolved=${everEvolved}）`,
      });
    }
  }
  // R4：没斩杀却**基本没清场**（只在 **A7 输掉** 的局报：赢下来的局回合末留随从是正常的，
  //   下回合就要赢了，那不是漏解场）。
  //   判据必须拿「起点场攻」当分母：只报「回合末还有随从」会把「3 次攻击全换掉了、
  //   只剩一只 7/3 攻不够解」也判成漏解场（seed 20260201 局#6 的 T7 就是这样，属于误报）。
  //   ⇒ 只有回合末残存场攻 **>= 起点的一半**才算「基本没动」。
  for (const [turn, evs] of byTurn) {
    if (turn < 6) continue;
    if (g.a7.winner !== 'opponent') continue;
    const first = evs[0];
    const threat = atkOf(first.opBoard);
    if (threat <= 0 || threat * 2 < first.myHp) continue;
    const last = evs[evs.length - 1];
    const left = parseUnits(last.opBoard);
    const leftAtk = left.reduce((a, u) => a + u.atk, 0);
    if (leftAtk * 2 >= threat) {
      hits.push({
        rule: 'R4', turn,
        act: evs.map((e) => e.act).join(' → '),
        why: `T${turn} 敌场攻 ${threat}*2 >= 我 ${first.myHp} 血，回合末残存场攻 ${leftAtk}（起点 ${threat}）仍留 ${left.map((u) => `${u.name}(${u.atk}/${u.hp})`).join('+')}`,
      });
      break;
    }
  }
  // R5：T8 之后手上有终局牌（鹿王 6c / 赛德斯 7c）且 PP 够，却整回合没打出
  {
    const COST = { [KING]: 6, [FINISHER]: 7 };
    for (const [turn, evs] of byTurn) {
      if (turn < 8) continue;
      const acts = evs.map((e) => e.act).join(' ');
      const start = evs[0];
      const held = [KING, FINISHER].filter((n) => start.hand.includes(n));
      if (!held.length) continue;
      const affordable = held.filter((n) => Number(start.pp) >= COST[n]);
      if (!affordable.length) continue;
      if (affordable.some((n) => acts.includes(n))) continue;
      hits.push({
        rule: 'R5', turn, act: acts.slice(0, 200),
        why: `T${turn} 手里有 ${affordable.join('/')} 且 PP=${start.pp} 够，整回合没打出`,
      });
    }
  }

  if (!hits.length) continue;
  const head = `── seed ${g.seed} 局#${g.k}  ${g.tag}  A4(${g.a4.myHp}v${g.a4.opHp}, ${g.a4.steps}步, 终T${g.a4.finalTurn}) / A7(${g.a7.myHp}v${g.a7.opHp}, ${g.a7.steps}步, 终T${g.a7.finalTurn})`;
  console.log(head);
  for (const h of hits) {
    count[h.rule] += 1;
    byRule[h.rule].push({ seed: g.seed, k: g.k, tag: g.tag, turn: h.turn });
    console.log(`   [${h.rule}] ${h.why}`);
    console.log(`        ${String(h.act).slice(0, 220)}`);
  }
}

console.log('\n== 汇总（按规则）==');
for (const r of ['R1', 'R2', 'R3', 'R4', 'R5']) {
  const list = byRule[r];
  const uniq = [...new Set(list.map((x) => `#${x.k}`))];
  console.log(`  ${r}: ${list.length} 次，涉及局 ${uniq.join(',') || '—'}`);
}
