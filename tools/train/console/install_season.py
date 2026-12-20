"""Run in an idle extracted worker directory with the console stopped."""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from gcp_eval import read,save,production
from roster import prepare

def install():
    old=read('decks.json')
    rev=old.get('revision','initial')
    state=Path('runs/league')/('state.json' if rev=='initial' else 'state-'+rev+'.json')
    for path in Path('runs').glob('*/state.json'):
        if path.parent.name!='league' and read(path).get('busy'):
            raise RuntimeError('存在未结束的训练任务')
    if state.exists() and (read(state).get('busy') or read(state).get('pending')):
        raise RuntimeError('全池任务尚未完成')
    new,_=prepare(old,old['default'],dict(action='meta-261219',revision=rev),production())
    if old.get('baseUri'):
        new['baseUri']=old['baseUri']
    save(Path('decks.json'),new)
    print('Active roster',new['revision'],len(new['decks']),'decks')
if __name__=='__main__':
    install()
