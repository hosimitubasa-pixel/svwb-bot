// 用自对弈日志实证检验 rulesets/svwb.json 里 extraPp 的编码是否与引擎行为一致。
// 关键：extra_pp_activated 的 meta.max_mana == 该玩家「自己的第几个回合」（后攻方也从 1 起）。
import { readFileSync } from 'node:fs';

const path = process.argv[2] ?? 'data/logs/swb-rl/selfplay.jsonl';
const recs = readFileSync(path, 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));

const usesHist = new Map(); // 每局实际消耗次数 -> 局数
let activatedTotal = 0;
let usedTotal = 0;
let refundedTotal = 0;
let refreshedTotal = 0;
const secondUseAt = []; // 第 2 次使用时该玩家自己的回合数
const sideOfActivation = { first: 0, second: 0 };
const viol = [];

for (const rec of recs) {
  const first = rec.first_player;
  let used = 0;
  for (const ev of rec.events) {
    if (ev.type === 'extra_pp_activated') {
      activatedTotal += 1;
      const seat = ev.player_index;
      if (seat === first) sideOfActivation.first += 1;
      else sideOfActivation.second += 1;
      // max_mana 只能为后攻方读出「自己的回合数」；先攻方若出现即违规
      if (seat === first) viol.push(`game ${rec.game}: 先攻方启用了额外PP`);
    } else if (ev.type === 'extra_pp_used') {
      usedTotal += 1;
      used += 1;
      const uses = ev.meta?.uses;
      if (typeof uses === 'number' && uses > 2)
        viol.push(`game ${rec.game}: 使用次数 ${uses} 超上限 2`);
      if (uses === 2) secondUseAt.push(ev.meta?.max_mana);
    } else if (ev.type === 'extra_pp_refunded') {
      refundedTotal += 1;
    } else if (ev.type === 'extra_pp_refreshed') {
      refreshedTotal += 1;
    }
  }
  usesHist.set(used, (usesHist.get(used) ?? 0) + 1);
}

const games = recs.length;
const pct = (n) => `${((n / games) * 100).toFixed(1)}%`;
console.log(`样本地：${games} 局`);
console.log(
  `激活 ${activatedTotal}  消耗 ${usedTotal}  退还 ${refundedTotal}  刷新 ${refreshedTotal}`,
);
console.log(
  `激活方分布：先攻 ${sideOfActivation.first} / 后攻 ${sideOfActivation.second}` +
    `（后攻占全部激活的 ${((sideOfActivation.second / activatedTotal) * 100).toFixed(1)}%）`,
);
console.log('每局实际消耗次数分布：');
for (const [k, v] of [...usesHist.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`  用 ${k} 次 -> ${String(v).padStart(3)} 局  ${pct(v)}`);
}
if (secondUseAt.length) {
  const min = Math.min(...secondUseAt);
  const max = Math.max(...secondUseAt);
  console.log(
    `第 2 次使用时「自己的回合数」：最小 ${min} 最大 ${max}（ruleset 声明 refreshAtOwnTurn = 6）`,
  );
  const early = secondUseAt.filter((t) => t < 6).length;
  console.log(`  早于第 6 回合就发生第 2 次的情况：${early} 次`);
} else {
  console.log('样本中没有出现第 2 次使用');
}
console.log(viol.length ? `违规 ${viol.length} 条：` : '违规：无');
for (const v of viol.slice(0, 8)) console.log(`  ${v}`);
