"""Resolve card IDs in local pilot traces while preserving all non-card fields."""
from pathlib import Path
import gzip,json,re

names = {str(c['id']): c['name'] for c in json.loads(Path('data/cards/sv-cards.json').read_bytes())}
def save_trace(path, rows):
    raw = json.dumps(rows,ensure_ascii=False,separators=(',',':'))
    raw = re.sub(r'"([0-9]{8})"', lambda m: json.dumps(names[m[1]],ensure_ascii=False) if m[1] in names else m[0],raw)
    tmp = path.with_suffix('.tmp')
    with gzip.open(tmp,'wb',compresslevel=2) as f:
        f.write(raw.encode())
    tmp.replace(path)

if __name__=='__main__':
    for key in ('lalaevidence','ctrlroyal','comboelf'):
        for p in Path('logs/traces/style95-261219',key).glob('*.json.gz'):
            with gzip.open(p) as f:
                rows=json.load(f)
            if len(rows)!=102:
                raise ValueError(p)
            save_trace(p,rows)
            print(p)
