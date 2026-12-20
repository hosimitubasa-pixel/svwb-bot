import {ROSTER_15} from './tune-seat-mulligan.mjs';
import {createEvalPool,gameScore} from './parallel-eval.mjs';
import {loadDeckFile} from './meta-pool.mjs';
import {describeModelForDeck,buildRustMulliganSpec} from './decider-factory.mjs';
import {writeBattle} from './battle-file.mjs';
import {existsSync,mkdirSync,readFileSync,writeFileSync,copyFileSync,renameSync} from 'node:fs';
export const season='elite15-261214-midnm';
export const dir='logs/league/'+season;
export const traces='logs/traces/'+season;
export const read=p=>JSON.parse(readFileSync(p,'utf8'));
export function save(p,o){writeFileSync(p+'.tmp',JSON.stringify(o,null,2));renameSync(p+'.tmp',p)}
export function init(){
 mkdirSync(dir+'/models',{recursive:true});
 if(existsSync(dir+'/roster.json'))return read(dir+'/roster.json');
 const roster=ROSTER_15.map(({presetKey:key,deckPath,name},i)=>{
  const deck=loadDeckFile(deckPath),model=describeModelForDeck(deck);
  if(deck.cards.reduce((a,c)=>a+c.count,0)!==40)throw Error(name+' not 40');
  const modelPath=model.modelName?dir+'/models/'+key+'.json':'none';
  if(model.modelName)copyFileSync('data/'+model.modelName,modelPath);
  const path=dir+'/models/'+key+'-deck.json';copyFileSync(deckPath,path);
  console.log(key,name,model.modelName,model.lambda);
  return {i,key,name,deck,deckPath:path,modelPath,lambdaOverride:model.lambda,mulligan:buildRustMulliganSpec('auto',deck)};
 });
 if(new Set(roster.map(r=>r.key)).size!==15)throw Error('roster');
 save(dir+'/roster.json',roster);return roster;
}
export function table(games,size=15){
 const opponents=size-1;
 const m=Array.from({length:size},()=>Array.from({length:size},()=>[0,0,0,0]));
 for(const [a,b,seat,w] of games){
  for(const [i,j,x,k] of [[a,b,w,seat],[b,a,1-w,1-seat]]){
   const c=m[i][j];c[2*k]+=x;c[2*k+1]++;
  }
 }
 const p=m.map((row,i)=>row.map(([a,n,b,l],j)=>{
   if(i===j)return 0;if(!n||n!==l)throw Error('seat imbalance '+i+' '+j);return (a+b)/(2*n);
 }));
 const raw=p.map(row=>row.reduce((a,b)=>a+b,0)/opponents);
 return p.map((row,i)=>{
  const weights=row.map((_,j)=>i===j?0:Math.max(.25,Math.min(2.25,((opponents*raw[j]-p[j][i])/((size-2)/2))**2)));
  const by=k=>m[i].reduce((s,c)=>s+(c[k+1]?c[k]/c[k+1]:0),0)/opponents;
  return {i,raw:raw[i],weighted:row.reduce((s,x,j)=>s+x*weights[j],0)/weights.reduce((s,x)=>s+x,0),first:by(0),second:by(2),weights,row};
 });
}
export async function matches(roster,tag,base,count,filter=()=>true,output=dir,traceRoot=traces){
 const out=output+'/'+tag,log=traceRoot+'/'+tag;
 mkdirSync(out,{recursive:true});mkdirSync(log,{recursive:true});
 const pool=createEvalPool({customPool:roster,workers:18,backend:'rust',oppArm:'te',oppTeNodeCap:6000,oppMulliganMode:'auto'});
 const all=[];
 try{for(const r of roster){
  const i=r.i, file=out+'/'+i+'.json';
  const schedule=[];
  for(let j=i+1;j<roster.length;j++)if(filter(i,j))for(let k=0;k<count;k++){
   const gameIdx=(roster.length*i+j)*1000+k;
   schedule.push({gameIdx,oppIndex:j,oppId:roster[j].key,oppName:roster[j].name,seat:k%2?'second':'first',seed:base+gameIdx});
  }
  if(!schedule.length)continue;
  if(!existsSync(file)){
   const batch=[];
   const res=await pool.evaluate(r.deck,{schedule,modelPath:r.modelPath,lambdaOverride:r.lambdaOverride,teNodeCap:6000,mulliganMode:'auto',
    onMatch(game,task){writeBattle(log+'/' +traceRoot.split('/').at(-1)+'-'+tag+'-'+task.gameIdx+'.json.gz',{stage:tag,me:r.name,task,...game});
     batch.push([i,task.oppIndex,Number(task.seat==='second'),gameScore(game.winner)])}});
   if(res.rejects||res.deciderErrors||batch.length!==schedule.length)throw Error(JSON.stringify([r.name,res.rejects,res.deciderErrors,batch.length]));
   save(file,batch);console.log(tag,r.name,batch.length,new Date().toISOString());
  }
  all.push(...read(file));
 }}finally{await pool.close()}
 save(out+'/games.json',all);return all;
}
export function report(roster,games,tag,output=dir){
 const ranks=table(games,roster.length).map(r=>({...r,name:roster[r.i].name})).sort((a,b)=>b.weighted-a.weighted||b.raw-a.raw||b.row[a.i]-a.row[b.i]||a.i-b.i);
 save(output+'/'+tag+'/rank.json',ranks);
 const pct=x=>(x*100).toFixed(2)+'%';
 writeFileSync(output+'/'+tag+'/matrix.md',['# '+tag+' · '+games.length+' 局','','|卡组|加权|普通|先手|后手|'+ranks.map(x=>x.name).join('|')+'|','|'+'---|'.repeat(roster.length+5),...ranks.map(x=>'|'+[x.name,...[x.weighted,x.raw,x.first,x.second].map(pct),...ranks.map(y=>y.i===x.i?'—':pct(x.row[y.i]))].join('|')+'|')].join('\n'));
 return ranks;
}

