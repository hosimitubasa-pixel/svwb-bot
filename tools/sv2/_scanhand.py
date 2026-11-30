"""按 x 列表扫描手牌命中点（可指定 y）。用法: _scanhand.py y x1 x2 ..."""
import sys
import time

sys.path.insert(0, r'E:\dswork\cardbot\tools\sv2')
import read_battle_state as R
import click_exec as C

PID = 34376
HWND = 0x2B3044E


def snap(rd):
    st = rd.state()
    me = st['players'][0]
    op = st['players'][1]
    return (me['pp'], len(me['hand']), len(me['field']), me['life'], len(op['field']), op['life'])


def main():
    y = int(sys.argv[1])
    xs = [int(v) for v in sys.argv[2:]]
    C.set_target(HWND)
    C.ensure_foreground(HWND)
    with R.LiveReader(PID) as rd:
        base = snap(rd)
    print('起始', base, 'y=', y)
    hits = []
    for x in xs:
        with R.LiveReader(PID) as rd:
            before = snap(rd)
            if before != base:
                print('状态已变，停止:', before)
                break
        C.click_at(x, y, button='right')
        time.sleep(0.9)
        with R.LiveReader(PID) as rd:
            after = snap(rd)
            name = ''
            st = rd.state()
            me = st['players'][0]
            if len(me['field']) > len(base) - 2 or after[1] != before[1]:
                name = ' [变化]'
            mark = '**生效**' if after != before else ''
            print(f'right ({x},{y}) -> {after}{name} {mark}')
            if after != before:
                hits.append(x)
                base = after
            time.sleep(0.3)
    print('命中:', hits if hits else '无')


main()
