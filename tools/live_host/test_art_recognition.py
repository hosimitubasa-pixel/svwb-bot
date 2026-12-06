# -*- coding: utf-8 -*-
"""
SVWB 官网卡图识别、绿框可攻击状态检测与点击学习缓存离线验收测试。

运行方式：
  .tools/python/python.exe tools/live_host/test_art_recognition.py
"""

from __future__ import annotations

import json
import sys
import tempfile
import time
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))

from art_matcher import CardArtMatcher, extract_board_art_crop
from card_matcher import CardMatcher
from state_reader import SVWBStateReader
import live_bridge


def _load_rgb(path: Path) -> np.ndarray:
    bgr = cv2.imread(str(path))
    assert bgr is not None, f"无法读取测试图片: {path}"
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def test_a_manifest_and_style_aliases() -> None:
    print("[Test A] 校验官网全卡图 manifest 与异画联动别名...")
    manifest_p = ROOT / "data" / "cards" / "art" / "manifest.json"
    assert manifest_p.exists(), f"缺少 manifest.json: {manifest_p}"
    manifest = json.loads(manifest_p.read_text(encoding="utf-8"))
    assert int(manifest.get("totalImages", 0)) >= 2000, f"卡图数量异常偏少: {manifest.get('totalImages')}"
    assert int(manifest.get("failedCount", 0)) == 0, f"存在下载失败卡图: {manifest.get('failedHashes')}"

    justice_items = [x for x in manifest["items"] if str(x.get("cardId")) == "10544110"]
    variants = {x["variant"] for x in justice_items}
    styles = {x["styleName"] for x in justice_items}
    assert "base" in variants and "evo" in variants, f"10544110 缺少经典/进化图: {variants}"
    assert "休塔尔克" in styles and "约束的《正义》·伊兰翠" in styles, f"10544110 风格不全: {styles}"

    cm = CardMatcher(ROOT / "data" / "cards" / "sv-cards.json")
    for q, exp_id in [
        ("约束的《正义》·伊兰翠", "10544110"),
        ("休塔尔克", "10544110"),
        ("芙莉莲", "10514120"),
        ("小栗帽", "10204110"),
        ("春乌菈菈", "10001120"),
    ]:
        entry, sc = cm.match(q)
        assert entry is not None and entry.card_id == exp_id and sc >= 0.99, (
            f"别名匹配失败: {q} -> {(entry.card_id, sc) if entry else None}"
        )
    print(f"  PASS: manifest={manifest['downloadedCount']} 张，10544110 覆盖风格={sorted(styles)}")


def test_b_real_screenshots_art_matching() -> SVWBStateReader:
    print("[Test B] 校验实机战局截图卡图匹配精度、查表属性补全与耗时...")
    reader = SVWBStateReader(ROOT / "data" / "cards" / "sv-cards.json")
    assert reader.art_matcher is not None, "SVWBStateReader 未初始化 art_matcher"

    t0 = time.perf_counter()
    st_evolve = reader.read_frame(_load_rgb(ROOT / "logs" / "auto_play" / "evolve_popup.png"), scan_board=True)
    dt_evolve = (time.perf_counter() - t0) * 1000
    me_slots = st_evolve["me"]["boardSlots"]
    op_slots = st_evolve["opponent"]["boardSlots"]
    me_ids = [int(s.get("cardId") or 0) for s in me_slots]
    op_ids = [int(s.get("cardId") or 0) for s in op_slots]
    assert me_ids == [90031210, 11034110, 90001210], f"evolve_popup 我方识别异常: {me_slots}"
    assert op_ids == [10022110, 90021110, 10122130], f"evolve_popup 敌方识别异常: {op_slots}"
    for s in me_slots + op_slots:
        assert s.get("matchedBy") == "art", f"未使用 art 识别: {s}"
        assert s.get("cost") is not None and s.get("cls"), f"未补全静态属性: {s}"
    for s in me_slots:
        if s.get("kind") == "amulet":
            assert s.get("canActivate") is False, f"evolve_popup PP=0 时护符不应误判可启动: {s}"
    print(f"  evolve_popup.png ({dt_evolve:.0f}ms): ME={[(s['cardId'], s['name'], s['artScore']) for s in me_slots]}")
    print(f"  evolve_popup.png         OP={[(s['cardId'], s['name'], s['artScore']) for s in op_slots]}")

    st_fail = reader.read_frame(_load_rgb(ROOT / "logs" / "auto_play" / "live_last_focus_fail.png"), scan_board=True)
    op_fail_ids = [int(s.get("cardId") or 0) for s in st_fail["opponent"]["boardSlots"]]
    me_fail_slots = st_fail["me"]["boardSlots"]
    assert op_fail_ids == [10171110], f"live_last_focus_fail 敌方识别异常: {st_fail['opponent']['boardSlots']}"
    assert any(
        s.get("kind") == "amulet" and int(s.get("cardId") or 0) == 90001210 and s.get("stack") == 1 and s.get("canActivate") is True
        for s in me_fail_slots
    ), f"live_last_focus_fail 漏检神域的物证: {me_fail_slots}"
    print(f"  live_last_focus_fail.png: ME={[(s['cardId'], s['name'], s.get('stack'), s.get('canActivate'), s['artScore']) for s in me_fail_slots]}")
    print(f"                            OP={[(s['cardId'], s['name'], s['artScore']) for s in st_fail['opponent']['boardSlots']]}")

    st_now = reader.read_frame(_load_rgb(ROOT / "data" / "sv2" / "_now.png"), scan_board=True)
    me_now_ids = [int(s.get("cardId") or 0) for s in st_now["me"]["boardSlots"]]
    assert 10031210 in me_now_ids, f"_now.png 未识别出魔女的炼金炉: {st_now['me']['boardSlots']}"
    assert any(int(s.get("cardId") or 0) == 10031210 and s.get("canActivate") is True for s in st_now["me"]["boardSlots"]), (
        f"_now.png 魔女的炼金炉应判为可启动: {st_now['me']['boardSlots']}"
    )
    print(f"  _now.png: ME={[(s['cardId'], s['name'], s['artScore']) for s in st_now['me']['boardSlots']]}")

    for tag, st_chk in (("evolve_popup", st_evolve), ("live_last_focus_fail", st_fail), ("_now", st_now)):
        ghosts = [s for s in st_chk["me"]["boardSlots"] if s.get("kind") == "follower" and int(s.get("cardId") or 0) == 0]
        assert not ghosts, f"{tag} 出现未知幽灵随从: {ghosts}"

    st_gp = reader.read_frame(_load_rgb(ROOT / "logs" / "auto_play" / "live_after_gp.png"), scan_board=True)
    assert st_gp["phase"] == "battle" and len(st_gp["me"]["hand"]) == 5, f"live_after_gp 解析异常: {st_gp['me']['hand']}"
    print(f"  live_after_gp.png: Hand={[(c['cardId'], c['name']) for c in st_gp['me']['hand']]}")
    print("  PASS: 所有实机战局样本 100% 识别命中（含神域的物证，零幽灵随从）")
    return reader


def test_f_result_button_and_incremental_art(reader: SVWBStateReader) -> None:
    print("[Test F] 校验结算页「对战」再开按钮兜底与增量卡图 skip_art_match 提速...")
    res_img = _load_rgb(ROOT / "logs" / "auto_play" / "action_after.png")
    st_res = reader.read_frame(res_img, scan_board=False)
    assert st_res["phase"] == "result" and st_res["actionButton"] and st_res["actionButton"]["text"] == "对战", (
        f"action_after.png 结算页按钮识别异常: {st_res}"
    )

    # 抹除右下角蓝色圆球上的“对战”二字，模拟光效遮挡导致 OCR 漏字，验证蓝球像素兜底不会误点返回主界面
    vh_r, vw_r = res_img.shape[:2]
    masked_img = res_img.copy()
    masked_img[int(vh_r * 0.65):int(vh_r * 0.74), int(vw_r * 0.80):int(vw_r * 0.88)] = (24, 130, 235)
    st_res_fb = reader.read_frame(masked_img, scan_board=False)
    assert st_res_fb["phase"] == "result" and st_res_fb["actionButton"] and st_res_fb["actionButton"]["text"] == "对战", (
        f"结算页蓝球像素兜底失效: {st_res_fb}"
    )

    evolve_img = _load_rgb(ROOT / "logs" / "auto_play" / "evolve_popup.png")
    t0 = time.perf_counter()
    st_fast = reader.read_frame(evolve_img, scan_board=True, skip_art_match=True)
    dt_fast = (time.perf_counter() - t0) * 1000
    t1 = time.perf_counter()
    _ = reader.read_frame(evolve_img, scan_board=True, skip_art_match=False)
    dt_full = (time.perf_counter() - t1) * 1000
    assert dt_fast < dt_full, f"skip_art_match=True 未加速: fast={dt_fast:.0f}ms vs full={dt_full:.0f}ms"

    op0 = st_fast["opponent"]["boardSlots"][0]
    assert int(op0.get("cardId") or 0) == 0, f"skip_art_match=True 时随从应延后识别: {op0}"
    ok_inc = reader.enrich_slot_with_art(evolve_img, op0, "op", "follower")
    assert ok_inc and int(op0.get("cardId") or 0) == 10022110, f"增量识别单个槽位失败: {op0}"
    print(f"  PASS: 结算兜底=对战 | skip_art_match 耗时 {dt_fast:.0f}ms (vs 全量 {dt_full:.0f}ms) | 增量命中 {op0['name']}")


def test_c_green_attack_leader_state(reader: SVWBStateReader) -> None:
    print("[Test C] 校验绿框可攻击主战状态与防误报...")
    base_img = _load_rgb(ROOT / "logs" / "auto_play" / "evolve_popup.png")
    st_base = reader.read_frame(base_img, scan_board=True)
    me_f = [s for s in st_base["me"]["boardSlots"] if s["kind"] == "follower"]
    assert len(me_f) == 1
    assert me_f[0]["canAttackLeader"] is False and me_f[0]["attackState"] == "cannot_attack", (
        f"带绿色效果旗子的不可攻击随从发生误报: {me_f[0]}"
    )

    # 在该随从拱门三段外环上绘制真实霓虹绿光（RGB≈(55, 255, 115)）验证绿框可攻击主战检测
    vh = base_img.shape[0]
    cx, cy = int(round(me_f[0]["_cx"])), int(round(me_f[0]["_cy"]))
    rx0, rx1 = int(cx - 0.088 * vh), int(cx + 0.088 * vh)
    ry0, ry1 = int(cy - 0.110 * vh), int(cy + 0.020 * vh)

    green_img = base_img.copy()
    cv2.rectangle(green_img, (rx0, ry0), (rx1, ry1), (48, 255, 108), thickness=6)
    st_green = reader.read_frame(green_img, scan_board=True)
    gf = [s for s in st_green["me"]["boardSlots"] if s["kind"] == "follower"][0]
    assert gf["canAttack"] is True and gf["canAttackLeader"] is True and gf["attackState"] == "can_attack_leader", (
        f"绿框可攻击主战检测失败: {gf}"
    )

    # 在外环绘制霓虹黄光（RGB≈(255, 225, 45)）验证突进仅可攻击随从检测
    yellow_img = base_img.copy()
    cv2.rectangle(yellow_img, (rx0, ry0), (rx1, ry1), (255, 222, 40), thickness=6)
    st_yellow = reader.read_frame(yellow_img, scan_board=True)
    yf = [s for s in st_yellow["me"]["boardSlots"] if s["kind"] == "follower"][0]
    assert yf["canAttack"] is True and yf["canAttackLeader"] is False and yf["attackState"] == "can_attack_follower_only", (
        f"黄框突进检测失败: {yf}"
    )
    print(
        f"  PASS: 原图={me_f[0]['attackState']} | 绿框={gf['attackState']}(sides={gf['greenSidesHit']},ratio={gf['greenGlowRatio']}) | 黄框={yf['attackState']}"
    )


def test_d_click_learn_cache_loop() -> None:
    print("[Test D] 校验未命中点击查询 -> 写入学习缓存 -> 重载秒命中与去重闭环...")
    base_img = _load_rgb(ROOT / "logs" / "auto_play" / "evolve_popup.png")
    crop = extract_board_art_crop(base_img, 799, 502, base_img.shape[0], kind="follower")
    assert crop is not None

    manifest_p = ROOT / "data" / "cards" / "art" / "manifest.json"
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_cache = Path(tmpdir) / "learned_cache"
        am1 = CardArtMatcher(manifest_p, learned_cache_dir=tmp_cache)

        # 写入一个联动别名测试卡号到学习缓存
        wrote1 = am1.learn_from_click(
            crop,
            10544110,
            "约束的《正义》·伊兰翠",
            kind="follower",
            evolved=False,
            ocr_text="休塔尔克",
            style_name="休塔尔克",
        )
        assert wrote1 is True, "首次 learn_from_click 应返回 True"

        # 重复写入相同截图应自动去重
        wrote2 = am1.learn_from_click(
            crop,
            10544110,
            "约束的《正义》·伊兰翠",
            kind="follower",
            evolved=False,
        )
        assert wrote2 is False, "重复 learn_from_click 应去重返回 False"

        # 全新实例化并确认直接从 learned_cache 秒命中
        am2 = CardArtMatcher(manifest_p, learned_cache_dir=tmp_cache)
        t0 = time.perf_counter()
        hit = am2.match_art(crop, kind="follower")
        dt = (time.perf_counter() - t0) * 1000
        assert hit is not None and hit.source == "learned_cache" and hit.card_id == "10544110" and hit.score >= 0.95, (
            f"缓存重载命中失败: {hit}"
        )
        print(f"  PASS: learned_cache 重载秒命中 ({dt:.2f}ms) -> cardId={hit.card_id}, score={hit.score}")


def test_e_live_bridge_smoke() -> None:
    print("[Test E] 校验 live_bridge 模块导入与核心契约兼容...")
    assert hasattr(live_bridge, "LiveBridgeHost")
    assert live_bridge.extract_board_art_crop is not None
    assert live_bridge.extract_hand_art_crop is not None
    print("  PASS: live_bridge 导入与卡图辅助函数就绪")


if __name__ == "__main__":
    test_a_manifest_and_style_aliases()
    reader = test_b_real_screenshots_art_matching()
    test_c_green_attack_leader_state(reader)
    test_d_click_learn_cache_loop()
    test_e_live_bridge_smoke()
    test_f_result_button_and_incremental_art(reader)
    print("\nALL ART RECOGNITION TESTS PASSED!")
