"""把本回合所有可达终局枚举出来，交给 LLM 决策。

与 turn_search.search() 的区别：search() 只给一条最优线；这里给出**终局集合**，
每条线路带上完整最终场面，供上层（LLM）按策略偏好挑选。

用法:
    python turn_endings.py                      # 读活进程，打印终局表
    python turn_endings.py --json endings.json   # 同时落盘结构化结果
    python turn_endings.py --pid 34376 --node-cap 200000 --per-bucket 3
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import turn_search as TS  # noqa: E402
from turn_search import G  # noqa: E402


# ---------------------------------------------------------------- 终局签名

def _sig(g: G) -> tuple:
    """终局的「值得区分的差异」。相同签名只保留评分最高的那条线路。"""
    me_f = tuple(sorted(
        (u.atk, u.life, u.evolved, u.guard) for u in g.me.field if u.is_follower
    ))
    op_f = tuple(sorted(
        (u.atk, u.life, u.guard) for u in g.opp.field if u.is_follower
    ))
    return (
        g.me.life,
        g.opp.life,
        me_f,
        op_f,
        # 手牌要比到具体牌面：融琪可和融钢铁的小憩留下的 5 张手牌不同，后续能做的事
        # 也不同。只比张数会把这两种终局合并，融合素材的对比就直接消失了。
        (len(g.me.hand), tuple(sorted(int(c.get("unique_id") or 0) for c in g.me.hand))),
        g.me.pp,
        g.me.ep,
        g.me.sep,
    )


# ---------------------------------------------------------------- 枚举

def enumerate_endings(
    g: G,
    node_cap: int = 200_000,
    depth_cap: int = 16,
) -> tuple[dict[tuple, tuple[float, list[dict], G]], int, bool]:
    """DFS 走遍所有合法动作序列。

    树上每个节点都等价于「此刻结束回合」，所以每个节点都是一个候选终局。
    返回 {签名: (评分, 线路, 终局状态)}, 访问节点数, 是否被 node_cap 截断。
    """
    seen_state: set[tuple] = set()
    endings: dict[tuple, tuple[float, list[dict], G]] = {}
    stack: list[tuple[G, list[dict]]] = [(g, [])]
    nodes = 0
    truncated = False

    while stack:
        st, plan = stack.pop()
        nodes += 1
        if nodes > node_cap:
            truncated = True
            break

        k = TS._key(st)
        if k in seen_state:
            continue
        seen_state.add(k)

        # 当前节点即一个终局候选
        try:
            score = TS.evaluate(st)
        except Exception:
            score = float("-inf")
        s = _sig(st)
        prev = endings.get(s)
        if prev is None or score > prev[0]:
            endings[s] = (score, plan, st)

        if len(plan) >= depth_cap:
            continue

        try:
            moves = TS.legal_moves(st)
        except Exception:
            continue
        for m in moves:
            try:
                ng = TS.apply(st, m)
            except Exception:
                continue
            if ng is None:
                continue
            stack.append((ng, plan + [m]))

    return endings, nodes, truncated


# ---------------------------------------------------------------- 分类

def _describe_field(units, top: int = 4) -> str:
    fs = [u for u in units if u.is_follower]
    if not fs:
        return "空"
    parts = []
    for u in fs[:top]:
        tag = ""
        if u.guard:
            tag = "[守护]"
        elif u.evolved:
            tag = "[进化]"
        parts.append(f"{u.name} {u.atk}/{u.life}{tag}")
    if len(fs) > top:
        parts.append(f"…共{len(fs)}只")
    return "、".join(parts)


def _row(idx: int, score: float, plan: list[dict], g: G) -> dict:
    me_atk = sum(u.atk for u in g.me.field if u.is_follower)
    op_atk = sum(u.atk for u in g.opp.field if u.is_follower)
    return {
        "id": idx,
        "score": round(score, 1),
        "plan": TS.describe_plan(plan),
        "me_life": g.me.life,
        "opp_life": g.opp.life,
        "me_field": _describe_field(g.me.field),
        "me_field_atk": me_atk,
        "me_field_count": len([u for u in g.me.field if u.is_follower]),
        "opp_field": _describe_field(g.opp.field),
        "opp_field_atk": op_atk,
        "hand": len(g.me.hand),
        "pp": g.me.pp,
        "ep": g.me.ep,
        "sep": g.me.sep,
        "future_face": 0,  # 占位：face_reach 在下面补
        "steps": len(plan),
    }


def bucketize(endings, per_bucket: int = 3) -> list[tuple[str, list[dict]]]:
    """按策略意图分桶，保证 LLM 看到的是不同思路而不是同一思路的微调。"""
    items = [(sc, plan, g) for sc, plan, g in endings.values()]
    if not items:
        return []

    buckets: list[tuple[str, list[tuple[float, list[dict], G]]]] = []

    lethal = [x for x in items if x[2].opp.life <= 0]
    if lethal:
        lethal.sort(key=lambda x: (x[2].me.life, x[0]), reverse=True)
        buckets.append(("A 直接斩杀", lethal[:per_bucket]))

    # 压血：敌方生命最低，其次敌方场攻最低（保命），最后看本地分
    press = [x for x in items if x[2].opp.life > 0]
    press.sort(
        key=lambda x: (
            x[2].opp.life,
            sum(u.atk for u in x[2].opp.field if u.is_follower),
            -x[0],
        )
    )
    buckets.append(("B 压低敌方血量", press[:per_bucket]))

    # 清场：敌方场攻最低。末位必须用分数兜底，否则同场面多解时
    # 会退化成 DFS 发现顺序，最优线可能进不了桶。
    clear = sorted(
        items,
        key=lambda x: (
            sum(u.atk for u in x[2].opp.field if u.is_follower),
            len([u for u in x[2].opp.field if u.is_follower]),
            -x[0],
        ),
    )
    buckets.append(("C 清场（敌方场攻最小）", clear[:per_bucket]))

    # 留场：我方场攻最高
    hold = sorted(
        items,
        key=lambda x: (
            -sum(u.atk for u in x[2].me.field if u.is_follower),
            -len([u for u in x[2].me.field if u.is_follower]),
            x[2].opp.life,
            -x[0],
        ),
    )
    buckets.append(("D 最大化留场", hold[:per_bucket]))

    # 留资源：手牌 + 进化点 + 剩余费用
    save = sorted(
        items,
        key=lambda x: (
            -(len(x[2].me.hand) + x[2].me.ep * 3 + x[2].me.sep * 4 + x[2].me.pp * 0.2),
            x[2].opp.life,
            -x[0],
        ),
    )
    buckets.append(("E 保留资源", save[:per_bucket]))

    # 本地总分最高
    best = sorted(items, key=lambda x: -x[0])
    buckets.append(("F 本地评分最高", best[:per_bucket]))

    # 全局去重（同一条线路只出现一次，保留首次所在桶）
    seen_plans: set[str] = set()
    out: list[tuple[str, list[dict]]] = []
    counter = 0
    for title, xs in buckets:
        rows = []
        for sc, plan, g in xs:
            desc = TS.describe_plan(plan)
            if desc in seen_plans:
                continue
            seen_plans.add(desc)
            counter += 1
            row = _row(counter, sc, plan, g)
            try:
                row["future_face"] = TS.face_reach(g)
            except Exception:
                pass
            rows.append(row)
        if rows:
            out.append((title, rows))
    return out


def render_prompt(ctx: dict, buckets, nodes: int, truncated: bool) -> str:
    """把桶化终局压成一段可直接喂给 LLM 的紧凑决策输入。"""
    L = [
        f"回合 T{ctx['turn']}｜我方 {ctx['me_life']}/{ctx['me_max_life']}血 "
        f"PP{ctx['me_pp']} EP{ctx['me_ep']} SEP{ctx['me_sep']}",
        f"我方手牌{len(ctx['me_hand'])}: " + " ".join(ctx["me_hand"]),
        f"我方场面: {ctx['me_field']}",
        f"敌方 {ctx['opp_life']}血 手牌{ctx['opp_hand']} 场攻{ctx['opp_field_atk']}",
        f"敌方场面: {ctx['opp_field']}",
        "",
        f"候选终局（本地枚举 {nodes} 节点" + ("，已达上限被截断" if truncated else "") + "）:",
        "id|我血/敌血|我场攻·只|敌场攻·只|手|PP|本地分|下回合可打脸|操作序列",
    ]
    for _title, rows in buckets:
        for r in rows:
            L.append(
                f"[{r['id']:02d}]|{r['me_life']}/{r['opp_life']}|"
                f"{r['me_field_atk']}·{r.get('me_field_count')}|"
                f"{r['opp_field_atk']}·{r.get('opp_field_count')}|"
                f"{r['hand']}|{r['pp']}|{r['score']:.3g}|"
                f"{r.get('future_face', '?')}|{r['plan']}"
            )
    L += [
        "",
        "按策略选 id：斩杀（敌血≤0）＞清场（敌场攻最小）＞优势交换留场；",
        "若手牌支持 2 回合斩杀且敌方下回合伤害不足斩杀我方，则改走脸。",
    ]
    return "\n".join(L)


# ---------------------------------------------------------------- 主流程

def build_context(state: dict) -> tuple[G, dict]:
    g = TS.from_state(state)
    players = state.get("players") or []
    me = players[0] if len(players) > 0 else {}
    opp = players[1] if len(players) > 1 else {}
    ctx = {
        "turn": me.get("turn"),
        "me_life": g.me.life,
        "me_max_life": g.me.max_life,
        "me_pp": f"{g.me.pp}/{me.get('max_pp')}",
        "me_ep": g.me.ep,
        "me_sep": g.me.sep,
        "me_hand": [
            f"{c.get('name')}({c.get('cost')})" for c in g.me.hand
        ],
        "me_field": _describe_field(g.me.field),
        "opp_life": f"{g.opp.life}/{g.opp.max_life}",
        "opp_hand": len(g.opp.hand),
        "opp_field": _describe_field(g.opp.field),
        "opp_field_atk": sum(u.atk for u in g.opp.field if u.is_follower),
    }
    return g, ctx


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, default=None)
    ap.add_argument("--node-cap", type=int, default=200_000)
    ap.add_argument("--depth", type=int, default=16)
    ap.add_argument("--per-bucket", type=int, default=3)
    ap.add_argument("--json", type=str, default=None)
    ap.add_argument("--prompt", action="store_true", help="只输出给 LLM 的紧凑决策输入")
    ap.add_argument("--out", type=str, default=None, help="把 prompt 写入文件")
    args = ap.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    import read_battle_state as R

    pid = args.pid
    if pid is None:
        try:
            import psutil  # noqa: F401
            for p in psutil.process_iter(["pid", "name"]):
                if "影之诗" in (p.info.get("name") or ""):
                    pid = p.info["pid"]
                    break
        except Exception:
            pid = None
    if pid is None:
        print("找不到游戏进程，请用 --pid 指定")
        return 1

    reader = R.LiveReader(pid)
    state = reader.state()
    g, ctx = build_context(state)

    if not args.prompt:
        print("=" * 72)
        print(f"局面 T{ctx['turn']}  我方 {ctx['me_life']}/{ctx['me_max_life']} "
              f"PP{ctx['me_pp']} EP{ctx['me_ep']} SEP{ctx['me_sep']}")
        print(f"  手牌({len(ctx['me_hand'])}): " + " ".join(ctx["me_hand"]))
        print(f"  场面: {ctx['me_field']}")
        print(f"敌方 {ctx['opp_life']} 手牌{ctx['opp_hand']} 场攻{ctx['opp_field_atk']}")
        print(f"  场面: {ctx['opp_field']}")
        print("=" * 72)

    endings, nodes, truncated = enumerate_endings(g, node_cap=args.node_cap, depth_cap=args.depth)
    if not args.prompt:
        print(f"枚举节点 {nodes}，去重终局 {len(endings)}"
              + ("（已达 node-cap，被截断）" if truncated else ""))
        print()

    buckets = bucketize(endings, per_bucket=args.per_bucket)
    if args.prompt:
        txt = render_prompt(ctx, buckets, nodes, truncated)
        if args.out:
            Path(args.out).write_text(txt, encoding="utf-8")
            print(f"已写入 {args.out}（{len(txt)} 字符）")
        else:
            print(txt)
        return 0
    for title, rows in buckets:
        print(f"--- {title} ---")
        for r in rows:
            print(f"  [{r['id']:02d}] {r['plan']}")
            print(f"       终局: 我{r['me_life']}血 敌{r['opp_life']}血 | "
                  f"我场 {r['me_field']}（攻{r['me_field_atk']}）| "
                  f"敌场 {r['opp_field']}（攻{r['opp_field_atk']}）| "
                  f"手{r['hand']} PP{r['pp']} EP{r['ep']} SEP{r['sep']} | "
                  f"分 {r['score']} | 下回合可打脸 {r['future_face']}")
        print()

    if args.json:
        payload = {
            "context": ctx,
            "nodes": nodes,
            "truncated": truncated,
            "endings_total": len(endings),
            "buckets": [{"title": t, "rows": rs} for t, rs in buckets],
        }
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"已写入 {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
