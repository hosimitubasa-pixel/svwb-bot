"""One-off serial acceptance of the three existing round-1 candidates."""
import json, time
from pathlib import Path
from urllib.request import Request,urlopen

def api(key,cmd='status',cfg=None):
    req=Request('http://127.0.0.1:8787/'+cmd+'?deck='+key,
        headers={'Authorization':'Bearer '+Path('.console-token').read_text().strip(),
                 'Content-Type':'application/json'},
        data=json.dumps(cfg).encode() if cfg is not None else None)
    with urlopen(req,timeout=30) as f:
        return json.load(f)

def main():
    for key in ['lalaevidence','ctrlroyal','evidenceroyal2']:
        s=api(key)
        if s['cycle']!=1 or (s.get('matrix') or {}).get('complete'):
            continue
        if s['activeDeck'] or not s['models'] or len(s['remote'])!=170:
            raise RuntimeError('Unexpected state '+key)
        api(key,'evaluate',s['config'])
        while True:
            time.sleep(10)
            s=api(key)
            if not s['busy']:
                if s['phase']!='已完成' or not (s.get('matrix') or {}).get('complete'):
                    raise RuntimeError(key+' '+s['phase']+' '+s['error'])
                print(key,s['matrix']['total'],s['matrix']['deployed'],flush=True)
                break

if __name__=='__main__':
    main()
