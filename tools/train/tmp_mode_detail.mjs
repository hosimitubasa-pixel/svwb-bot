// 打印 6 张「分支带门槛」的【模式】卡的门槛细节，人工核对窄口径会不会误杀。
import { loadCards } from '../../src/knowledge/cards.js';
import { rememberEffects, effectsOf } from '../../src/core/effects.js';

const lib = await loadCards();
rememberEffects(lib);
const TARGET = ['闪光魔法剑士', '理光的证明', '精金炼金术师·诺曼', '暴食的零嘴', '甜美存在', '戏法女巫'];
for (const name of TARGET) {
  const c = (lib.cards ?? []).find((x) => x.name === name);
  if (!c) { console.log(`${name}: 未找到`); continue; }
  const modes = effectsOf(c)?.onPlay?.modes ?? [];
  console.log(`\n== ${name} ${c.cost}费 ${c.cardId}`);
  modes.forEach((m, i) => {
    const ops = [];
    for (const [k, v] of Object.entries(m ?? {})) {
      if (!Array.isArray(v)) continue;
      for (const op of v) {
        if (op && typeof op === 'object') ops.push(`${k}${op.gate ? ` gate=${JSON.stringify(op.gate)}` : ' 无条件'}`);
      }
    }
    console.log(`  mode${i}: ${ops.join(' | ') || '(空)'}`);
  });
}
