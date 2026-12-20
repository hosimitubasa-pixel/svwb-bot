import {init,read,save,dir,traces,matches,report,season} from './elite15-season.mjs';
import {createEvalPool} from './parallel-eval.mjs';
import {writeBattle} from './battle-file.mjs';
import {existsSync,mkdirSync,appendFileSync,readFileSync,writeFileSync} from 'node:fs';
const roster=init(),tag=n=>'round-'+String(n).padStart(2,'0');
const status=o=>{save(dir+'/status.json',{...o,time:new Date().toISOString()});console.log(o)};
const low=(a,b)=>a.raw-b.raw||a.weighted-b.weighted||a.i-b.i;
// Rebuild exclusions from completed rounds only, including when resuming a season.
function exclusions(n){
 const skipped=new Set();
 let previous;
 for(let k=1;k<n;k++){
  const {r}=read(dir+'/'+tag(k)+'/complete.json');
  const ranks=read(dir+'/'+tag(k)+'-refresh/rank.json').filter(x=>!skipped.has(x.i)).sort(low);
  if(previous===r.i && ranks[0]?.i===r.i)skipped.add(r.i);
  previous=r.i;
 }
 return skipped;
}
async function harvest(n,r,opp,per){
 const id=tag(n),work=dir+'/'+id,log=traces+'/'+id+'/harvest',prefix=work+'/'+r.key+'/data';
 mkdirSync(log,{recursive:true});mkdirSync(work+'/'+r.key,{recursive:true});
 const pool=createEvalPool({customPool:opp,workers:18,backend:'rust',oppArm:'te',oppTeNodeCap:4000,oppMulliganMode:'auto'});
 const chunks=[];
 try{
 for(let first=0;first<per*14;first+=40){
  const file=work+'/parts/'+first;
  chunks.push(file);
  if(existsSync(file+'.done'))continue;
  const schedule=[];
  for(let k=first;k<Math.min(first+40,per*14);k++){
   const j=Math.floor(k/2)%14;
   schedule.push({gameIdx:k,oppIndex:j,oppId:opp[j].key,oppName:opp[j].name,seat:k%2?'second':'first',seed:100000000+n*10000000+k});
  }
  const res=await pool.harvestPhiVec(r.deck,{schedule,modelPath:r.modelPath,lambdaOverride:r.lambdaOverride,
    harvestOppArm:'te',harvestOppTeNodeCap:4000,teNodeCap:6000,mulliganMode:'off',outPrefix:file,
    onHarvestMatch(game,task){writeBattle(log+'/'+season+'-'+id+'-'+r.key+'-'+game.gameIdx+'.json.gz',{version:1,stage:'harvest',me:r.name,task,...game})}});
  if(res.rejects||res.deciderErrors||res.replayFails||res.games!==schedule.length)throw Error(JSON.stringify(res));
  save(file+'.done',res);
  status({round:n,target:r.name,phase:'harvest',games:first+res.games,total:per*14});
 }
 }finally{await pool.close()}
 const meta=read(chunks[0]+'.json');
 for(const key of Object.keys(meta))if(!['names','dim'].includes(key))meta[key]=chunks.reduce((a,f)=>a+read(f+'.json')[key],0);
 for(const ext of ['.x.f32','.y.f32']){
  writeFileSync(prefix+ext,'');
  for(const f of chunks)appendFileSync(prefix+ext,readFileSync(f+ext));
 }
 if(meta.games!==14*per)throw Error('Missing data');
 save(prefix+'.json',meta);
}
let games=await matches(roster,'round-00',410000000,40);
report(roster,games,'round-00');
for(let n=1;n<=8;n++){
 const id=tag(n),work=dir+'/'+id,base=100000000+n*10000000;
 mkdirSync(work,{recursive:true});
 if(existsSync(work+'/complete.json')){
  const x=read(work+'/complete.json');games=x.games;Object.assign(roster[x.r.i],x.r);if(x.stop)break;continue;
 }
 const skipped=exclusions(n);
 const eligible=()=>report(roster,games,id).filter(x=>!skipped.has(x.i)).sort(low);
 let ranks=eligible();
 const close=ranks.filter(x=>x.raw-ranks[0].raw<.01).map(x=>x.i);
 if(close.length>1){
  games=games.concat(await matches(roster,id+'-ties',base+300000,20,(i,j)=>close.includes(i)||close.includes(j)));
  ranks=eligible();
 }
 const r=roster[ranks[0].i],opp=roster.filter(x=>x.i!==r.i),per=2*Math.round(500*1.2**(n-1));
 const selection=work+'/selection.json';
 if(existsSync(selection)&&read(selection).r.key!==r.key)throw Error('Archive previous target before reusing '+work);
 save(selection,{r,per,opp,rank:ranks[0],skipped:[...skipped].map(i=>roster[i].name)});
 status({round:n,target:r.name,phase:'starting',per});
 await harvest(n,r,opp,per);
 const {advance}=await import('./elite15-advance.mjs');
 const result=await advance({n,r,opp,per,work,base,roster,games,ranks,id,status});
 games=result.games;
 save(work+'/complete.json',{...result,r});
 if(result.stop)break;
}
const final=await matches(roster,'final',300000000,100);
report(roster,final,'final');
status({phase:'complete',games:final.length});
