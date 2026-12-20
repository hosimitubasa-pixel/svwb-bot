import {createEvalPool,compareEvaluations} from './parallel-eval.mjs';
import {loadDeckFile,loadMetaPool,buildMatchupSchedule} from './meta-pool.mjs';
import {buildRustMulliganSpec} from './decider-factory.mjs';
import {writeBattle} from './battle-file.mjs';
import {mkdirSync, mkdtempSync,writeFileSync} from 'node:fs';
import {basename,join} from 'node:path';

const deck=loadDeckFile(process.env.COMBO_ELF_DECK ?? 'data/training-decks/z-meta-精灵-连击妖终极6.json');
const customPool=loadMetaPool({profile:'strong'}).filter(e=>e.name.includes('证据皇')).map(e=>({...e,weight:1}));
if(customPool.length!==3) throw Error('Expected three evidence Royal decks');
const dir=mkdtempSync('logs/traces/royal-diagnosis-');
const out=join('logs/train_v',basename(dir));
mkdirSync(out,{recursive:true});
writeFileSync(join(out,'strategy.json'),JSON.stringify({
  deck,royalTempo:process.env.COMBO_ELF_ROYAL_TEMPO==='1',
  anaPlan:process.env.COMBO_ELF_ANA_PLAN!=='0',anaDrawW:Number(process.env.COMBO_ELF_ANA_DRAW??3)
},null,2));
const pool=createEvalPool({customPool,profile:'strong',workers:12,oppArm:'te',oppTeNodeCap:6000,backend:'rust',oppMulliganMode:'auto'});
const {schedule}=buildMatchupSchedule(pool.pool,720,25461213);
console.log(dir,pool.pool.map(e=>[e.name,!!buildRustMulliganSpec('auto',e.deck)]),buildRustMulliganSpec('auto',deck));
let base;
try{
  for(const mode of process.argv.includes('--auto-only') ? ['auto'] : ['off','auto']){
    const res=await pool.evaluate(deck,{meArm:'te',teNodeCap:6000,mulliganMode:mode,modelPath:'data/phi-learned-comboelf-v2-pw.json',schedule,
      onMatch(game,task){writeBattle(join(dir,mode+'-'+game.gameIdx+'.json.gz'),{version:1,stage:'test',kind:mode,lambda:null,task,...game});}});
    base??=res;
    const cmp=compareEvaluations(res,base,pool.pool);
    console.log(mode,res.weightedWinrate,cmp,res.rejects,res.deciderErrors);
    writeFileSync(join(out,mode+'.json'),JSON.stringify({res,cmp}));
  }
}finally{await pool.close()}
