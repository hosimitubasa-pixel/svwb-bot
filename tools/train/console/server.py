"""Loopback-only control service. Run in the extracted worker root."""
import os, sys, time, json, threading, secrets, subprocess, signal, re, hashlib
import shutil, socket, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from gcp_progress import FEATURES
from roster import prepare, catalog
from gcp_league import League
from gcp_eval import read, save, production
from gcp_store import bucket_path, snapshot_id, publish

os.umask(0o077)
ROOT = Path.cwd()
BIN = Path(os.environ.get('CARDBOT_BIN','native/cardbot-core/target/release/cardbot-core')).resolve()
CPU = os.cpu_count() or 1
PORT = int(os.environ.get('PORT','8787'))
token_path = Path('.console-token')
if not token_path.exists():
    token_path.write_text(secrets.token_urlsafe(32))
token_path.chmod(0o600)
TOKEN = token_path.read_text().strip()

def create_session(key,request_file,base_uri):
    raw = Path(request_file).read_bytes()
    req = json.loads(raw)
    snapshot = snapshot_id(raw)
    tasks = req['tasks']
    N = len(tasks)
    assert N and N % 100 == 0 and [t['gameIdx'] for t in tasks] == list(range(N))
    HOME = Path('runs') / snapshot[:16]
    LOCAL = HOME / 'parts'
    MODELS = HOME / 'models'
    for path in [LOCAL, MODELS]:
        path.mkdir(parents=True,exist_ok=True)
    cycle=req.get('cycle',1)
    if 'roundConfig' in req:
        save(HOME/'frozen.json',req['roundConfig'])
    lock = threading.RLock()
    stop = threading.Event()
    current = None
    statefile = HOME/'state.json'
    state = dict(phase='就绪',busy=False,active=-1,epoch=0,job='',error='',remote=[],message='',
                 config=dict(uri=(base_uri+'/'+key+'-'+snapshot[:12]) if base_uri else '',threads=max(1,min(28,CPU-2)),start=0,stop=N,epochs=85))
    if statefile.exists():
        state.update(json.loads(statefile.read_text()))
        if state['busy']:
            state.update(phase='已中断',busy=False,active=-1,message='服务已重启，点击采样可继续未完成的批次')
    logfile = HOME/'events.log'
    def update(**changes):
        with lock:
            state.update(changes)
            tmp=statefile.with_suffix('.tmp')
            tmp.write_text(json.dumps(state,ensure_ascii=False))
            tmp.replace(statefile)

    def log(msg):
        with lock, logfile.open('a',encoding='utf8') as f:
            f.write(time.strftime('%H:%M:%S', time.gmtime())+'  '+str(msg).strip()[:800]+'\n')

    def settings(payload):
        c={k:payload[k] for k in ['threads','start','stop','epochs','uri']}
        if any(type(c[k])!=int for k in ('threads','start','stop','epochs')):
            raise ValueError('输入应为整数')
        if not 1<=c['threads']<=CPU or not 1<=c['epochs']<=300:
            raise ValueError('线程数或训练轮次超出范围')
        if not 0<=c['start']<c['stop']<=N or c['start']%100 or c['stop']%100:
            raise ValueError('起止编号必须是 100 的倍数，终点不包含在内')
        if c['uri'] and not re.fullmatch(r'gs://[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]/[a-zA-Z0-9_/-]{1,160}',c['uri']):
            raise ValueError('请填写 gs://桶名/实验目录，或留空使用实例磁盘')
        c['uri']=c['uri'].rstrip('/')
        if c['uri'] and any(k != key and a.state['config']['uri']==c['uri'] for k,a in sessions.items()):
            raise ValueError('该 GCS 目录已绑定其他卡组，请使用独立目录')
        return c

    def records():
        return {int(f.name.split('.')[0]):json.loads(f.read_bytes()) for f in LOCAL.glob('*.ok.json')}

    def status():
        with lock:
            doc=dict(state)
            if logfile.exists():
                with logfile.open('rb') as f:
                    f.seek(max(0,logfile.stat().st_size-12000))
                    doc['logs']=f.read().decode('utf8','replace').splitlines()[-60:]
        models=[]
        for p in sorted(MODELS.glob('model-*.json'),reverse=True)[:10]:
            m=json.loads(p.read_bytes())
            models.append(dict(file=p.name,acc=m['train']['holdAcc'],epoch=m['train']['bestEpoch'],
                               dropped=len(m['dropped']),games=m['train']['games']))
        batches=records()
        matrix=HOME/'matrix.json'
        stats=HOME/'stats.json'
        previous=req.get('previous')
        doc.update(cycle=cycle,matrix=read(matrix) if matrix.exists() else (
                   dict(read(Path(previous)/'matrix.json'),previous=True) if previous else None),
                   summary=read(stats) if stats.exists() else None,
                   live=production()['models'][req['myDecider']['modelKey']])
        doc.update(cpu=CPU,total=N,host=socket.gethostname(),deck=req['myDeck']['name'],snapshot=snapshot[:12],
                   engine=BIN.is_file(),free=round(shutil.disk_usage(ROOT).free/2**30,1),
                   opponents=list(dict.fromkeys(t['oppName'] for t in tasks)),
                   batches=[dict(i=i,ms=v['stats']['elapsedMs'],samples=v['stats']['samples'])
                            for i,v in sorted(batches.items())],models=models)
        return doc

    class Interrupted(Exception):
        pass

    def check_stop():
        if stop.is_set():
            raise Interrupted()

    def run(cmd,env):
        nonlocal current
        with lock:
            check_stop()
            current = subprocess.Popen(cmd,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                                       text=True,errors='replace',start_new_session=True)
            p=current
        tail=''
        try:
            for line in p.stdout:
                tail=line.strip()
                log(tail)
                match=re.search(r'\[fit\] ep (\d+)/',line)
                if match:
                    update(epoch=int(match[1]))
            rc=p.wait()
            check_stop()
            if rc:
                raise RuntimeError(tail or f'进程退出码 {rc}')
        finally:
            with lock:
                current=None

    def remote_shards(uri):
        bucket,prefix=bucket_path(uri)
        seen=[]
        for obj in bucket.list_blobs(prefix=prefix+'/train/',timeout=20):
            if not re.fullmatch(r'\d+\.zip',obj.name.rsplit('/',1)[1]):
                continue
            i=int(obj.name.rsplit('/',1)[1][:-4])
            if (obj.metadata or {}).get('snapshot')!=snapshot or i%100 or i>=N:
                raise ValueError('云端存在不同版本的分片，请使用新的实验目录')
            seen.append(i)
        update(remote=sorted(seen))
        return set(seen)

    def verify_local(i):
        part=LOCAL/str(i)
        r=json.loads(part.with_suffix('.ok.json').read_bytes())
        if r['tasks']!=tasks[i:i+100]:
            raise ValueError(f'批次 {i} 赛程不匹配')
        for ext in ('.json','.x.f32','.y.f32','.battles.json.gz'):
            if hashlib.sha256(Path(str(part)+ext).read_bytes()).hexdigest()!=r['sha256'][ext]:
                raise ValueError(f'批次 {i} 校验失败 {ext}')
        return r

    def merge():
        prefix=HOME/'data'
        parts=records()
        if len(parts)!=N//100:
            raise ValueError(f'本机只完成 {len(parts)*100}/{N} 局，多机训练请使用 GCS')
        meta=None
        with open(str(prefix)+'.x.f32','wb') as x,open(str(prefix)+'.y.f32','wb') as y:
            for i in range(0,N,100):
                check_stop()
                verify_local(i)
                m=json.loads((LOCAL/f'{i}.json').read_bytes())
                if (m['dim']!=93 or m['unifiedBoard'] or m['games']!=100 or
                        any(m[k] for k in ('rejects','replayFails','deciderErrors'))):
                    raise ValueError(f'无效分片 {i}')
                if meta is None:
                    meta=m.copy()
                else:
                    if meta['names']!=m['names']:
                        raise ValueError('特征顺序不一致')
                    for k in ['games','samples','wins','losses','draws','validGroups','noInfoGroups']:
                        meta[k]+=m[k]
                for ext,file in [('x',x),('y',y)]:
                    with (LOCAL/f'{i}.{ext}.f32').open('rb') as src:
                        shutil.copyfileobj(src,file)
        prefix.with_suffix('.json').write_text(json.dumps(meta))
        return str(prefix)

    def train(c,env):
        uri=c['uri']
        update(phase='校验数据',active=-1,epoch=0)
        if uri:
            if len(remote_shards(uri))!=N//100:
                raise ValueError('GCS 分片未齐，其他实例完成后再点训练')
            source=uri
        else:
            source=merge()
        check_stop()
        update(phase='训练中')
        name=time.strftime('model-%Y%m%d-%H%M%S',time.gmtime())+'.json'
        tmp=MODELS/'candidate.tmp'
        cmd=[sys.executable,'-u','tools/train/tmp_fit_pw_mlp.py','--src',source,'--out',str(tmp),
             '--layers','128,128,64','--act','silu','--residual','--dropout','0.10','--cosine',
             '--epochs',str(c['epochs']),'--lr','0.002','--wd','2e-4','--loss','hybrid',
             '--hybrid-pw-w','0.6','--reg-scale','100','--reg-hp','0.02','--seed',str(16+cycle),
             '--feature-mask','auto','--deck-name',req['myDeck']['name']]
        if uri:
            cmd+=['--gcs-games',str(N)]
        for key in ('OMP_NUM_THREADS','MKL_NUM_THREADS','TORCH_NUM_THREADS'):
            env[key]=str(min(c['threads'],12))
        run(cmd,env)
        model=json.loads(tmp.read_bytes())
        if len(model['names'])!=93 or model['unifiedBoard'] or model['train']['games']!=N:
            raise ValueError('候选模型校验失败')
        tmp.replace(MODELS/name)
        log('已保存候选 '+name+'，未替换现役模型')
        if uri:
            bucket,prefix=bucket_path(uri)
            bucket.blob(prefix+'/models/'+name).upload_from_filename(str(MODELS/name),if_generation_match=0)
            log('候选已上传 GCS')

        return MODELS/name

    def evaluate_model(c,env,candidate):
        update(phase='对照验收',active=-1)
        run([sys.executable,'-u','tools/train/gcp_eval.py',request_file,str(candidate),
             str(c['threads']),c['uri']],env)

    def work(job,c,rounds):
        try:
            env=dict(os.environ,PYTHONUNBUFFERED='1',CARDBOT_REQUEST=request_file)
            env.pop('CARDBOT_GCS',None)
            uri=c['uri']
            remote=remote_shards(uri) if uri else set()
            if job=='check':
                if uri:
                    bucket,prefix=bucket_path(uri)
                    probe=prefix+'/checks/'+snapshot[:16]+'.txt'
                    blob=bucket.blob(probe)
                    if not blob.exists():
                        blob.upload_from_string(snapshot,if_generation_match=0)
                    log(f'GCS 可读取，已找到 {len(remote)} 个分片')
                else:
                    run([str(BIN),'init_engine','config.json'],env)
                    log('本地引擎已加载')
            if job in ('sample','pipeline'):
                for i in range(c['start'],c['stop'],100):
                    check_stop()
                    if i in remote:
                        continue
                    part=LOCAL/str(i)
                    if not part.with_suffix('.ok.json').exists():
                        update(phase='采样中',active=i)
                        log(f'{tasks[i]["oppName"]} · {i+1}–{i+100} · {c["threads"]} 线程')
                        run([sys.executable,'-u','tools/train/gcp-worker.py',str(i),str(i+100),
                             str(c['threads']),str(LOCAL)],env)
                    verify_local(i)
                    run([sys.executable,'tools/train/gcp_stats.py',str(HOME)],env)
                    if uri:
                        update(phase='上传中',active=i)
                        publish(uri,part,snapshot)
                        remote.add(i)
                        update(remote=sorted(remote))
            check_stop()
            if job in ('train','pipeline','evaluate'):
                run([sys.executable,'tools/train/gcp_stats.py',str(HOME)],env)
                candidate=max(MODELS.glob('model-*.json'),default=None)
                if candidate is None and job=='evaluate':
                    raise ValueError('还没有候选模型')
                if candidate is None:
                    candidate=train(c,env)
                else:
                    log('本轮已有候选，复用已有训练结果')
                evaluate_model(c,env,candidate)
                check_stop()
                if job=='pipeline' and rounds>1:
                    with registry_lock:
                        check_stop()
                        update(busy=False,phase='已完成',active=-1)
                        next_cycle(key,c,rounds-1)
                    return
            update(phase='已完成',message='任务已完成')
            log('任务已完成')
        except Interrupted:
            update(phase='已停止',message='已完成分片保留，下次从缺失批次继续')
            log('任务已停止')
        except Exception as e:
            err=str(e)[:600] or type(e).__name__
            if '403' in err:
                err='GCS 权限不足，请核对实例访问范围和存储桶 IAM。'+err
            log('失败 · '+err)
            update(phase='失败',error=err)
        finally:
            update(busy=False,active=-1)

    def start(job,body):
        with lock:
            if job=='stop':
                stop.set()
                if current and current.poll() is None:
                    os.killpg(current.pid,signal.SIGTERM)
                return
            if state['busy']:
                raise ValueError('已有任务正在运行')
            if job not in ('sample','train','pipeline','check','evaluate'):
                raise ValueError('未知任务')
            c=settings(body)
            rounds=body.get('rounds',1)
            if type(rounds)!=int or not 1<=rounds<=20:
                raise ValueError('循环轮数应为 1–20')
            if job=='pipeline' and (c['start']!=0 or c['stop']!=N):
                raise ValueError('循环训练须使用完整区间，分段请点仅采样')
            if job=='pipeline' and (HOME/'matrix.json').exists() and read(HOME/'matrix.json')['complete']:
                return next_cycle(key,c,rounds)
            if job in ('pipeline','sample') and not BIN.is_file():
                raise ValueError('Rust 引擎尚未就绪')
            stop.clear()
            update(config=c,phase='准备中',active=-1,job=job,busy=True,epoch=0,
                   remote=[],message='',error='')
            log({'sample':'采样','train':'训练','pipeline':'采样并训练','check':'连接检查','evaluate':'对照验收'}[job]+' · '+(c['uri'] or '实例磁盘'))
            threading.Thread(target=work,args=(job,c,rounds),daemon=True).start()


    return SimpleNamespace(start=start,status=status,models=MODELS,state=state,
                           name=req['myDeck']['name'],snapshot=snapshot,cycle=cycle,home=HOME,request=request_file)
from types import SimpleNamespace
from urllib.parse import urlsplit,parse_qs
registry_lock=threading.RLock()
manifest=json.loads(Path('decks.json').read_bytes()) if Path('decks.json').exists() else {'default':'lalaevidence','decks':{'lalaevidence':'request.json'}}
default=manifest['default']
def cycle_prefix(key):
    return manifest.get('revision','')+key
def current_file(key):
    p=Path('runs')/(cycle_prefix(key)+'.current')
    if p.exists():
        return read(p)
    base=manifest['decks'][key]
    if key not in FEATURES or manifest.get('revision'):
        return base
    req=read(base)
    req.update(engineSchema=6,progressFeature=FEATURES[key])
    path='runs/'+key+'-profile.json'
    save(Path(path),req)
    return path

def next_cycle(key,c,rounds):
    old=sessions[key]
    number=old.cycle+1
    if number>=1000:
        raise ValueError('需要重新导出赛季')
    r=read(manifest['decks'][key])
    r.update(cycle=number,roundConfig=production(),engineSchema=6)
    if key in FEATURES:
        r['progressFeature']=FEATURES[key]
    if (old.home/'matrix.json').exists():
        r['previous']=str(old.home)
    for task in r['tasks']:
        task['seed']=1100000000+number*100000+task['gameIdx']
    path='runs/'+cycle_prefix(key)+'-r'+str(number)+'.json'
    save(Path(path),r)
    nxt=create_session(key,path,'')
    uri=c['uri']
    if uri:
        parent=re.sub(r'/round-\d+$','',uri.rsplit('/',1)[0])
        uri=f'{parent}/round-{number}/{key}-{nxt.snapshot[:12]}'
    cfg=dict(c,uri=uri,rounds=rounds)
    nxt.start('pipeline',cfg)
    save(Path('runs')/(cycle_prefix(key)+'.current'),path)
    sessions[key]=nxt

sessions={default:create_session(default,current_file(default),manifest.get('baseUri',''))}
primary=manifest.get('baseUri') or sessions[default].state['config']['uri']
base_uri=re.sub(r'/round-\d+$','/round-1',primary.rsplit('/',1)[0]) if primary.count('/')>=4 else ''
base_uri=manifest.get('baseUri',base_uri)
for key,path in manifest['decks'].items():
    if key!=default:
        sessions[key]=create_session(key,current_file(key),base_uri)
if len(set(d.snapshot for d in sessions.values()))!=len(sessions):
    raise RuntimeError('重复的卡组快照')
league=League(registry_lock,sessions,next_cycle,base_uri)

def active_key():
    return next((key for key,d in sessions.items() if d.state['busy']),None)

def change_roster(key,body):
    global manifest,default,sessions,league
    with registry_lock:
        if league.state['busy'] or active_key():
            raise ValueError('请等待运行中的任务结束')
        new,selected=prepare(manifest,key,body,production())
        new['baseUri']=base_uri
        fresh={k:create_session(k,p,base_uri) for k,p in new['decks'].items()}
        save(Path('decks.json'),new)
        try:
            updated=League(registry_lock,fresh,next_cycle,base_uri)
        except Exception:
            save(Path('decks.json'),manifest)
            raise
        manifest,default,sessions,league=new,new['default'],fresh,updated
        return dict(selected=selected)

def _unit_label(unit):
    if 'lala' in unit:
        return '土法实验中'
    if 'train' in unit or 'stage23' in unit:
        return '训练/评估中'
    if 'eval' in unit or 'stage1' in unit or 'mirror' in unit or 'core7' in unit:
        return '对战评估中'
    if 'mid-v1' in unit or 'sample' in unit:
        return '采样中'
    return '运行中'

def _parse_models_in_dir(d):
    out = []
    skip = {'data.json', 'config.json', 'eval-config.json', 'study-config.json', 'summary.json', 'eval-summary.json',
            'model-validation.json', 'collect-schedule.json', 'eval-schedule.json', 'schedule.json',
            'lala-study-summary.json', 'lala-study-fixed-summary.json', 'mirror-ab.json'}
    for p in sorted(d.glob('*.json')):
        if p.name in skip or p.name.startswith('eval-'):
            continue
        try:
            m = json.loads(p.read_text(encoding='utf-8'))
            tr = m.get('train') or {}
            if 'holdAcc' in tr and 'bestEpoch' in tr:
                out.append({
                    'file': str(p.relative_to(ROOT / 'runs')),
                    'name': p.name,
                    'acc': float(tr['holdAcc']),
                    'epoch': int(tr['bestEpoch']),
                    'dropped': len(m.get('dropped') or []),
                    'games': int(tr.get('games') or 0),
                })
        except Exception:
            pass
    return out

def _read_train_lines(d):
    train = {}
    for lp in sorted(d.glob('*.log')):
        try:
            lines = [ln for ln in lp.read_text(encoding='utf-8', errors='replace').splitlines()
                     if '[fit] ep ' in ln or '[early-best]' in ln or '[out]' in ln or '[train]' in ln]
            if lines:
                train[lp.stem] = lines[-3:]
        except Exception:
            pass
    return train

def _read_data_meta(d):
    dj = d / 'data.json'
    if not dj.exists():
        return None
    try:
        data = json.loads(dj.read_text(encoding='utf-8'))
        return {k: data.get(k) for k in ('games', 'samples', 'wins', 'losses', 'draws', 'dim', 'rejects', 'deciderErrors', 'replayFails', 'parts')}
    except Exception:
        return None

def external_status(console_busy=False):
    active_units = []
    phase = ''
    try:
        r = subprocess.run(
            ['systemctl', '--user', 'list-units', '--type=service', '--state=running,activating,reloading', '--no-legend', '--plain', 'cardbot-film-*'],
            capture_output=True, text=True, timeout=2,
        )
        for line in (r.stdout or '').splitlines():
            parts = line.split()
            if not parts:
                continue
            unit = parts[0].removesuffix('.service')
            label = _unit_label(unit)
            active_units.append({'unit': unit, 'state': parts[2] if len(parts) > 2 else 'active', 'label': label})
            if not phase:
                phase = label
    except Exception:
        pass
    procs = []
    if not console_busy:
        try:
            r = subprocess.run(['ps', '-eo', 'pid,pcpu,etime,cmd'],
                               capture_output=True, text=True, timeout=2)
            for line in (r.stdout or '').splitlines()[1:]:
                parts = line.strip().split(None, 3)
                if len(parts) < 4:
                    continue
                pid, pcpu, etime, cmd = parts
                if any(k in cmd for k in ('film_cloud.py', 'film_resume.py', 'film_run_', 'film_eval_', 'film_prepare_', 'film_stage', 'film_core7', 'lala_study', 'lala_all3', 'tmp_fit_pw_mlp.py')) or (
                    'cardbot-core' in cmd and 'init_engine' not in cmd
                ):
                    if 'console/server.py' in cmd:
                        continue
                    procs.append({'pid': pid, 'cpu': pcpu, 'etime': etime, 'cmd': cmd[:140]})
        except Exception:
            pass
    if not phase and procs:
        if any('lala_study' in p['cmd'] or 'lala_all3' in p['cmd'] for p in procs):
            phase = '土法实验中'
        elif any('tmp_fit_pw_mlp.py' in p['cmd'] or 'film_run_' in p['cmd'] or 'film_stage23' in p['cmd'] for p in procs):
            phase = '训练/评估中'
        elif any('eval_matches_batch' in p['cmd'] or 'film_eval' in p['cmd'] or 'film_stage1' in p['cmd'] or 'film_core7' in p['cmd'] for p in procs):
            phase = '对战评估中'
        elif any('film_cloud.py' in p['cmd'] or 'film_resume.py' in p['cmd'] or 'cardbot-core' in p['cmd'] for p in procs):
            phase = '采样中'
        else:
            phase = '运行中'
    busy = bool(active_units or procs)
    logs = []
    progress = None
    if active_units:
        try:
            u = active_units[0]['unit']
            r = subprocess.run(['journalctl', '--user', '-u', u, '-n', '30', '--no-pager'],
                               capture_output=True, text=True, timeout=3)
            logs = [ln for ln in (r.stdout or '').splitlines() if ln.strip()][-30:]
        except Exception:
            pass
    prog_rows = []
    for ln in logs:
        m = re.search(r'\[(1|core7|eval|B|lalaevidence|lalatetra|lala4)\]\s*(\d+)/(\d+)', ln)
        if not m:
            continue
        ms = re.search(r'samples=(\d+)', ln)
        mb = re.search(r'batch=([\d.]+)s', ln)
        mt = re.search(r'total=([\d.]+)s', ln)
        prog_rows.append({
            'tag': m.group(1),
            'done': int(m.group(2)),
            'total': int(m.group(3)),
            'samples': int(ms.group(1)) if ms else None,
            'batch': float(mb.group(1)) if mb else None,
            'elapsed': float(mt.group(1)) if mt else None,
            'line': ln.split(']: ', 1)[-1][:180],
        })
    if prog_rows:
        last_p = prog_rows[-1]
        same_tag = [r for r in prog_rows if r['tag'] == last_p['tag']][-6:]
        speed = None
        if len(same_tag) >= 2:
            dg, dt = 0, 0.0
            for a, b in zip(same_tag, same_tag[1:]):
                step_g = b['done'] - a['done']
                if step_g <= 0:
                    continue
                if b['batch'] and b['batch'] > 0:
                    dg += step_g
                    dt += b['batch']
                elif a['elapsed'] is not None and b['elapsed'] is not None and b['elapsed'] > a['elapsed']:
                    dg += step_g
                    dt += (b['elapsed'] - a['elapsed'])
            if dt > 0 and dg > 0:
                speed = round(dg / dt, 2)
        if speed is None:
            if last_p['batch'] and last_p['batch'] > 0 and last_p['done'] > 0:
                step_g = min(last_p['done'], 200)
                speed = round(step_g / last_p['batch'], 2)
            elif last_p['elapsed'] and last_p['elapsed'] > 0 and last_p['done'] > 0:
                speed = round(last_p['done'] / last_p['elapsed'], 2)
        progress = {
            'tag': last_p['tag'],
            'done': last_p['done'],
            'total': last_p['total'],
            'samples': last_p['samples'],
            'speed': speed,
            'line': last_p['line'],
        }
    # Scan all run directories uniformly (no internal/external distinction in UI).
    exp = None
    runs_dir = ROOT / 'runs'
    if runs_dir.is_dir():
        cands = sorted(
            [p for p in list(runs_dir.glob('lala-all3-*')) + list(runs_dir.glob('lala-study-*')) + list(runs_dir.glob('mid-film-*')) if p.is_dir()],
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        info = {'dir': cands[0].name} if cands else {}
        stages = []
        for d in cands:
            if d.name.startswith('lala-all3-') and not stages:
                for sub_name in ('lalaevidence', 'lalatetra', 'lala4'):
                    sd = d / sub_name
                    if not sd.is_dir():
                        stages.append({'name': sub_name, 'state': '待开始', 'gamesDone': 0, 'gamesTotal': 8000, 'samples': 0, 'models': []})
                        continue
                    dm = _read_data_meta(sd)
                    mods = _parse_models_in_dir(sd)
                    tr = _read_train_lines(sd)
                    done_g = dm['games'] if dm else (len(list((sd / 'parts').glob('p*.json'))) * 200 if (sd / 'parts').is_dir() else 0)
                    tot_g = dm['games'] if dm else 8000
                    smp = dm['samples'] if dm else 0
                    st = '已完成' if (dm and len(mods) >= 3) else ('训练中' if dm else '采样中')
                    stages.append({'name': sub_name, 'state': st, 'gamesDone': done_g, 'gamesTotal': tot_g, 'samples': smp, 'models': mods, 'train': tr})
                if busy and logs:
                    tail_txt = '\n'.join(logs[-6:])
                    for s in stages:
                        if f'[{s["name"]}]' in tail_txt and s['state'] == '采样中':
                            ms = re.findall(rf'\[{s["name"]}\]\s*(\d+)/(\d+)(?:[^\n]*samples=(\d+))?', tail_txt)
                            if ms:
                                g_d, g_t, g_s = ms[-1]
                                s['gamesDone'] = int(g_d)
                                s['gamesTotal'] = int(g_t)
                                if g_s:
                                    s['samples'] = int(g_s)
                if stages:
                    info['stages'] = stages
                    info['totalProgress'] = {
                        'done': sum(s['gamesDone'] for s in stages),
                        'total': sum(s['gamesTotal'] for s in stages),
                        'samples': sum(s['samples'] for s in stages),
                    }
                    all_models, latest_train = [], {}
                    for s in stages:
                        all_models.extend(s.get('models') or [])
                        for ak, av in (s.get('train') or {}).items():
                            latest_train[f'{s["name"]}/{ak}'] = av
                    if all_models:
                        info['models'] = all_models
                    if latest_train:
                        info['train'] = latest_train
                        info['trainDir'] = d.name
            if 'data' not in info:
                dm = _read_data_meta(d)
                if dm:
                    info['data'] = dm
                    info['dataDir'] = d.name
            if 'eval' not in info:
                for es in (d / 'core7-final' / 'summary.json', d / 'summary.json', d / 'stage1-big' / 'summary.json', d / 'eval-summary.json'):
                    if es.exists():
                        try:
                            raw_e = json.loads(es.read_text(encoding='utf-8'))
                            if 'arms' in raw_e and ('all16' in raw_e or 'core7_gw' in raw_e or 'main8' in raw_e):
                                info['eval'] = raw_e
                                info['evalSource'] = str(es.relative_to(runs_dir))
                                break
                        except Exception:
                            pass
            if 'train' not in info:
                tr = _read_train_lines(d)
                if tr:
                    info['train'] = tr
                    info['trainDir'] = d.name
            if 'models' not in info:
                mods = _parse_models_in_dir(d)
                if mods:
                    info['models'] = mods
        if busy and progress is None and info.get('stages'):
            tp = info['totalProgress']
            progress = {'done': tp['done'], 'total': tp['total'], 'samples': tp['samples'], 'line': f'{info["dir"]} 进行中'}
        elif busy and progress is None and cands:
            for d in cands:
                cs = d / 'collect-schedule.json'
                if cs.exists() and not (d / 'data.json').exists():
                    try:
                        sched = json.loads(cs.read_text(encoding='utf-8'))
                        done_parts = list((d / 'parts').glob('p*.json')) if (d / 'parts').is_dir() else []
                        progress = {'done': len(done_parts) * 200, 'total': len(sched), 'samples': None, 'line': f'{d.name} 采样进行中'}
                    except Exception:
                        pass
                    break
        if busy and logs:
            last_ln = logs[-1]
            if 'train ' in last_ln or '[fit] ep ' in last_ln:
                phase = '训练中'
            elif '[val]' in last_ln or '[pool]' in last_ln or '[mirror]' in last_ln or '[eval]' in last_ln or '[core7]' in last_ln:
                phase = '对战评估中'
            elif 'games |' in last_ln or 'DONE collect' in last_ln:
                phase = '采样中'
        if len(info) > 1 or progress is not None:
            exp = info
    if not busy and not exp:
        return None
    return {
        'busy': busy,
        'phase': phase or '已完成',
        'units': active_units,
        'procs': procs,
        'logs': logs,
        'progress': progress,
        'experiment': exp,
    }

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass
    def send_data(self,code,blob,mime):
        self.send_response(code)
        self.send_header('Content-Type',mime)
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Length',str(len(blob)))
        self.send_header('X-Frame-Options','DENY')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(blob)
    def reply(self,v,code=200):
        self.send_data(code,json.dumps(v).encode(),'application/json')
    def authorized(self):
        if not secrets.compare_digest(self.headers.get('Authorization',''), 'Bearer '+TOKEN):
            self.reply({'error':'请使用实例控制台访问码登录'},401)
            return False
        return True
    def do_GET(self):
        if self.path in ('/','/app.js','/app.css'):
            f='index.html' if self.path=='/' else self.path[1:]
            return self.send_data(200,(HERE/f).read_bytes(),{'index.html':'text/html','app.js':'text/javascript','app.css':'text/css'}[f]+'; charset=utf-8')
        if not self.authorized():
            return
        path=urlsplit(self.path)
        key=parse_qs(path.query).get('deck',[default])[0]
        if key not in sessions and path.path=='/status':key=default
        if key not in sessions:
            return self.reply({'error':'未知卡组'},400)
        deck=sessions[key]
        if path.path=='/roster':
            with registry_lock:
                return self.reply(dict(revision=manifest.get('revision','initial'),
                    deck=read(manifest['decks'][key])['myDeck'],cards=list(catalog().values())))
        if path.path=='/status':
            doc=deck.status()
            act_k=active_key()
            ext=external_status(console_busy=bool(act_k or league.state['busy']))
            doc.update(selected=key,groups=manifest.get('groups',{}),league=league.status(),activeDeck=act_k,choices={k:d.name for k,d in sessions.items()},external=ext)
            return self.reply(doc)
        if re.fullmatch(r'/model/model-\d{8}-\d{6}\.json',path.path):
            file=deck.models/Path(path.path).name
            if file.exists():
                return self.send_data(200,file.read_bytes(),'application/json')
        self.reply({},404)
    def do_POST(self):
        if not self.authorized():
            return
        try:
            size=int(self.headers.get('Content-Length','0'))
            if not 0<size<=8192:
                raise ValueError('无效请求')
            path=urlsplit(self.path)
            key=parse_qs(path.query).get('deck',[default])[0]
            with registry_lock:
                if key not in sessions:
                    raise ValueError('未知卡组')
                if path.path=='/roster':
                    body=json.loads(self.rfile.read(size))
                    if body.get('action') not in ('edit','add','remove'):
                        raise ValueError('未知操作')
                    return self.reply(change_roster(key,body))
                if path.path not in ('/stop','/league-stop'):
                    ext=external_status(console_busy=bool(active_key() or league.state['busy']))
                    if ext and ext['busy']:
                        names=', '.join(u['unit'] for u in ext['units']) or '后台进程'
                        raise ValueError(f'检测到{ext["phase"]}（{names}），请等待结束后再从控制台操作')
                if path.path in ('/league','/league-stop','/rank'):
                    body=json.loads(self.rfile.read(size))
                    if path.path!='/league-stop':
                        league.start(body,rank_only=path.path=='/rank')
                    else:
                        league.stop()
                    return self.reply({'ok':True})
                if league.state['busy']:
                    raise ValueError('全池循环进行中，请使用停止循环')
                if league.state.get('pending',{} ) and league.state['pending']['key']==key:
                    raise ValueError('该卡组有未完成的全池任务，点击全池循环续跑')
                active=active_key()
                if active and active!=key:
                    raise ValueError('当前正在运行 '+sessions[active].name+'，切回该卡组才可停止')
                sessions[key].start(path.path[1:],json.loads(self.rfile.read(size)))
            self.reply({'ok':True})
        except (KeyError,ValueError,TypeError,AttributeError) as e:
            self.reply({'error':str(e)},400)

if __name__=='__main__':

    ThreadingHTTPServer(('127.0.0.1',PORT),Handler).serve_forever()

