// 把 replay log 里的候选分数尾巴去掉，只留手牌/场面/决策，便于贴给人看。
// 用法：node tools/train/tmp_clean_log.mjs <in> <out>
import fs from 'node:fs';

const [, , inp, outp] = process.argv;
const txt = fs.readFileSync(inp, 'utf8');
let lines = txt.split(/\r?\n/).map((l) => l.replace(/\s+\[分\].*$/, ''));
// 人读版：丢掉对手内部逐步决策（[敌择]），只留我方每步 + 对手出了什么牌。
if (process.env.DROP_OPP === '1') lines = lines.filter((l) => !/^\s*\[敌择\]/.test(l));
fs.writeFileSync(outp, lines.join('\n'), 'utf8');
console.log(`[clean] ${inp} -> ${outp}  ${lines.length} 行`);
