import { extractEffects } from './extract-effects.js';
const text =
  '【融合】卡牌 与本卡牌【融合】时，消耗自己2点能量点，召唤1个『沉溺的实验体』。 【入场曲】召唤2个『沉溺的实验体』。 <sev>【超进化时】使自己获得『纹章：万术的罪人·赛菲』。</sev>';

const fuseM = text.match(/【融合】((?:[\u4e00-\u9fa5]+·)?卡牌)(?!时)/);
console.log('fuseM', fuseM && fuseM[0], fuseM && fuseM.index);
const fuseTail = text.slice(fuseM.index + fuseM[0].length);
console.log('tail:', JSON.stringify(fuseTail.slice(0, 60)));
const fuseStop = fuseTail.search(/<sev>|\n|【(?!融合)/);
console.log('stop', fuseStop);
const fuseBody = (fuseStop < 0 ? fuseTail : fuseTail.slice(0, fuseStop)).trim();
console.log('body:', JSON.stringify(fuseBody));
console.log('triggered', /与本卡牌【融合】时/.test(fuseBody));
console.log('cost', /消耗自己\s*(\d+)\s*点能量点/.exec(fuseBody));

const r = extractEffects({ id: '1', name: 'x', type: 'minion', cost: 5, text }, { byName: new Map() });
console.log('effects', JSON.stringify(r?.effects));
