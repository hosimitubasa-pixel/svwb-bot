// Same Rust harvest, holdout and schedule for the 66- and 93-column fits.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,existsSync,copyFileSync} from 'node:fs';
import {ELITE_ROSTER} from './tune-seat-mulligan.mjs';
import {loadDeckFile,buildMatchupSchedule} from './meta-pool.mjs';
import {createEvalPool,compareEvaluations} from './parallel-eval.mjs';
import {writeBattle} from './battle-file.mjs';
import {describeModelForDeck} from './decider-factory.mjs';

const root='logs/train_v/v5-261217', read=p=>JSON.parse(readFileSync(p,'utf8'));
const save=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2));
const roster=ELITE_ROSTER.map(x=>({key:x.presetKey,name:x.name,deck:loadDeckFile(x.deckPath),weight:1}));
const py=existsSync('.tools/python/python.exe')?'.tools/python/python.exe':'python';
for(const [index,key] of ['comboelf','midnm','ctrlroyal'].entries()){
  const {deck,name}=roster.find(r=>r.key===key);
  const dir=root+'/'+key;
  mkdirSync(dir,{recursive:true});
  mkdirSync('logs/traces/v5-261217-'+key,{recursive:true});
  const pool=createEvalPool({customPool:roster.filter(r=>r.key!==key),backend:'rust',workers:18,profile:'strong',oppArm:'te',oppTeNodeCap:3000});
  const seed=100200300+index*50000000;
  const d93=dir+'/data93',d66=dir+'/data66';
  try {
    if(!existsSync(dir+'/checked.json')){
      console.log(key,'harvest',new Date().toISOString());
      const h=await pool.harvestPhiVec(deck,{meArm:'te',modelPath:'auto',teNodeCap:3000,harvestOppArm:'te',
        harvestOppTeNodeCap:1500,forkNodeCap:1000,mulliganMode:'auto',games:102,baseSeed:seed,
        forks:3,topK:3,outPrefix:d93});
      assert.equal(h.replayFails+h.rejects+h.deciderErrors,0);
      const checked=JSON.parse(execFileSync('native/cardbot-core/target/debug/examples/check_samples.exe',[d93],{encoding:'utf8'}));
      assert.equal(checked.dim,93);
      save(dir+'/checked.json',{h,checked});
    }
    const meta=read(d93+'.json');
    assert.equal(meta.dim,93);
    assert.deepEqual(meta.names.slice(0,66),read('data/phi-learned-midnm-pw.json').names.slice(0,66));
    const buf=readFileSync(d93+'.x.f32');
    const cropped=Buffer.alloc(meta.samples*66*4);
    for(let i=0;i<meta.samples;i++)buf.copy(cropped,i*66*4,i*93*4,(i*93+66)*4);
    writeFileSync(d66+'.x.f32',cropped);
    copyFileSync(d93+'.y.f32',d66+'.y.f32');
    save(d66+'.json',{...meta,dim:66,names:meta.names.slice(0,66)});
    const base=describeModelForDeck(deck);
    for(const dim of [66,93]){
      const path=dir+'/d3-'+dim+'.json';
      if(!existsSync(path)){
        const report=execFileSync(py,['tools/train/tmp_fit_pw_mlp.py','--src',dir+'/data'+dim,'--out',path,
          '--layers','128,128,64','--act','silu','--residual','--dropout','0.10','--cosine',
          '--epochs','85','--lr','0.002','--wd','2e-4','--loss','hybrid','--hybrid-pw-w','0.6',
          '--reg-scale','100','--reg-hp','0.02','--seed','17','--deck-name',name],{encoding:'utf8'});
        writeFileSync(dir+'/fit-'+dim+'.log',report);
      }
      const model=read(path);
      assert.equal(model.names.length,dim);
      console.log(key,dim,model.train.holdAcc,model.mu[32],model.sd[32]);
    }
    const schedule=buildMatchupSchedule(pool.pool,204,seed+11000000).schedule;
    const result={};
    for(const arm of ['base','66','93']){
      const path=dir+'/eval-'+arm+'.json';
      if(!existsSync(path)){
        const r=await pool.evaluate(deck,{schedule,mulliganMode:'auto',teNodeCap:3000,meArm:'te',
          modelPath:arm==='base'?'auto':dir+'/d3-'+arm+'.json',lambdaOverride:base.lambda,
          onMatch(game,task){writeBattle('logs/traces/v5-261217-'+key+'/'+arm+'-'+game.gameIdx+'.json.gz',{task,arm,key,...game});}});
        assert.equal(r.games,schedule.length);
        assert.equal(r.rejects+r.deciderErrors,0);
        assert.equal(r.myModel.lambda,base.lambda);
        save(path,r);
      }
      result[arm]=read(path);
      console.log(key,arm,result[arm].wins,result[arm].losses,result[arm].myModel);
    }
    const summary={base,ablation:compareEvaluations(result[93],result[66],pool.pool),live:compareEvaluations(result[93],result.base,pool.pool)};
    save(dir+'/ablation.json',summary);
    console.log(key,summary.ablation.pairedDiff,summary.live.pairedDiff);
  } finally {await pool.close()}
}
