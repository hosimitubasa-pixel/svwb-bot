// Validate cloud results offline. Production import requires a stopped league.
import {readFileSync, readdirSync, mkdirSync, existsSync, copyFileSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {writeBattle} from './battle-file.mjs';
const [round,folder,mode='check']=process.argv.slice(2);
assert.match(round,/^[1-9][0-9]*$/);
assert.ok(folder && ['check','import'].includes(mode));
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const season='elite18-93-261218', league='logs/league/'+season, root=league+'/round-'+round;
const plan=read(root+'/target.json');
const req=read('logs/cloud/round-'+round+'/request.json');
const ref=read(root+'/parts/0.json');
assert.equal(req.tasks.length,plan.count*plan.opponents.length);
const traces='logs/traces/'+season+'/round-'+round;
if(mode==='import'){
  const pid=Number(readFileSync(league+'/cycle.pid','utf8').trim());
  try{ process.kill(pid,0); throw Error('Stop the local league before importing'); }
  catch(e){ if(e.code!=='ESRCH')throw e; }
  assert.ok(!existsSync(root+'/checked.json'));
  mkdirSync(traces,{recursive:true});
}
const files=readdirSync(folder).filter(n=>/^\d+\.ok\.json$/.test(n));
assert.ok(files.length);
let games=0,skipped=0;
for(const f of files){
 const i=parseInt(f,10), prefix=join(folder,String(i)), dest=root+'/parts/'+i;
 const rec=read(prefix+'.ok.json'), n=rec.tasks.length;
 assert.ok(n>0);
 assert.deepEqual(rec.tasks,req.tasks.slice(i,i+n));
 for(const ext of ['.json','.x.f32','.y.f32','.battles.json.gz']){
   const hash=createHash('sha256').update(readFileSync(prefix+ext)).digest('hex');
   assert.equal(hash,rec.sha256[ext]);
 }
 const m=read(prefix+'.json');
 assert.equal(m.dim,93); assert.deepEqual(m.names,ref.names);
 assert.equal(m.unifiedBoard,false);
 assert.equal(m.games,n); assert.equal(m.rejects+m.replayFails+m.deciderErrors,0);
 const battles=JSON.parse(gunzipSync(readFileSync(prefix+'.battles.json.gz')));
 assert.deepEqual(battles.map(b=>b.gameIdx).sort((a,b)=>a-b),rec.tasks.map(t=>t.gameIdx));
 if(mode==='import'){
   assert.equal(n,100);assert.equal(i%100,0);
   if(existsSync(dest+'.ok.json')){skipped+=n;continue}
   for(const ext of ['.json','.x.f32','.y.f32'])assert.ok(!existsSync(dest+ext),'partial local batch '+i);
   for(const game of battles){
     const path=traces+'/harvest-'+game.gameIdx+'.json.gz';
     assert.ok(!existsSync(path),'trace conflict '+path);
     writeBattle(path,{stage:'harvest',me:plan.name,task:req.tasks[game.gameIdx],...game});
   }
   for(const ext of ['.json','.x.f32','.y.f32'])copyFileSync(prefix+ext,dest+ext);
   writeFileSync(dest+'.ok.json',JSON.stringify(rec),{flag:'wx'});
 }
 games+=n;
}
console.log({mode,games,skipped});
