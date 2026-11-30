#!/usr/bin/env python
"""BC 学生网训练（M2）。

两个阶段分开跑，因为耗时差两个数量级：
  prep   把 .bcx 的变长记录摊成「按候选数分桶」的定长缓存，一次就够
  train  从缓存训练，可反复调超参

为什么要分桶：每步候选个数不同（中位 5，最大 39）。同一 batch 内必须候选数
一致才能 stack，所以按 n 分桶、桶内组 batch，桶内天然无需 pad。网络的 S 维
只出现在「候选嵌入 × state 查询」的点积处，与 CAND_SLOTS 无关 —— 所以这份
权重结构与 PPO 侧完全同构，M3 可以直接热启动。

缓存布局（--cache 目录）：
  states.f16     (N, OBS_DIM)        行号 = .bcx 里的步序
  cands_{n}.f16  (count_n, n, CAND_DIM)
  labels_{n}.npy (count_n,)          教师 argmax 在该步 enumerateActions 原序里的下标
  rows_{n}.npy   (count_n,)          桶内第 j 条对应的 states.f16 行号
  meta.json
"""
import argparse
import json
import mmap
import struct
import sys
import time
from pathlib import Path

import numpy as np

HDR = struct.Struct("<4s10I")
GAME = struct.Struct("<IBBHII")
STEP = struct.Struct("<HH")


def read_bcx(path: Path):
    """解析 .bcx。整块 mmap + frombuffer 切片，避免几百万次 read()。"""
    f = open(path, "rb")
    mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    magic, version, g_dim, cand_dim, obs_dim, cand_slots, n_class, games, teacher, mirror, _res = HDR.unpack_from(mm, 0)
    if magic != b"BCX1":
        raise SystemExit(f"{path} 不是 BCX1 数据集（魔数 {magic!r}）")
    hdr = dict(version=version, g_dim=g_dim, cand_dim=cand_dim, obs_dim=obs_dim, cand_slots=cand_slots,
               n_class=n_class, games=games, teacher=teacher, mirror=mirror)

    off = GAME.size * 0 + HDR.size
    # 先扫一遍拿到每步的 (n, label) 与候选块偏移，第二次再整体切片。
    # 单遍就得把 float16 逐条 copy，400 万次 numpy 调用会很慢。
    # v2 在候选块尾多一段 n 个 f16 分数（生成端 --with-scores），v1 没有。
    score_bytes = 1 if version >= 2 else 0
    offs, ns, labels = [], [], []
    games_meta = []
    for _gi in range(games):
        seed, seat_first, winner, turns, n_steps, deck_idx = GAME.unpack_from(mm, off)
        off += GAME.size
        games_meta.append((seed, seat_first, winner, turns, n_steps, deck_idx))
        for _si in range(n_steps):
            n, label = STEP.unpack_from(mm, off)
            off += STEP.size
            offs.append(off)
            ns.append(n)
            labels.append(label)
            off += obs_dim * 2 + n * cand_dim * 2 + (n * 2 * score_bytes)
    if off != len(mm):
        raise SystemExit(f"解析完 {off} 字节，文件有 {len(mm)} 字节 —— 格式与读取端不一致")
    if not ns:
        raise SystemExit("数据集里没有任何步")

    n_arr = np.asarray(ns, dtype=np.int32)
    lab_arr = np.asarray(labels, dtype=np.int32)
    off_arr = np.asarray(offs, dtype=np.int64)
    n_total = len(ns)

    # state 段：从每条记录的 data 起点拷贝 OBS_DIM 个 f16
    states = np.empty((n_total, obs_dim), dtype="<f2")
    for i, o in enumerate(offs):
        states[i] = np.frombuffer(mm, dtype="<f2", count=obs_dim, offset=o)
    # 候选段：按 n 分桶，每桶连续存；v2 顺带取走分数段
    cands = {int(n): [] for n in np.unique(n_arr)}
    sc = {int(n): [] for n in np.unique(n_arr)} if score_bytes else None
    for i, o in enumerate(offs):
        n = int(n_arr[i])
        tail = o + obs_dim * 2 + n * cand_dim * 2
        cands[n].append(np.frombuffer(mm, dtype="<f2", count=n * cand_dim, offset=o + obs_dim * 2).copy())
        if sc is not None:
            sc[n].append(np.frombuffer(mm, dtype="<f2", count=n, offset=tail).copy())
    mm.close()
    f.close()
    return hdr, dict(n=n_arr, label=lab_arr, state=states, cand=cands, score=sc,
                     games=np.asarray(games_meta, dtype=np.int64))


def do_prep(src: Path, cache: Path, val_frac: float) -> dict:
    t0 = time.time()
    hdr, data = read_bcx(src)
    cache.mkdir(parents=True, exist_ok=True)
    obs_dim, cand_dim = hdr["obs_dim"], hdr["cand_dim"]
    n_arr, lab_arr = data["n"], data["label"]
    np.asarray(data["state"], dtype="<f2").tofile(cache / "states.f16")

    buckets = {}
    for n in sorted(data["cand"].keys()):
        rows = np.where(n_arr == n)[0].astype("<i4")
        block = np.stack(data["cand"][n]).astype("<f2")
        np.ascontiguousarray(block).tofile(cache / f"cands_{n}.f16")
        np.save(cache / f"labels_{n}.npy", lab_arr[rows].astype("<i4"))
        np.save(cache / f"rows_{n}.npy", rows)
        buckets[str(n)] = int(len(rows))
        del block

    meta = dict(src=str(src), obs_dim=obs_dim, cand_dim=cand_dim, steps=int(len(n_arr)),
                games=int(hdr["games"]), teacher=int(hdr["teacher"]), mirror=int(hdr["mirror"]),
                buckets=buckets, val_frac=val_frac, prep_seconds=round(time.time() - t0, 1))
    (cache / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return meta


class Buckets:
    """按候选数分桶的数据视图。state 走 memmap（几 GB，靠 OS page cache）。"""

    def __init__(self, cache: Path, meta: dict, seed: int = 0, load_cands_in_memory: bool = True):
        self.cache = cache
        self.obs_dim = meta["obs_dim"]
        self.cand_dim = meta["cand_dim"]
        n_total = meta["steps"]
        self.states = np.memmap(cache / "states.f16", dtype="<f2", mode="r", shape=(n_total, self.obs_dim))
        rng = np.random.default_rng(seed)
        self.b = {}
        for n_s, count in meta["buckets"].items():
            n = int(n_s)
            rows = np.load(cache / f"rows_{n}.npy")
            labels = np.load(cache / f"labels_{n}.npy").astype(np.int64)
            cands = np.fromfile(cache / f"cands_{n}.f16", dtype="<f2").reshape(count, n, self.cand_dim)
            if load_cands_in_memory:
                cands = np.array(cands, dtype=np.float32)  # 总候选内存 ~1.3GB(f16) → 2.6GB(f32)，仍可接受
            perm = rng.permutation(count)
            n_val = max(1, int(round(count * meta.get("val_frac", 0.02)))) if count > 200 else 0
            self.b[n] = dict(rows=rows, labels=labels, cands=cands,
                             val=perm[:n_val], train=perm[n_val:], count=count)

    def summary(self):
        return {n: (len(v["train"]), len(v["val"])) for n, v in sorted(self.b.items())}


def train(cache: Path, out: Path, args) -> dict:
    import torch
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from env_client import build_net

    dev = args.device
    meta = json.loads((cache / "meta.json").read_text(encoding="utf-8"))
    ds = Buckets(cache, meta, seed=args.seed, load_cands_in_memory=not args.mmap_cands)
    print(f"样本         {meta['steps']} 步 / {meta['games']} 局，桶 {len(ds.b)} 个")
    print(f"桶(train/val) {ds.summary()}")

    net = build_net(dev, hidden=args.hidden, model=args.model, cand_hidden=args.cand_hidden)
    n_param = sum(p.numel() for p in net.parameters())
    print(f"网络         hidden={args.hidden} model={args.model} cand_hidden={args.cand_hidden} 参数 {n_param:,}")
    opt = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=0.01)
    sched = torch.optim.lr_scheduler.OneCycleLR(
        opt, max_lr=args.lr, total_steps=max(1, args.epochs * _steps_per_epoch(ds, args.batch)), pct_start=0.1)
    scaler = torch.amp.GradScaler("cuda", enabled=(dev.startswith("cuda")))
    lossf = torch.nn.CrossEntropyLoss()

    def batches(n, split):
        idx = ds.b[n][split]
        if split == "train":
            idx = idx[np.random.default_rng(args.seed + _epoch).permutation(len(idx))]
        for i in range(0, len(idx), args.batch):
            yield idx[i:i + args.batch]

    rng = np.random.default_rng(args.seed)
    best = -1.0
    hist = []
    global _epoch
    for _epoch in range(args.epochs):
        order = list(ds.b.keys())
        rng.shuffle(order)
        tot, cor, lsum, nb = 0, 0, 0.0, 0
        t0 = time.time()
        for n in order:
            b = ds.b[n]
            for idx in batches(n, "train"):
                if len(idx) < 2:
                    continue
                st = torch.from_numpy(np.ascontiguousarray(ds.states[b["rows"][idx]])).to(dev, non_blocking=True).float()
                cd = torch.from_numpy(np.ascontiguousarray(b["cands"][idx])).to(dev, non_blocking=True)
                y = torch.from_numpy(b["labels"][idx]).to(dev, non_blocking=True)
                with torch.amp.autocast("cuda", enabled=(dev.startswith("cuda"))):
                    logits, _v = net(st, cd)
                    loss = lossf(logits, y)
                opt.zero_grad(set_to_none=True)
                scaler.scale(loss).backward()
                scaler.unscale_(opt)
                torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0)
                scaler.step(opt)
                scaler.update()
                try:
                    sched.step()
                except Exception:
                    pass
                tot += int(y.numel())
                cor += int((logits.argmax(-1) == y).sum())
                lsum += float(loss.detach())
                nb += 1
        tr_acc = cor / max(1, tot)
        va_acc, va_tot = evaluate(net, ds, dev, args.batch)
        rec = dict(epoch=_epoch + 1, train_acc=round(tr_acc, 4), val_acc=round(va_acc, 4),
                   loss=round(lsum / max(1, nb), 4), sec=round(time.time() - t0, 1), val_steps=va_tot)
        hist.append(rec)
        print(f"epoch {rec['epoch']}  train_acc {tr_acc:.4f}  val_acc {va_acc:.4f}  "
              f"loss {rec['loss']:.4f}  {rec['sec']}s  ({n_param / 1e6:.2f}M)")
        if va_acc > best:
            best = va_acc
            out.parent.mkdir(parents=True, exist_ok=True)
            torch.save(dict(state_dict=net.state_dict(), hidden=args.hidden, model=args.model,
                            cand_hidden=args.cand_hidden, obs_dim=meta["obs_dim"], cand_dim=meta["cand_dim"],
                            val_acc=va_acc, epoch=_epoch + 1, teacher=meta["teacher"], hist=hist), out)
            print(f"  ↑ 存盘 {out}")

    return dict(best_val=best, hist=hist, params=n_param)


def _steps_per_epoch(ds, batch: int) -> int:
    return max(1, sum(len(v["train"]) for v in ds.b.values()) // batch)


def evaluate(net, ds, dev, batch: int):
    import torch
    net.eval()
    tot, cor = 0, 0
    with torch.no_grad():
        for n, b in ds.b.items():
            idx_all = b["val"]
            for i in range(0, len(idx_all), batch):
                idx = idx_all[i:i + batch]
                if len(idx) == 0:
                    continue
                st = torch.from_numpy(np.ascontiguousarray(ds.states[b["rows"][idx]])).to(dev).float()
                cd = torch.from_numpy(np.ascontiguousarray(b["cands"][idx])).to(dev)
                y = torch.from_numpy(b["labels"][idx]).to(dev)
                logits, _v = net(st, cd)
                tot += int(y.numel())
                cor += int((logits.argmax(-1) == y).sum())
    net.train()
    return cor / max(1, tot), tot


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="E:/bc/m2.bcx")
    ap.add_argument("--cache", default="E:/bc/cache")
    ap.add_argument("--out", default="E:/bc/bc_student.pt")
    ap.add_argument("--prep-only", action="store_true")
    ap.add_argument("--skip-prep", action="store_true")
    ap.add_argument("--val-frac", type=float, default=0.02)
    ap.add_argument("--epochs", type=int, default=3)
    ap.add_argument("--batch", type=int, default=2048)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--hidden", type=int, default=512)
    ap.add_argument("--model", type=int, default=256)
    ap.add_argument("--cand-hidden", type=int, default=128)
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--mmap-cands", action="store_true", help="候选走 memmap 而不是全量进内存（省内存、慢）")
    args = ap.parse_args(argv)

    cache = Path(args.cache)
    if not args.skip_prep:
        meta = do_prep(Path(args.src), cache, args.val_frac)
        print(f"prep 完成   {meta['steps']} 步 / {meta['games']} 局  {meta['prep_seconds']}s  → {cache}")
        if args.prep_only:
            return 0
    else:
        if not (cache / "meta.json").exists():
            raise SystemExit(f"{cache} 没有缓存，去掉 --skip-prep 先生成")
        meta = json.loads((cache / "meta.json").read_text(encoding="utf-8"))
        print(f"复用缓存     {meta['steps']} 步 / {meta['games']} 局")

    res = train(cache, Path(args.out), args)
    print(f"\n最佳 val_acc {res['best_val']:.4f}  权重 {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
