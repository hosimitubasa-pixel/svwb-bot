use serde_json::Value;

/// 把 op 列表里的 `randomUnfired` 就地展开成这个时点发动的模式（对齐 `src/core/unfired.js`）。
pub fn resolve_unfired_ops(
  ops: Vec<Value>,
  host_unfired: Option<&mut Vec<usize>>,
  mut rng: Option<&mut dyn FnMut() -> f64>,
) -> Vec<Value> {
  if ops.is_empty()
    || !ops
      .iter()
      .any(|op| op.get("op").and_then(|v| v.as_str()) == Some("randomUnfired"))
  {
    return ops;
  }

  let mut host_ref = host_unfired;
  let mut out = Vec::with_capacity(ops.len());
  for op in ops {
    if op.get("op").and_then(|v| v.as_str()) != Some("randomUnfired") {
      out.push(op);
      continue;
    }
    let Some(modes) = op.get("modes").and_then(|v| v.as_array()) else {
      continue;
    };
    if modes.is_empty() {
      continue;
    }

    let left: Vec<usize> = (0..modes.len())
      .filter(|i| host_ref.as_deref().is_none_or(|done| !done.contains(i)))
      .collect();
    if left.is_empty() {
      continue;
    }

    let order = op.get("order").and_then(|v| v.as_str()).unwrap_or("");
    let chosen = if order == "sequential" {
      left[0]
    } else if let Some(rand_fn) = rng.as_deref_mut() {
      let r = rand_fn();
      let at = if r.is_finite() {
        ((r * (left.len() as f64)).floor() as isize).clamp(0, (left.len() - 1) as isize) as usize
      } else {
        0
      };
      left[at]
    } else {
      left[0]
    };

    if let Some(done) = host_ref.as_deref_mut() {
      done.push(chosen);
    }

    if let Some(picked) = modes[chosen].as_array() {
      out.extend(picked.iter().cloned());
    }
  }
  out
}
