"""Windows loopback controller for the existing local FiLM collector."""
import json, os, subprocess, sys, zipfile, re, webbrowser
from pathlib import Path
from http.server import HTTPServer, BaseHTTPRequestHandler
import psutil

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
JOB = ROOT/'logs/train_v/film-mid-v1'
TRACE = ROOT/'logs/traces/film-mid-v1'
URL = 'http://127.0.0.1:8766'
roster = json.loads((JOB/'data/film-roster.json').read_bytes())
families = {d['key']: d['family'] for d in roster['decks']}
sys.path.insert(0,str(HERE.parent))
from film_cloud import schedule
tasks = schedule()
targets = [0]*16
for task in tasks:
    targets[families[task['oppId']]] += 1
cache = {}

def find():
    for p in psutil.process_iter(['name']):
        try:
            if p.info['name'].lower() != 'python.exe' or Path(p.cwd()) != JOB:
                continue
            args = p.cmdline()
            if '--local' in args and any(Path(a).name=='film_cloud.py' for a in args):
                return p, next((c for c in p.children() if c.name()=='cardbot-core.exe'),None)
        except (psutil.Error,OSError):
            continue
    return None,None

def control(action):
    p,c = find()
    if action == 'start' and not p:
        with (JOB/'run.log').open('ab') as out,(JOB/'error.log').open('ab') as err:
            subprocess.Popen([sys.executable,'-X','utf8','-u',str(HERE.parent/'film_cloud.py'),'--local'],
                cwd=JOB,stdout=out,stderr=err,stdin=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,env=dict(os.environ,RAYON_NUM_THREADS='14'))
    elif action == 'pause' and c and c.status()!=psutil.STATUS_STOPPED:
        c.suspend()
    elif action == 'resume' and c and c.status()==psutil.STATUS_STOPPED:
        c.resume()
    elif action in ('half','full') and p:
        cores=list(range(10 if action=='half' else 20))
        p.cpu_affinity(cores)
        if c: c.cpu_affinity(cores)
    else:
        raise ValueError('任务状态已变化，请刷新后重试')

def status():
    done=[]
    counts=[0]*16
    samples=wins=0
    for file in JOB.glob('part*.zip'):
        i=int(file.stem[4:])
        if not (TRACE/f'{i}.json.gz').exists(): continue
        if i not in cache:
            with zipfile.ZipFile(file) as z:
                record=json.loads(z.read('record'))
            cache[i]=(record['summary'],[families[t['oppId']] for t in record['tasks']])
        summary, opponents=cache[i]
        samples+=summary['samples']
        wins+=summary['wins']
        for f in opponents: counts[f]+=1
        done.append(i)
    log=(JOB/'run.log').read_text(errors='replace').splitlines()
    times=[float(line.split()[-2]) for line in log if line.endswith(' seconds')]
    p,c=find()
    paused=bool(c and c.status()==psutil.STATUS_STOPPED)
    return dict(done=sorted(done),names=roster['names'],targets=targets,counts=counts,
        samples=samples,wins=wins,rate=100*len(times[-5:])/sum(times[-5:]) if times else 0,
        running=bool(p),active=bool(c),paused=paused,cores=len(p.cpu_affinity()) if p else 0,
        cpu=psutil.cpu_percent(),log='\n'.join(log[-10:]),error=(JOB/'error.log').read_text(errors='replace')[-700:])

class Handler(BaseHTTPRequestHandler):
    def reply(self,data,kind='application/json',code=200):
        self.send_response(code)
        self.send_header('Content-Type',kind)
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Frame-Options','DENY')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.headers.get('Host')!='127.0.0.1:8766': return self.send_error(403)
        if self.path=='/': return self.reply((HERE/'local.html').read_bytes(),'text/html; charset=utf-8')
        if self.path=='/app.css': return self.reply((HERE/'app.css').read_bytes(),'text/css')
        if self.path=='/status':
            try: return self.reply(json.dumps(status()).encode())
            except Exception as e: return self.reply(json.dumps(str(e)).encode(),code=503)
        if re.fullmatch(r'/[0-9]+\.json\.gz',self.path):
            f=TRACE/self.path[1:]
            if f.exists(): return self.reply(f.read_bytes(),'application/gzip')
        self.send_error(404)

    def do_POST(self):
        if self.headers.get('Origin')!=URL or self.headers.get('Host')!=URL[7:] or self.headers.get('X-Local')!='1':
            return self.send_error(403)
        try:
            control(self.path[1:])
            self.reply(b'true')
        except Exception as e:
            self.reply(json.dumps(str(e)).encode(),code=409)

if __name__=='__main__':
    os.chdir(ROOT)
    server=HTTPServer(('127.0.0.1',8766),Handler)
    if '--open' in sys.argv: webbrowser.open(URL)
    server.serve_forever()
