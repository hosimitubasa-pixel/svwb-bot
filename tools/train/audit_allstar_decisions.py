import gzip,json,collections,pathlib
root=pathlib.Path('logs/traces/allstar-261215')
counts=collections.defaultdict(collections.Counter)
cases=[]
for line in gzip.open(root/'test-games.jsonl.gz','rb'):
 row=json.loads(line)
 for g in row['records'][1]['games']:
  k=row['class']; lost=g['winner']=='opponent';c=counts[k];c['games']+=1;c['lost']+=lost
  ds=[d for d in g['decisions'] if d['side']=='me']
  if not ds: continue
  ends=[];seen=set()
  for n,d in enumerate(ds):
   b=d['before'];a=b['actor'];f=b['foe'];ch=d['chosen'];acts=d['legal']
   attacks=[v for v in acts if v['type']=='ATTACK']
   face=[v for v in attacks if v['targetKind']=='LEADER']
   dmg=sum(a['board'][v['attackerIndex']][2] for v in face)
   turn=d['turn']
   def flag(key):
    if key in seen:return
    seen.add(key);c[key]+=1;c[key+'Lost']+=lost
    if lost: cases.append([key,k,row['seed'],g['seat'],turn,n,dmg,f['hp'],ch])
   if lost and dmg>=f['hp']>0:
    flag('faceSum')
    if any(a['board'][v['attackerIndex']][2]>=f['hp'] for v in face):flag('one')
   if ch['type']=='END_TURN':
    ends.append(d)
    if face:flag('skipFace')
    if attacks:flag('skipAttack')
    if any(v['type']=='PLAY_CARD' for v in acts):flag('skipPlay')
    if any(v['type']=='EVOLVE' for v in acts):flag('skipEvo')
    if lost and n==len(ds)-1 and sum(u[2] for u in f['board'])>=a['hp']>0 and (attacks or len(acts)>1):flag('risk')
  if ends:
   last=ends[-1]['before']['actor']
   if lost and ends[-1]['turn']>=8 and last['sep']>0:flag('unusedSep')
   if lost and ends[-1]['turn']>=8 and last['ep']>0:flag('unusedEp')
print(dict(counts))
(root/'decision-scan.json').write_text(json.dumps(dict(counts=counts,cases=cases),ensure_ascii=False),'utf8')
import gzip,json,pathlib,collections
root=pathlib.Path("logs/traces/allstar-261215")
by=collections.defaultdict(dict)
for kind,k,seed,seat,t,n,*_ in json.loads((root/"decision-scan.json").read_text("utf8"))["cases"]:
 if kind in ("faceSum","one","risk","skipEvo","skipFace"):by[seed,seat][kind]=n
with (root/"audit-input.jsonl").open("w",encoding="utf8") as out:
 for j,line in enumerate(gzip.open(root/"test-games.jsonl.gz","rb")):
  seed=471215000+7*j
  if not any((seed,s)in by for s in ("first","second")):continue
  row=json.loads(line);assert seed==row["seed"]
  rec=row["records"][1]
  for g in rec["games"]:
   flags=by.get((seed,g["seat"]))
   if not flags:continue
   ds=[d for d in g['decisions'] if d["side"]=="me"]
   if g['winner']!='opponent':continue
   states={i:ds[i]["before"] for i in set(flags.values())}
   out.write(json.dumps(dict(seed=seed,cls=row['class'],opp=row["opp"],seat=g["seat"],targets=flags,states=states,actions=[d["chosen"] for d in ds],mine=rec["draft"]["deck"],enemy=row["opponent"]["deck"]),ensure_ascii=False)+"\n")
# Run the Rust verifier after generating inputs.
import subprocess
subprocess.run(["cargo","run","--offline","--manifest-path","native/cardbot-core/Cargo.toml","--example","audit_allstar_decisions","--",str(root)],check=True)
import csv,json,pathlib
root=pathlib.Path("logs/traces/allstar-261215")
rep=[json.loads(l) for l in open(root/'audit-replay.jsonl',encoding='utf8')]
def get(r,t):return r['checks'].get(str(r['targets'].get(t)),{})
names={c["id"]:c["name"] for c in json.load(open("data/cards/sv-cards.json",encoding="utf8"))}
cls=["中立","精灵","皇家","巫师","龙族","梦魇","主教","复仇者"]
states={(r['seed'],r['seat']):r for r in map(json.loads,open(root/'audit-input.jsonl',encoding='utf8'))}
def describe(a,b):
 if not a:return ''
 def unit(s,i):return b[s]['board'][i][0]
 t=a["type"]
 if t=="ATTACK":return unit("actor",a['attackerIndex'])+"攻击"+("主战者" if a['targetKind']=="LEADER" else unit("foe",a["targetIndex"]))
 if t=="PLAY_CARD":return "打出"+b['hand'][a['handIndex']][0]
 if t=="EVOLVE":return ("超进化" if a['mode']=="super" else "进化")+unit("actor",a["attackerIndex"])
 if t=="ACTIVATE":return '启动'+b['actor']['amulets'][a['amuletIndex']][0]
 return {"END_TURN":"结束回合","USE_EXTRA_PP":"使用额外费用"}.get(t,t)
def outcome(s):return {"me":"胜","opponent":"负","draw":"平","":""}.get(s,s)
with (root/'决策复核.csv').open("w",encoding="utf-8-sig",newline="") as f:
 w=csv.writer(f)
 w.writerow(["职业","对手","选牌种子","先后手","回合","检查项","我方血","敌方血","原操作","原策略重放","可行替代","替代分支","仅用可见信息的操作","可见信息分支"])
 for r in rep:
  row=states[r['seed'],r['seat']]
  for flag in ['faceSum','risk']:
   d=get(r,flag)
   if not d or not (d['lethal'] or d['survive'] or d['threat']):continue
   b=row['states'][str(r['targets'][flag])]
   t=d['threat'] or {}
   line=[cls[r['class']],cls[row['opp']],r['seed'],{'first':'先','second':'后'}[r['seat']],d['turn'],'可直接斩杀' if flag=='faceSum' else '结束回合遇斩',b['actor']['hp'],b['foe']['hp'],describe(d['chosen'],b)]
   if flag=='faceSum':line.extend([outcome(d['original']),' → '.join(d['lethal']),'胜','启用斩杀检查',outcome(d['planned'])])
   else:line.extend(['负',describe(d['survive'],b),outcome(d['outcome']),describe(t.get('action'),b) or '结束回合',outcome(t.get('result','opponent'))])
   w.writerow(line)

