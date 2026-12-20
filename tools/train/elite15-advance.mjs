import {trainDeckV} from './train-deck-v.mjs';
import {gameScore} from './parallel-eval.mjs';
import {read,save,dir,traces,season,matches,report} from './elite15-season.mjs';
import {existsSync} from 'node:fs';

export async function advance({n,r,opp,per,work,base,roster,games,ranks,id,status}){
 const weights=opp.map(o=>ranks[0].weights[o.i]);
 const total=weights.reduce((s,w)=>s+w,0);
 function schedule(count,offset){
  return opp.flatMap((o,j)=>Array.from({length:count},(_,k)=>({
    gameIdx:j*count+k,oppIndex:j,oppName:o.name,oppId:o.key,seat:k%2?'second':'first',
    seed:base+offset+j*count+k
  })));
 }
 function compareLeague(c,b){
  const pairs=new Map(b.gamesList.map(g=>[g.gameIdx,g]));
  const cells=Array.from({length:28},()=>[]);
  if(c.rejects||b.rejects||c.deciderErrors||b.deciderErrors)throw Error('Invalid evaluation');
  for(const g of c.gamesList){
   const prev=pairs.get(g.gameIdx);
   if(!prev||prev.oppIndex!==g.oppIndex||prev.seat!==g.seat)throw Error('Schedule mismatch');
   pairs.delete(g.gameIdx);
   cells[2*g.oppIndex+Number(g.seat==='second')].push(gameScore(g.winner)-gameScore(prev.winner));
  }
  if(pairs.size||cells.some(x=>x.length!==c.gamesList.length/28))throw Error('Incomplete evaluation');
  let delta=0,weightedDiff=0,variance=0;
  for(const [i,x] of cells.entries()){
    const mean=x.reduce((s,y)=>s+y,0)/x.length;
    delta+=mean/28;
    weightedDiff+=mean*weights[Math.floor(i/2)]/(2*total);
    variance+=x.reduce((s,y)=>s+(y-mean)**2,0)/(x.length*(x.length-1)*28**2);
  }
  const se=Math.sqrt(variance);
  return {pairedDiff:delta,weightedDiff,pairedSe:se,tStat:delta/Math.max(1e-12,se),pairs:c.gamesList.length};
 }
 status({round:n,target:r.name,phase:'fit-and-evaluate'});
 const opts={targets:r.key,leagueTarget:{slug:r.key,label:r.name,deckPath:r.deckPath,
  outModel:r.modelPath,oldModel:'none',deckIndex:300+r.i},
  leaguePool:opp,baseLambda:r.lambdaOverride,compareLeague,
  harvestGames:per*14,harvestOpp:'te',harvestOppCap:4000,teNodeCap:6000,
  evalGames:280,confirmGames:840,blindSchedule:schedule(20,600000),confirmSchedule:schedule(60,700000),
  upgrade:true,bigMlp:true,deep:true,noDeploy:true,reuseData:true,
  seed:base,mulligan:'auto',backend:'rust',workers:18,outDir:work,
  battleDir:traces+'/'+id+'/'+season+'-'+id+'-validation'};
 const [v]=existsSync(work+'/summary.json')?read(work+'/summary.json'):await trainDeckV(opts);
 if(v.status==='ACCEPTED'){r.modelPath=v.outModel;r.lambdaOverride=v.bestLam;}
 status({round:n,target:r.name,phase:'refresh',verdict:v.status});
 const full=n%4===0;
 const updated=await matches(roster,id+'-refresh',base+1000000,40,(a,b)=>full||a===r.i||b===r.i);
 games=full?updated:games.filter(([a,b])=>a!==r.i&&b!==r.i).concat(updated);
 report(roster,games,id+'-refresh');
 const history=[];
 for(let j=1;j<=n;j++)history.push(read(dir+'/round-'+String(j).padStart(2,'0')+'/summary.json')[0]);
 const stopped=n>=3&&history.slice(-3).every(x=>x.status==='REJECTED');
 return {games,stop:stopped};
}

