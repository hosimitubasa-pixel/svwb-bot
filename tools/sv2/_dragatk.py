"""拖拽攻击: _dragatk.py x1 y1 x2 y2  (屏幕坐标)"""
import sys

sys.path.insert(0, r'E:\dswork\cardbot\tools\sv2')
import read_battle_state as R
import click_exec as C

PID = 34376


def snap(rd):
    st = rd.state()
    me = st['players'][0]
    op = st['players'][1]
    return (me['pp'], len(me['hand']), len(me['field']), me['life'], len(op['field']), op['life'])


def main():
    x1, y1, x2, y2 = (int(v) for v in sys.argv[1:5])
    C.set_target(0x2B3044E)
    with R.LiveReader(PID) as rd:
        before = snap(rd)
    print('拖拽前', before)
    C.drag((x1, y1), (x2, y2))
    import time
    time.sleep(1.2)
    with R.LiveReader(PID) as rd:
        st = rd.state()
        after = snap(rd)
        me = st['players'][0]
        op = st['players'][1]
        print('拖拽后', after)
        print('我方场地:')
        for c in me['field']:
            print('   ', c.get('name'), c.get('atk'), '/', c.get('life'), 'uid', c.get('unique_id'))
        print('敌方场地:')
        for c in op['field']:
            print('   ', c.get('name'), c.get('atk'), '/', c.get('life'), 'uid', c.get('unique_id'))
    print('变化' if before != after else '无变化(失败)')


main()
