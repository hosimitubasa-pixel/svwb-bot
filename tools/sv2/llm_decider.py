r"""LLM 决策器：把一回合的快照 + 合法动作集喂给 DeepSeek，只让它挑编号。

用法：
    python llm_decider.py --log ..\..\logs\sv2\battle.jsonl
    python llm_decider.py --log ... --mock          # 不联网，验证校验链路
    python llm_decider.py --log ... --api-key sk-...  # 或读环境变量 DEEPSEEK_API_KEY

设计约束（来自 docs/state-format.md 第 4 节）：
  * LLM 只输出 {"plan": ["A1",...], "reason": "..."}，绝不输出动作参数。
  * plan 的每一项都必须落在本地枚举的候选集里，否则整条视为无效。
  * reason 不参与执行，仅用于复盘。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

API_URL = "https://api.deepseek.com/chat/completions"
DEFAULT_MODEL = "deepseek-chat"
MAX_PLAN_STEPS = 8

SYSTEM_PROMPT = """你是《影之诗：世界超越》的对战决策引擎。你只负责从系统给出的候选动作里挑编号。

铁律：
1. 你只能使用候选列表里出现过的编号（如 A1、A3），不得发明动作，不得输出动作参数。
2. 输出严格为 JSON 对象：{"plan": ["A1", "A3"], "reason": "一句话理由"}
3. plan 长度 1~8，按执行顺序排列。**尽量排满 8 步**：把本回合值得做的动作按先后顺序全部列出，
   最后一项通常是「结束回合」。程序会逐步执行并在每一步后重读状态复核，
   动作一旦失效就跳过，所以宁可多排也不要漏掉后续动作。
4. 排序要满足约束：先付得起费用的牌，攻击动作放在召唤/进化之后（新随从当回合可能不能攻击，
   除非有突进/疾驰），同一只随从一回合只能攻击一次。
5. reason 不超过 60 个汉字，只写战术意图，不写动作细节。
6. 一旦当前没有值得做的动作，就选「结束回合」那一项。
7. 对手手牌内容属于隐藏信息，标记为 (未知) 的部分不要臆测具体牌名。

评估优先级（通常顺序，不是死规则）：
- 是否会死：本回合或下回合被斩杀时，优先解场、护脸、回血。
- 场面交换：用最小代价换掉对手最大威胁，留意守护/必杀/虹吸。
- 资源节奏：进化点/超进化点是否值得此刻投入。
- 对手卡组推断：若给出了「对手已打出的牌」，据此判断其形态（快攻/控制/组合技）并调整攻防节奏。
- 前瞻：排计划时把「这回合做完之后，下回合对手可能怎么打」一并考虑；
  留牌、留进化点、留解场都是为此服务。"""


def load_last_decision(log_path: Path) -> dict:
    recs: list[dict] = []
    with log_path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                recs.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    for rec in reversed(recs):
        if rec.get("decision_point") and rec.get("candidates"):
            return rec
    raise SystemExit("日志中没有可用的决策点记录（decision_point=true 且 candidates 非空）")


def build_user_prompt(rec: dict) -> str:
    lines = [rec["rendered"], "", "[候选动作] 只能从下列编号中选择"]
    for c in rec["candidates"]:
        lines.append(f"  {c['id']}  {c['text']}")
    return "\n".join(lines)


def validate_plan(obj: dict, valid_ids: set[str]) -> tuple[list[str], str, str | None]:
    """返回 (plan, reason, error)。error 非空表示降级。"""
    if not isinstance(obj, dict):
        return [], "", "输出不是 JSON 对象"
    plan = obj.get("plan")
    reason = obj.get("reason") or ""
    if not isinstance(reason, str):
        reason = str(reason)
    if not isinstance(plan, list) or not plan:
        return [], reason, "plan 缺失或为空"
    if len(plan) > MAX_PLAN_STEPS:
        return [], reason, f"plan 超过 {MAX_PLAN_STEPS} 步"
    cleaned: list[str] = []
    for item in plan:
        if not isinstance(item, str) or not re.fullmatch(r"A\d+", item.strip()):
            return [], reason, f"plan 元素非法: {item!r}"
        token = item.strip()
        if token not in valid_ids:
            return [], reason, f"plan 含候选集外编号: {token}"
        cleaned.append(token)
    return cleaned, reason, None


def call_deepseek(user_prompt: str, api_key: str, model: str, timeout: int = 30) -> dict:
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user_prompt},
        ],
        "response_format": {"type": "json_object"},
        "temperature": 0.2,
        "max_tokens": 400,
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        API_URL,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
    parsed = json.loads(raw)
    content = parsed["choices"][0]["message"]["content"]
    return {"content": content, "usage": parsed.get("usage", {}), "model": parsed.get("model", model)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--log", required=True)
    ap.add_argument("--api-key", default=None)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--mock", action="store_true", help="不联网，用固定回复验证校验链路")
    ap.add_argument("--show-prompt", action="store_true")
    ap.add_argument("--out", default=None, help="决策记录 JSONL 追加路径")
    args = ap.parse_args()

    rec = load_last_decision(Path(args.log))
    valid_ids = {c["id"] for c in rec["candidates"]}
    user_prompt = build_user_prompt(rec)

    if args.show_prompt:
        print("=== SYSTEM ===")
        print(SYSTEM_PROMPT)
        print("=== USER ===")
        print(user_prompt)

    t0 = time.time()
    if args.mock:
        # 用一个「形状正确但必须被校验拦住/放行」的假回复来验证整条链路
        first = rec["candidates"][0]["id"]
        content = json.dumps({"plan": [first], "reason": "mock 校验链路"}, ensure_ascii=False)
        resp = {"content": content, "usage": {}, "model": "mock"}
    else:
        api_key = args.api_key or os.environ.get("DEEPSEEK_API_KEY")
        if not api_key:
            print("缺少 API key：设置环境变量 DEEPSEEK_API_KEY 或传 --api-key", file=sys.stderr)
            return 2
        try:
            resp = call_deepseek(user_prompt, api_key, args.model)
        except urllib.error.HTTPError as exc:
            print(f"[error] HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')[:400]}", file=sys.stderr)
            return 3
        except Exception as exc:  # noqa: BLE001
            print(f"[error] 调用失败: {exc}", file=sys.stderr)
            return 3

    latency_ms = int((time.time() - t0) * 1000)

    try:
        obj = json.loads(resp["content"])
    except json.JSONDecodeError as exc:
        print(f"[error] 模型输出不是合法 JSON: {exc}\n原文: {resp['content'][:400]}", file=sys.stderr)
        return 4

    plan, reason, err = validate_plan(obj, valid_ids)
    degraded = err is not None
    record = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "turn": rec.get("turn"),
        "side": rec.get("side"),
        "rendered": rec["rendered"],
        "candidates": [{"id": c["id"], "text": c["text"]} for c in rec["candidates"]],
        "llm": {"raw": resp["content"], "latencyMs": latency_ms, "model": resp.get("model")},
        "plan": plan,
        "reason": reason,
        "degraded": degraded,
        "error": err,
        "usage": resp.get("usage", {}),
    }

    print(f"=== 决策 T{record['turn']} 延迟 {latency_ms}ms ===")
    if degraded:
        print(f"[降级] {err}")
        print(f"模型原文: {resp['content'][:300]}")
    else:
        for pid in plan:
            hit = next((c for c in rec["candidates"] if c["id"] == pid), None)
            print(f"  {pid}  {hit['text'] if hit else '?'}")
        print(f"理由: {reason}")

    if args.out:
        outp = Path(args.out)
        outp.parent.mkdir(parents=True, exist_ok=True)
        with outp.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        print(f"[info] 已追加 -> {outp}", file=sys.stderr)
    return 0 if not degraded else 5


if __name__ == "__main__":
    sys.exit(main())
