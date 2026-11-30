// 向量化环境：把 `mock-game` 的**单局**适配器包成 K 局并行、定长缓冲的输出。
//
// 存在的唯一理由就是吞吐：单局逐步跑，每步的 Python 前向往返会把
// 上限压到几百步/s（SWB-RL 现状 72 步/s 就是这个形状）。要 2000+ 步/s
// 必须让 K 个局面**同时**停在「等策略决定」这一步，然后一次前向出 K 个动作，
// 一次 IPC 发过去。K=64~256 时，前向与 IPC 的成本被摊薄到每步微秒级。
//
// 纪律：
//   - 回合结束后的对手回合仍然走 adapter 内部（runOpponentTurn 是规则，不是 AI），
//     所以一个「step」= 我方一个动作。这与 M2/M3 的记账口径一致。
//   - 一局结束立刻用下一个种子重开，**不空转**：K 条轨道永远都在役。
//   - 超出 CAND_SLOTS 的候选被截断，截断次数进 `stats.truncated`——可见，
//     而不是让网络少看一半动作。

import { createMockAdapter } from '../adapter/mock-game.js';
import { enumerateActions } from '../core/legality.js';
import { boardValue } from '../decide/heuristic.js';
import { encodeStep } from './obs.js';
import { OBS_DIM, CAND_SLOTS, CAND_DIM } from './schema.js';

/** 一局的生命周期账本：回报用「胜负 + 血量差」，不做任意中间 shaping（见 rewardOf）。 */
const WIN_REWARD = 1.0;
const LOSS_REWARD = -1.0;
const DRAW_REWARD = 0.0;

/**
 * 座位解析。
 *
 * `first` / `second`：固定座位。
 * `alternate`：**按 seed 定一个座位**，整格 K 个 env 全同座位。这个名字有误导性，
 *   但历史 bench 胜率全部建立在它上面，语义不能动。
 * `split`：按 env 下标奇偶交替 ⇒ 一格内座位各半。**交叉对战（我方臂 vs 对方臂）
 *   必须用它**：否则每个 seed 只有一种座位，而 deck 142 镜像对局里先手本身是劣势，
 *   「双方胜率都 < 50%」就会作为纯座位伪影出现，把策略差异整个淹没。
 */
function resolveSeat(mode, seed, i) {
  if (mode === 'split') return (i & 1) ? 'second' : 'first';
  if (mode === 'alternate') return ((seed >>> 17) & 1) ? 'second' : 'first';
  return mode;
}

// 势能型 shaping 的系数。两项都除以「典型局势差」压到 ≈0.5 量级，再 clamp 到 ±1：
// Φ 必须有界，否则轨迹求和不再望远镜相消，早局状态会支配总回报。
const PHI_HP_SCALE = 20;
const PHI_BOARD_SCALE = 25;
const PHI_HP_WEIGHT = 0.5;
const PHI_BOARD_WEIGHT = 0.5;

export class VectorEnv {
  /**
   * @param {object} opts
   * @param {object} opts.ruleset
   * @param {object} opts.cards      loadCards() 的产物
   * @param {Array}  opts.deckPool   卡组池（每局随机取两副）
   * @param {Map}    opts.cardIdx    buildCardIndex(cards)
   * @param {number} [opts.numEnvs]  K
   * @param {number} [opts.seed]     总种子；第 i 局用 seed*100003 + episode
   * @param {number} [opts.maxTurns] 超过即判平局（与 bench 同一口径）
   */
  constructor({
    ruleset,
    cards,
    deckPool,
    cardIdx,
    numEnvs = 64,
    seed = 1,
    maxTurns = 40,
    // M2 评估口子：对手座位交给外部决策函数（教师），不传就是原来的内置假 AI。
    // 默认 null 保持 M1/M3 的既有行为不变。
    opponentDecider = null,
    // 我方坐哪个座位。'first' 是历史默认；'alternate' 按 seed 位各半，
    // 这样单次批量评估里两个座位自动都有样本，不必跑两遍。
    seatMode = 'first',
    // 'mixed' 是历史默认（两座位各按 seed 抽卡组）；'mirror' 让双方同卡组，
    // 评估时必须用 mirror，否则胜率里混着卡组强度差，看不出策略强弱。
    // 'vsPool' 固定 deckPool[0] 为我方、对手从 deckPool[1..] 里按 seed 抽 —— 用来回答
    // 「同一套卡组对不同对手，最优权重是不是不一样」。deckPool 只给一套时退化为 mirror
    // （否则会取到 undefined，卡组为空直接崩）。
    deckMode = 'mixed',
    // 势能型奖励 shaping（Ng et al. 1999）。默认 'off'：M1/M2/M3 既有结果全部
    // 由默认路径产出，不能被这次试验悄悄改动。'potential' 的动机与安全性论证见
    // docs/m3-reward-shaping.md —— 简言之 r' = r + γΦ(s') − Φ(s) 且 Φ(终局)=0，
    // 沿轨迹望远镜相消，不改变最优策略，只是把同一个 ±1 摊到每一步。
    shaping = 'off',
    // 必须与 ppo_train 的 --gamma 一致，否则相消失效（静默错误，不会崩）。
    gamma = 0.99,
    // 开局换牌（引擎 mock-game 的 mulligan 钩子）：{ keep: (handCard) => boolean }。
    // 只作用于我方 —— 对手是木桩/教师，给它换牌只会污染对照。
    // 默认 null ⇒ 不换牌，历史全部读数（含所有 bench 锚点）都在这个前提下产出。
    mulligan = null,
  }) {
    this.ruleset = ruleset;
    this.cards = cards;
    this.deckPool = deckPool;
    this.cardIdx = cardIdx;
    this.K = numEnvs;
    this.seed = seed;
    this.maxTurns = maxTurns;
    this.opponentDecider = typeof opponentDecider === 'function' ? opponentDecider : null;
    this.seatMode = seatMode;
    this.deckMode = deckMode;
    this.shaping = shaping === 'potential' ? 'potential' : 'off';
    this.gamma = gamma;
    this.mulligan = mulligan && typeof mulligan.keep === 'function' ? mulligan : null;

    /** 每步输出：state 段 + 候选段，K 行连续排布。 */
    this.obs = new Float32Array(this.K * (OBS_DIM + CAND_SLOTS * CAND_DIM));
    this.mask = new Uint8Array(this.K * CAND_SLOTS);
    /** 每局当前候选动作的**原始对象**（Python 选完序号后要按它执行）。 */
    this.actions = new Array(this.K).fill(null);
    this.episode = new Int32Array(this.K);
    this.turnsTaken = new Int32Array(this.K);
    /** 上一帧的势能 Φ(s_t)。shaping='off' 时恒为 0，不参与记账。 */
    this.phi = new Float32Array(this.K);
    /** step() 里算 Φ 时顺手读出的 state，留给紧随其后的 observe() 复用，避免读两次。 */
    this.pendingState = new Array(this.K).fill(null);
    /**
     * observe() 刚读到的那一帧 state（**只读**，不要改）。
     *
     * pendingState 用完即清，是为了不增加 readState 次数；但「按策略选一个动作」
     * 的下游（教师打分、搜索对照实验）需要原样的 state 才能自己再展开。给一份
     * 不清空的引用即可，不产生额外读取。训练路径完全不看这个字段。
     */
    this.stateAt = new Array(this.K).fill(null);
    this.stats = { truncated: 0, episodes: 0, steps: 0, invalidActions: 0, badIndex: 0, rejected: 0, rejectNotes: [] };

    this.envs = new Array(this.K).fill(null);
    for (let i = 0; i < this.K; i += 1) this._spawn(i);
  }

  _spawn(i) {
    const ep = this.episode[i];
    const seed = (this.seed * 100003 + i * 7919 + ep * 104729) >>> 0;
    const n = this.deckPool.length;
    const d1 = this.deckMode === 'vsPool' ? this.deckPool[0] : this.deckPool[(seed >>> 3) % n];
    const d2 =
      this.deckMode === 'mirror'
        ? d1
        : this.deckMode === 'vsPool'
          ? n > 1
            ? this.deckPool[1 + ((seed >>> 11) % (n - 1))]
            : d1
          : this.deckPool[(seed >>> 11) % n];
    const ad = createMockAdapter({
      ruleset: this.ruleset,
      cards: this.cards,
      decks: [d1, d2],
      seed: seed || 1,
      gameId: `vec-${i}-${ep}`,
      maxTurns: this.maxTurns,
      opponentDecider: this.opponentDecider,
      mulligan: this.mulligan,
      // `alternate` 的语义是「按 seed 定一个座位」——整格 K 个 env 全同座位，不是
      // 逐局交替。历史 bench 结果全部建立在这个语义上，所以**不能改它**。
      // 要在一格内做座位各半（交叉对战必须，否则「双方都 <50%」纯是座位伪影），
      // 用新增的 `split`：按 env 下标奇偶交替，K=36 ⇒ 18 先手 / 18 后手。
      mySeat: resolveSeat(this.seatMode, seed, i),
    });
    this.envs[i] = ad;
    this.turnsTaken[i] = 0;
    this.phi[i] = 0;
    this.pendingState[i] = null;
    return ad;
  }

  /**
   * 势能函数 Φ(s)：从引擎可观测的状态量算出「这局面值多少」。
   *
   * 只用血量差与场面价值差——手牌数/牌库/进化次数的「值多少」正是策略要学的，
   * 写进 Φ 就成了真偏置。定价复用 `heuristic.js` 的 boardValue，不新造单位。
   * 返回值 clamp 到 ±1，有界性见 docs/m3-reward-shaping.md §3。
   */
  _potentialOf(st) {
    const myHp = st?.me?.health ?? 0;
    const opHp = st?.opponent?.health ?? 0;
    const myBoard = boardValue(st?.me?.board ?? []);
    const opBoard = boardValue(st?.opponent?.board ?? []);
    const v =
      PHI_HP_WEIGHT * ((myHp - opHp) / PHI_HP_SCALE) +
      PHI_BOARD_WEIGHT * ((myBoard - opBoard) / PHI_BOARD_SCALE);
    return Math.max(-1, Math.min(1, v));
  }

  _resetOne(i) {
    this.episode[i] += 1;
    this.stats.episodes += 1;
    this._spawn(i);
  }

  /**
   * 采集**全部 K 局**的当前观测。
   *
   * 返回的 `buf` / `mask` 是**内部缓冲的视图**，不是拷贝——调用方发 IPC 前
   * 自己决定要不要 copy（Node 端 `Buffer.from(buf.buffer)` 是零拷贝）。
   * @returns {{obs: Float32Array, mask: Uint8Array, counts: Int32Array}}
   */
  async observe() {
    const stride = OBS_DIM + CAND_SLOTS * CAND_DIM;
    const counts = new Int32Array(this.K);
    for (let i = 0; i < this.K; i += 1) {
      // step() 算 Φ 时已经把 state 读出来了，这里必须复用：再读一次会让
      // readState 翻倍（实测 readState 是 observe 的大头）。缓存用完即清，
      // 避免下一帧误用上一帧的状态。
      const st = this.pendingState[i] ?? (await this.envs[i].readState());
      this.pendingState[i] = null;
      this.stateAt[i] = st;
      const acts = enumerateActions(st, this.ruleset);
      this.actions[i] = acts;
      const off = i * stride;
      const n = encodeStep(
        st,
        acts,
        this.obs.subarray(off, off + stride),
        this.cardIdx,
        this.mask.subarray(i * CAND_SLOTS, (i + 1) * CAND_SLOTS),
      );
      counts[i] = n;
      if (n < acts.length) this.stats.truncated += acts.length - n;
    }
    return { obs: this.obs, mask: this.mask, counts };
  }

  /**
   * 按序号执行每局选定的动作，返回本步结果。
   *
   * `choice[i]` 是第 i 局候选表里的**下标**。已结束的局在这里就地重开，
   * 且当步回报按「新局第 0 步」记账（reward=0, done=true）——
   * done 与 next obs 必须同时有效，agent 循环才能不丢帧。
   * @param {Int32Array|number[]} choice
   */
  async step(choice) {
    const rewards = new Float32Array(this.K);
    const dones = new Uint8Array(this.K);
    const termReason = new Array(this.K).fill(null);
    // 终局附加信息（血量/回合）。**必须在 _resetOne 之前取**——重置会把这局的状态
    // 冲掉，之后从 stateAt 读到的是新一局的局面（踩过：胜局里读到对手还剩 3.5 血）。
    const termInfo = new Array(this.K).fill(null);

    for (let i = 0; i < this.K; i += 1) {
      const ad = this.envs[i];
      if (ad.isOver()) {
        // 上一轮就结束了（理论上不会：结束时当步已重置），保险起见重开
        this._resetOne(i);
        dones[i] = 1;
        continue;
      }
      const acts = this.actions[i];
      const ci = choice[i];
      const act = acts && ci >= 0 && ci < acts.length ? acts[ci] : null;
      if (!act) {
        this.stats.invalidActions += 1;
        this.stats.badIndex += 1;
        // 无效选择：不静默跳过（会把该局卡死在同一步），直接判本局终止并重开
        rewards[i] = LOSS_REWARD;
        dones[i] = 1;
        termReason[i] = 'invalid_action_index';
        if (this.shaping === 'potential') rewards[i] -= this.phi[i];
        this._resetOne(i);
        continue;
      }

      const r = await ad.doAction(act);
      this.stats.steps += 1;
      if (!r.ok) {
        // 枚举出来的动作被执行层拒绝 = 两个引擎的合法集分叉，这是**真 bug**，
        // 不是训练噪声。按惩罚结束本局并计数，把 note 留下来让分叉在指标里显形。
        this.stats.invalidActions += 1;
        this.stats.rejected += 1;
        if (this.stats.rejectNotes.length < 8) this.stats.rejectNotes.push(r.note);
        rewards[i] = LOSS_REWARD;
        dones[i] = 1;
        termReason[i] = `rejected:${r.note}`;
        if (this.shaping === 'potential') rewards[i] -= this.phi[i];
        this._resetOne(i);
        continue;
      }

      if (ad.isOver()) {
        const res = ad.result();
        const myHp = res?.scores?.me ?? res?.me?.health ?? null;
        const opHp = res?.scores?.opponent ?? res?.opponent?.health ?? null;
        rewards[i] = rewardOf(res?.winner, myHp, opHp);
        // Φ(终局) = 0 是望远镜相消的前提：终局步把上一帧的势能全额退掉。
        if (this.shaping === 'potential') rewards[i] -= this.phi[i];
        dones[i] = 1;
        termReason[i] = res?.winner ?? null;
        termInfo[i] = {
          winner: res?.winner ?? null,
          reason: res?.reason ?? null,
          turns: res?.turns ?? null,
          health: res?.health ?? null,
        };
        this._resetOne(i);
      } else if (this.shaping === 'potential') {
        // 非终局：r += γΦ(s_{t+1}) − Φ(s_t)。顺带把 s_{t+1} 读出来缓存给 observe()，
        // 这样 shaping 不增加 readState 次数。
        const st = await ad.readState();
        this.pendingState[i] = st;
        const phiNext = this._potentialOf(st);
        rewards[i] += this.gamma * phiNext - this.phi[i];
        this.phi[i] = phiNext;
      }
    }
    return { rewards, dones, termReason, termInfo };
  }

  /** 当前各局的少量元信息，给日志/调试用。 */
  describe() {
    return {
      K: this.K,
      episodes: [...this.episode],
      stats: { ...this.stats },
    };
  }
}

/**
 * 终局回报。
 *
 * 只用「胜负 ± 1」而不加中间 shaping：中间回报的设计一旦有偏，
 * PPO 会去优化那个偏掉的目标而不是赢——而且表现为「奖励曲线很好看、
 * 对局胜率不涨」，最难归因。血量差只作为**同胜负下的次级信号**，
 * 系数 0.2，保证它不会翻转胜负的排序。
 * @param {string|null} winner  'me' | 'opponent' | 'draw'
 * @param {number|null} myHp
 * @param {number|null} opHp
 */
export function rewardOf(winner, myHp, opHp) {
  if (winner === 'me') return WIN_REWARD;
  if (winner === 'opponent') return LOSS_REWARD;
  if (winner === 'draw') return DRAW_REWARD;
  // 未知终局（maxTurns 判平之外的情况）：用血量差兜底，但不越过 ±1
  if (Number.isFinite(myHp) && Number.isFinite(opHp)) {
    const d = myHp - opHp;
    return Math.max(-1, Math.min(1, d / 20));
  }
  return 0;
}
