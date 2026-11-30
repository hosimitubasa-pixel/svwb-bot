// 补齐卡表缺失的「使自己的【连击】+N」效果（counter op）。
//
// 背景（2026-02 定位到的事故根因）：
//   卡面文本写了「使自己的【连击】+1」，但提取出的 effects 里只有前一个子句
//   （buff / damage），第二子句被丢弃，于是引擎从未给这张卡加连击。
//   引擎机制本身是完整的：core/damage.js 已实现 {op:'counter'} → addCounter()，
//   data/rulesets/svwb.json 已声明 counters.combo。
//
//   判定依据：全卡库含「连击+N」的只有 3 张 ——
//     10011120 ストレイビーストマン  该子句单独成句 ⇒ 提取正确（有 counter）
//     10712120 弓兵の采配者          「造成伤害」+「连击+1」并列 ⇒ 漏
//     10714110 安娜提玛              「-0/-X」+「连击+1」并列     ⇒ 漏
//
//   影响：10714110 的纹章 gate 是 combo>=3，它自己少算 1 点连击 ⇒ 打出安娜的
//   回合反而更容易差一张过不了门槛，纹章当回合不兑现。
//
// 用法：node tools/patch/patch_combo_counter.mjs [--dry]
// 幂等：已有 combo counter 的卡不会重复追加。
import { readFileSync, writeFileSync } from 'node:fs';

const CARDS = 'data/cards/sv-cards.json';
const DRY = process.argv.includes('--dry');
const COMBO_RE = /连击】?\s*\+\s*(\d+)/;

const cards = JSON.parse(readFileSync(CARDS, 'utf8'));
const changed = [];

const alreadyHasCombo = (o) => JSON.stringify(o ?? {}).indexOf('"combo"') >= 0;

for (const c of cards) {
  if (!c || typeof c !== 'object') continue;
  const text = String(c.text ?? '');
  const evoText = String(c.evoText ?? '');
  const mPlay = text.match(COMBO_RE);
  const mEvo = evoText.match(COMBO_RE);

  // text 描述的是【入场曲】等打出能力 ⇒ onPlay；evoText 独有 ⇒ onEvolve。
  for (const [phase, m] of [['onPlay', mPlay], ['onEvolve', mEvo]]) {
    if (!m) continue;
    // evoText 若只是在重复 text（罕见），不重复添加
    if (phase === 'onEvolve' && mPlay && evoText.replace(COMBO_RE, '') === text.replace(COMBO_RE, '')) continue;
    c.effects ??= {};
    const bucket = c.effects[phase];
    if (alreadyHasCombo(bucket)) continue;
    const amount = Number(m[1]) || 1;
    // 该阶段只有 replayOnPlay 时，真正结算发生在 onPlay，已在上面处理
    if (bucket && bucket.replayOnPlay && phase === 'onEvolve') continue;
    c.effects[phase] ??= {};
    c.effects[phase].counter ??= [];
    if (!Array.isArray(c.effects[phase].counter)) c.effects[phase].counter = [];
    c.effects[phase].counter.push({ name: 'combo', amount });
    changed.push(`${c.id}  ${c.nameJa ?? c.nameChs ?? ''}  +${phase}.counter[combo +${amount}]`);
  }
}

if (!changed.length) {
  console.log('无需修改：卡表里的「连击+N」已全部实现。');
} else {
  console.log(`变更 ${changed.length} 处：`);
  for (const s of changed) console.log(`  ${s}`);
  if (!DRY) {
    writeFileSync(CARDS, `${JSON.stringify(cards, null, 2)}\n`, 'utf8');
    console.log(`\n已写入 ${CARDS}`);
  } else {
    console.log('\n[dry] 未写入');
  }
}
