// 批量从已有连击妖变体克隆出「+ comboBlankPenalty=150」的版本，用于和 deck 142 比强弱。
// 用法：node tools/train/tmp_make_deck_cbp2.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';

const SPECS = [
  {
    src: 'data/decks/svwb-龟-连击妖-08.json', // index 140  130 +狼人×2 去飞翔优雅（wolf2b）
    dst: 'data/decks/svwb-龟-连击妖-11.json',
    name: '连击妖（狼人2b·连击子弹保护）',
    nameJa: 'コンボエルフ（狼人2b・連撃弾保護）',
    variant: 'combo-3hits-fuel-wolf2b-cbp',
  },
  {
    src: 'data/decks/svwb-龟-连击妖-09.json', // index 141  130 +狼人×3（wolf3）
    dst: 'data/decks/svwb-龟-连击妖-12.json',
    name: '连击妖（狼人3·连击子弹保护）',
    nameJa: 'コンボエルフ（狼人3・連撃弾保護）',
    variant: 'combo-3hits-fuel-wolf3-cbp',
  },
];

for (const s of SPECS) {
  if (existsSync(s.dst)) {
    console.log(`跳过（已存在）：${s.dst}`);
    continue;
  }
  const d = JSON.parse(readFileSync(s.src, 'utf8'));
  d.name = s.name;
  d.nameJa = s.nameJa;
  d.variant = s.variant;
  d.actionTuning = d.actionTuning || {};
  d.actionTuning.comboBlankPenalty = 150;
  d.actionTuning.comboBlankPenaltySource =
    '同 deck 142：连击牌凑不到门槛时别裸出（130 上实测 +2.39pp / 32 seed）。';
  d.notes = String(d.notes || '') + ' ｜ 本变体 = ' + s.src + ' + actionTuning.comboBlankPenalty 150。';
  writeFileSync(s.dst, JSON.stringify(d, null, 2) + '\n', 'utf8');
  console.log(`写入 ${s.dst}`);
}

const lib = loadDecks();
lib.decks.forEach((d, i) => {
  if (i >= 140) console.log(`${String(i).padStart(4)}  ${String(d?.name || '')}`);
});
