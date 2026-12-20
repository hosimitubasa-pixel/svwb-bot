"""Persistent weakest-first orchestration. All match decisions run in cardbot-core."""
import math, os, signal, subprocess, sys, threading, time
from pathlib import Path
from gcp_eval import production, read, save
from gcp_rank import ROOT, signature, identities, matchups

COMMON=set('x.myHp x.oppHp x.isSecond x.myBoardCount x.oppBoardCount x.myHandCount x.oppHandCount x.turn x.maxResource x.epRemaining x.sepRemaining x.extraPpLeft x.oppExpectedBurst x.oppHiddenLethalProb'.split())
MECHANICS={
    'comboelf':['x.myCombo','x.myDeckBuffCount'], 'hangedelf':['x.myCombo'],
    'tempoelf':['x.myCombo'], 'artifact':['x.myArtifactTypes'],
    'lala4':['x.mySigil','x.earthRiteFired'], 'lalaevidence':['x.mySigil','x.earthRiteFired','x.myEvidenceStack'],
    'ctrlroyal':['x.myEvidenceStack'],'evidenceroyal2':['x.myEvidenceStack'],
    'evidenceroyal3':['x.myEvidenceStack'],'evobishop':['x.myEvolvedTotal'],
    'rabbit':['x.myAmuletCount'],'rabbit1':['x.myAmuletCount'],
    'midnm':['x.myShadow','x.myLastWordsCount'],'aggronm':['x.myShadow'],
    'facedragon':['x.myStormHandAtk'],'gilvadragon':['x.myStormHandAtk'],
    'rampage':['x.myFusionKindCount'],'sephie':['x.myExperimentEnterCount']
}

def diagnose(key,home):
    matrix=read(home/'matrix.json')
    model=read(home/'models'/matrix['candidate'])
    summary=read(home/'stats.json')
    t=model['train']
    c=t.get('validationLoss',[])
    valid=len(c)==t['epochs'] and len(c)>=30 and all(math.isfinite(v) and v>0 for v in c)
    gain=1-min(c)/min(c[:-15]) if valid else None
    required=COMMON.union(MECHANICS.get(key,[]))
    missing=sorted(required-(set(model['names'])-set(model['dropped'])))
    pairs=t.get('oppositePairs',0)
    alias=t.get('identicalOppositePairs',0)/pairs if pairs else None
    problems=[]
    if not valid or gain>=0.002 or (valid and sum(c[-5:])/5>min(c)*1.02):
        problems.append('验证损失未稳定或缺失曲线')
    if missing or len(set(model['names']))!=93:
        problems.append('关键特征缺失或被屏蔽')
    if pairs<500 or alias is None or alias>=0.01 or not t.get('heldOutPairs'):
        problems.append('留出集信息不足或特征相同但结果相反的分支过多')
    total=summary['total']
    if (total.get('errors') or total.get('games')!=t['games'] or not matrix['complete']
            or not matrix['rows'] or len(matrix['rows'])*1000!=total['games'] or matrix['total']['games']!=len(matrix['rows'])*100):
        problems.append('对局错误或数据不完整')
    if not math.isfinite(t['holdAcc']) or t['holdAcc']<=0.5:
        problems.append('留出集预测未优于随机')
    if matrix['deployed']:
        problems.append('候选仍有实战提升')
    weak=sorted(matrix['rows'],key=lambda r:r['new'])[:3]
    return dict(problems=problems,missing=missing,lossGain=gain,alias=alias,
                pairs=pairs,accuracy=t['holdAcc'],bestEpoch=t['bestEpoch'],
                weak=[dict(name=r['name'],wins=r['new'],games=r['games']) for r in weak],
                sample=total,delta=matrix['total']['new']-matrix['total']['old'])

def choose(state,board):
    excluded=state['skipped']
    eligible=[r for r in board if r['key'] not in excluded]
    if not eligible:
        return None
    key=eligible[0]['key']
    last=state['history'][-2:]
    if len(last)==2 and all(h['key']==key for h in last) and last[0]['home']!=last[1]['home']:
        if 'diagnosis' not in last[-1]:
            reports=[diagnose(key,Path(h['home'])) for h in last]
            last[-1]['diagnosis']=reports
        reports=last[-1]['diagnosis']
        if all(not r['problems'] for r in reports):
            excluded[key]=len(state['history'])
            return eligible[1]['key'] if len(eligible)>1 else None
    return key

class League:
    def __init__(self,lock,sessions,advance,base):
        ROOT.mkdir(exist_ok=True,parents=True)
        self.lock,self.sessions,self.advance,self.base=lock,sessions,advance,base
        revision=read('decks.json').get('revision') if Path('decks.json').exists() else None
        self.file=ROOT/(f'state-{revision}.json' if revision else 'state.json')
        self.state=read(self.file) if self.file.exists() else dict(history=[],skipped={},phase='待启动',busy=False)
        self.identities=identities(read('decks.json')['decks']) if Path('decks.json').exists() else {}
        self.cancel=threading.Event()
        if self.state['busy']:
            self.update(busy=False,phase='已中断，可继续')
        self.proc=None

    def update(self,**kw):
        with self.lock:
            self.state.update(kw)
            save(self.file,self.state)

    def status(self):
        with self.lock:
            s=self.state
            v={k:v for k,v in s.items() if k not in ('history','board')}
            v['board']=[{k:r[k] for k in ('key','wins','games','first','second')} for r in s.get('board',[])]
            v['matchups']=matchups(self.identities,production()['models']) if self.identities else {}
            v['completed']=len(s['history'])
            v['latest']=next((dict(key=h['key'],reports=h['diagnosis']) for h in reversed(s['history']) if 'diagnosis' in h),None)
            if (ROOT/'progress.json').exists():
                v['progress']=read(ROOT/'progress.json')
            return v

    def start(self,body,rank_only=False):
        if self.state['busy'] or any(s.state['busy'] for s in self.sessions.values()):
            raise ValueError('已有运行中的任务')
        for k,limit in [('threads',os.cpu_count() or 1),('epochs',300),('rounds',20)]:
            if type(body.get(k))!=int or not 1<=body[k]<=limit:
                raise ValueError('无效参数 '+k)
        self.cancel.clear()
        if rank_only and self.state.get('pending'):
            raise ValueError('请先完成上次暂停的全池任务')
        self.update(busy=True,remaining=0 if rank_only else body['rounds'],phase='准备排名',error='')
        threading.Thread(target=self.work,args=(dict(body,_matrixOnly=rank_only),),daemon=True).start()

    def stop(self):
        if not self.state['busy']:
            return
        self.cancel.set()
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid,signal.SIGTERM)
        for s in self.sessions.values():
            if s.state['busy']:
                s.start('stop',{})

    def check(self):
        if self.cancel.is_set():
            raise InterruptedError()

    def rank(self,number,threads):
        self.update(phase='全池排名',target=None)
        mark=signature()
        f=ROOT/f'rank-{number}-{mark[:16]}'/'rank.json'
        if not f.exists():
            with self.lock:
                self.check()
                self.proc=subprocess.Popen([sys.executable,'tools/train/gcp_rank.py',str(number),str(threads)],
                                           start_new_session=True)
            rc=self.proc.wait()
            self.proc=None
            self.check()
            if rc:
                raise RuntimeError('排名失败，请检查服务日志')
        doc=read(f)
        if doc['signature']!=mark or {r['key'] for r in doc['rows']}!=set(self.sessions) or any(r['games']!=100*(len(self.sessions)-1) for r in doc['rows']):
            raise ValueError('排名不完整或模型版本变化')
        return doc['rows']

    def work(self,body):
        s=self.state
        try:
            while True:
                self.check()
                hist=s['history']
                pending=s.get('pending')
                if not pending:
                    board=self.rank(len(hist)+1,body['threads'])
                    with self.lock:
                        self.check()
                        key=choose(s,board) if s['remaining'] or not body.get('_matrixOnly') else None
                        self.update(board=board,next=key)
                    if not key or not s['remaining']:
                        break
                else:
                    key=pending['key']
                with self.lock:
                    self.check()
                    old=self.sessions[key]
                    count=len(read(old.request)['tasks'])
                    uri=(self.base+'/'+key+'-'+old.snapshot[:12]) if self.base else ''
                    cfg=dict(threads=body['threads'],epochs=body['epochs'],rounds=1,start=0,stop=count,
                             uri=old.state['config']['uri'] or uri)
                    if hist and hist[-1]['key']==key and hist[-1].get('diagnosis'):
                        last=hist[-1]['diagnosis'][-1]
                        if last['lossGain'] is None or last['lossGain']>=0.002:
                            cfg['epochs']=min(300,max(40,body['epochs']*3//2))
                    if pending:
                        cfg['epochs']=old.state['config']['epochs']
                        if str(old.home)!=pending['home']:
                            raise ValueError('续跑快照变更，需复查')
                        if not (old.home/'matrix.json').exists() or not read(old.home/'matrix.json')['complete']:
                            old.start('pipeline',cfg)
                    else:
                        # Never mix a previously sampled roster with the current production map.
                        frozen=read(old.request).get('roundConfig',read('config.json'))
                        if (old.home/'matrix.json').exists() or frozen!=production() or any((old.home/'models').glob('model-*.json')):
                            self.advance(key,cfg,1)
                        else:
                            old.start('pipeline',cfg)
                    current=self.sessions[key]
                    self.update(phase='采样、训练与验收',target=key,pending=dict(key=key,home=str(current.home)))
                while current.state['busy']:
                    time.sleep(2)
                self.check()
                if current.state['phase']!='已完成':
                    raise RuntimeError(current.state['error'] or current.state['phase'])
                m=read(current.home/'matrix.json')
                if not m['complete']:
                    raise RuntimeError('验收未完成')
                with self.lock:
                    hist.append(dict(key=key,home=str(current.home),deployed=m['deployed'],total=m['total']))
                    self.update(pending=None,remaining=s['remaining']-1)
            self.update(phase='矩阵已更新' if body.get('_matrixOnly') else ('本次完成' if key else '已无待训练卡组'))
        except InterruptedError:
            self.update(phase='已停止')
        except Exception as exc:
            self.update(phase='失败',error=str(exc)[:400])
        finally:
            self.update(busy=False,target=None)
