// Same Rust samples, split and paired schedules for all mask variants.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync,mkdirSync,readFileSync,writeFileSync,existsSync,copyFileSync} from 'node:fs';
import {ELITE_ROSTER} from './tune-seat-mulligan.mjs';
import {loadDeckFile,buildMatchupSchedule} from './meta-pool.mjs';
import {createEvalPool,compareEvaluations} from './parallel-eval.mjs';
import {writeBattle} from './battle-file.mjs';
import {describeModelForDeck} from './decider-factory.mjs';

const root='logs/train_v/v5-mask-261217', read=p=>JSON.parse(readFileSync(p,'utf8'));
const save=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2));
const roster=ELITE_ROSTER.map(x=>({key:x.presetKey,name:x.name,deck:loadDeckFile(x.deckPath),weight:1}));
const py=existsSync('.tools/python/python.exe')?'.tools/python/python.exe':'python';
for(const [index,key] of ['comboelf','midnm','ctrlroyal'].entries()){
  const {deck,name}=roster.find(r=>r.key===key);
  const dir=root+'/'+key;
  mkdirSync(dir,{recursive:true});
  const pool=createEvalPool({customPool:roster.filter(r=>r.key!==key),backend:'rust',workers:18,profile:'strong',oppArm:'te',oppTeNodeCap:3000});
  const seed=402001200+index*50000000;
  const d93=dir+'/data93';
  const base=describeModelForDeck(deck);
  const traceDir='logs/traces/v5-mask-261217-'+key;
  mkdirSync(traceDir,{recursive:true});
  try {
    const {schedule:tasks,pairCounts}=buildMatchupSchedule(pool.pool,2800,seed);
    assert.equal(pairCounts.length,17);
    assert.ok(pairCounts.every(n=>n===82||n===83));
    const parts=[];
    for(let i=0;i<tasks.length;i+=100){
      const part=dir+'/batch'+i;
      const schedule=tasks.slice(i,i+100);
      if(!existsSync(part+'.ok.json')){
        const h=await pool.harvestPhiVec(deck,{meArm:'te',modelPath:'auto',teNodeCap:3000,harvestOppArm:'te',
          harvestOppTeNodeCap:1500,forkNodeCap:1000,mulliganMode:'auto',schedule,forks:3,topK:3,outPrefix:part});
        assert.equal(h.games,schedule.length);
        assert.equal(h.replayFails+h.rejects+h.deciderErrors,0);
        save(part+'.ok.json',{schedule,h});
      }
      assert.deepEqual(read(part+'.ok.json').schedule,schedule);
      parts.push(part);
      console.log(new Date().toISOString(),key,'harvest',i+100);
    }
    const meta=read(parts[0]+'.json');
    for(const ext of ['.x.f32','.y.f32']){
      writeFileSync(d93+ext,'');
      for(const part of parts)appendFileSync(d93+ext,readFileSync(part+ext));
    }
    for(const part of parts.slice(1)){
      const m=read(part+'.json');
      assert.deepEqual(m.names,meta.names);
      for(const k of ['samples','games','wins','losses','draws','validGroups','noInfoGroups','replayFails','rejects','deciderErrors'])meta[k]+=m[k];
    }
    assert.equal(meta.games,2800);
    save(d93+'.json',meta);
    const checked=JSON.parse(execFileSync('native/cardbot-core/target/debug/examples/check_samples.exe',[d93],{encoding:'utf8'}));
    assert.equal(checked.dim,93);
    save(dir+'/checked.json',checked);
    for(const dim of ['none','auto','lean']){
      const path=dir+'/d3-'+dim+'.json';
      if(!existsSync(path)){
        const report=execFileSync(py,['tools/train/tmp_fit_pw_mlp.py','--src',d93,'--feature-mask',dim,'--out',path,
          '--layers','128,128,64','--act','silu','--residual','--dropout','0.10','--cosine',
          '--epochs','85','--lr','0.002','--wd','2e-4','--loss','hybrid','--hybrid-pw-w','0.6',
          '--reg-scale','100','--reg-hp','0.02','--seed','17','--deck-name',name],{encoding:'utf8'});
        writeFileSync(dir+'/fit-'+dim+'.log',report);
      }
      const model=read(path);
      assert.deepEqual(model.names,meta.names);
      assert.equal(model.featureMask,dim);
      for(const col of model.dropped)assert.ok(model.layers[0].w.every(row=>row[model.names.indexOf(col)]===0));
      console.log(key,dim,model.train.holdAcc,model.mu[32],model.sd[32]);
    }
    async function evaluate(stage,n,offset,arms){
      const schedule=buildMatchupSchedule(pool.pool,n,seed+offset).schedule;
      const result={};
      for(const arm of arms){
        const path=dir+'/'+stage+'-'+arm+'.json';
        if(!existsSync(path)){
          console.log(new Date().toISOString(),key,stage,arm);
          const r=await pool.evaluate(deck,{schedule,mulliganMode:'auto',teNodeCap:3000,meArm:'te',
            modelPath:arm==='base'?'auto':dir+'/d3-'+arm+'.json',lambdaOverride:base.lambda,
            onMatch(game,task){writeBattle(traceDir+'/'+stage+'-'+arm+'-'+game.gameIdx+'.json.gz',{task,arm,key,...game});}});
          assert.equal(r.games,n);
          assert.equal(r.rejects+r.deciderErrors,0);
          assert.equal(r.myModel.lambda,base.lambda);
          save(path,r);
        }
        result[arm]=read(path);
        console.log(key,stage,arm,result[arm].wins,result[arm].losses);
      }
      return result;
    }
    const pilot=await evaluate('pilot',340,11000000,['base','none','auto','lean']);
    const diff=(rs,k,b='base')=>compareEvaluations(rs[k],rs[b],pool.pool);
    const best=diff(pilot,'lean').pairedDiff>diff(pilot,'auto').pairedDiff?'lean':'auto';
    const test=await evaluate('confirm',1020,22000000,['base','none',best]);
    const summary={base,best,auto:diff(pilot,'auto'),lean:diff(pilot,'lean'),unmasked:diff(pilot,'none'),
      confirm:diff(test,best),maskGain:diff(test,best,'none'),unmaskedConfirm:diff(test,'none')};
    save(dir+'/summary.json',summary);
    console.log(key,summary);
  } finally {await pool.close()}
}

