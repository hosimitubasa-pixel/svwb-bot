use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashMap;

/// 从候选下标里不重复地抽 `count` 个，返回按原序排好的下标数组（对齐 `src/core/randompick.js`）。
pub fn draw_branch_indexes(
  pool: &[usize],
  count: Option<i32>,
  rng: &mut Option<&mut dyn FnMut() -> f64>,
) -> Vec<usize> {
  let raw_want = match count {
    Some(c) if c > 0 => c as usize,
    _ => 1,
  };
  let want = pool.len().min(raw_want);
  if want == 0 {
    return Vec::new();
  }
  if want >= pool.len() || rng.is_none() {
    return pool[..want].to_vec();
  }
  let rand_fn = rng.as_mut().unwrap();
  let mut arr = pool.to_vec();
  for i in 0..want {
    let r = rand_fn();
    let span = arr.len() - i;
    let off = if r.is_finite() {
      ((r * (span as f64)).floor() as isize).clamp(0, (span - 1) as isize) as usize
    } else {
      0
    };
    arr.swap(i, i + off);
  }
  let mut chosen = arr[..want].to_vec();
  chosen.sort_unstable();
  chosen
}

fn chosen_for_group(
  ops: &[Value],
  group: &str,
  sig: &str,
  count: Option<i32>,
  rng: &mut Option<&mut dyn FnMut() -> f64>,
  pick_book: &mut Option<&mut HashMap<String, Vec<usize>>>,
  pools: &mut HashMap<String, Vec<usize>>,
  local_chosen: &mut HashMap<String, Vec<usize>>,
) -> Vec<usize> {
  let key = format!("{}#{}", group, sig);
  if let Some(book) = pick_book.as_deref() {
    if let Some(hit) = book.get(&key) {
      return hit.clone();
    }
  } else if let Some(hit) = local_chosen.get(&key) {
    return hit.clone();
  }

  let pool = pools.entry(key.clone()).or_insert_with(|| {
    let mut p = Vec::new();
    for other in ops {
      if other.get("pickGroup").and_then(|v| v.as_str()) != Some(group) {
        continue;
      }
      let osig = other
        .get("pickSig")
        .and_then(|v| v.as_str())
        .unwrap_or("");
      if osig != sig {
        continue;
      }
      if let Some(idx) = other.get("pickIndex").and_then(|v| v.as_u64()) {
        let iu = idx as usize;
        if !p.contains(&iu) {
          p.push(iu);
        }
      }
    }
    p.sort_unstable();
    p
  });

  let chosen = draw_branch_indexes(pool, count, rng);
  if let Some(book) = pick_book.as_deref_mut() {
    book.insert(key, chosen.clone());
  } else {
    local_chosen.insert(key, chosen.clone());
  }
  chosen
}

/// 把 op 列表里的「随机发动 N 个」分支就地择签（对齐 `src/core/randompick.js`）。
pub fn resolve_random_pick_ops_cow<'a>(
  ops: Cow<'a, [Value]>,
  rng: &mut Option<&mut dyn FnMut() -> f64>,
  pick_book: Option<&mut HashMap<String, Vec<usize>>>,
) -> Cow<'a, [Value]> {
  if ops.is_empty()
    || !ops
      .iter()
      .any(|op| op.get("pickGroup").and_then(|v| v.as_str()).is_some())
  {
    return ops;
  }
  Cow::Owned(resolve_random_pick_ops(ops.into_owned(), rng, pick_book))
}

pub fn resolve_random_pick_ops(
  ops: Vec<Value>,
  rng: &mut Option<&mut dyn FnMut() -> f64>,
  mut pick_book: Option<&mut HashMap<String, Vec<usize>>>,
) -> Vec<Value> {
  if ops.is_empty()
    || !ops
      .iter()
      .any(|op| op.get("pickGroup").and_then(|v| v.as_str()).is_some())
  {
    return ops;
  }

  let mut pools: HashMap<String, Vec<usize>> = HashMap::new();
  let mut local_chosen: HashMap<String, Vec<usize>> = HashMap::new();
  let mut out = Vec::with_capacity(ops.len());

  for op in &ops {
    let Some(group) = op.get("pickGroup").and_then(|v| v.as_str()) else {
      out.push(op.clone());
      continue;
    };
    let sig = op.get("pickSig").and_then(|v| v.as_str()).unwrap_or("");
    let pick_count = op
      .get("pickCount")
      .and_then(|v| v.as_f64())
      .filter(|f| f.is_finite())
      .map(|f| f.trunc() as i32);
    let pick_idx = op.get("pickIndex").and_then(|v| v.as_u64()).map(|n| n as usize);
    let chosen = chosen_for_group(
      &ops,
      group,
      sig,
      pick_count,
      rng,
      &mut pick_book,
      &mut pools,
      &mut local_chosen,
    );
    let Some(pi) = pick_idx else {
      continue;
    };
    if !chosen.contains(&pi) {
      continue;
    }

    let mut dead = false;
    if let Some(parents) = op.get("pickParents").and_then(|v| v.as_array()) {
      for par in parents {
        let Some(pgroup) = par.get("group").and_then(|v| v.as_str()) else {
          continue;
        };
        let psig = par.get("sig").and_then(|v| v.as_str()).unwrap_or("");
        let pcount = par
          .get("count")
          .and_then(|v| v.as_f64())
          .filter(|f| f.is_finite())
          .map(|f| f.trunc() as i32);
        let pidx = par.get("index").and_then(|v| v.as_u64()).map(|n| n as usize);
        let pchosen = chosen_for_group(
          &ops,
          pgroup,
          psig,
          pcount,
          rng,
          &mut pick_book,
          &mut pools,
          &mut local_chosen,
        );
        if !pidx.is_some_and(|i| pchosen.contains(&i)) {
          dead = true;
          break;
        }
      }
    }
    if !dead {
      out.push(op.clone());
    }
  }
  out
}
