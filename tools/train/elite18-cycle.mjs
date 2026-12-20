import {ELITE_ROSTER} from './tune-seat-mulligan.mjs';
import {writeBattle} from './battle-file.mjs';
import {matches,report,save,read} from './elite15-season.mjs';
import {describeModelForDeck} from './decider-factory.mjs';
import {createEvalPool} from './parallel-eval.mjs';
import {loadDeckFile,buildMatchupSchedule} from './meta-pool.mjs';
import {trainDeckV,TARGETS} from './train-deck-v.mjs';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync,copyFileSync,renameSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const focused=process.argv.includes('--focus-lala');
const season=focused?'elite18-93-261218':'elite18-261217';
const dir='logs/league/'+season,traces='logs/traces/'+season;
const base=focused?761218000:261217000;
const roster=ELITE_ROSTER.map(({presetKey:key,name,deckPath},i)=>{
  const deck=loadDeckFile(deckPath);
  assert.equal(deck.cards.reduce((n,c)=>n+c.count,0),40,name);
  const {modelName,lambda}=describeModelForDeck(deck);
  const outModel=modelName?'data/'+modelName:TARGETS[key]?.outModel;
  assert.ok(outModel && (modelName || key==='sephie'),key);
  return {i,key,name,deckPath,deck,outModel,modelPath:modelName?outModel:'none',lambdaOverride:lambda,weight:1};
});
assert.equal(new Set(roster.map(r=>r.outModel)).size,18);
mkdirSync(dir,{recursive:true});
async function rank(round) {
  const tag='rank-'+round;
  if(existsSync(dir+'/'+tag+'/matrix.md'))return;
  let games;
  if(!round){
    save(dir+'/roster.json',roster);
    games=await matches(roster,tag,base,10,()=>true,dir,traces);
  }else{
    const {i}=read(dir+'/round-'+round+'/target.json');
    const other=read(dir+'/rank-'+(round-1)+'/games.json').filter(([a,b])=>a!==i&&b!==i);
    const updated=await matches(roster,tag,base+round*1000000,40,(a,b)=>a===i||b===i,dir,traces);
    games=other.concat(updated);
    save(dir+'/'+tag+'/games.json',games);
  }
  report(roster,games,tag,dir);
}

// Keep global gameIdx across batches: the Rust labels encode gameIdx*100+decision.
async function harvest(target,opponents,root,count,seed) {
  const pool=createEvalPool({customPool:opponents,profile:'strong',workers:18,backend:'rust',oppArm:'te',oppTeNodeCap:6000});
  const {schedule,pairCounts}=buildMatchupSchedule(pool.pool,count*opponents.length,seed);
  assert.ok(pairCounts.every(n=>2*n===count));
  const parts=[];
  const battleDir=traces+'/'+root.split('/').at(-1);
  if(focused)mkdirSync(battleDir,{recursive:true});
  mkdirSync(root+'/parts',{recursive:true});
  const prefix=root+'/'+target.key+'/data';
  mkdirSync(root+'/'+target.key,{recursive:true});
  try {
    for(let start=0;start<schedule.length;start+=100){
      const tasks=schedule.slice(start,start+100);
      const part=root+'/parts/'+start;
      if(!existsSync(part+'.ok.json')){
        const stats=await pool.harvestPhiVec(target.deck,{
          meArm:'te',modelPath:target.modelPath,lambdaOverride:target.lambdaOverride,
          teNodeCap:6000,mulliganMode:'auto',forks:4,topK:4,harvestOppArm:'te',
          harvestOppTeNodeCap:3000,schedule:tasks,outPrefix:part,
          progressFeature:({rampage:'x.myFusionKindCount',sephie:'x.myExperimentEnterCount'})[target.key],
          unifiedBoard:false,
          onHarvestMatch:focused?(game,task)=>writeBattle(battleDir+'/harvest-'+game.gameIdx+'.json.gz',
            {stage:'harvest',me:target.name,task,...game}):null
        });
        assert.equal(stats.games,tasks.length);
        assert.equal(stats.rejects+stats.replayFails+stats.deciderErrors,0,JSON.stringify(stats));
        save(part+'.ok.json',{stats,tasks});
      }
      const record=read(part+'.ok.json');
      assert.deepEqual(record.tasks,tasks);
      assert.equal(read(part+'.json').dim,93,'v5 requires new samples, do not merge 66d checkpoints');
      if(focused)assert.equal(read(part+'.json').unifiedBoard,false);
      parts.push(part);
      const done=start+tasks.length;
      save(root+'/progress.json',{stage:'harvest',key:target.key,done,total:schedule.length,last:record.stats,at:new Date()});
      console.log(new Date().toISOString(),target.name,done,'/',schedule.length);
    }
  } finally {await pool.close()}
  const meta=read(parts[0]+'.json');
  for(const ext of ['.x.f32','.y.f32']){
    writeFileSync(prefix+ext,'');
    for(const part of parts)appendFileSync(prefix+ext,readFileSync(part+ext));
  }
  for(const part of parts.slice(1)){
    const m=read(part+'.json');
    assert.deepEqual(m.names,meta.names);
    for(const k of ['samples','games','wins','losses','draws','validGroups','noInfoGroups','replayFails','rejects','deciderErrors'])meta[k]+=m[k];
  }
  assert.equal(meta.games,schedule.length);
  save(prefix+'.json',meta);
  const check=execFileSync('native/cardbot-core/target/'+(focused?'debug':'release')+'/examples/check_samples.exe',[prefix],{encoding:'utf8'});
  save(root+'/checked.json',JSON.parse(check));
}

async function train(round){
  const root=dir+'/round-'+round;
  mkdirSync(root,{recursive:true});
  if(existsSync(root+'/summary.json'))return;
  const ranks=read(dir+'/rank-'+(round-1)+'/rank.json').sort((x,y)=>x.raw-y.raw||x.second-y.second||x.i-y.i);
  const history=Array.from({length:round-1},(_,i)=>read(dir+'/round-'+(i+1)+'/target.json'));
  const eligible=ranks.filter(r=>history.filter(t=>t.i===r.i).length<2);
  // Focused season gives evidence earth rite two passes before weakest-first selection.
  const pick=focused
    ? (eligible.find(r=>roster[r.i].key==='lalaevidence')??eligible[0])
    : eligible.find(r=>['sephie','rampage'].includes(roster[r.i].key)&&!history.some(t=>t.i===r.i))??eligible[0];
  const target=roster[pick.i],opponents=roster.filter(r=>r.i!==pick.i);
  const count=2*Math.round(500*1.2**(round-1)),seed=base+round*40000000;
  const plan={i:target.i,key:target.key,name:target.name,count,seed,opponents:opponents.map(o=>o.key)};
  if(existsSync(root+'/target.json'))assert.deepEqual(read(root+'/target.json'),plan);
  else save(root+'/target.json',plan);
  console.log('round',round,JSON.stringify(plan));
  if(focused && !existsSync(root+'/before.json'))copyFileSync(target.outModel,root+'/before.json');
  if(!existsSync(root+'/checked.json'))await harvest(target,opponents,root,count,seed);
  if(focused){
    assert.equal(read(root+'/checked.json').dim,93);
    assert.equal(read(root+'/'+target.key+'/data.json').games,count*opponents.length);
  }
  const slug=target.key;
  const leagueTarget={slug,label:target.name,deckPath:target.deckPath,outModel:target.outModel,
    oldModel:'none',deckIndex:TARGETS[slug]?.deckIndex??target.i};
  save(root+'/progress.json',{stage:'fit-and-evaluate',key:slug,at:new Date()});
  await trainDeckV({targets:slug,leagueTarget,leaguePool:opponents,seed,backend:'rust',
    ...(focused?{battleDir:traces+'/round-'+round,require93:true}:{}),
    workers:18,upgrade:true,deep:true,bigMlp:true,gainOnly:true,baseLambda:target.lambdaOverride,
    outDir:root,reuseData:true,harvestGames:count*opponents.length,forks:4,topK:4,
    evalGames:20*opponents.length,confirmGames:60*opponents.length,teNodeCap:6000,mulligan:'auto'});
  save(root+'/progress.json',{stage:'complete',key:slug,at:new Date()});
}

// Start a fresh model cache after each possible promotion.
if(process.argv[2]==='rank')await rank(Number(process.argv[3]));
else if(process.argv[2]==='train')await train(Number(process.argv[3]));
else {
  const run=(stage,n)=>execFileSync(process.execPath,[fileURLToPath(import.meta.url),stage,String(n),...(focused?['--focus-lala']:[])],{stdio:'inherit'});
  run('rank',0);
  for(let n=1;n<=8;n++){
    run('train',n);
    run('rank',n);
  }
}
