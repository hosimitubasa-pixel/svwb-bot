"""Python ⇄ node 环境服务的公共客户端。

三件东西在这里只写一份，训练脚本与基准脚本共用：
    1. schema 加载（布局真源在 src/train/schema.js，这里只读不抄列号）
    2. EnvClient —— 定长二进制往返，没有 JSON
    3. 带 mask 的采样与策略网骨架

关于「不抄列号」：obs 的列号一旦在 Python 里硬编码，两边漂移后的症状是
训练照跑、loss 照降、胜率不动。那种 bug 查起来比性能问题贵一个数量级，
所以宁可多一次读文件。
"""

from __future__ import annotations

import json
import struct
import subprocess
from pathlib import Path

import numpy as np

MAGIC = 0x52533130
T_RESET, T_STEP, T_CLOSE = 1, 2, 3

REPO = Path(__file__).resolve().parents[2]
SCHEMA_PATH = REPO / "tools" / "train" / "schema.json"


def load_schema() -> dict:
    if not SCHEMA_PATH.exists():
        raise SystemExit(
            f"缺 {SCHEMA_PATH}：先跑 node tools/train/export_schema.mjs —— "
            "不读布局就硬编码列号，只会得到「训练不报错但学不到东西」。"
        )
    return json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))


SCHEMA = load_schema()
OBS_DIM = SCHEMA["OBS_DIM"]
CAND_SLOTS = SCHEMA["CAND_SLOTS"]
CAND_DIM = SCHEMA["CAND_DIM"]
CAND_TOTAL = SCHEMA["CAND_TOTAL"]
assert CAND_TOTAL == CAND_SLOTS * CAND_DIM, "schema.json 自相矛盾"


class EnvClient:
    """node 服务的薄客户端。所有读写都是定长二进制，没有 JSON。"""

    def __init__(self, k: int, seed: int, node: str = "node", extra: list[str] | None = None):
        self.k = k
        self._init_buffers()
        self.proc = subprocess.Popen(
            [node, str(REPO / "tools" / "train" / "server.mjs"), "--k", str(k), "--seed", str(seed)]
            + (extra or []),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=None,  # server 日志直接落终端，别吞掉错误
            bufsize=0,
        )
        self.cur = self.reset(seed)

    def _init_buffers(self) -> None:
        # 复用的读缓冲：每帧 ~540KB，每次新建再把整块拷一遍是纯浪费。
        self._head = bytearray(12)
        self._payload = bytearray(1 << 16)

    def _send(self, ftype: int, payload: bytes = b"") -> None:
        self.proc.stdin.write(struct.pack("<III", MAGIC, ftype, len(payload)) + payload)
        self.proc.stdin.flush()

    def _read_exact(self, n: int, buf: bytearray | memoryview | None = None):
        """读满 n 字节。给了 buf 就写进去（零分配），否则新建 bytearray。

        返回 bytearray/memoryview 而不是 bytes：np.frombuffer 对 bytes 会给出
        只读数组，而 torch.from_numpy 拒绝只读张量 —— 那条路只会换来一堆警告
        和无谓的 .copy()。
        """
        if buf is None:
            buf = bytearray(n)
        view = memoryview(buf)
        got = 0
        while got < n:
            chunk = self.proc.stdout.readinto(view[got:n])
            if not chunk:
                raise RuntimeError(f"通道提前关闭（期望 {n} 字节，收到 {got}）——见 stderr 的 server 日志")
            got += chunk
        return buf

    def _recv(self) -> dict:
        self._read_exact(12, self._head)
        magic, ftype, length = struct.unpack_from("<III", self._head, 0)
        if magic != MAGIC:
            raise RuntimeError(f"帧魔数错位 0x{magic:08x}")
        if length > len(self._payload):
            self._payload = bytearray(max(length, 1 << 16))
        payload = self._read_exact(length, self._payload)
        off = 0
        step, k = struct.unpack_from("<ii", payload, off)
        off += 8
        if k != self.k:
            raise RuntimeError(f"K 不一致：帧里 {k}，本地 {self.k}")
        # 注意：下面的数组都指向 self._payload，下一帧 _recv 会覆盖它们。
        # 任何要跨帧存活的数据必须显式 copy。
        state = np.frombuffer(payload, dtype=np.float32, count=k * OBS_DIM, offset=off).reshape(k, OBS_DIM)
        off += k * OBS_DIM * 4
        cand = np.frombuffer(payload, dtype=np.float32, count=k * CAND_TOTAL, offset=off).reshape(k, CAND_SLOTS, CAND_DIM)
        off += k * CAND_TOTAL * 4
        mask = np.frombuffer(payload, dtype=np.uint8, count=k * CAND_SLOTS, offset=off).reshape(k, CAND_SLOTS)
        off += k * CAND_SLOTS
        reward = np.frombuffer(payload, dtype=np.float32, count=k, offset=off)
        off += k * 4
        done = np.frombuffer(payload, dtype=np.uint8, count=k, offset=off)
        off += k
        if off != length:
            raise RuntimeError(f"payload 长度对不上：声明 {length}，解析完 {off}（schema 漂移？）")
        return {
            "step": step,
            "state": state,
            "cand": cand,
            "mask": mask,
            "reward": reward,
            "done": done,
        }

    def reset(self, seed: int) -> dict:
        self._send(T_RESET, struct.pack("<ii", seed, self.k))
        return self._recv()

    def step(self, choice: np.ndarray) -> dict:
        self._send(T_STEP, np.asarray(choice, dtype="<i4").tobytes())
        return self._recv()

    def close(self) -> None:
        try:
            self._send(T_CLOSE)
        except Exception:
            pass
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        self.proc.wait(timeout=10)


def sample_masked(logits: np.ndarray, mask: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """带 mask 的采样。mask 全 0 的局保底选 0（env 侧会当作无效动作并重开）。"""
    lg = logits.astype(np.float64, copy=True)
    lg[mask == 0] = -np.inf
    m = lg.max(axis=1, keepdims=True)
    m[~np.isfinite(m)] = 0.0
    e = np.exp(lg - m)
    s = e.sum(axis=1, keepdims=True)
    p = np.divide(e, s, out=np.zeros_like(e), where=s > 0)
    bad = (s <= 0).ravel()
    if bad.any():
        p[bad] = 0.0
        p[bad, 0] = 1.0
    u = rng.random((p.shape[0], 1))
    return (p.cumsum(axis=1) < u).sum(axis=1).clip(0, p.shape[1] - 1)


def build_net(device: str, hidden: int = 512, model: int = 256, cand_hidden: int = 128,
              value_input: str = "h", value_hidden: int = 0, win_head: bool = False):
    """state → h，候选 → 每候选嵌入，点积打分。指针网络的最小可用形态。

    为什么用点积而不是把 [h, c] 拼接过 MLP：拼接会让每个候选过一次全连接，
    K×64 条候选在训练时是 4 万次前向，吞吐直接塌到个位数步/秒。点积把
    「候选评价」压成一次矩阵乘，是保住 5000 步/s 的关键。

    value_input / value_hidden 是向后兼容的扩展（默认 "h"/0 = 历史行为）：
    enc 是为「选动作」而不是「评估局面」训出来的，冻结策略时单层 Linear(256,1)
    的前 1/4 AUC 只能到 0.585；让 value 支路直接吃原始 obs 可到 0.645，
    且策略参数一个都不动。见 docs/m4-preflight.md §7。

    win_head=True 再加一个 `win` 支路，预测 P(本局最终获胜)。这是必需的第二个头：
    `value` 用 MSE 拟合折扣回报，它的最优解在早期局面上几乎恒定（条件期望的方差
    本来就被后续随机性吃掉），所以 PPO 一训就把 AUC 拉回 0.5；而 `win` 用 BCE
    拟合胜负，排序信息不会退化。MCTS 要的是「局面好坏排序」，吃 `win` 而不是 `value`。
    """
    import torch
    from torch import nn

    class Net(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.enc = nn.Sequential(
                nn.Linear(OBS_DIM, hidden), nn.ReLU(),
                nn.Linear(hidden, model), nn.ReLU(),
            )
            self.cand = nn.Sequential(
                nn.Linear(CAND_DIM, cand_hidden), nn.ReLU(),
                nn.Linear(cand_hidden, cand_hidden), nn.ReLU(),
            )
            self.q = nn.Linear(model, cand_hidden)
            in_dim = {"h": model, "raw": OBS_DIM, "both": model + OBS_DIM}[value_input]

            def _head():
                if value_hidden > 0:
                    return nn.Sequential(
                        nn.Linear(in_dim, value_hidden), nn.ReLU(),
                        nn.Linear(value_hidden, 1),
                    )
                return nn.Linear(in_dim, 1)

            self.value = _head()
            self.win = _head() if win_head else None
            self._v_in = value_input

        def forward_all(self, state, cand):
            h = self.enc(state)                                  # (B,model)
            c = self.cand(cand)                                  # (B,S,ch)
            logits = (self.q(h).unsqueeze(1) * c).sum(-1) / (cand_hidden ** 0.5)
            if self._v_in == "raw":
                z = state
            elif self._v_in == "both":
                z = torch.cat([h, state], dim=-1)
            else:
                z = h
            v = self.value(z).squeeze(-1)
            w = self.win(z).squeeze(-1) if self.win is not None else None
            return logits, v, w

        def forward(self, state, cand):
            logits, v, _ = self.forward_all(state, cand)
            return logits, v

    return Net().to(device)
