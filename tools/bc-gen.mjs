/**
 * BC 数据生成器（M2）。
 *
 * 一局 = 我方（行为策略）vs 对手（默认也是教师），逐步落盘「状态 + 候选 + 教师标签」。
 *
 * 三个刻意的设计选择：
 *   1. 候选顺序用 enumerateActions **原序**，不用 buildCandidates。
 *      buildCandidates 会按教师自己的分数降序排，那样标签恒为 0 号，
 *      CE 训练直接退化成「输个常数」——学生学不到任何东西。
 *   2. 行为策略 70% argmax / 20% 温度采样 / 10% ε-随机，标签一律是教师 argmax。
 *      采样的目的是让状态分布别只沿着教师最优路径走，标签不跟着变。
 *   3. 变长记录：每步只写真实的候选个数。CAND_SLOTS=64 是给固定形状 IPC 用的，
 *      离线数据集没这个约束，中位候选数 ~10 出头，省下的都是磁盘。
 *
 * 用法：
 *   node tools/bc-gen.mjs --games 200 --out E:/bc/smoke.bcx
 *   node tools/bc-gen.mjs --games 100000 --out E:/bc/m2.bcx --seed 1
 *
 * 文件格式（小端）：
 *   头 44B: u32 magic 'BCX1' | u32 version | u32 G_DIM | u32 CAND_DIM | u32 OBS_DIM
 *           | u32 CAND_SLOTS | u32 nClass | u32 games | u32 teacherMode | u32 reserved
 *   每局:   u32 seed | u8 seatFirst(我方是否先手) | u8 winner(0 平/1 我/2 敌) | u16 turnCount
 *           | u32 stepCount
 *   每步:   u16 nCand | u16 label | f16 state[OBS_DIM] | f16 cand[nCand*CAND_DIM]
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { scoreCandidates, chooseIndex, POLICIES } from '../src/decide/search.js';
import { buildCardIndex, encodeStep } from '../src/train/obs.js';
import { G_DIM, CAND_DIM, OBS_DIM, CAND_SLOTS } from '../src/train/schema.js';

const HALF = new Float32Array(1);
const HALF_I = new Int32Array(HALF.buffer);

/** float32 → IEEE half（f16），返回 u16。数据只需喂 TensorBoard 级的精度。 */
function toHalf(v) {
  HALF[0] = v;
  const x = HALF_I[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00; // Inf / NaN → 饱和到 Inf，训练里自然会暴露
  exp = exp - 127 + 15;
  if (exp <= 0) return sign; // 下溢到 0（本项目的特征量级用不到 subnormal 精度）
  if (exp >= 0x1f) return sign | 0x7c00;
  return sign | (exp << 10) | (mant >>> 13);
}

function parseArgs(argv) {
  const out = {
    games: 200,
    out: 'E:/bc/smoke.bcx',
    seed: 1,
    maxTurns: 40,
    teacher: 'heuristic',
    opponent: 'teacher',
    mirror: true,
    explore: true,
    bufferMB: 16,
    withScores: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--games') out.games = Number(next());
    else if (a === '--out') out.out = next();
    else if (a === '--seed') out.seed = Number(next());
    else if (a === '--max-turns') out.maxTurns = Number(next());
    else if (a === '--teacher') out.teacher = next();
    else if (a === '--opponent') out.opponent = next(); // teacher | builtin
    else if (a === '--no-mirror') out.mirror = false;
    else if (a === '--no-explore') out.explore = false; // 关闭 20% 采样 + 10% ε（用来自测）
    else if (a === '--with-scores') out.withScores = true; // 每步额外存候选分数（评估 tie 用）
    else throw new Error(`未知参数 ${a}`);
  }
  if (!['heuristic', 'search'].includes(out.teacher)) throw new Error(`--teacher 只认识 heuristic|search，收到 ${out.teacher}`);
  return out;
}

/** 与对局推进共用的 Xorshift 式 PRNG：同一 seed 必须能复现同一份数据。 */
function makeRng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

/** 行为策略：70% argmax / 20% 温度采样 / 10% ε-随机（ε 只在整个候选表上均匀取）。 */
function behaviourIndex(scores, rng, explore) {
  if (!explore) return chooseIndex(scores, { policy: POLICIES.argmax });
  const r = rng();
  if (r < 0.1) return Math.floor(rng() * scores.length) % scores.length;
  if (r < 0.3) return chooseIndex(scores, { policy: POLICIES.sample, temperature: 2.0, rng });
  return chooseIndex(scores, { policy: POLICIES.argmax });
}

const STRIDE = OBS_DIM + CAND_SLOTS * CAND_DIM;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ruleset = await loadRuleset();
  const cards = loadCards();
  const cardIdx = buildCardIndex(cards.cards ?? cards);
  const deckLib = loadDecks();
  const byClass = new Map();
  for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
  const pool = [...byClass.values()];

  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  const fd = fs.openSync(args.out, 'w');

  const header = Buffer.alloc(44);
  header.write('BCX1', 0, 'ascii');
  // version 2 = 每步尾部多一段 f16 分数（--with-scores）。读取端按 version 分支，
  // v1 的老文件仍然能读。
  header.writeUInt32LE(args.withScores ? 2 : 1, 4);
  header.writeUInt32LE(G_DIM, 8);
  header.writeUInt32LE(CAND_DIM, 12);
  header.writeUInt32LE(OBS_DIM, 16);
  header.writeUInt32LE(CAND_SLOTS, 20);
  header.writeUInt32LE(pool.length, 24);
  header.writeUInt32LE(args.games, 28);
  header.writeUInt32LE(args.teacher === 'search' ? 1 : 0, 32);
  header.writeUInt32LE(args.mirror ? 1 : 0, 36);
  header.writeUInt32LE(0, 40);
  fs.writeSync(fd, header);

  // 写缓冲：每步一次 writeSync 对小记录太贵，攒够再落盘。
  let buf = Buffer.allocUnsafe(args.bufferMB * 1024 * 1024);
  let off = 0;
  const need = (n) => {
    if (off + n <= buf.length) return;
    fs.writeSync(fd, buf, 0, off);
    off = 0;
    if (n > buf.length) buf = Buffer.allocUnsafe(n);
  };

  const obsBuf = new Float32Array(STRIDE);
  const mask = new Uint8Array(CAND_SLOTS);
  // 整段一次性转 half，再成块 copy 进写缓冲。逐元素 writeUInt16LE 在
  // 千万级步数下是主要开销，实测会慢一个数量级。
  const halfBuf = Buffer.allocUnsafe(STRIDE * 2);
  const halfU16 = new Uint16Array(halfBuf.buffer, halfBuf.byteOffset, STRIDE);
  const packHalf = (count) => {
    for (let i = 0; i < count; i += 1) halfU16[i] = toHalf(obsBuf[i]);
  };

  const stats = { games: 0, steps: 0, cands: 0, trunc: 0, win: 0, lose: 0, draw: 0, bad: 0, maxCand: 0 };
  const candHist = new Map();
  const teacherMode = args.teacher;
  const oppOpponent = args.opponent === 'builtin' ? null : (state, rs) => pickTeacherAction(state, rs, teacherMode);

  function pickTeacherAction(state, rs, mode) {
    const { actions, scores } = scoreCandidates(state, rs, mode);
    const i = chooseIndex(scores, { policy: POLICIES.argmax });
    return actions[i] ?? null;
  }

  const t0 = Date.now();
  for (let gi = 0; gi < args.games; gi += 1) {
    const seed = (args.seed * 1000003 + gi * 7919) >>> 0;
    const mySeat = gi % 2 === 0 ? 'first' : 'second';
    const d0 = pool[gi % pool.length];
    const d1 = args.mirror ? d0 : pool[(gi * 3 + 1) % pool.length];
    const rng = makeRng(seed ^ 0x5bf03635);

    const ad = createMockAdapter({
      ruleset,
      cards,
      decks: [d0, d1],
      seed,
      mySeat,
      maxTurns: args.maxTurns,
      opponentDecider: oppOpponent,
    });

    const steps = [];
    let guard = 0;
    while (!ad.isOver() && guard < 400) {
      const state = await ad.readState();
      const actions = enumerateActions(state, ruleset);
      if (actions.length === 0) break;
      const { scores } = scoreCandidates(state, ruleset, teacherMode);
      // enumerateActions 与 scoreCandidates 必须同序同长，否则标签全错位
      if (scores.length !== actions.length) {
        throw new Error(`候选表长度不一致：enumerate ${actions.length} vs scored ${scores.length}`);
      }
      const n = encodeStep(state, actions, obsBuf, cardIdx, mask);
      if (n < actions.length) stats.trunc += 1;
      const label = chooseIndex(scores, { policy: POLICIES.argmax });
      // obsBuf 每步复用，必须当场序列化：等到局末再读就只剩最后一步了。
      if (label < n) {
        const count = OBS_DIM + n * CAND_DIM;
        packHalf(count);
        // 分数段（v2）：教师给每个候选打了多少分。存它只为评估时能算
        // 「tie 感知一致率」——教师有 20%+ 的步 top1 与 top2 同分，
        // 学生挑中同分的另一个不该算错。训练不读这段。
        let extraBytes = 0;
        if (args.withScores) {
          for (let k = 0; k < n; k += 1) {
            const v = scores[k];
            halfU16[count + k] = toHalf(v > 65000 ? 65000 : v < -65000 ? -65000 : v);
          }
          extraBytes = n * 2;
        }
        steps.push({ n, label, bytes: Buffer.from(halfBuf.subarray(0, count * 2 + extraBytes)) });
      }
      stats.maxCand = Math.max(stats.maxCand, n);
      candHist.set(n, (candHist.get(n) ?? 0) + 1);

      const pick = behaviourIndex(scores, rng, args.explore);
      const action = actions[pick];
      if (!action) break;
      const r = await ad.doAction(action);
      if (!r.ok) {
        stats.bad += 1;
        break;
      }
      guard += 1;
    }

    const res = ad.result();
    const winner = res ? (res.winner === 'me' ? 1 : res.winner === 'opponent' ? 2 : 0) : 0;
    if (winner === 1) stats.win += 1;
    else if (winner === 2) stats.lose += 1;
    else stats.draw += 1;

    // 落盘：局头 + 每步
    need(16);
    buf.writeUInt32LE(seed, off);
    buf.writeUInt8(mySeat === 'first' ? 1 : 0, off + 4);
    buf.writeUInt8(winner, off + 5);
    buf.writeUInt16LE(res?.turns?.me ?? 0, off + 6);
    buf.writeUInt32LE(steps.length, off + 8);
    // reserved 字段现在承载「我方卡组在池里的下标」，用来做逐职业分组统计
    // （跨职业不塌）。老文件该字段恒为 0，读取端只把它当分组标签，不影响解析。
    buf.writeUInt32LE(gi % pool.length, off + 12);
    off += 16;

    for (const s of steps) {
      const rec = 4 + s.bytes.length;
      need(rec);
      buf.writeUInt16LE(s.n, off);
      buf.writeUInt16LE(s.label, off + 2);
      s.bytes.copy(buf, off + 4);
      off += rec;
      stats.steps += 1;
      stats.cands += s.n;
    }
    stats.games += 1;

    if ((gi + 1) % Math.max(1, Math.floor(args.games / 20)) === 0 || gi + 1 === args.games) {
      const el = (Date.now() - t0) / 1000;
      const eta = (el / (gi + 1)) * (args.games - gi - 1);
      console.log(
        `  ${gi + 1}/${args.games} 步${stats.steps} 均候选${(stats.cands / Math.max(1, stats.steps)).toFixed(1)} ` +
          `胜${stats.win}负${stats.lose}平${stats.draw} 异常${stats.bad} 截断${stats.trunc} ` +
          `${(el / (gi + 1) * 1000).toFixed(1)}ms/局 ETA ${eta.toFixed(0)}s`,
      );
    }
  }

  if (off > 0) fs.writeSync(fd, buf, 0, off);
  fs.closeSync(fd);

  const total = fs.statSync(args.out).size;
  const hist = [...candHist.entries()].sort((a, b) => a[0] - b[0]);
  const mid = idx => {
    let acc = 0;
    for (const [n, c] of hist) {
      acc += c;
      if (acc >= stats.steps * idx) return n;
    }
    return hist[hist.length - 1][0];
  };
  console.log('\n--- 生成完成 ---');
  console.log(`文件        ${args.out}  ${(total / 1024 / 1024).toFixed(1)} MB`);
  console.log(`局/步       ${stats.games} 局 / ${stats.steps} 步`);
  console.log(`均候选      ${(stats.cands / Math.max(1, stats.steps)).toFixed(2)} 中位 ${mid(0.5)} 最大 ${stats.maxCand}`);
  console.log(`胜/负/平    ${stats.win}/${stats.lose}/${stats.draw}  异常 ${stats.bad}  截断 ${stats.trunc}`);
  console.log(`每步字节    ${((total - 44) / Math.max(1, stats.steps)).toFixed(0)}`);
  if (stats.trunc > 0) console.log(`⚠ 有 ${stats.trunc} 步候选被 CAND_SLOTS 截断，标签可能落在截断区外`);
  if (stats.bad > 0) console.log(`⚠ 行为策略产生了 ${stats.bad} 次非法动作（该局提前截断）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
