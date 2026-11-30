// 为什么 collab 计数器不累加？打印 loadRuleset() 之后的真实形状。
import { loadRuleset } from '../src/knowledge/ruleset.js';

const rs = await loadRuleset();
console.log('counters 键：', Object.keys(rs.counters ?? {}));
for (const [k, v] of Object.entries(rs.counters ?? {})) {
  console.log(`  ${k}: ${JSON.stringify(v)}`);
}
console.log('typeById 存在：', Boolean(rs.typeById));
console.log('typeById.get(1) =', rs.typeById?.get?.(1) ?? rs.typeById?.[1]);
console.log('grantsOf 存在：', typeof rs.grantsOf);
