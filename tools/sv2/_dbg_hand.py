import sys, json, re
sys.path.insert(0, r'E:\dswork\cardbot\tools\sv2')
import grab_window as gw, read_battle_state as rbs

h = 0x1c008e4
pid = gw.window_pid(h)
r = rbs.LiveReader(pid)
st = r.state()
db = {c['id']: c for c in json.loads(
    open(r'E:\dswork\cardbot\data\cards\sv-cards.json', encoding='utf-8-sig').read())}

me = st['players'][0]
for c in me['hand']:
    d = db.get(c['card_id'], {})
    txt = re.sub(r'<[^>]+>', ' ', d.get('text') or '')
    print('uid=%s id=%s %s cost=%s %s/%s boost=%s' % (
        c['unique_id'], c['card_id'], d.get('name'), c['cost'],
        c.get('atk'), c.get('life'), c.get('spell_boost')))
    print('    ' + txt[:260].replace('\n', ' '))
print('--- opp field ---')
for c in st['players'][1]['field']:
    d = db.get(c['card_id'], {})
    txt = re.sub(r'<[^>]+>', ' ', d.get('text') or '')
    print('uid=%s id=%s %s %s/%s guard=%s cd=%s' % (
        c['unique_id'], c['card_id'], d.get('name'), c.get('atk'), c.get('life'),
        c.get('has_guard'), c.get('countdown')))
    print('    ' + txt[:200].replace('\n', ' '))
print('--- legal ---')
for k, v in st['legal'].items():
    if v:
        print(k, v)
r.close()
