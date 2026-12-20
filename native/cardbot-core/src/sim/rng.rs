/// 与 `src/adapter/mock-game.js` `makeRng` / `shuffle` 逐位对齐的线性同余 PRNG。
#[derive(Debug, Clone)]
pub struct LcgRng {
  state: u32,
}

impl LcgRng {
  #[inline]
  pub fn new(seed: u32) -> Self {
    Self {
      state: if seed == 0 { 1 } else { seed },
    }
  }

  #[inline]
  pub fn next_f64(&mut self) -> f64 {
    self.state = self.state.wrapping_mul(1664525).wrapping_add(1013904223);
    (self.state as f64) / 4294967296.0
  }

  pub fn shuffle<T>(&mut self, arr: &mut [T]) {
    let mut i = arr.len();
    while i > 1 {
      i -= 1;
      let j = (self.next_f64() * ((i + 1) as f64)).floor() as usize;
      arr.swap(i, j.min(i));
    }
  }
}
