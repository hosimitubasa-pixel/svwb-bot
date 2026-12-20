// Offline aggregation only. Rust owns inference and action resolution.
import {readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
const root=process.argv[2]??'elite18-261217';
const roster=JSON.parse(readFileSync('logs/league/'+root+'/roster.json','utf8'));
const rules=JSON.parse(readFileSync('data/rulesets/svwb.json','utf8'));
const decks=roster.map(({key,deck})=>({key,cls:deck.class,prior:1/roster.length,
  cards:Object.fromEntries(deck.cards.map(c=>[c.cardId??c.id,Math.min(1,c.count/3)]))}));
const cap=40, cells=new Map();
let games=0,turns=0;
function observe(key,hp,burst){
  if(!cells.has(key))cells.set(key,{n:Array(cap).fill(0),wins:Array(cap).fill(0)});
  const cell=cells.get(key);
  for(let d=1;d<=Math.min(hp,cap);d++){
    cell.n[d-1]++;
    if(burst>=d)cell.wins[d-1]++;
  }
}
for(const rank of ['rank-0','rank-1','rank-2']){
  const dir='logs/train_v/raw-battles/'+rank;
  for(const file of readdirSync(dir).sort().filter(f=>f.startsWith(root+'-'+rank+'-')&&f.endsWith('.json.gz'))){
    const g=JSON.parse(gunzipSync(readFileSync(dir+'/'+file)));
    const me=roster.findIndex(r=>r.name===g.me),opp=roster.findIndex(r=>r.key===g.task.oppId);
    assert(me>=0&&opp>=0&&me!==opp);
    games++;
    const ds=g.decisions;
    for(let i=0,j;i<ds.length;i=j){
      const first=ds[i], self=first.side==='me';
      const seat=self?g.task.seat:(g.task.seat==='first'?'second':'first');
      const {actor,foe}=first.before;
      const old=new Set(actor.board.map(u=>u[1]));
      let hidden=0, visible=0;
      for(j=i;j<ds.length&&ds[j].side===first.side&&ds[j].turn===first.turn;j++){
        const {before,after,chosen:a}=ds[j];
        const dmg=Math.max(0,before.foe.hp-after.foe.hp);
        if(a.type==='ATTACK'&&a.targetKind==='LEADER'&&old.has(before.actor.board[a.attackerIndex]?.[1])) visible+=dmg;
        else hidden+=dmg;
      }
      if(!Number.isFinite(first.turn))throw Error(file);
      const last=ds[j-1];
      if(last.chosen.type!=='END_TURN'&&last.after.foe.hp>0&&last.after.actor.hp>0)continue;
      const hp=foe.hp-visible;
      if(hp<=0)continue;
      const pp=Math.min(10,actor.maxPp);
      const evo=Number((actor.ep>0&&first.turn>=rules.evolution.evolve.fromTurn[seat])||
        (actor.sep>0&&first.turn>=rules.evolution.superEvolve.fromTurn[seat]));
      const guards=Math.min(2,foe.board.filter(u=>u[3]>0&&(u[5]&4)&&!(u[5]&24)).length);
      const hand=Math.min(2,Math.floor(actor.handCount/3));
      const id=self?me:opp;
      const context=((pp*2+evo)*3+guards)*3+hand;
      // Separate denominators at each d. A kill on 3 HP cannot be evidence against 4+.
      for(const key of [id*198+context,'p'+pp,'d'+id+'-'+pp])observe(key,hp,hidden);
      turns++;
    }
  }
}
assert(turns>0);
const table={};
for(let i=0;i<decks.length*198;i++){
  const pp=Math.floor(i/18)%11,id=Math.floor(i/198);
  const exact=cells.get(i), local=cells.get('d'+id+'-'+pp), pooled=cells.get('p'+pp);
  if(!pooled)continue;
  let prev=1;
  const tail=[];
  for(let d=0;d<cap&&pooled.n[d];d++){
    const smooth=(c,p)=>c?(c.wins[d]+8*p)/(c.n[d]+8):p;
    const p=smooth(exact,smooth(local,pooled.wins[d]/pooled.n[d]));
    prev=Math.min(prev,p);
    if(prev<0.00005)break;
    tail.push(Math.round(prev*10000));
  }
  if(tail.length)table[i]=tail;
}
writeFileSync('data/opp-burst-table.json',JSON.stringify({version:1,root,games,turns,cap,decks,table})+'\n');
console.log({games,turns,cells:Object.keys(table).length});
