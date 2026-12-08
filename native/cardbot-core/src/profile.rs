//! 分桶计时（bucketed profiling）——仅诊断用，**零接口变更**。
//!
//! 设计要点：
//! - 默认关闭：`enabled()` 只是一次 `Relaxed` 原子读；关闭时所有 `scope()` 返回
//!   `None`、所有 `bump_*()` 立即返回，不取时间、不加原子，故 release 产物行为与
//!   未插桩时完全一致。
//! - 打开方式：环境变量 `CARDBOT_PROF=1`（非 `0`/非空即开），或进程内调用
//!   [`force_enable`]（供 `cargo test -- --ignored` 使用）。
//! - 只写 stderr，不参与任何评分/决策计算，不改变 `TurnEndsResult` 等返回结构，
//!   因此 `verify-rust-parity` / `verify-rust-phase3` 的数值门禁不受影响。
//! - 桶之间**允许嵌套**（`Func ⊃ 全部`、`NodeEval ⊃ Leaf*`、`LeafBase ⊃ LeafPhi/LeafMlp/LeafPos`、
//!   `NodeApply/RootApply ⊃ ApplyClone/ApplyExec`），打印表用缩进表示层级，
//!   `未分桶` = `Func - Σ顶层桶`，即插桩覆盖不到的残余。
//! - 动作维度（v2）：`ApplyExec ⊃ PlayCard/Attack/Evolve/Activate/Fusion/ExecOther`、
//!   `PlayCard ⊃ PlayFast/PlaySlow`；报表里的 `n` 列是该桶进入次数，`%parent` 列是相对父桶的占比，
//!   表头 `apply/nodes` 是调用倍率（每次搜索节点要做几次 apply）。
//!
//! 典型用法：
//! ```text
//! CARDBOT_PROF=1 node tools/verify-rust-phase3.mjs      # 看 C-bench-8000 的分桶
//! cargo test --release -- --ignored --nocapture profile_turn_ends_buckets
//! ```

use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

pub const N_BUCKETS: usize = 26;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
pub enum Bucket {
  /// 整个 `enumerate_turn_ends`（顶层，含子桶）
  Func = 0,
  /// `TeRootSnapshot::from_state`
  RootSnap = 1,
  /// 顶层 `enumerate_actions` + `top_index` 建表
  RootEnum = 2,
  /// 顶层子节点 `apply_action_locally` + `classify_child` + `pp_of`
  RootApply = 3,
  /// 顶层 END_TURN 叶子 + 结果组装/收尾
  Tail = 4,
  /// `walk()` 内每次叶子评估整体（含 Leaf* 子桶）
  NodeEval = 5,
  /// `walk()` 内 `enumerate_actions_into`
  NodeEnum = 6,
  /// `walk()` 内子节点 `apply_action_locally`
  NodeApply = 7,
  /// `equiv_action_hash` / `compose_seen_key` / `hash_state_128` / `seen` 插入
  NodeHash = 8,
  /// `walk()` 记账：`moves.clone()`、`top_vals`、`per_first*`、`sum_atk_board`
  NodeBook = 9,
  /// `base_leaf_value_gs_with_ctx` 整体（含 LeafPhi/LeafMlp/LeafPos 子桶）
  LeafBase = 10,
  /// `phi_vector_gs_with_ctx` 特征抽取
  LeafPhi = 11,
  /// `phi_learned_score`（列主序 MLP 前向）
  LeafMlp = 12,
  /// `position_value_gs_with_ctx` 启发式
  LeafPos = 13,
  /// `eval_te_leaf`
  LeafTe = 14,
  /// `opponent_swing`
  LeafSwing = 15,
  /// `GameState::clone()`（`apply_action_locally` 内）
  ApplyClone = 16,
  /// `execute_turn_action`（`apply_action_locally` 内）
  ApplyExec = 17,
  /// `execute_turn_action` 的 `PLAY_CARD` 分支（含 PlayFast / PlaySlow 子桶）
  PlayCard = 18,
  /// `PLAY_CARD` 命中编译批（`fast_ops`）的分支
  PlayFast = 19,
  /// `PLAY_CARD` 落回通用 ops 解释器的分支
  PlaySlow = 20,
  /// `ATTACK` 分支
  Attack = 21,
  /// `EVOLVE` 分支
  Evolve = 22,
  /// `ACTIVATE` 分支
  Activate = 23,
  /// `FUSION` 分支
  Fusion = 24,
  /// `END_TURN` / 额外 PP / 其他动作类型
  ExecOther = 25,
}

impl Bucket {
  #[inline]
  fn idx(self) -> usize {
    self as usize
  }
}

struct Row {
  b: Bucket,
  label: &'static str,
  indent: u8,
}

/// 打印顺序（缩进表示层级）。
const ROWS: [Row; N_BUCKETS] = [
  Row { b: Bucket::Func, label: "func", indent: 0 },
  Row { b: Bucket::RootSnap, label: "root_snap", indent: 1 },
  Row { b: Bucket::RootEnum, label: "root_enum", indent: 1 },
  Row { b: Bucket::RootApply, label: "root_apply", indent: 1 },
  Row { b: Bucket::ApplyClone, label: "apply_clone", indent: 2 },
  Row { b: Bucket::ApplyExec, label: "apply_exec", indent: 2 },
  Row { b: Bucket::PlayCard, label: "play_card", indent: 3 },
  Row { b: Bucket::PlayFast, label: "play_fast", indent: 4 },
  Row { b: Bucket::PlaySlow, label: "play_slow", indent: 4 },
  Row { b: Bucket::Attack, label: "attack", indent: 3 },
  Row { b: Bucket::Evolve, label: "evolve", indent: 3 },
  Row { b: Bucket::Activate, label: "activate", indent: 3 },
  Row { b: Bucket::Fusion, label: "fusion", indent: 3 },
  Row { b: Bucket::ExecOther, label: "exec_other", indent: 3 },
  Row { b: Bucket::NodeEval, label: "node_eval", indent: 1 },
  Row { b: Bucket::LeafBase, label: "leaf_base", indent: 2 },
  Row { b: Bucket::LeafPhi, label: "leaf_phi", indent: 3 },
  Row { b: Bucket::LeafMlp, label: "leaf_mlp", indent: 3 },
  Row { b: Bucket::LeafPos, label: "leaf_pos", indent: 3 },
  Row { b: Bucket::LeafTe, label: "leaf_te", indent: 2 },
  Row { b: Bucket::LeafSwing, label: "leaf_swing", indent: 2 },
  Row { b: Bucket::NodeEnum, label: "node_enum", indent: 1 },
  Row { b: Bucket::NodeApply, label: "node_apply", indent: 1 },
  Row { b: Bucket::NodeHash, label: "node_hash", indent: 1 },
  Row { b: Bucket::NodeBook, label: "node_book", indent: 1 },
  Row { b: Bucket::Tail, label: "tail", indent: 1 },
];

/// `未分桶` 的计算基准：互斥的顶层桶。
const TOP_LEVEL: [Bucket; 9] = [
  Bucket::RootSnap,
  Bucket::RootEnum,
  Bucket::RootApply,
  Bucket::NodeEval,
  Bucket::NodeEnum,
  Bucket::NodeApply,
  Bucket::NodeHash,
  Bucket::NodeBook,
  Bucket::Tail,
];

/// `%parent` 列的基准（未列出的行按 `func` 计）。
const PARENT_OF: [(Bucket, Bucket); 15] = [
  (Bucket::LeafBase, Bucket::NodeEval),
  (Bucket::LeafPhi, Bucket::LeafBase),
  (Bucket::LeafMlp, Bucket::LeafBase),
  (Bucket::LeafPos, Bucket::LeafBase),
  (Bucket::LeafTe, Bucket::NodeEval),
  (Bucket::LeafSwing, Bucket::NodeEval),
  (Bucket::PlayCard, Bucket::ApplyExec),
  (Bucket::PlayFast, Bucket::PlayCard),
  (Bucket::PlaySlow, Bucket::PlayCard),
  (Bucket::Attack, Bucket::ApplyExec),
  (Bucket::Evolve, Bucket::ApplyExec),
  (Bucket::Activate, Bucket::ApplyExec),
  (Bucket::Fusion, Bucket::ApplyExec),
  (Bucket::ExecOther, Bucket::ApplyExec),
  (Bucket::ApplyClone, Bucket::ApplyExec),
];

fn parent_of(b: Bucket) -> Option<Bucket> {
  PARENT_OF
    .iter()
    .find(|(k, _)| *k == b)
    .map(|(_, v)| *v)
}

static NS: [AtomicU64; N_BUCKETS] = [const { AtomicU64::new(0) }; N_BUCKETS];
/// 每个桶被进入的次数（`scope()` 创建即计一次），用于算「调用倍率」与单次耗时。
static COUNTS: [AtomicU64; N_BUCKETS] = [const { AtomicU64::new(0) }; N_BUCKETS];
static CALLS: AtomicU64 = AtomicU64::new(0);
static NODES: AtomicU64 = AtomicU64::new(0);
static LEAVES: AtomicU64 = AtomicU64::new(0);
/// 2 = 未初始化，1 = 开，0 = 关
static ON: AtomicU8 = AtomicU8::new(2);

#[cold]
fn init_from_env() -> bool {
  let on = match std::env::var("CARDBOT_PROF") {
    Ok(v) => !v.is_empty() && v != "0",
    Err(_) => false,
  };
  ON.store(u8::from(on), Ordering::Relaxed);
  on
}

/// 是否开启分桶计时（首次调用时读环境变量并缓存）。
#[inline]
pub fn enabled() -> bool {
  match ON.load(Ordering::Relaxed) {
    2 => init_from_env(),
    v => v == 1,
  }
}

pub fn force_enable() {
  ON.store(1, Ordering::Relaxed);
}

pub fn force_disable() {
  ON.store(0, Ordering::Relaxed);
}

/// 单桶计时守卫；关闭时由 [`scope`] 返回 `None`，不取时间。
pub struct Scope {
  b: Bucket,
  t: Instant,
}

impl Drop for Scope {
  #[inline]
  fn drop(&mut self) {
    NS[self.b.idx()].fetch_add(self.t.elapsed().as_nanos() as u64, Ordering::Relaxed);
  }
}

/// 开一个计时作用域：`let _t = prof::scope(Bucket::NodeEval);`（`_t` 具名，存活到块尾）。
/// 同时累加该桶的进入次数（`COUNTS`），因此 `n` 列就是「调用次数」。
#[inline]
pub fn scope(b: Bucket) -> Option<Scope> {
  if enabled() {
    COUNTS[b.idx()].fetch_add(1, Ordering::Relaxed);
    Some(Scope {
      b,
      t: Instant::now(),
    })
  } else {
    None
  }
}

/// 某个桶被进入的次数。
#[inline]
pub fn count_of(b: Bucket) -> u64 {
  COUNTS[b.idx()].load(Ordering::Relaxed)
}

/// 动作类型 → 动作桶（`execute_turn_action` 的 `match` 分支一一对应）。
#[inline]
pub fn action_bucket(action_type: &str) -> Bucket {
  match action_type {
    "PLAY_CARD" => Bucket::PlayCard,
    "ATTACK" => Bucket::Attack,
    "EVOLVE" => Bucket::Evolve,
    "ACTIVATE" => Bucket::Activate,
    "FUSION" => Bucket::Fusion,
    _ => Bucket::ExecOther,
  }
}

/// 「落入慢路径的牌」直方图（只在 profiling 开启时记录，避免污染正式路径）。
fn slow_cards() -> &'static Mutex<HashMap<String, u64>> {
  static M: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
  M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 记一次「该 card_id 走了通用 ops 解释器（非 `fast_ops` 编译批）」。
#[inline]
pub fn note_slow_card(card_id: &str) {
  if !enabled() {
    return;
  }
  if let Ok(mut m) = slow_cards().lock() {
    *m.entry(card_id.to_owned()).or_insert(0) += 1;
  }
}

/// 慢路径命中最多的前 `top` 张牌（按次数降序）。
pub fn slow_card_top(top: usize) -> Vec<(String, u64)> {
  let Ok(m) = slow_cards().lock() else {
    return Vec::new();
  };
  let mut v: Vec<(String, u64)> = m.iter().map(|(k, c)| (k.clone(), *c)).collect();
  v.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
  v.truncate(top);
  v
}

/// 慢路径命中的总次数与不同卡数。
pub fn slow_card_total() -> (u64, u64) {
  match slow_cards().lock() {
    Ok(m) => (m.values().copied().sum(), m.len() as u64),
    Err(_) => (0, 0),
  }
}

/// 开一个计时作用域包住闭包（块内缩进不变时比 `let _t = scope()` 更稳妥）。
#[inline]
pub fn scoped<R>(b: Bucket, f: impl FnOnce() -> R) -> R {
  let _p = scope(b);
  f()
}

/// 直接累加一段已知耗时（纳秒）。
#[inline]
pub fn add(b: Bucket, ns: u64) {
  if enabled() {
    NS[b.idx()].fetch_add(ns, Ordering::Relaxed);
  }
}

#[inline]
pub fn bump_calls(n: u64) {
  if enabled() {
    CALLS.fetch_add(n, Ordering::Relaxed);
  }
}

#[inline]
pub fn bump_nodes(n: u64) {
  if enabled() {
    NODES.fetch_add(n, Ordering::Relaxed);
  }
}

#[inline]
pub fn bump_leaves(n: u64) {
  if enabled() {
    LEAVES.fetch_add(n, Ordering::Relaxed);
  }
}

pub fn reset() {
  for s in NS.iter() {
    s.store(0, Ordering::Relaxed);
  }
  for s in COUNTS.iter() {
    s.store(0, Ordering::Relaxed);
  }
  CALLS.store(0, Ordering::Relaxed);
  NODES.store(0, Ordering::Relaxed);
  LEAVES.store(0, Ordering::Relaxed);
  if let Ok(mut m) = slow_cards().lock() {
    m.clear();
  }
}

/// 分桶维度取用时长的只读访问器（测试/外部报表用）。
pub fn bucket_ns(b: Bucket) -> u64 {
  ns_of(b)
}

#[inline]
fn ns_of(b: Bucket) -> u64 {
  NS[b.idx()].load(Ordering::Relaxed)
}

/// 生成一张对齐的分桶报表（不打印，便于测试断言/二次加工）。
///
/// 列：`n` = 该桶被进入次数（`scope()` 计数）；`us/n` = 单次耗时；
/// `us/node` = 按搜索节点平摊；`%func` 以整个 `func` 为基准；
/// `%parent` 以父桶为基准（见 [`PARENT_OF`]），可直接读出「动作分支占 apply_exec 多少」。
pub fn report(tag: &str) -> String {
  let calls = CALLS.load(Ordering::Relaxed);
  let nodes = NODES.load(Ordering::Relaxed);
  let leaves = LEAVES.load(Ordering::Relaxed);
  let applies = count_of(Bucket::ApplyExec);
  let func_ns = ns_of(Bucket::Func);
  let mut top_ns = 0_u64;
  for b in TOP_LEVEL {
    top_ns += ns_of(b);
  }
  let calls_f = calls.max(1) as f64;
  let nodes_f = nodes.max(1) as f64;
  let base = if func_ns > 0 {
    func_ns as f64
  } else {
    top_ns.max(1) as f64
  };

  let mut out = String::with_capacity(4096);
  out.push_str(&format!(
    "[PROF][{tag}] calls={calls} nodes={nodes} leaves={leaves} apply_calls={applies} \
apply/nodes={:.2} func={:.3}ms ({:.3}ms/call, {:.2}us/node)\n",
    applies as f64 / nodes_f,
    func_ns as f64 / 1e6,
    func_ns as f64 / 1e3 / calls_f,
    func_ns as f64 / 1e3 / nodes_f
  ));
  out.push_str(&format!(
    "[PROF][{tag}] {:<16}{:>10}{:>11}{:>9}{:>10}{:>8}{:>9}\n",
    "bucket", "n", "total_ms", "us/n", "us/node", "%func", "%parent"
  ));
  for row in ROWS.iter() {
    let ns = ns_of(row.b);
    let n = count_of(row.b);
    let name = format!("{}{}", "  ".repeat(row.indent as usize), row.label);
    let us_n = if n > 0 {
      format!("{:.2}", ns as f64 / 1e3 / n as f64)
    } else {
      "-".to_owned()
    };
    let pct_parent = match parent_of(row.b) {
      Some(p) => {
        let pn = ns_of(p);
        if pn > 0 {
          format!("{:.1}%", (ns as f64) * 100.0 / pn as f64)
        } else {
          "-".to_owned()
        }
      }
      None => "-".to_owned(),
    };
    out.push_str(&format!(
      "[PROF][{tag}] {:<16}{:>10}{:>11.3}{:>9}{:>10.3}{:>7.1}%{:>8}\n",
      name,
      n,
      ns as f64 / 1e6,
      us_n,
      ns as f64 / 1e3 / nodes_f,
      (ns as f64) * 100.0 / base,
      pct_parent
    ));
  }
  let residual = func_ns.saturating_sub(top_ns);
  out.push_str(&format!(
    "[PROF][{tag}] {:<16}{:>10}{:>11.3}{:>9}{:>10.3}{:>7.1}%{:>8}\n",
    "unbucketed",
    "-",
    residual as f64 / 1e6,
    "-",
    residual as f64 / 1e3 / nodes_f,
    (residual as f64) * 100.0 / base,
    "-"
  ));

  let (hits, distinct) = slow_card_total();
  if hits > 0 {
    out.push_str(&format!(
      "[PROF][{tag}] slow-path play cards: hits={hits} distinct={distinct}\n"
    ));
    for (id, c) in slow_card_top(10) {
      out.push_str(&format!(
        "[PROF][{tag}]   {:<26}{:>8}  {:>5.1}%\n",
        id,
        c,
        c as f64 * 100.0 / hits as f64
      ));
    }
  }
  out
}

/// 打印分桶报表到 stderr（关闭时零输出）。
pub fn dump(tag: &str) {
  if !enabled() {
    return;
  }
  eprint!("{}", report(tag));
}
