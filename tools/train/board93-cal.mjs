// Factorial comparison with the frozen 500-game checkpoints and original paired schedules.
import {gunzipSync} from 'node:zlib';
import {TE_DEFAULTS,teProfileForDeck} from './te-defaults.mjs';
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {ELITE_ROSTER} from './tune-seat-mulligan.mjs';
import {loadDeckFile,buildMatchupSchedule} from './meta-pool.mjs';
import {createEvalPool,compareEvaluations} from './parallel-eval.mjs';
import {writeBattle} from './battle-file.mjs';
import {describeModelForDeck} from './decider-factory.mjs';

const root='logs/train_v/board93-cal', read=p=>JSON.parse(readFileSync(p,'utf8'));
const save=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2));
const roster=ELITE_ROSTER.map(x=>({key:x.presetKey,name:x.name,deck:loadDeckFile(x.deckPath),weight:1}));
for(const [index,key] of ['comboelf','midnm','ctrlroyal'].entries()){
  const {deck,name}=roster.find(r=>r.key===key);
  const dir=root+'/'+key;
  mkdirSync(dir,{recursive:true});
  const pool=createEvalPool({customPool:roster.filter(r=>r.key!==key),backend:'rust',workers:18,profile:'strong',oppArm:'te',oppTeNodeCap:3000});
  const seed=634001200+index*50000000;
  const prior='logs/train_v/board93-500/'+key;
  const base=describeModelForDeck(deck);
  const traceDir='logs/traces/board93-cal-'+key;
  mkdirSync(traceDir,{recursive:true});
  try {
    const model=read(prior+'/d3-new.json');
    const old=read(prior+'/d3-old.json');
    assert.deepEqual(model.names,old.names);
    assert.equal(model.names.length,93);
    assert.equal(model.unifiedBoard,true);
    const scale=old.mu[1]/model.mu[1];
    assert.ok(scale>0 && Number.isFinite(scale));
    const bigLeftW=teProfileForDeck(deck).bigLeftW??TE_DEFAULTS.bigLeftW;
    assert.ok(bigLeftW>0);
    const variants=['scale','restore','both'];
    for(const arm of variants){
      save(dir+'/d3-'+arm+'.json',{...model,boardScale:arm==='restore'?1:scale,restoreBigLeft:arm!=='scale'});
    }
    const results={base,scale,bigLeftW};
    console.log(key,scale,bigLeftW);
    for(const [stage,n,offset] of [['pilot',340,11000000],['confirm',1020,22000000]]){
      const schedule=buildMatchupSchedule(pool.pool,n,seed+offset).schedule;
      const r={};
      for(const arm of ['base','new']){
        r[arm]=read(prior+'/'+stage+'-'+arm+'.json');
        for(const t of schedule){
          const path='logs/traces/board93-500-'+key+'/'+stage+'-'+arm+'-'+t.gameIdx+'.json.gz';
          const task=JSON.parse(gunzipSync(readFileSync(path))).task;
          for(const k of ['gameIdx','oppId','oppIndex','seat','seed']) assert.equal(task[k],t[k]);
        }
      }
      assert.equal(r.base.myModel.modelName,base.modelName);
      for(const arm of variants){
        const path=dir+'/'+stage+'-'+arm+'.json';
        if(!existsSync(path)){
          console.log(new Date().toISOString(),key,stage,arm);
          const result=await pool.evaluate(deck,{schedule,mulliganMode:'auto',teNodeCap:3000,meArm:'te',
            modelPath:dir+'/d3-'+arm+'.json',lambdaOverride:base.lambda,
            onMatch(game,task){writeBattle(traceDir+'/'+stage+'-'+arm+'-'+game.gameIdx+'.json.gz',{task,arm,key,...game});}});
          assert.equal(result.games,n);
          assert.equal(result.rejects+result.deciderErrors,0);
          assert.equal(result.myModel.lambda,base.lambda);
          assert.equal(result.myModel.modelName,'d3-'+arm+'.json');
          save(path,result);
        }
        r[arm]=read(path);
        console.log(key,stage,arm,r[arm].wins,r[arm].draws);
      }
      results[stage]={};
      for(const arm of ['base','new',...variants]){
        const x=r[arm];
        const diff=b=>compareEvaluations(x,r[b],pool.pool);
        results[stage][arm]={wins:x.wins,draws:x.draws,score:(x.wins+0.5*x.draws)/n,live:diff('base'),unified:diff('new')};
        assert.equal(results[stage][arm].unified.pairs,n);
      }
      save(dir+'/summary.json',results);
    }
  } finally {await pool.close()}
}

