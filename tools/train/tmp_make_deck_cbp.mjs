// 从 deck 130 复制出一个可部署变体，把已验证的 comboBlankPenalty=150 烧进配置。
// deck 130 本体必须字节不动（它是历史基线的锚点），所以一切调参都进新编号文件。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';

const SRC = 'data/decks/svwb-龟-连击妖-01.json';
const DST = 'data/decks/svwb-龟-连击妖-10.json';

if (existsSync(DST)) throw new Error(`${DST} 已存在，先确认是否要覆盖`);

const d = JSON.parse(readFileSync(SRC, 'utf8'));
d.name = '连击妖（鹿王改装·连击子弹保护）';
d.nameJa = 'コンボエルフ（鹿王改・連撃弾保護）';
d.variant = 'combo-3hits-fuel-cbp';
d.actionTuning = d.actionTuning || {};
d.actionTuning.comboBlankPenalty = 150;
d.actionTuning.comboBlankPenaltySource =
  '用户口径「即使空过也不要卖枝叶，枝叶是2费13，不触发连击纯亏」「t1对方没场面打发芽等于白板，解不了场等于扣分」。'
  + '落地：当 comboDrawGateInfoOf 判定本回合凑不到门槛（fillNow < missDraw）时，对带抽牌/门槛效果的连击牌按 drawWeight 罚 150。'
  + '实测 deck 130 32 seed × 120 局：0 → 85.88，150 → 88.27（+2.39pp，se 0.48，显著）；8 seed 剂量扫描 150/250/400/800 完全饱和于 90.34。';
d.notes = String(d.notes || '')
  + ' ｜ 本变体 = 130 + actionTuning.comboBlankPenalty 150（连击牌凑不到门槛时别裸出）。';

writeFileSync(DST, JSON.stringify(d, null, 2) + '\n', 'utf8');

const lib = loadDecks();
const idx = lib.decks.findIndex((x) => String(x?.name || '') === d.name);
console.log(`写入 ${DST}`);
console.log(`新牌组 index = ${idx}  name = ${lib.decks[idx]?.name}  variant = ${lib.decks[idx]?.variant}`);
console.log(`comboBlankPenalty = ${lib.decks[idx]?.actionTuning?.comboBlankPenalty}`);
