// 生成 svwb-龟-连击妖-05.json：把本轮验证过的 actionTuning 整组写进卡组顶层，
// 用来验证「卡组部署路径」与「--anathema-* 旗标路径」是否等价。
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve('data/decks');
const src = path.join(dir, 'svwb-龟-连击妖-01.json');
const dst = path.join(dir, 'svwb-龟-连击妖-05.json');

const deck = JSON.parse(fs.readFileSync(src, 'utf8'));
deck.id = 'svwb-custom-comboelf-05';
deck.name = '连击妖（纹章前门控 + 鹿王加价）';
deck.nameJa = 'コンボエルフ（紋章前ゲート + 鹿王加点）';
deck.variant = 'combo-3hits-fuel-dear';
deck.derivedFrom = 'svwb-custom-comboelf-01';
deck.guide.plan = '在 -01 基础上整组写入动作层旋钮：把燃料加分从「纹章已在场才生效」'
  + '改为「纹章未在场也生效」（anathemaFuelNoEmb=1，实测 121 个鹿王决策点里 109 个在纹章之前），'
  + '并把冰界鹿王单卡出牌加分抬到 60（与燃料表解耦）。'
  + '实测跨两批 seed 7680 局/臂 +1.74pp（p=0.0026）。超进化倾斜实测单调为负，刻意不写入。';
deck.guide.notes = '-05 的唯一差别是顶层 actionTuning；卡表与 -01 完全一致。';
deck.actionTuning = {
  anathemaCards: ['10714110'],
  anathemaMaxTrig: 3,
  anathemaPlayAnaBias: 25,
  anathemaEvoMissingBias: 25,
  anathemaFuelBias: 40,
  anathemaFuelNoEmb: 1,
  anathemaDearPlayBias: 60,
};

fs.writeFileSync(dst, JSON.stringify(deck, null, 2) + '\n', 'utf8');
console.log('wrote', dst);
console.log('actionTuning', JSON.stringify(deck.actionTuning));
