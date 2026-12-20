// Freeze the exact Rust request used by a running league, without running any battles.
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {basename,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {createEvalPool} from './parallel-eval.mjs';
import {buildMatchupSchedule} from './meta-pool.mjs';
const round=process.argv[2]||'1';
assert.match(round,/^[1-9][0-9]*$/);
const season='logs/league/elite18-93-261218', root=season+'/round-'+round;
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const roster=read(season+'/roster.json'), plan=read(root+'/target.json');
const target=roster[plan.i], opponents=roster.filter(o=>o.i!==target.i);
assert.equal(target.key,plan.key);
assert.deepEqual(opponents.map(o=>o.key),plan.opponents);
assert.ok(!existsSync(root+'/summary.json'),'Use an active round, before model promotion');
const out='logs/cloud/round-'+round;
mkdirSync(out+'/requests',{recursive:true});
const manifest={default:target.key,decks:{}};
const models={};
for(const target of roster){
const opponents=roster.filter(o=>o.i!==target.i);
const pool=createEvalPool({customPool:opponents,profile:'strong',workers:18,backend:'rust',oppArm:'te',oppTeNodeCap:6000});
try {
 const {schedule}=buildMatchupSchedule(pool.pool,plan.count*opponents.length,plan.seed);
 if(target.i===plan.i)assert.deepEqual(schedule.slice(0,100),read(root+'/parts/0.ok.json').tasks);
 const req=await pool.harvestPhiVec(target.deck,{requestOnly:true,meArm:'te',modelPath:target.modelPath,
  lambdaOverride:target.lambdaOverride,teNodeCap:6000,mulliganMode:'auto',forks:4,topK:4,
  harvestOppArm:'te',harvestOppTeNodeCap:3000,schedule,unifiedBoard:false});

 for(const d of [req.myDecider,req.forkDecider,...req.oppDeciders]){
  if(!d.modelKey)continue;
  const path=d.modelKey.split('|')[0], rel='data/'+basename(path);
  assert.equal(resolve(rel),resolve(path));
  d.modelKey=basename(path);
  models[d.modelKey]=rel;
 }
 assert.equal(Object.keys(models).length,18);
 const path=target.i===plan.i?'request.json':'requests/'+target.key+'.json';
 manifest.decks[target.key]=path;
 writeFileSync(out+'/'+path,JSON.stringify(req));
} finally {await pool.close()}
}
writeFileSync(out+'/decks.json',JSON.stringify(manifest));
 writeFileSync(out+'/config.json',JSON.stringify({models}));
 const files=['native/cardbot-core/src','native/cardbot-core/Cargo.toml','native/cardbot-core/Cargo.lock',
  'native/cardbot-core/build.rs','data/cards/sv-cards.json','data/cards/allstar-20261214.json',
  'data/film-roster.json','data/opp-style.json','data/opp-burst-table.json','data/emblems.json','data/rulesets/svwb.json','tools/train/gcp-worker.py','tools/train/gcp_eval.py','tools/train/gcp_progress.py','tools/train/gcp_rank.py','tools/train/gcp_league.py','tools/train/gcp-accept.py','tools/train/gcp_stats.py','tools/train/gcp-bind.py','tools/train/gcp_store.py','tools/train/tmp_fit_pw_mlp.py','tools/train/fit_experts.py',
  ...['server.py','roster.py','families.py','install_season.py','meta-261219.json','index.html','app.js','app.css','cardbot-console.service'].map(f=>'tools/train/console/'+f),...Object.values(models)];
 execFileSync('tar',['-czf',out+'/worker.tgz',...files,'-C',out,'request.json','config.json','decks.json','requests']);
console.log(out+'/worker.tgz',roster.length,'decks',plan.count*opponents.length,'games each');
