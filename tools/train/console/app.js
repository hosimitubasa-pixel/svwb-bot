const $=id=>document.getElementById(id);
const put=(id,s)=>{$(id).textContent=s};
const number=n=>n.toLocaleString('zh-CN');
let token=location.hash.slice(1)||sessionStorage.getItem('access')||'';
if(location.hash)history.replaceState(null,'',location.pathname);
let shownSnapshot='',selected='',generation=0;
let init=false,last,posting=false,notice='';
async function api(path,body){
 const r=await fetch('/'+path+'?deck='+encodeURIComponent(selected),{headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 if(r.status===401){if(!$('login').open)$('login').showModal();throw Error('访问码无效或已过期')}
 const j=await r.json();if(!r.ok)throw Error(j.error||String(r.status));return j;
}
function config(){
 const c={uri:$('storage').value==='cloud'?$('uri').value.trim():''};
 for(const k of ['start','stop','threads','epochs','rounds'])c[k]=Number($(k).value);
 return c;
}
function hint(){
 $('cloudfield').hidden=$('storage').value!=='cloud';
 $('uri').required=!$('cloudfield').hidden;
 const c=config();
 put('hint','本段 '+number(Math.max(0,c.stop-c.start))+' 局。已完成批次自动跳过。'+($('cloudfield').hidden?'全轮齐备后可训练。':'多机请使用相同目录和不同区间，指定一台执行训练。'));
}
function draw(d){
 last=d;
 selected=d.selected;
 if($('pick').dataset.pool!==JSON.stringify(d.choices)){
  $('pick').dataset.pool=JSON.stringify(d.choices);$('pick').replaceChildren();
  const groups=new Map();
  for(const [key,name] of Object.entries(d.choices)){
   const family=d.groups?.[key]?.family;
   if(!family){$('pick').add(new Option(name,key));continue}
   if(!groups.has(family)){
    const group=document.createElement('optgroup');group.label=family;
    groups.set(family,group);$('pick').append(group);
   }
   groups.get(family).append(new Option(name,key));
  }
 }
 $('pick').value=selected;
 $('pick').disabled=posting;
 const other=d.activeDeck&&d.activeDeck!==selected;
 $('return').hidden=!other;
 if(other)put('return','正在运行 '+d.choices[d.activeDeck]+'　·　点击返回任务 →');
 if(!init||shownSnapshot!==d.snapshot){
  shownSnapshot=d.snapshot;
  init=true;
  for(const k of Object.keys(d.config)) $(k).value=d.config[k];
  $('storage').value=d.config.uri?'cloud':'disk';
  $('threads').max=d.cpu;$('stop').max=d.total;$('start').max=d.total-100;hint();
 }
 $('online').className='local';put('host',d.host);put('desc',(d.opponents.length+1)+' 套循环　 /　'+d.opponents.length+' 套对手　 /　每局 4 个分叉点');
 const info=d.groups?.[selected];
 put('familyInfo',info?'共 '+new Set(Object.values(d.groups).map(x=>x.family)).size+' 类 · '+info.family+'　'+info.markers.join(' / '):'');
 const ext=d.external||null, extBusy=!!ext?.busy;
 const shownPhase=(!d.busy&&!d.league?.busy&&extBusy)?ext.phase:d.phase;
 put('phase',shownPhase);
 $('phase').className='badge'+(extBusy||d.busy||d.league?.busy?' busy':'');
 const extMsg=extBusy?('当前任务运行中：'+(ext.units?.map(u=>u.unit).join('、')||'后台进程')+'。为避免抢占 CPU 或数据冲突，启动按钮已临时锁定。'):'';
 const msg=notice||d.error||extMsg||d.message;
 $('notice').hidden=!msg;put('notice',msg);
 drawExternal(ext);
 const remote=new Set(d.remote),local=new Set(d.batches.map(x=>x.i)),cloud=!!d.config.uri;
 const completed=cloud?remote:local;
 const stages=ext?.experiment?.stages||[];
 const extTotal=(!d.busy&&!d.league?.busy&&ext?.experiment?.totalProgress&&(ext?.busy||completed.size===0))?ext.experiment.totalProgress:null;
 const extProg=(!extTotal&&!d.busy&&!d.league?.busy&&ext?.busy&&ext?.progress)?ext.progress:null;
 const extData=(!extProg&&!extTotal&&completed.size===0&&!d.busy&&!d.league?.busy&&ext?.experiment?.data)?ext.experiment.data:null;
 function fmtEta(left,speed){
  if(left<=0)return '已完成';
  if(!speed||speed<=0)return '—';
  const m=Math.ceil(left/speed/60);
  return (m>=60?Math.floor(m/60)+'h ':'')+(m%60)+'m';
 }
 if(extTotal){
  const done=extTotal.done||0, tot=extTotal.total||1, pct=Math.min(100,done*100/tot);
  const step=tot>20000?400:200, nTiles=Math.max(1,Math.ceil(tot/step)), doneTiles=Math.floor(done/step);
  const speed=ext?.progress?.speed||0;
  put('source',extBusy?'当前任务总进度':'任务总进度');
  put('tileUnit','每格 '+step+' 局');
  put('count',number(done));put('total',' / '+number(tot)+' 局');
  put('percent',pct.toFixed(1)+'%');$('fill').style.width=pct+'%';
  put('samples',number(extTotal.samples||0));
  const activeStage=stages.find(s=>s.state==='采样中'||s.state==='训练中');
  put('rate',speed?speed.toFixed(2)+' 局/s':'—');
  const frag=document.createDocumentFragment();
  for(let i=0;i<nTiles;i++){
   const e=document.createElement('i');
   e.className=i<doneTiles?'cloud':(extBusy&&i===doneTiles?'doing':'');
   e.title=(i*step+1)+'–'+Math.min(tot,(i+1)*step)+' 局';frag.append(e);
  }
  $('tiles').replaceChildren(frag);
  const stageLeft=activeStage?Math.max(0,activeStage.gamesTotal-activeStage.gamesDone):Math.max(0,tot-done);
  put('eta',extBusy?(speed?fmtEta(Math.max(0,tot-done),speed):'进行中'):'已完成');
  put('current',(extBusy&&ext?.progress?.line)?ext.progress.line:(ext.experiment.dir+(activeStage?' · '+activeStage.name+' '+activeStage.state+(stageLeft?'（本段剩 '+number(stageLeft)+' 局）':''):'')));
 }else if(extProg){
  const done=extProg.done||0, tot=extProg.total||1, pct=Math.min(100,done*100/tot);
  const step=tot>20000?200:100, nTiles=Math.max(1,Math.ceil(tot/step)), doneTiles=Math.floor(done/step);
  const speed=extProg.speed||0;
  put('source','当前任务进度');
  put('tileUnit','每格 '+step+' 局');
  put('count',number(done));put('total',' / '+number(tot)+' 局');
  put('percent',pct.toFixed(1)+'%');$('fill').style.width=pct+'%';
  put('samples',extProg.samples!=null?number(extProg.samples):(ext.experiment?.data?number(ext.experiment.data.samples||0):'—'));
  put('rate',speed?speed.toFixed(2)+' 局/s':'—');
  const frag=document.createDocumentFragment();
  for(let i=0;i<nTiles;i++){
   const e=document.createElement('i');
   e.className=i<doneTiles?'cloud':i===doneTiles?'doing':'';
   e.title=(i*step+1)+'–'+Math.min(tot,(i+1)*step)+' 局';frag.append(e);
  }
  $('tiles').replaceChildren(frag);
  put('eta',speed?fmtEta(Math.max(0,tot-done),speed):'运行中');
  put('current',(extProg.line||ext.phase));
 }else if(extData){
  const g=extData.games||0, parts=Math.floor(g/100);
  put('source','GCS · 采样已完成');
  put('tileUnit','每格 100 局');
  put('count',number(g));put('total',' / '+number(g)+' 局');
  put('percent','100.0%');$('fill').style.width='100%';
  put('samples',number(extData.samples||0));
  put('rate','已完成');
  const frag=document.createDocumentFragment();
  for(let i=0;i<parts;i++){
   const e=document.createElement('i');e.className='cloud';
   e.title=(i*100+1)+'–'+((i+1)*100)+' 局 · 已完成';frag.append(e);
  }
  $('tiles').replaceChildren(frag);
  put('eta','已完成');
  put('current',extBusy?('当前阶段　'+ext.phase):(extData.dim+' 维数据就绪　·　错误 '+((extData.rejects||0)+(extData.deciderErrors||0)+(extData.replayFails||0))));
 }else{
  put('source',cloud?'GCS 已确认':'实例磁盘');
  put('tileUnit','每格 100 局');
  put('count',number(completed.size*100));put('total',' / '+number(d.total)+' 局');
  const pct=completed.size*10000/d.total;put('percent',pct.toFixed(1)+'%');$('fill').style.width=pct+'%';
  put('samples',number(d.batches.reduce((a,b)=>a+b.samples,0)));
  const recent=d.batches.slice(-5), speed=recent.length?recent.length*1e5/recent.reduce((a,b)=>a+b.ms,0):0;
  put('rate',speed?speed.toFixed(2)+' 局/s':'—');
  const frag=document.createDocumentFragment();let left=0;
  for(let i=0;i<d.total;i+=100){
   if(i>=d.config.start&&i<d.config.stop&&!completed.has(i))left+=100;
   const e=document.createElement('i');
   e.className=i===d.active?'doing':remote.has(i)?'cloud':local.has(i)?'local':'';
   e.title=(i+1)+'–'+(i+100)+' 局 · '+(i===d.active?'执行中':remote.has(i)?'已上传':local.has(i)?'本机完成':'待采样');frag.append(e);
  }
  $('tiles').replaceChildren(frag);
  const minutes=Math.ceil(left/speed/60);
  put('eta',!left?'已完成':!speed?'—':(minutes>=60?Math.floor(minutes/60)+'h ':'')+minutes%60+'m');
  put('current',d.active>=0?'当前批次　'+(d.active+1)+' – '+(d.active+100)+' 局':d.engine?'Rust 引擎就绪　·　保留原场面评分':'等待引擎编译');
 }
 put('resources',d.cpu+' vCPU　·　磁盘可用 '+d.free+' GB');
 put('version','数据快照 '+d.snapshot);
 let extEp='';
 if(extBusy&&ext?.experiment?.train){
  const allL=Object.values(ext.experiment.train).flat();
  for(let i=allL.length-1;i>=0;i--){
   const m=allL[i].match(/\[fit\] ep (\d+\/\d+)/);
   if(m){extEp='第 '+m[1]+' 轮';break}
  }
 }
 put('epoch',extEp||(d.epoch?'第 '+d.epoch+' / '+d.config.epochs+' 轮':''));
 const league=d.league||{};
 put('oppCount',d.opponents.length);
 for(const b of $('rosterTools').querySelectorAll('button'))b.disabled=!!d.activeDeck||!!league.busy||extBusy||posting;
 $('fields').disabled=d.busy||league.busy||extBusy;
 document.querySelectorAll('[data-job]').forEach(b=>b.disabled=!!other||d.busy||posting||!!league.busy||extBusy);
 $('cancel').disabled=!d.busy||posting||!!league.busy;
 $('stopLeague').disabled=!league.busy||posting;
 drawLeague(league,d.choices);
 drawMatchups(league.matchups,d.choices);
 const out=$('models');out.replaceChildren();
 const shownModels=(d.models&&d.models.length)?d.models:(ext?.experiment?.models||[]);
 if(!shownModels.length){const e=document.createElement('div');e.className='empty';e.textContent='训练后会自动显示并对照验收。';out.append(e)}
 for(const m of shownModels){
  const row=document.createElement('div'), label=document.createElement('span');
  row.className='model';
  label.textContent=(m.file.includes('/')?m.file+' · ':'')+'留出准确率 '+(m.acc*100).toFixed(2)+'% · 最佳轮次 '+m.epoch+' · 屏蔽 '+m.dropped+' 维';
  row.append(label);
  if(d.models&&d.models.includes(m)){
   const b=document.createElement('button');
   b.textContent='下载';b.title=m.file;b.onclick=async()=>{try{
     const model=await api('model/'+m.file),link=document.createElement('a');
     link.href=URL.createObjectURL(new Blob([JSON.stringify(model)],{type:'application/json'}));link.download=m.file;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),10000);
    }catch(e){notice=e.message}};
   row.append(b);
  }
  out.append(row);
 }
 drawMatrix(d);
 const l=$('log');
 const combinedLogs=(extBusy&&ext?.logs?.length)?ext.logs:((d.logs&&d.logs.length)?d.logs:(ext?.logs||[]));
 const lines=combinedLogs.join('\n');
 if(l.textContent!==lines){l.textContent=lines;l.scrollTop=l.scrollHeight}
}
async function refresh(){
 if(!token){if(!$('login').open)$('login').showModal();return}
 const seq=++generation;
 try{const d=await api('status');if(seq!==generation)return;sessionStorage.setItem('access',token);if($('login').open)$('login').close();draw(d)}
 catch(e){if(seq!==generation)return;$('online').className='doing';put('autherr',e.message);put('phase','连接断开');$('notice').hidden=false;put('notice',e.message)}
}
async function act(job){
 if(posting||!last||last.selected!==selected)return;
 if((job==='stop'||job==='league-stop')&&!confirm('停止当前任务？已完成的分片会保留，未完成批次需重跑。'))return;
 if(!['stop','league-stop','league','rank'].includes(job)&&$('storage').value==='cloud'&&!config().uri){$('uri').reportValidity();return}
 posting=true;notice='';if(last)draw(last);
 try{await api(job,config())}catch(e){notice=e.message}
 finally{posting=false;await refresh()}
}
function changeDeck(key){
 if(posting||!key||key===selected)return;
 selected=key;init=false;notice='';last=null;
 $('fields').disabled=true;$('cancel').disabled=true;
 document.querySelectorAll('[data-job]').forEach(b=>b.disabled=true);
 refresh();
}
$('pick').onchange=()=>changeDeck($('pick').value);
$('return').onclick=()=>changeDeck(last?.activeDeck);
$('params').oninput=hint;
$('params').onsubmit=e=>{e.preventDefault();if(e.submitter)act(e.submitter.dataset.job)};
$('stopLeague').onclick=()=>act('league-stop');
$('cancel').onclick=()=>act('stop');
$('login').oncancel=e=>e.preventDefault();
$('auth').onsubmit=e=>{e.preventDefault();token=$('secret').value.trim();$('secret').value='';refresh()};
refresh();setInterval(()=>{if(!posting&&!$('login').open&&!$('editor').open)refresh()},4000);


function drawMatrix(d){
 const s=d.summary||{},t=s.total||{},b=s.branches||{},m=d.matrix||{};
 const rate=(n,g)=>g?((n||0)*100/g).toFixed(2)+'%':'—';
 put('cycle','第 '+d.cycle+' 轮 · '+(m.previous?'上轮验收 ':'已验收 ')+(m.rows?.length||0)+' / '+d.opponents.length);
 put('audit','原始对局 '+rate(t.wins,t.games)+'　·　反事实分支 '+rate(b.wins,b.samples)+'　·　后手败局中第 9–11 回合结束 '+rate(t.secondLate,t.secondLoss)+'　·　其中对手空场 '+rate(t.emptyFoe,t.secondLate)+'　·　决策及执行错误 '+(t.errors||0));
 put('decision',(m.complete?(m.deployed?'已部署候选':'保留现役'):m.rows?'验收中':'等待验收')+'　·　当前模型 '+d.live);
 const body=document.createDocumentFragment();
 for(const name of ['合计',...d.opponents]){
  const a=name==='合计'?t:s.rows?.[name]||{};
  const v=(name==='合计'?m.total:m.rows?.find(x=>x.name===name))||{};
  const diff=v.games?(v.new-v.old)*100/v.games:0;
  const tr=document.createElement('tr');
  [name,a.games||'—',rate(a.wins,a.games),rate(a.firstWin,a.first),rate(a.secondWin,a.second),
   rate(v.old,v.games),rate(v.new,v.games),v.games?(diff>0?'+':'')+diff.toFixed(2)+' pp':'—',
   rate(v.first,v.games/2),rate(v.second,v.games/2)].forEach((value,i)=>{
    const td=document.createElement('td');td.textContent=value;
    if(i===7&&diff)td.className=diff>0?'good':'bad';
    tr.append(td);
   });
  body.append(tr);
 }
 $('matrix').replaceChildren(body);
}

function drawLeague(l,names){
 const p=l.progress;
 const progress=p&&l.phase==='全池排名'?' · 对阵 '+p.done+'/'+p.total:'';
 put('leagueState',(l.phase||'待启动')+progress+' · 累计完成 '+(l.completed||0)+' 轮'+
  (l.target?' · 当前 '+names[l.target]+' · 本次剩余 '+l.remaining+' 轮':l.next?' · 下一套 '+names[l.next]:'')+
  (l.error?' · '+l.error:''));
 const rows=document.createDocumentFragment();
 for(const r of l.board||[]){
  const tr=document.createElement('tr');
  const pct=n=>(n*100/r.games).toFixed(2)+'%';
  const state=l.skipped?.[r.key]?'已跳过':r.key===l.target?'训练中':r.key===l.next?'下一套':'参赛';
  [names[r.key],r.games,pct(r.wins),pct(r.first*2),pct(r.second*2),state].forEach(x=>{
   const td=document.createElement('td');td.textContent=x;tr.append(td);
  });rows.append(tr);
 }
 $('ranking').replaceChildren(rows);
 const a=l.latest;
 if(!a){put('diagnosis','');return}
 const lines=a.reports.map((v,i)=>'第 '+(i+1)+' 次 · '+(v.problems.join('、')||'检查通过')+
  (v.missing.length?' · '+v.missing.map(k=>({ 'x.myFusionKindCount':'融合种类数','x.myExperimentEnterCount':'实验体入场次数' })[k]||k).join(', '):'')+
  ' · 新旧胜局差 '+v.delta+' · 最弱对局 '+v.weak.map(x=>x.name+' '+x.wins+'/'+x.games).join('，'));
 put('diagnosis',names[a.key]+' · '+(l.skipped[a.key]?'暂按当前构筑强度跳过':'保留训练资格')+'。'+lines.join('。'));
}

let draft;
function renderCards(){
 const {cards,counts}=draft;
 const total=Object.values(counts).reduce((n,x)=>n+x,0);
 put('deckSize','已选 '+total+' / 40');
 $('saveDeck').disabled=posting||total!==40||!$('deckName').value.trim();
 const query=$('cardSearch').value.trim().toLowerCase();
 for(const id of ['available','included']){
  const frag=document.createDocumentFragment();
  for(const c of cards){
   const n=counts[c.id]||0;
   if(id==='included'?!n:![c.name.toLowerCase(),c.id,c.cost+'费'].some(t=>t.includes(query)))continue;
   const row=document.createElement('div');row.className='cardline';
   const label=document.createElement('span');label.textContent=c.cost+'费 · '+c.name;row.append(label);
   for(const delta of [-1,0,1]){
    const el=document.createElement(delta?'button':'b');
    el.textContent=delta===1?'＋':delta?'−':String(n);
    if(delta){
     el.disabled=delta===1?n>=c.limit||total>=40:!n;
     el.setAttribute('aria-label',(delta===1?'增加':'减少')+c.name);
     el.onclick=()=>{if(n+delta)counts[c.id]=n+delta;else delete counts[c.id];renderCards()};
    }
    row.append(el);
   }
   frag.append(row);
  }
  $(id).replaceChildren(frag.childNodes.length?frag:'没有匹配的卡牌');
 }
}
async function commitRoster(body){
 if(posting)return;
 posting=true;++generation;
 $('saveDeck').disabled=true;
 try{
  const result=await api('roster',body);
  $('editor').close();selected=result.selected;init=false;notice='';last=null;
 }catch(e){if($('editor').open)put('editError',e.message);else alert(e.message)}
 finally{posting=false;if($('editor').open)renderCards();else refresh()}
}
async function editRoster(action){
 if(posting||!last||last.selected!==selected)return;
 const key=selected;
 try{
  const {deck,cards,revision}=await api('roster');
  if(selected!==key)return;
  if(action==='remove'){
   if(confirm('将「'+deck.name+'」移出循环并重建其余卡组的对阵？旧数据和模型将保留。'))await commitRoster({action,revision});
   return;
  }
  draft={action,revision,counts:Object.fromEntries(deck.cards.map(c=>[c.id,c.count])),
   cards:cards.filter(c=>[deck.class,'中立'].includes(c.cls)).sort((a,b)=>a.cost-b.cost||a.id.localeCompare(b.id))};
  put('editorTitle',(action==='add'?'新增卡组':'编辑卡组')+' · '+deck.class);
  put('inherit',action==='add'?'以「'+deck.name+'」为模板，继承职业、留牌与初始模型，后续独立训练。切换职业请先选择对应卡组。':'沿用当前职业、留牌配置和初始模型。');
  $('deckName').value=deck.name+(action==='add'?' 副本':'');
  $('cardSearch').value='';put('editError','');renderCards();$('editor').showModal();
 }catch(e){alert(e.message)}
}
$('addDeck').onclick=()=>editRoster('add');
$('editDeck').onclick=()=>editRoster('edit');
$('removeDeck').onclick=()=>editRoster('remove');
$('closeEditor').onclick=()=>$('editor').close();
$('cardSearch').oninput=renderCards;
$('deckName').oninput=renderCards;
$('emptyDeck').onclick=()=>{draft.counts={};renderCards()};
$('saveDeck').onclick=()=>commitRoster({action:draft.action,revision:draft.revision,counts:draft.counts,name:$('deckName').value.trim()});

let matrixStamp='';
function drawMatchups(m,names){
 const stamp=JSON.stringify([names,m?.signature,m?.previous,m?.timestamp,selected]);
 if(matrixStamp===stamp)return;
 matrixStamp=stamp;
 const rows=m?.rows||{},keys=Object.keys(names);
 const table=$('matchups');table.replaceChildren();
 const header=table.createTHead().insertRow(),body=table.createTBody();
 function heading(row,label,scope){
  const h=document.createElement('th');h.scope=scope;h.textContent=label;row.append(h);return h;
 }
 heading(header,'我方 ↓  /  对手 →','col');
 for(const k of keys)heading(header,names[k],'col');
 let initial='',complete=0;
 for(const a of keys){
  const row=body.insertRow(), label=heading(row,names[a],'row');
  if(a===selected)label.className='chosen';
  const rates=[];
  for(const b of keys){
   const cell=row.insertCell(),pair=rows[a]?.[b];
   if(a===b||!pair?.[1]){
    cell.textContent=a===b?'—':'·';cell.className='noGame';continue;
   }
   const [wins,n]=pair,pct=wins*100/n;
   const reverse=rows[b]?.[a];
   const draws=reverse?.[1]===n?n-wins-reverse[0]:null;
   const text=Number(pct.toFixed(1))+'%';
   const desc=names[a]+' 对 '+names[b]+'　'+text+'　'+wins+' 胜 / '+n+' 局'+(draws!==null?'，其中 '+draws+' 局平局':'');
   cell.textContent=text;cell.title=desc;cell.tabIndex=0;cell.setAttribute('aria-label',desc);
   cell.onmouseenter=cell.onfocus=cell.onclick=()=>put('matchDetail',desc);
   cell.className=pct>=60?'strong':pct>50?'good':pct===50?'even':pct>40?'weak':'bad';
   complete++;rates.push({pct,key:b,text});
  }
  if(a===selected&&rates.length){
   rates.sort((x,y)=>y.pct-x.pct);
   const fmt=r=>names[r.key]+' '+r.text;
   const group=rs=>rs.slice(0,3).map(fmt).join('、')||'暂无';
   initial=names[a]+'　优势对局　'+group(rates.filter(r=>r.pct>50))+'　｜　劣势对局　'+group(rates.reverse().filter(r=>r.pct<50));
  }
 }
 put('matchDetail',initial||'选择或悬停单元格查看胜场和局数。');
 put('matchSource',complete?'第 '+m.number+' 次排名 · '+new Date(m.timestamp*1000).toLocaleString('zh-CN')+' · '+complete/2+' 组对阵'+(m.previous?' · 历史模型，请更新矩阵':''):'暂无可用对局，请点击仅更新矩阵。');
}

$('rankOnly').onclick=()=>act('rank');

function drawExternal(ext){
 const panel=$('externalPanel');
 if(!ext){panel.hidden=true;return}
 panel.hidden=false;
 const exp=ext.experiment;
 put('extTitle',exp?('任务总览 · '+exp.dir):'当前任务');
 put('extBadge',ext.phase);
 $('extBadge').className='badge'+(ext.busy?' busy':'');
 const parts=[];
 if(ext.busy&&ext.units?.length)parts.push(ext.units.map(u=>u.unit).join('、'));
 if(exp?.totalProgress){
  const tp=exp.totalProgress;
  parts.push('总计 '+number(tp.done)+' / '+number(tp.total)+' 局 · '+number(tp.samples)+' 行样本');
 }else if(exp?.data){
  const dd=exp.data;
  parts.push('数据 '+number(dd.games||0)+' 局 · '+number(dd.samples||0)+' 行 · '+dd.dim+' 维 · 胜/负/平 '+(dd.wins||0)+'/'+(dd.losses||0)+'/'+(dd.draws||0)+' · 错误 '+((dd.rejects||0)+(dd.deciderErrors||0)+(dd.replayFails||0)));
 }
 put('extDesc',parts.join('　|　')||'任务运行中');
 const tr=$('extTrain');tr.replaceChildren();
 if(exp?.stages?.length){
  for(const s of exp.stages){
   const box=document.createElement('div');box.className='ext-box';
   const title=document.createElement('strong');title.textContent=s.name+' · '+s.state;
   const pct=s.gamesTotal?Math.min(100,s.gamesDone*100/s.gamesTotal).toFixed(1):'0.0';
   const info=document.createElement('div');info.className='ext-lines';
   info.textContent='采样 '+number(s.gamesDone)+'/'+number(s.gamesTotal)+' ('+pct+'%) · 样本 '+number(s.samples||0)+' · 模型 '+(s.models?.length||0)+' 个';
   box.append(title,info);tr.append(box);
  }
 }else if(exp?.train){
  for(const [arm,lines] of Object.entries(exp.train)){
   const box=document.createElement('div');box.className='ext-box';
   const title=document.createElement('strong');title.textContent='训练 · '+arm;
   const body=document.createElement('div');body.className='ext-lines';body.textContent=lines.join('\n');
   box.append(title,body);tr.append(box);
  }
 }
 const ev=$('extEval');ev.replaceChildren();
 if(exp?.eval){
  const e=exp.eval,arms=e.arms||[],tbl=document.createElement('table');
  const th=tbl.createTHead().insertRow(),tb=tbl.createTBody();
  ['模型','核心/主流','总胜场','均值耗时(ms)','P95(ms)'].forEach(s=>{
   const c=document.createElement('th');c.textContent=s;th.append(c);
  });
  arms.forEach((a,i)=>{
   const r=tb.insertRow(),lat=e.latency?.[a]||{};
   const mainVal=e.core7_gw?.[a]??e.main8?.[a]??e.t1_4?.[a]??'—';
   const rawW=Array.isArray(e.rawWins)?e.rawWins[i]:e.rawWins?.[a];
   [a,mainVal+'%',(rawW??'—')+'/'+e.gamesPerArm,lat.meanMs??'—',lat.p95Ms??'—'].forEach(v=>{
    const c=document.createElement('td');c.textContent=v;r.append(c);
   });
  });
  ev.append(tbl);
 }
 const log=$('extLog');
 log.hidden=true;log.textContent='';
}
