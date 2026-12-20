import {init,dir,read,save,traces} from './elite15-season.mjs';
import {trainDeckV} from './train-deck-v.mjs';
import {copyFileSync,existsSync} from 'node:fs';
const roster=init(),target=roster.find(r=>r.key==='midnm');
const previous='logs/league/elite15-261213';
for(let n=1;n<=4;n++){
 const path=previous+'/round-0'+n+'/complete.json';
 if(!existsSync(path))continue;
 const {r}=read(path),slot=roster.find(x=>x.key===r.key);
 if(!slot)continue;
 if(r.modelPath!==slot.modelPath)copyFileSync(r.modelPath,slot.modelPath);
 slot.lambdaOverride=r.lambdaOverride;
}
save(dir+'/roster.json',roster);
const pool=roster.filter(r=>r!==target);
const schedule=(per,start)=>pool.flatMap((o,j)=>Array.from({length:per},(_,k)=>({
 gameIdx:j*per+k,oppIndex:j,oppId:o.key,oppName:o.name,seat:k%2?'second':'first',seed:start+j*per+k
})));
const src='logs/train_v/postfix-retrain-clean-20261210',extra='logs/train_v/rot15-old36d-b-20261210';
for(const p of [src,extra])for(const ext of ['.json','.x.f32','.y.f32'])if(!existsSync(p+'/midnm/data'+ext))throw Error('Missing archive');
const [v]=await trainDeckV({targets:'midnm',leaguePool:pool,leagueTarget:{slug:'midnm',label:target.name,
 deckPath:target.deckPath,outModel:target.modelPath,oldModel:'none',deckIndex:205},baseLambda:target.lambdaOverride,
 outDir:dir+'/existing',reuseData:true,reuseSrcDir:src,extraSrcDir:extra,upgrade:true,noDeploy:true,bigMlp:true,deep:true,
 harvestGames:1080,evalGames:280,confirmGames:840,blindSchedule:schedule(20,401000000),confirmSchedule:schedule(60,402000000),
 teNodeCap:6000,oppTeNodeCap:6000,mulligan:'auto',seed:401000000,backend:'rust',workers:12,battleDir:traces+'/midnm-existing-validation'});
if(v.status==='ACCEPTED'){
 target.modelPath=v.outModel;target.lambdaOverride=v.bestLam;
 save(dir+'/roster.json',roster);
}
save(dir+'/existing/result.json',{...v,sources:[src,extra],totalGames:1080,totalSamples:18424});
