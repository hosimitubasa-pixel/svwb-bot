"""Full deck classification for the training catalogue, never used during play."""
import json
from functools import lru_cache
from pathlib import Path

@lru_cache(maxsize=1)
def recipes():
    return json.loads(Path(__file__).with_name('meta-261219.json').read_bytes())

def identify(cards):
    by_id={str(c['id']):c for c in cards}
    for entry in recipes().values():
        if not set(entry['core']).issubset(by_id):
            continue
        if entry['family']=='宇宙仇' and any(c['count']>1 and k not in entry['core'] for k,c in by_id.items()):
            continue
        return dict(family=entry['family'],markers=[by_id[k]['name'] for k in entry['core']])
    return dict(family='其他',markers=[])

