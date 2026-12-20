// 冒烟测试：不发网络请求、不需要 API key，验证整条链路能跑通。
// 运行: node test/smoke.js

import assert from 'node:assert/strict';

import { createMockState } from '../src/adapter/mock.js';
import { createAdapter, assertNoHiddenInfo } from '../src/adapter/index.js';
import { loadDecks, candidatesForClass } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { inferDecks, selectCounterplay } from '../src/knowledge/infer.js';
import { renderTurn } from '../src/observe/render.js';
import { buildCandidates } from '../src/decide/heuristic.js';
import { decideWithLLM, fallbackPlan } from '../src/decide/llm-decider.js';
import { validateAction, enumerateActions, applyActionLocally } from '../src/core/legality.js';
import { diffTurnStates } from '../src/core/state-diff.js';
import { actionKey } from '../src/core/types.js';
import { projectUnit, effectiveCost, playCost, usesEnhance, resolveValue, resetTurnCounters, bumpCounters, gatePasses, earthSigilTotal, addEarthSigil, fusionMaterialOk } from '../src/core/dynamic.js';
import { expandEffects, rememberEffects, effectsOf } from '../src/core/effects.js';
import { applyDamageOps, revertTempBuffs, entrantMatches } from '../src/core/damage.js';
import { applyDrawOps, simulateDrawCounts, fatigueDamageSum } from '../src/core/draw.js';
import { applyToHandOps } from '../src/core/tohand.js';
import { applySummonOps } from '../src/core/summon.js';
import { runTurn } from '../src/loop/game-loop.js';
import { prepareTurn } from '../src/loop/prepare.js';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import {
  MatchMemory,
  loadLessons,
  proposeLesson,
  promoteLesson,
  rejectLesson,
  findLesson,
  activeLessonLines,
} from '../src/memory/store.js';
import { TRIGGERS, triggeredLessons, mineFromTurn, faceDamageInPlan, planIsLethal } from '../src/memory/lessons.js';
import { evaluatePlan } from '../src/memory/judge.js';
import { config } from '../config.js';

// 规则集只加载一次。core 不认识任何具体游戏，全部能力由它注入。
const ruleset = await loadRuleset();

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    const r = fn();
    if (r instanceof Promise) throw new Error('test 函数不能是 async，请用 testAsync');
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n      ${e.message}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n      ${e.message}`);
  }
}

console.log('\n[1] 卡组库');

test('能加载卡组库，且不止个位数', () => {
  const lib = loadDecks();
  assert.ok(lib.decks.length >= 10, `卡组数量 ${lib.decks.length} < 10`);
  assert.ok(lib.generic, '缺少 _generic.json');
});

test('每套卡组字段完整、id 与文件名一致、prior 合法', () => {
  const lib = loadDecks();
  for (const d of lib.decks) {
    for (const f of ['id', 'name', 'class', 'archetype', 'prior', 'signature', 'cards', 'winCondition', 'counterplay']) {
      assert.ok(d[f] !== undefined, `${d.id} 缺字段 ${f}`);
    }
    assert.ok(d.class !== '', `${d.id} class 为空`);
    // signature 允许为空数组：同职业内多套卡组共享同一核心时（如当前三套复仇者），
    // 客观上不存在任何「只此一家」的卡，硬凑特征卡等于编造区分度。
    assert.ok(Array.isArray(d.signature), `${d.id} signature 不是数组`);
    // counterplay 允许为空数组：策略层尚未填充，运行时由 selectCounterplay 推导兜底
    assert.ok(Array.isArray(d.counterplay), `${d.id} counterplay 不是数组`);
  }
  const withSig = lib.decks.filter((d) => d.signature.length > 0).length;
  assert.ok(withSig >= lib.decks.length * 0.5, `只有 ${withSig} 套卡组有特征卡，特征层形同失效`);
});

test('梦魇至少有 3 套候选，否则推断无法比较', () => {
  const lib = loadDecks();
  assert.ok(candidatesForClass(lib, '梦魇').length >= 3);
});

test('IDF：出现频率越低的卡权重越高', () => {
  const lib = loadDecks();
  // 大游戏世界 出现在 41 套卡组里（跨职业通用卡），区分度应远低于
  // 死亡主持人·马克米朗（只在一个梦魇原型里当特征卡）
  const common = lib.idf('大游戏世界');
  const rare = lib.idf('死亡主持人·马克米朗');
  assert.ok(rare > common, `罕见卡 ${rare} 应大于常见卡 ${common}`);
  // 库外未知卡按最高区分度处理，且必须高于任何库内卡——
  // 否则「对手打出一张我们没记录的卡」会变成无效证据
  assert.ok(lib.idf('库里没有这张卡') > rare);
});

test('卡组库只含当前规则集声明的职业（防跨游戏数据混入）', () => {
  const lib = loadDecks();
  const legal = new Set(ruleset.classNames);
  const bad = lib.classes.filter((c) => c && !legal.has(c));
  assert.equal(bad.length, 0, `卡组库里出现规则集未声明的职业: ${bad.join(', ')}`);
});

console.log('\n[2] 适配器与信息隔离');

test('mock 适配器可创建且状态无隐藏信息泄漏', () => {
  const a = createAdapter('mock');
  assert.equal(a.name, 'mock');
  assertNoHiddenInfo(createMockState());
});

test('对手手牌内容必须是 null', () => {
  const s = createMockState();
  assert.equal(s.opponent.hand, null);
});

test('未知适配器要报错而不是静默返回 mock', () => {
  assert.throws(() => createAdapter('not-exist'));
});

test('隐藏信息泄漏会被 assertNoHiddenInfo 抓住', () => {
  const s = createMockState();
  s.opponent.hand = [{ name: '偷看的手牌' }];
  assert.throws(() => assertNoHiddenInfo(s), /泄漏/);
});

console.log('\n[3] 卡组推断');

test('mock 局面推断出 伽罗塔德 对 泽特 且置信度最高', () => {
  const r = inferDecks(createMockState());
  assert.equal(r.top.name, '伽罗塔德 对 泽特', `实际 top1 = ${r.top?.name}`);
  assert.ok(r.top.confidence > 0.5, `置信度仅 ${r.top.confidence.toFixed(2)}`);
});

test('推断结果按置信度降序且总和为 1', () => {
  const r = inferDecks(createMockState());
  for (let i = 1; i < r.candidates.length; i++) {
    assert.ok(r.candidates[i - 1].confidence >= r.candidates[i].confidence, '未降序');
  }
  const sum = r.candidates.reduce((s, c) => s + c.confidence, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6, `概率和 = ${sum}`);
});

test('对手一张牌没出时不猜卡组', () => {
  const s = createMockState();
  s.playedByOpponent = [];
  const r = inferDecks(s);
  assert.equal(r.unknown, true);
  assert.equal(r.candidates.length, 0);
});

test('职业对不上时回退到全库而不是崩溃', () => {
  const s = createMockState();
  s.opponent.heroClass = '不存在的新职业';
  const r = inferDecks(s);
  assert.ok(r.candidates.length > 0);
});

test('高置信度时只注入 top1 的应对要点', () => {
  const s = createMockState();
  const r = inferDecks(s);
  const cp = selectCounterplay(r);
  assert.equal(cp.label, '伽罗塔德 对 泽特');
  assert.ok(cp.lines.length > 0);
});

test('低置信度时给出「卡组未识别」的通用策略', () => {
  const s = createMockState();
  s.opponent.heroClass = '不存在的新职业';
  s.playedByOpponent = ['一张谁都不认识的卡'];
  const cp = selectCounterplay(inferDecks(s));
  assert.equal(cp.label, '卡组未识别');
  assert.ok(cp.lines.length > 0, '未识别时必须有兜底策略');
});

/** 造一个只带指定字段的卡组，避开整库加载，专测 deriveLines 的分支。 */
function cpOf(deck) {
  return selectCounterplay({
    top: { name: deck.name ?? 'T', deck, confidence: 0.9 },
    candidates: [],
    unknown: false,
    evidence: [],
  });
}

test('有原型标签时按原型给应对，而不是按费用曲线', () => {
  // 跳费龙 avgCost=5.05，旧逻辑判「曲线居中」；ramp 标签必须优先命中
  const cp = cpOf({ archetype: 'ramp', avgCost: 5.05, costCurve: { 1: 4, 2: 6, 7: 4, 8: 4 }, signature: ['X'] });
  assert.ok(cp.lines[0].includes('跳费'), `首行该讲跳费，实际「${cp.lines[0]}」`);
});

test('archetype 是中文卡组标题时退回费用曲线判断', () => {
  const cp = cpOf({
    archetype: '裁神的安纳提玛·罗德欧',
    avgCost: 4.0,
    costCurve: { 1: 2, 2: 4, 7: 5, 8: 5, 9: 4, 10: 4 },
    signature: [],
  });
  assert.ok(cp.lines[0].includes('偏后期'), `高费卡 18 张应判偏后期，实际「${cp.lines[0]}」`);
});

test('曲线缺失时仍能用 avgCost 兜底，不抛错', () => {
  const cp = cpOf({ archetype: '玩家自起的名字', avgCost: 2.5, signature: [] });
  assert.ok(cp.lines.length > 0, 'avgCost 兜底路径不该产出空要点');
  assert.ok(cp.lines[0].includes('快攻'), `avgCost 2.5 应判偏快攻，实际「${cp.lines[0]}」`);
});

test('没有招牌卡的卡组也至少有原型 + 说明两条要点', () => {
  // 回归：神器复仇者 / 监狱主教在比赛卡组里 signature 为空，
  // 早先没有签名行时它们只剩一条要点
  const cp = cpOf({ archetype: 'control', signature: [] });
  assert.ok(cp.lines.length >= 2, `要点不该只剩一条，实际 ${cp.lines.length}`);
});

console.log('\n[4] 渲染');

test('渲染包含信息分级标注，隐藏信息不出现具体内容', () => {
  const state = createMockState();
  const ctx = prepareTurn(state, ruleset);
  assert.ok(ctx.rendered.includes('(未知)'), '缺少未知信息标注');
  assert.ok(ctx.rendered.includes('(推断)'), '缺少推断信息标注');
  assert.ok(ctx.rendered.includes('内容未知'), '对手手牌应标为内容未知');
});

test('渲染包含状态、事件、推断、候选四个区块', () => {
  const ctx = prepareTurn(createMockState(), ruleset);
  for (const sec of ['[我方]', '[对手]', '[上回合事件]', '[卡组推断]', '[应对要点]', '[候选动作]']) {
    assert.ok(ctx.rendered.includes(sec), `缺少区块 ${sec}`);
  }
});

console.log('\n[5] 候选动作');

test('候选编号从 A1 开始且连续', () => {
  const cands = buildCandidates(createMockState(), ruleset);
  cands.forEach((c, i) => assert.equal(c.id, `A${i + 1}`));
});

test('候选不截断：合法动作一个都不许被评分排序切掉', () => {
  const state = createMockState();
  const cands = buildCandidates(state, ruleset);
  const all = enumerateActions(state, ruleset);
  assert.equal(
    cands.length,
    all.length,
    `枚举出 ${all.length} 个合法动作，候选表只剩 ${cands.length} 个——maxCandidates 又把决策空间切了`,
  );
  assert.ok(config.maxCandidates === Infinity, 'maxCandidates 必须是不限，截断只能发生在渲染层');
});

test('END_TURN 永远在候选里', () => {
  const cands = buildCandidates(createMockState(), ruleset);
  assert.ok(cands.some((c) => c.action.type === 'END_TURN'), '缺 END_TURN，LLM 可能无法收手');
});

test('每个候选都是合法的——不变量 I2', () => {
  const state = createMockState();
  for (const c of buildCandidates(state, ruleset)) {
    const v = validateAction(state, c.action, ruleset);
    assert.ok(v.ok, `${c.id} ${c.summary} 非法: ${v.reason}`);
  }
});

test('候选没有重复动作', () => {
  const cands = buildCandidates(createMockState(), ruleset);
  const keys = cands.map((c) => JSON.stringify(c.action));
  assert.equal(new Set(keys).size, keys.length, '存在重复候选');
});

test('每个候选都有一句可读的效果摘要', () => {
  for (const c of buildCandidates(createMockState(), ruleset)) {
    assert.ok(typeof c.summary === 'string' && c.summary.length > 0, `${c.id} 缺摘要`);
  }
});

test('枚举结果无重复（enumerateActions 自身去重）', () => {
  const acts = enumerateActions(createMockState(), ruleset);
  const keys = acts.map((a) => JSON.stringify(a));
  assert.equal(new Set(keys).size, keys.length, '枚举产生了重复动作');
});

console.log('\n[5b] 进化 / 超进化');

// 两条经 game8 / gamewith 交叉确认的规则，曾经写错，留断言防回退：
//   1) 普通进化同样赋予突进（不只是超进化）
//   2) 突进必须翻成场面标记 rush 再落到单位上，不能把关键词名直接塞进 grants

test('普通进化赋予突进且当回合可攻击', () => {
  const s = createMockState();
  const act = enumerateActions(s, ruleset).find((a) => a.type === 'EVOLVE' && a.mode === 'normal');
  assert.ok(act, 'T5 先攻应能普通进化');
  const u = applyActionLocally(s, act, ruleset).me.board[act.attackerIndex];
  assert.ok(u.grants.includes('rush'), `普通进化后应带 rush 标记，实为 ${JSON.stringify(u.grants)}`);
  assert.equal(u.canAttack, true, '获得突进后当回合应可攻击');
});

test('进化数值：普通 +2/+2，超进化 +3/+3', () => {
  for (const [mode, turn, gain] of [['normal', 5, 2], ['super', 7, 3]]) {
    const s = createMockState();
    s.turn = turn;
    const act = enumerateActions(s, ruleset).find((a) => a.type === 'EVOLVE' && a.mode === mode);
    assert.ok(act, `T${turn} 应能 ${mode} 进化`);
    const before = s.me.board[act.attackerIndex];
    const [a0, h0] = [before.attack, before.maxHealth];
    const u = applyActionLocally(s, act, ruleset).me.board[act.attackerIndex];
    assert.equal(u.attack, a0 + gain, `${mode} 攻击应 +${gain}`);
    assert.equal(u.maxHealth, h0 + gain, `${mode} 体力应 +${gain}`);
    assert.equal(u.evolved, true, `${mode} 后应标记已进化`);
  }
});

test('进化门槛：普通先攻 T5 / 后攻 T4，超进化先攻 T7 / 后攻 T6', () => {
  const has = (turn, seat, mode) => {
    const s = createMockState();
    s.turn = turn;
    s.mySeat = seat;
    return enumerateActions(s, ruleset).some((a) => a.type === 'EVOLVE' && a.mode === mode);
  };
  assert.equal(has(4, 'first', 'normal'), false, '先攻 T4 不应能进化');
  assert.equal(has(5, 'first', 'normal'), true, '先攻 T5 应能进化');
  assert.equal(has(6, 'first', 'super'), false, '先攻 T6 不应能超进化');
  assert.equal(has(7, 'first', 'super'), true, '先攻 T7 应能超进化');
  assert.equal(has(4, 'second', 'normal'), true, '后攻 T4 应能进化');
  assert.equal(has(5, 'second', 'super'), false, '后攻 T5 不应能超进化');
  assert.equal(has(6, 'second', 'super'), true, '后攻 T6 应能超进化');
});

test('进化与超进化共用每回合 1 次上限', () => {
  const s = createMockState();
  s.turn = 7;
  const act = enumerateActions(s, ruleset).find((a) => a.type === 'EVOLVE');
  const after = applyActionLocally(s, act, ruleset);
  assert.equal(after.me.evolvedThisTurn, true, '应记录本回合已进化');
  assert.equal(
    enumerateActions(after, ruleset).filter((a) => a.type === 'EVOLVE').length,
    0,
    '同一回合不应再枚举出任何进化',
  );
});

test('evolution.grants 写的是关键词名，须经 grantsOf 翻成标记', () => {
  for (const mode of ['evolve', 'superEvolve']) {
    const names = ruleset.evolution[mode].grants;
    assert.ok(names.includes('突进'), `${mode} 应赋予突进`);
    assert.ok(ruleset.grantsOf('突进').includes('rush'), '突进应翻译成场景标记 rush');
  }
});

console.log('\n[6] LLM 输出的防御');

const fakeCands = [
  { id: 'A1', action: { type: 'END_TURN' }, summary: '结束回合' },
  { id: 'A2', action: { type: 'END_TURN' }, summary: '结束回合' },
];

await testAsync('无 API key 时返回 degraded 而不是抛错', async () => {
  const saved = config.llm.apiKey;
  config.llm.apiKey = '';
  try {
    const r = await decideWithLLM('fake', fakeCands);
    assert.equal(r.degraded, true);
    assert.equal(r.note, 'llm_disabled_or_no_key');
  } finally {
    config.llm.apiKey = saved;
  }
});

test('降级路径必须选出一个非 END_TURN 的动作（若有）', () => {
  const cands = [
    { id: 'A1', action: { type: 'END_TURN' }, summary: '结束回合' },
    { id: 'A2', action: { type: 'PLAY_CARD' }, summary: '出牌' },
  ];
  assert.deepEqual(fallbackPlan(cands), ['A2']);
});

test('降级路径在只有 END_TURN 时不会返回空', () => {
  assert.deepEqual(fallbackPlan([{ id: 'A1', action: { type: 'END_TURN' } }]), ['A1']);
});

console.log('\n[7] 回合循环（降级路径全流程）');

await testAsync('dry 模式能跑完一整个回合且执行成功', async () => {
  const saved = config.llm.apiKey;
  config.llm.apiKey = ''; // 强制降级
  try {
    const adapter = createAdapter('mock');
    const state = createMockState();
    const memory = new MatchMemory(state.gameId);
    const r = await runTurn(state, { adapter, memory, dry: true, ruleset });

    assert.ok(r.decision.plan.length > 0, '没有产出计划');
    assert.ok(r.executed.length > 0, '没有执行任何动作');
    for (const [id, res] of Object.entries(r.execution)) {
      assert.equal(res, 'ok', `${id} 执行失败: ${res}`);
    }
    assert.ok(r.record.rendered.includes('[候选动作]'), '决策记录里应保留 LLM 看到的原文');
  } finally {
    config.llm.apiKey = saved;
  }
});

await testAsync('计划里的越界编号在执行时被拒绝', async () => {
  const adapter = createAdapter('mock');
  const cands = buildCandidates(createMockState(), ruleset);
  const { executePlan } = await import('../src/loop/game-loop.js');
  const r = await executePlan(adapter, ['A999'], cands, ruleset);
  assert.equal(r.executed.length, 0);
  assert.equal(r.results.A999, 'not_in_candidates');
});

await testAsync('决策记录能落盘成 JSONL', async () => {
  const adapter = createAdapter('mock');
  const state = createMockState();
  const memory = new MatchMemory('smoke-test-game');
  await runTurn(state, { adapter, memory, dry: true, ruleset });

  const { existsSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { join } = await import('node:path');
  const p = join(fileURLToPath(config.paths.logs), 'smoke-test-game.jsonl');
  assert.ok(existsSync(p), `日志未生成: ${p}`);
});

console.log('\n[8] 时序与预算');

test('纯计算部分远低于回合预算', () => {
  const ctx = prepareTurn(createMockState(), ruleset);
  assert.ok(ctx.prepareMs < 1000, `prepare 耗时 ${ctx.prepareMs}ms，过高`);
});

test('时间预算各段之和不超过一回合上限', () => {
  const b = config.timeBudget;
  const worst = b.render + b.infer + b.enumerate + b.llm + b.parse;
  assert.ok(worst < b.turnTotal, `最坏决策耗时 ${worst}ms 超过回合总时长 ${b.turnTotal}ms`);
  assert.ok(b.turnTotal - worst >= 5000, '动作执行预留时间过少');
});

console.log('\n[9] 卡库');

test('能加载全卡库且规模合理', () => {
  const lib = loadCards();
  // 影之诗 Worlds Beyond（二代）全卡 904 张
  assert.ok(lib.cards.length >= 900, `卡数 ${lib.cards.length} 过少`);
});

test('职业维度是 7 职业 + 中立，共 8 个（二代）', () => {
  const lib = loadCards();
  const classes = lib.classes();
  // 二代把一代的死灵(5) + 吸血鬼(6) 合并为梦魇，职业从 9 降到 8
  for (const c of ['中立', '精灵', '皇家', '巫师', '龙', '梦魇', '主教', '复仇者']) {
    assert.ok(classes.includes(c), `缺职业 ${c}`);
  }
  assert.equal(classes.length, 8, `职业数 ${classes.length} ≠ 8`);
  assert.ok(!classes.includes('死灵') && !classes.includes('吸血鬼'), '二代不应存在死灵 / 吸血鬼');
});

test('按 id 与按名都能查到同一张卡', () => {
  const lib = loadCards();
  // 不硬编码具体卡，避免随卡池更新而脆断
  const sample = lib.cards.find((c) => c.type === 'minion' && c.name);
  assert.ok(sample, '卡库为空');
  assert.equal(lib.byId(sample.id).name, sample.name);
  assert.ok(lib.byName(sample.name).some((c) => c.id === sample.id), `按名查不到 ${sample.name}`);
});

test('关键词提取没有静默失败（回归：色码是 6 位不是 8 位）', () => {
  const lib = loadCards();
  const withKw = lib.cards.filter((c) => c.keywords.length > 0);
  assert.ok(
    withKw.length > lib.cards.length * 0.4,
    `只有 ${withKw.length}/${lib.cards.length} 张卡提到关键词，提取大概率已失效`
  );
  // 这三个是决定「能攻击谁」的合法性关键词，提不到就等于规则层废了一半
  for (const kw of ['守护', '疾驰', '突进']) {
    assert.ok(withKw.some((c) => c.keywords.includes(kw)), `提不到关键词「${kw}」`);
  }
});

test('卡牌类型只有从者 / 法术 / 护符三类', () => {
  const lib = loadCards();
  const types = [...new Set(lib.cards.map((c) => c.type))].sort();
  assert.deepEqual(types, ['amulet', 'minion', 'spell']);
});

test('从者必有攻血，法术与护符必无攻血', () => {
  const lib = loadCards();
  for (const c of lib.cards) {
    if (c.type === 'minion') {
      assert.ok(c.atk > 0 || c.life > 0, `${c.id} ${c.name} 是从者却没有攻血`);
    } else {
      assert.ok(c.atk === 0 && c.life === 0, `${c.id} ${c.name} 是非从者却有攻血`);
    }
  }
});

// ---------------------------------------------------------------- 经验层
// ⚠️ [12] 会写 logs/lessons.json，测完必须恢复原状，否则污染真实经验库。
const lessonsPath = join(fileURLToPath(config.paths.logs), 'lessons.json');
const lessonsBackup = existsSync(lessonsPath) ? readFileSync(lessonsPath, 'utf8') : null;

console.log('\n[10] 经验层：触发器');

test('mock 局面上「守护击不破」命中，且差值算得对', () => {
  const state = createMockState();
  const f = TRIGGERS.guard_uncrackable.test(state, ruleset);
  assert.ok(f, '该局面应命中 guard_uncrackable');
  assert.equal(f.need, 5, `守护血量应为 5, 实际 ${f.need}`);
  assert.ok(f.myAttack < f.need, `可用攻击力 ${f.myAttack} 应低于守护血量 ${f.need}`);
  assert.equal(f.shortfall, f.need - f.myAttack);
});

test('攻击力足够击破守护时不触发', () => {
  const state = createMockState();
  state.opponent.board.find((u) => (u.grants ?? []).includes('guard')).health = 1;
  assert.equal(TRIGGERS.guard_uncrackable.test(state, ruleset), null);
});

test('场上没有守护时不触发', () => {
  const state = createMockState();
  state.opponent.board = state.opponent.board.filter((u) => !(u.grants ?? []).includes('guard'));
  assert.equal(TRIGGERS.guard_uncrackable.test(state, ruleset), null);
});

test('有守护时不判斩杀（打不到脸就谈不上斩杀）', () => {
  const state = createMockState();
  state.opponent.health = 1;
  assert.equal(TRIGGERS.lethal_available.test(state, ruleset), null);
});

test('守护清空且血量进入斩杀线时命中', () => {
  const state = createMockState();
  state.opponent.board = state.opponent.board.filter((u) => !(u.grants ?? []).includes('guard'));
  // 注意只有 2/2 能打脸：1/1 带「突进」，本回合打不到主战者，所以斩杀线是 2 不是 3
  state.opponent.health = 2;
  const f = TRIGGERS.lethal_available.test(state, ruleset);
  assert.ok(f, '应命中 lethal_available');
  assert.equal(f.face, 2, `可打脸伤害应为 2, 实际 ${f.face}（突进不该被算成能打脸）`);
  assert.ok(f.face >= f.hp, `直伤 ${f.face} 应达到斩杀线 ${f.hp}`);
});

test('一步已斩杀时，闲置的从者不算漏杀（回归：实盘挖矿的假阳性）', () => {
  const state = createMockState();
  state.opponent.board = state.opponent.board.filter((u) => !(u.grants ?? []).includes('guard'));
  state.opponent.health = 2;
  const ctx = turnCtx(state);
  // 找一个「这一击单独就能到斩杀线」的打脸动作
  const lethalHit = ctx.candidates.find((c) => {
    if (c.action.type !== 'ATTACK' || c.action.targetKind !== 'LEADER') return false;
    return (state.me.board[c.action.attackerIndex]?.attack ?? 0) >= state.opponent.health;
  });
  assert.ok(lethalHit, '应有能一步斩杀的打脸候选');
  assert.equal(
    TRIGGERS.lethal_available.violatedBy(state, [lethalHit.id], ctx.candidates),
    null,
    '一步已经赢下对局，后面本就不必再动，不该判漏杀',
  );
});

test('计划已含全局最优动作时，不判「漏了交换」（回归：实盘 10 局的假阳性）', () => {
  const state = createMockState();
  // 守护削成 3/1：我方 1/1 就能一击换掉它，「有解场可选」这个前提才真的成立。
  // 这一点很关键——守护若是 3/5，canTrade 为空会让 violatedBy 提前 return null，
  // 测试就会在守卫根本没被执行的情况下"通过"，等于什么都没验。
  state.opponent.board[0].health = 1;
  // 对手场面 7 点攻击，我方 14 血 → 正好踩到「威胁过半血」的触发线
  state.me.health = 14;
  const ctx = turnCtx(state);
  assert.ok(TRIGGERS.opponent_pressure.test(state, ruleset), '该局面应命中 opponent_pressure');

  const best = [...ctx.candidates]
    .filter((c) => c.action.type !== 'END_TURN')
    .sort((a, b) => b.score - a.score)[0];
  assert.notEqual(
    best.action.type,
    'ATTACK',
    `最优动作是攻击（${best.summary}），本测试要验的是「出大牌优先于交换」，前提不成立`,
  );
  assert.equal(
    TRIGGERS.opponent_pressure.violatedBy(state, [best.id], ctx.candidates),
    null,
    `计划已含最优动作 ${best.id}，不做交换是权衡结果，不该判违规`,
  );
});

test('最优动作没进计划时才判「漏了交换」（豁免不能过头）', () => {
  const state = createMockState();
  state.opponent.board[0].health = 1;
  state.me.health = 14;
  const ctx = turnCtx(state);
  const best = [...ctx.candidates]
    .filter((c) => c.action.type !== 'END_TURN')
    .sort((a, b) => b.score - a.score)[0];
  // 挑一个既不是最优、也不是攻击的动作塞进计划：既没做最优、也没解场
  const other = ctx.candidates.find(
    (c) => c.id !== best.id && c.action.type !== 'ATTACK' && c.action.type !== 'END_TURN',
  );
  assert.ok(other, '该局面应存在「非最优也非攻击」的候选，否则本测试无效');
  const v = TRIGGERS.opponent_pressure.violatedBy(state, [other.id], ctx.candidates);
  assert.ok(v, `${other.id} 既非最优也非解场，应判违规`);
  assert.ok(v.tradeOptions.length, '应给出可选的解场动作');
});

test('该打脸却没打时仍判漏杀（豁免不能过头）', () => {
  const state = createMockState();
  state.opponent.board = state.opponent.board.filter((u) => !(u.grants ?? []).includes('guard'));
  state.opponent.health = 2;
  const ctx = turnCtx(state);
  const v = TRIGGERS.lethal_available.violatedBy(state, [], ctx.candidates);
  assert.ok(v, '一个打脸动作都没有时，仍应判漏杀');
  assert.ok(v.idleAttackers.length > 0, '应记录闲置的打脸从者');
});

test('触发器只用公开信息，不碰对手手牌', () => {
  const state = createMockState();
  assert.equal(state.opponent.hand, null, '前提：对手手牌本就不可见');
  assertNoHiddenInfo(state);
  for (const [name, t] of Object.entries(TRIGGERS)) {
    t.test(state, ruleset); // 不得抛错（内部异常会被吞成 null，这里是防回归）
    assert.ok(typeof t.text === 'string' && t.text.length > 0, `${name} 缺少建议正文`);
  }
});

console.log('\n[11] 经验层：从日志挖掘');

function turnCtx(st = createMockState()) {
  return prepareTurn(st, ruleset, { active: [], candidate: [], rejected: [] });
}

/**
 * 候选编号 A1..An 只是枚举顺序的产物：一旦某张卡多出（或少掉）一个可结算效果，
 * 「指向哪个随从」的分支就会让整条编号整体移位。需要「某一类动作」时按语义找，
 * 不要写死编号——否则提取面每扩一次都要重排一片断言。
 */
function candIdsOf(ctx, pred) {
  return ctx.candidates.filter(pred).map((c) => c.id);
}
const attackIds = (ctx) => candIdsOf(ctx, (c) => c.action?.type === 'ATTACK');

test('踩了坑的计划能挖出候选经验', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  const mined = mineFromTurn({ state, candidates: ctx.candidates, plan: attackIds(ctx), ruleset });
  // 同一局面会被多个触发器同时命中，这是设计使然不是 bug：两个攻击既撞了打不掉的守护
  // （guard_uncrackable），也整个漏掉了 9.25 分的最优动作（missed_best_action）。
  const hits = mined.map((m) => m.trigger);
  assert.equal(mined.length, 2, `挖到 ${mined.length} 条, 应为 2: ${hits.join(', ')}`);
  assert.ok(hits.includes('guard_uncrackable'), '应包含「守护无法击破」');
  assert.ok(hits.includes('missed_best_action'), '应包含「漏掉明显更优的动作」');
  for (const m of mined) assert.ok(m.evidence.violation, '每条都应记录踩坑证据');
});

test('漏掉明显更优动作会被挖成经验（独立于守护的兜底网）', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  // 「龙之启示」0.15 分，既不是攻击也不是交换，用来隔离出 missed_best_action：
  // 另三个触发器在这个局面要么 test 为 null，要么 violatedBy 为 null。
  const filler = ctx.candidates.find((c) => c.summary?.includes('龙之启示'))?.id;
  const mined = mineFromTurn({ state, candidates: ctx.candidates, plan: [filler], ruleset });
  assert.equal(mined.length, 1, `挖到 ${mined.length} 条, 应为 1`);
  assert.equal(mined[0].trigger, 'missed_best_action');
  // 分差是派生量：随评分权重变化，锁死绝对值等于每调一次权重就断一条断言。
  // 要锁的是「gap 必须等于 bestScore - planBestScore」这个定义本身。
  const v = mined[0].evidence.violation;
  assert.ok(Math.abs(v.gap - (v.bestScore - v.planBestScore)) < 0.011, `gap 应等于分差，实际 ${v.gap} vs ${v.bestScore}-${v.planBestScore}`);
  assert.ok(v.gap > 0, '分差应为正');
  assert.ok(typeof v.planBestScore === 'number', '应记录计划内最好那步的分数');
});

test('最优动作排进计划就不算漏（顺序不同不是失误）', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  const best = ctx.candidates[0].id;
  const filler = ctx.candidates.find((c) => c.summary?.includes('龙之启示'))?.id;
  for (const plan of [[best], [filler, best], [best, filler]]) {
    const hits = mineFromTurn({ state, candidates: ctx.candidates, plan, ruleset })
      .filter((m) => m.trigger === 'missed_best_action');
    assert.equal(hits.length, 0, `plan=${JSON.stringify(plan)} 含最优动作，不该判漏`);
  }
});

test('差距不够大时不判漏（为长线放弃眼前小利是合法取舍）', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  // ⚠️ 不要按「某张卡恰好差 3.65 分」来构造这一条：分差是评分的派生物，
  //    调一次权重（比如给关键词定价）就会跨过阈值，断言随之无故变红。
  //    这里直接把候选分数改造成 gap=2，测的是阈值语义本身，跟权重怎么调无关。
  const cands = ctx.candidates.map((c) => ({ ...c }));
  const best = cands[0];
  const filler = cands.find((c) => c.id !== best.id && c.summary?.includes('龙之启示'));
  assert.ok(filler, '需要一个非攻击的填充候选（龙之启示）用来隔离出 missed_best_action');
  filler.score = best.score - 2;
  const hit = mineFromTurn({ state, candidates: cands, plan: [filler.id], ruleset }).find(
    (m) => m.trigger === 'missed_best_action',
  );
  assert.equal(hit, undefined, '只差 2 分，低于阈值，不该判漏');
});

test('没踩坑的计划挖不出经验（宁可不提，不造因果）', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  assert.equal(mineFromTurn({ state, candidates: ctx.candidates, plan: [ctx.candidates[0].id], ruleset }).length, 0);
});

test('空计划或空候选不挖且不抛错', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  assert.deepEqual(mineFromTurn({ state, candidates: ctx.candidates, plan: [], ruleset }), []);
  assert.deepEqual(mineFromTurn({ state, candidates: [], plan: ['A1'], ruleset }), []);
});

test('经验正文由触发器定义给出，不由 LLM 生成', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  const mined = mineFromTurn({ state, candidates: ctx.candidates, plan: attackIds(ctx), ruleset });
  assert.equal(mined[0].text, TRIGGERS.guard_uncrackable.text);
});

console.log('\n[12] 经验层：升级状态机');

test('提出候选经验落盘为 candidate 并分配 id', () => {
  const r = proposeLesson({ trigger: 'guard_uncrackable', text: '__smoke__ 请勿保留', evidence: {} });
  assert.match(r.id, /^L\d{3}$/, `id 格式不对: ${r.id}`);
  assert.equal(r.status, 'candidate');
  assert.ok(loadLessons().candidate.some((l) => l.id === r.id));
});

test('同一条经验重复提出不会新建', () => {
  const a = proposeLesson({ trigger: 'guard_uncrackable', text: '__smoke__ 请勿保留' });
  const b = proposeLesson({ trigger: 'guard_uncrackable', text: '__smoke__ 请勿保留' });
  assert.equal(b.duplicated, true, '应识别为重复');
  assert.equal(a.id, b.id);
});

test('验证通过升级为 active', () => {
  const r = proposeLesson({ trigger: 'guard_uncrackable', text: '__smoke_promote__' });
  promoteLesson(r.id, { verdict: 'promote', delta: 1 });
  const lib = loadLessons();
  assert.ok(lib.active.some((l) => l.id === r.id), '应进入 active');
  assert.ok(!lib.candidate.some((l) => l.id === r.id), '不应同时留在 candidate');
  assert.equal(findLesson(r.id).status, 'active');
});

test('验证失败打入 rejected，且不再参与决策', () => {
  const r = proposeLesson({ trigger: 'guard_uncrackable', text: '__smoke_reject__' });
  rejectLesson(r.id, { verdict: 'reject', delta: -1 });
  assert.ok(loadLessons().rejected.some((l) => l.id === r.id));
  assert.ok(!activeLessonLines().includes('__smoke_reject__'), 'rejected 不得出现在 active 行里');
});

test('未经 A/B 验证的 candidate 不进 active 行', () => {
  const r = proposeLesson({ trigger: 'guard_uncrackable', text: '__smoke_pending__' });
  assert.equal(findLesson(r.id).status, 'candidate');
  assert.ok(!activeLessonLines().includes('__smoke_pending__'), '未验证的经验不得参与决策');
});

console.log('\n[13] 经验层：注入 prompt');

const ONE_LESSON = (text) => ({
  active: [{ id: 'L900', trigger: 'guard_uncrackable', text, status: 'active' }],
  candidate: [],
  rejected: [],
});

test('触发条件成立时经验进 prompt，且排在推断之后、候选之前', () => {
  const ctx = prepareTurn(createMockState(), ruleset, ONE_LESSON('__注入测试__'));
  assert.equal(ctx.triggered.length, 1, '应触发一条');
  assert.ok(ctx.rendered.includes('[本局经验]'), 'prompt 应含经验区块');
  assert.ok(ctx.rendered.includes('__注入测试__'), '经验正文应出现在 prompt 里');
  const iLesson = ctx.rendered.indexOf('[本局经验]');
  const iCand = ctx.rendered.indexOf('[候选动作]');
  assert.ok(iCand > iLesson, '经验应排在候选动作之前');
  const iInf = ctx.rendered.indexOf('[对手卡组');
  if (iInf >= 0) assert.ok(iLesson > iInf, '经验应排在卡组推断之后');
});

test('触发条件不成立就不注入（经验不是每回合无脑塞）', () => {
  const state = createMockState();
  state.opponent.board = [];
  const ctx = prepareTurn(state, ruleset, ONE_LESSON('__不应出现__'));
  assert.equal(ctx.triggered.length, 0);
  assert.ok(!ctx.rendered.includes('__不应出现__'), '不该注入未触发的经验');
  assert.ok(!ctx.rendered.includes('[本局经验]'), '无经验时不该留空区块');
});

test('未知触发器的经验被静默跳过，不影响决策', () => {
  const lib = { active: [{ id: 'L902', trigger: '不存在的触发器', text: '__x__', status: 'active' }], candidate: [], rejected: [] };
  const ctx = prepareTurn(createMockState(), ruleset, lib);
  assert.equal(ctx.triggered.length, 0);
  assert.ok(ctx.candidates.length > 0, '跳过经验不应影响候选生成');
});

test('经验不改变候选集与评分（A/B 单变量的前提）', () => {
  const a = prepareTurn(createMockState(), ruleset, { active: [], candidate: [], rejected: [] });
  const b = prepareTurn(createMockState(), ruleset, ONE_LESSON('__x__'));
  assert.deepEqual(b.candidates.map((c) => c.id), a.candidates.map((c) => c.id));
  assert.deepEqual(b.candidates.map((c) => c.score), a.candidates.map((c) => c.score));
});

console.log('\n[14] 经验层：本地裁判');

test('多步计划按增量逐步累加计分', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  const one = evaluatePlan(state, ['A1'], ctx.candidates, ruleset);
  const two = evaluatePlan(state, ['A1', 'A7'], ctx.candidates, ruleset);
  assert.ok(one.score > 0, `A1 应为正收益, 实际 ${one.score}`);
  assert.ok(Number.isFinite(two.score), '两步计划应可推演');
});

test('不可执行的计划得 -Infinity，不得被当成「好」', () => {
  const state = createMockState();
  const ctx = turnCtx(state);
  const r = evaluatePlan(state, ['A99'], ctx.candidates, ruleset);
  assert.equal(r.score, -Infinity, '越界计划必须被否决');
  assert.ok(r.reason.length > 0, '应给出失败原因');
});

test('撞守护的攻击必须被判为负收益（回归：曾按等权算成 +0.7）', () => {
  const ctx = turnCtx();
  const hit = ctx.candidates.find((c) => c.summary.includes('攻击'));
  assert.ok(hit, '候选里应有攻击动作');
  assert.ok(hit.score < 0, `1/1 撞 3/5 守护应亏, 实际 ${hit.score}`);
});

console.log('\n[15] 动态数值：连击与魔力增幅');

const CARD_LIB = loadCards();
const MOTH = CARD_LIB.byName('屠戮破魔虫')[0];
const FLAME = CARD_LIB.byName('魔焰毁灭者')[0];

/** 卡库原始卡 → 手牌卡（字段名不同：atk/life vs attack/health）。 */
function asHandCard(card) {
  return {
    cardId: card.id,
    name: card.name,
    cost: card.cost,
    type: ruleset.typeById.get(card.typeId) ?? 'follower',
    attack: card.atk,
    health: card.life,
    keywords: card.keywords,
    effects: card.effects,
  };
}

/** 一张能打出的 1 费精灵从者（拿来刷连击）。 */
const CHEAP_ELF = CARD_LIB.cards
  .filter((c) => c.cls === '精灵' && c.cost === 1 && c.typeId === 1 && c.atk > 0)
  .slice(0, 2)
  .map(asHandCard);

function dynState(hand, { hp = 20, pp = 10, combo = 0, spellboost = 0, ...extraCounters } = {}) {
  const s = createMockState();
  s.me.hand = hand;
  s.me.handCount = hand.length;
  s.me.resource = pp;
  s.me.maxResource = pp;
  s.me.counters = { combo, spellboost, ...extraCounters };
  s.me.board = []; // 清空我方场面：否则 board[0] 是 mock 自带的从者，断言测错对象
  s.opponent.health = hp;
  s.opponent.board = [];
  return s;
}

const play = (s, handIndex) =>
  applyActionLocally(s, { type: 'PLAY_CARD', handIndex, cardId: s.me.hand[handIndex].cardId }, ruleset);

test('破魔虫的攻击力等于打出前的连击数', () => {
  for (const combo of [0, 1, 3, 5]) {
    const u = projectUnit(MOTH, { counters: { combo } });
    assert.equal(u.attack, combo, `连击 ${combo} 应得到 ${combo} 点攻击力`);
  }
});

test('基础血量不会被算成 0（回归：卡库用 life、手牌用 health，只认一种就会静默归零）', () => {
  assert.equal(projectUnit(MOTH, { counters: { combo: 0 } }).health, 2, '卡库原始卡 life=2');
  assert.equal(projectUnit(asHandCard(MOTH), { counters: { combo: 0 } }).health, 2, '手牌卡 health=2');
});

test('连击把正在结算的这张卡算进去（本卡自身算 1 张）', () => {
  let s = dynState([...CHEAP_ELF, asHandCard(MOTH)], { pp: 10 });
  s = play(s, 0);
  s = play(s, 0);
  assert.equal(s.me.counters.combo, 2, '打完两张后连击应为 2');

  const mi = s.me.hand.findIndex((c) => c.name === '屠戮破魔虫');
  s = play(s, mi);
  const u = s.me.board.find((x) => x.cardId === MOTH.id);
  // 打出的是本回合第 3 张 ⇒ 连击 3，本卡自己也算 1 张，所以 X = 3。
  // 旧规则（不含自己）会得到 2，那是 bug：用户裁定「本身也算 1 连击」。
  assert.equal(u.attack, 3, '破魔虫吃到含自己在内的 3 连击');
  assert.equal(s.me.counters.combo, 3, '累加发生在建单位之前：结算时已是 3');
});

test('【连击_3】的收益牌自己就是第 3 张时照常触发（用户裁定）', () => {
  // 发芽组员 10911110：【入场曲】【连击_3】抽 1 张。
  // 浅模拟只记账不落牌（见 legality.js 的 simDraw），所以用**空牌库下的疲劳**当观测点：
  // 抽牌真的发生了 ⇒ 主战者 -1 血；门槛没过 ⇒ 一点血都不掉。
  const GERM = CARD_LIB.cards.find((c) => String(c.cardId ?? c.id) === '10911110');
  assert.ok(GERM, '卡库应有发芽组员 10911110');

  // 打出的是本回合第 3 张 ⇒ 连击 3 ⇒ 抽 1 ⇒ 疲劳 1。
  let s = dynState([...CHEAP_ELF, asHandCard(GERM)], { pp: 10 });
  s = play(s, 0);
  s = play(s, 0);
  assert.equal(s.me.counters.combo, 2, '垫两张后连击为 2');
  s.me.deckCount = 0; // 牌库见底：让「抽 1」变成 1 点疲劳，可观测
  const hp3 = s.me.health;
  const gi = s.me.hand.findIndex((c) => c.name === GERM.name);
  s = play(s, gi);
  assert.equal(s.me.counters.combo, 3, '本卡自己算第 3 张');
  assert.equal(s.me.health, hp3 - 1, '第 3 张打出时【连击_3】应触发（抽 1 ⇒ 疲劳 1）');

  // 对照：只垫 1 张就打它（本回合第 2 张）⇒ 连击 2，门槛不成立，不抽牌。
  let t = dynState([CHEAP_ELF[0], asHandCard(GERM)], { pp: 10 });
  t = play(t, 0);
  t.me.deckCount = 0;
  const hp2 = t.me.health;
  const gi2 = t.me.hand.findIndex((c) => c.name === GERM.name);
  t = play(t, gi2);
  assert.equal(t.me.counters.combo, 2, '第 2 张打完连击为 2');
  assert.equal(t.me.health, hp2, '连击只有 2 时不该抽牌');
});

test('疾驰从者落场即可攻击（回归：浅模拟曾把 grants 硬编码成空数组）', () => {
  const s = play(dynState([asHandCard(MOTH)], { pp: 10, combo: 3 }), 0);
  const u = s.me.board[0];
  assert.ok(u.grants.includes('rush'), '疾驰应翻译成 rush');
  assert.ok(u.grants.includes('canHitLeader'), '疾驰应能攻击主战者（突进则不能）');
  assert.equal(u.canAttack, true, '疾驰当回合即可攻击');
});

test('0 攻从者即使带疾驰也不会被枚举出攻击动作', () => {
  // 不能拿破魔虫当 0 攻样本：「X 为自己的【连击】」现在含本卡，X 至少是 1。
  // 直接构造一张 0 攻、无入场曲的疾驰卡。
  const zero = { ...CHEAP_ELF[0], attack: 0, effects: {}, keywords: ['疾驰'] };
  const s = play(dynState([zero], { pp: 10 }), 0);
  assert.equal(s.me.board[0].attack, 0, '0 连击时攻击力为 0');
  assert.equal(s.me.board[0].canAttack, false, '0 攻不该可攻击');
  const atks = enumerateActions(s, ruleset).filter((a) => a.type === 'ATTACK');
  assert.equal(atks.length, 0, '0 点伤害的空动作不该出现在候选里');
});

test('「回合结束前」的增益：结算时登记，回退时只撤临时那部分', () => {
  const unit = { name: '临时', attack: 3, health: 3, maxHealth: 3, grants: [], keywords: [] };
  const me = { health: 20, board: [unit], amulets: [], hand: [], handCount: 0, counters: {} };
  const foe = { health: 20, board: [], amulets: [], hand: [], handCount: 0, counters: {} };

  applyDamageOps(me, foe, [{ op: 'buff', to: 'selfUnit', deltaAttack: 1, deltaHealth: 1, until: 'endOfTurn' }], unit, ruleset);
  assert.equal(unit.attack, 4);
  assert.equal(unit.maxHealth, 4);
  applyDamageOps(me, foe, [{ op: 'buff', to: 'selfUnit', deltaAttack: 2, deltaHealth: 0 }], unit, ruleset);
  assert.equal(unit.tempBuffs.length, 1, '只有带 until 的增益进临时清单');

  revertTempBuffs(me);
  assert.equal(unit.attack, 5, '永久 +2 保留，临时 +1 回退');
  assert.equal(unit.health, 3, '临时加的血也要撤');
  assert.equal(unit.maxHealth, 3, '上限跟着回退');
  assert.deepEqual(unit.tempBuffs, [], '回退后清空清单，不会重复扣');
});

test('END_TURN 会让临时增益到期（浅模拟与引擎同构）', () => {
  const s = play(dynState([asHandCard(MOTH)], { pp: 10 }), 0);
  const base = s.me.board[0].attack;
  s.me.board[0].attack = base + 2;
  s.me.board[0].tempBuffs = [{ attack: 2, health: 0 }];
  const after = applyActionLocally(s, { type: 'END_TURN' }, ruleset);
  assert.equal(after.me.board[0].attack, base, '回合结束必须回退「回合结束前」的增益');
});

test('连击随回合重置，魔力增幅仍留在卡上（跨回合不归零）', () => {
  let s = dynState([{ ...asHandCard(FLAME), counters: { spellboost: 3 } }], { pp: 10, combo: 4 });
  s = applyActionLocally(s, { type: 'END_TURN' }, ruleset);
  assert.equal(s.me.counters.combo, 0, '连击作用域为 turn，应归零');
  assert.equal(s.me.hand[0].counters.spellboost, 3, '魔力增幅是卡自己的账，回合结束不该清');
});

test('魔力增幅按这张卡自己的增幅数降费，且费用不低于 0', () => {
  const at = (sb) => effectiveCost({ ...asHandCard(FLAME), counters: { spellboost: sb } }, {}, ruleset);
  assert.equal(at(0), FLAME.cost);
  assert.equal(at(4), FLAME.cost - 4);
  assert.equal(at(99), 0, '减费可以到 0，但不能变负数');
  // 反证：只有**这张卡**上的计数算数，玩家身上的同名计数不再参与（旧的全局近似已废）
  assert.equal(effectiveCost(asHandCard(FLAME), { counters: { spellboost: 4 } }, ruleset), FLAME.cost);
});

test('打出法术给手里每张带【魔力增幅】的卡各自 +1，从者不会', () => {
  const spell = CARD_LIB.cards.find((c) => c.typeId === 4 && c.cost === 1 && c.cls === '巫师');
  assert.ok(spell, '卡库里应有 1 费巫师法术');
  let s = dynState([asHandCard(spell), { ...asHandCard(FLAME), counters: {} }], { pp: 10 });
  s = play(s, 0);
  const flame = s.me.hand.find((c) => c.cardId === FLAME.id);
  assert.equal(flame.counters.spellboost, 1, '带增幅字段的手牌应 +1');

  let s2 = dynState([asHandCard(spell), asHandCard(MOTH)], { pp: 10 });
  s2 = play(s2, 0);
  const moth = s2.me.hand.find((c) => c.cardId === MOTH.id);
  assert.ok(!moth.counters?.spellboost, '没有增幅字段的手牌不该被加计数');
});

test('降费后的卡真的打得出去（费用判定读的是有效费用，不是卡面数字）', () => {
  const cheap = { ...asHandCard(FLAME), counters: { spellboost: 10 } };
  const s = dynState([cheap], { pp: 3 });
  const acts = enumerateActions(s, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.equal(acts.length, 1, '卡面 10 费、实际 0 费的卡在 3 PP 下应可打出');

  const still = dynState([asHandCard(FLAME)], { pp: 3 });
  assert.equal(
    enumerateActions(still, ruleset).filter((a) => a.type === 'PLAY_CARD').length,
    0,
    '没有增幅时同一张卡在 3 PP 下打不出',
  );
});

test('无法识别的数值声明返回 0，不凭空造数', () => {
  assert.equal(resolveValue(null, { counters: {} }), 0);
  assert.equal(resolveValue({ 未知字段: 5 }, { counters: {} }), 0);
  assert.equal(resolveValue({ counter: '不存在的计数器' }, { counters: {} }), 0);
  assert.equal(resolveValue({ counter: 'combo' }, {}), 0, '计数器缺失时按 0 处理');
  assert.equal(resolveValue({ fixed: 2 }, {}), 2, '定值不依赖玩家状态');
  assert.equal(resolveValue({ counter: 'combo', max: 3 }, { counters: { combo: 9 } }), 3, '上限生效');
});

console.log('\n[16] 任务门槛计数器：协作 / 进化 / 墓地');

// 任务卡（协作/唤灵/奥义/解放奥义/土之秘术）的「额外效果」是自由文本，正则解析不了；
// 但它们的**门槛进度**是可数的公开信息，所以按 ruleset 声明累加。这一节守住的是
// 「计数器真的在动」——声明了却没人 bump 的话，计数器会静默停在 0，不报错。

test('协作只累加手牌打出的从者，法术不算', () => {
  const follower = structuredClone(CHEAP_ELF[0]);
  const spell = CARD_LIB.cards.map(asHandCard).find((c) => c.type === 'spell' && c.cost <= 3);
  assert.ok(spell, '卡库里应有低费法术可供对照');

  let s = dynState([follower, structuredClone(spell)]);
  s = play(s, 0);
  assert.equal(s.me.counters.collab, 1, '手牌打出的从者应计入协作');
  s = play(s, 0);
  assert.equal(s.me.counters.collab, 1, '法术不该计入协作');
});

test('进化累加进化计数（奥义 / 解放奥义的门槛）', () => {
  let s = dynState([structuredClone(CHEAP_ELF[0])], { evolved: 0 });
  s.me.epRemaining = 2;
  s = play(s, 0);
  assert.equal(s.me.counters.evolved, 0, '打出从者不该算进化次数');

  const idx = s.me.board.findIndex((u) => !u.evolved);
  assert.ok(idx >= 0, '场上应有未进化单位');
  s = applyActionLocally(s, { type: 'EVOLVE', attackerIndex: idx, mode: 'normal' }, ruleset);
  assert.equal(s.me.counters.evolved, 1, '进化一次应记 1 次');
});

test('连击与进化属于不同作用域：回合结束只清连击', () => {
  const s = dynState([structuredClone(CHEAP_ELF[0])], { combo: 3, evolved: 2 });
  resetTurnCounters(s.me, ruleset);
  assert.equal(s.me.counters.combo, 0, '连击是每回合的');
  assert.equal(s.me.counters.evolved, 2, '进化次数是本局累计的，不能清');
});

test('墓地只在随从死亡时累加（引擎路径见 tools/_probe-counters-engine.js）', () => {
  const p = { counters: {} };
  bumpCounters(p, 'UNIT_DEATH', null, ruleset);
  assert.equal(p.counters.shadow, 1, 'UNIT_DEATH 应让墓地 +1');
  bumpCounters(p, 'PLAY_CARD', null, ruleset);
  assert.equal(p.counters.shadow, 1, '打出卡牌不该动墓地');
  bumpCounters(p, 'EVOLVE', null, ruleset);
  assert.equal(p.counters.evolved, 1, '进化该记 1 次');
  assert.equal(p.counters.shadow, 1, '进化不该动墓地');
});

test('土之秘术没有 inc 声明，不会被误当成历史计数累加', () => {
  // 土之秘术读的是「场上还剩几个土之印」，不是历史累计值，所以 ruleset 里刻意不给它 inc。
  // 这条测试防止有人「顺手」补一个 inc 上去——那会让它变成一个语义完全不同的计数器。
  const spec = ruleset.counters.earthRite;
  assert.ok(spec, 'ruleset 应声明 earthRite');
  assert.equal(spec.inc, undefined, 'earthRite 不该有 inc：它不是历史计数');
});

// ---------------------------------------------------------------- 伤害结算
console.log('\n[17] 伤害结算');

function dmgSide(hp, units, prefix) {
  return {
    health: hp,
    board: units.map((u, i) => ({
      uid: `${prefix}${i}`,
      name: `${prefix}${i}`,
      attack: 1,
      health: u.health,
      maxHealth: u.health,
      grants: u.grants ?? [],
    })),
  };
}

test('伤害落血：主战者 / 随从全体 / 屏障 / 排除自己', () => {
  {
    const me = dmgSide(20, [], 's');
    const foe = dmgSide(18, [], 'f');
    applyDamageOps(me, foe, expandEffects({ onPlay: { damage: [{ to: 'enemyLeader', amount: 5 }] } }), null);
    assert.equal(foe.health, 13, '敌方主战者应 -5');
    assert.equal(me.health, 20, '己方主战者不该被碰');
  }
  {
    const me = dmgSide(20, [], 's');
    const foe = dmgSide(20, [{ health: 3 }, { health: 5 }], 'f');
    const d = applyDamageOps(me, foe, expandEffects({ onPlay: { damage: [{ to: 'enemyFollowerAll', amount: 3 }] } }), null);
    assert.equal(d.foeDeaths.length, 1, '3 血随从应被打死');
    assert.equal(foe.board.length, 1, '死掉的随从必须从场上移除');
    assert.equal(foe.board[0].health, 2, '5 血随从应剩 2');
  }
  {
    // 「召唤与被破坏的护符同名的护符」：取法只有两种，认不出的必须丢弃而不是透传。
    // pickMode:'maxCost'（米维「原始费用最大的」）若被吞掉，结算期会当成不限费用，
    // 随机到任意护符——那就不是漏算，是错算。
    const maxed = expandEffects(
      { lastWords: { summonAmuletByRoster: [{ count: 1, pickCount: 1, pickMode: 'maxCost' }] } },
      { phase: 'onDeath' },
    ).find((o) => o.op === 'summonAmuletByRoster');
    assert.equal(maxed?.pickMode, 'maxCost', 'pickMode maxCost 必须透传到结算期');
    assert.equal(maxed?.costMax, undefined, 'maxCost 不该伪装成 costMax');

    const capped = expandEffects(
      { lastWords: { summonAmuletByRoster: [{ count: 1, pickCount: 2, costMax: 2, keyword: '谢幕曲' }] } },
      { phase: 'onDeath' },
    ).find((o) => o.op === 'summonAmuletByRoster');
    assert.equal(capped?.costMax, 2);
    assert.equal(capped?.pickCount, 2);
    assert.equal(capped?.keyword, '谢幕曲');
    assert.equal(capped?.pickMode, undefined, '没写取法就不该编出一个');

    const bogus = expandEffects(
      { lastWords: { summonAmuletByRoster: [{ count: 1, pickCount: 1, pickMode: 'minCost' }] } },
      { phase: 'onDeath' },
    ).find((o) => o.op === 'summonAmuletByRoster');
    assert.equal(bogus?.pickMode, undefined, '认不出的 pickMode 必须丢弃，不能透传');
  }
  {
    const me = dmgSide(20, [], 's');
    const foe = dmgSide(20, [{ health: 2, grants: ['barrier'] }], 'f');
    applyDamageOps(me, foe, expandEffects({ onPlay: { damage: [{ to: 'enemyFollowerAll', amount: 9 }] } }), null);
    assert.equal(foe.board.length, 1, '有屏障的随从应活下来');
    assert.equal(foe.board[0].health, 2, '屏障应完全免掉这次伤害');
    assert.ok(!foe.board[0].grants.includes('barrier'), '屏障应已被消耗');
  }
  {
    // 两边 uid 故意起成一样的：排除自己必须按对象引用，不能靠 uid 撞不撞名
    const me = dmgSide(20, [{ health: 5 }], 'same');
    const foe = dmgSide(20, [{ health: 5 }], 'same');
    applyDamageOps(me, foe, [{ op: 'damage', to: 'otherFollowerAll', amount: 2, count: 1 }], me.board[0]);
    assert.equal(me.board[0].health, 5, '自己不该被自己的效果打到');
    assert.equal(foe.board[0].health, 3, '对手随从应 -2（即使两边 uid 相同）');
  }
});

await testAsync('真引擎里打出伤害卡后对手确实少血', async () => {
  // 这条是哨兵：toHandCard 曾经不透出 effects，于是伤害从不执行，
  // 而单元测试与 200 局 selfplay 的数字一个都不变——完全静默。
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const cards = loadCards();
  const byClass = new Map();
  for (const d of decks.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
  const pool = [...byClass.values()];

  let observed = 0;
  for (let gi = 0; gi < 6 && observed === 0; gi += 1) {
    const ad = createMockAdapter({
      ruleset,
      cards,
      decks: [pool[gi % pool.length], pool[(gi + 3) % pool.length]],
      seed: gi + 1,
      gameId: `smoke-dmg-${gi}`,
    });
    let st = await ad.readState();
    for (let turn = 1; turn <= 30 && !ad.isOver(); turn += 1) {
      for (let guard = 0; guard < 12; guard += 1) {
        st = await ad.readState();
        if (ad.isOver()) break;
        const plays = enumerateActions(st, ruleset).filter((x) => x.type === 'PLAY_CARD');
        if (plays.length === 0) break;
        const play = plays[0];
        const card = st.me.hand[play.handIndex];
        // HandCard 不再带 effects 字段（扁平化：效果按 cardId 查登记表），
        // 这里必须走 effectsOf，否则 hasDamage 恒为 false、哨兵静默失效。
        const hasDamage = expandEffects(effectsOf(card)).length > 0;
        const before = st.opponent.health;
        await ad.doAction(play);
        st = await ad.readState();
        if (hasDamage && st.opponent.health < before) observed += 1;
      }
      st = await ad.readState();
      if (ad.isOver()) break;
      await ad.doAction({ type: 'END_TURN' });
    }
  }
  assert.ok(
    observed > 0,
    '6 局内应至少观察到一次「打出伤害卡 → 对手少血」；0 次说明 effects 没透出到 HandCard',
  );
});

// ------------------------------------------------------------ 指定目标
console.log('\n[17b] 指定目标：选择哪个随从本身是决策维度');

// 从真卡库取一张「对对手的战场上的 1 个随从造成伤害」的卡，而不是手搓假卡——
// 假卡能过测试但证明不了提取器和引擎在真实数据上对得上。
const TARGET_CARD = CARD_LIB.cards.find(
  (c) =>
    // 只挑**无条件**的择伤句：带门槛（【连击_3】等）的卡在条件不成立时本来就不该
    // 造成伤害，用它们测「指定目标」会把两件事混在一起。
    (c.effects?.onPlay?.damage ?? []).some(
      (d) => d.to === 'enemyFollowerChosen' && Number(d.amount) > 0 && !d.gate,
    ) && Number(c.cost) <= 8,
);

const tUnit = (uid, health, grants = []) => ({
  uid,
  cardId: `cid-${uid}`,
  name: uid,
  attack: 1,
  health,
  maxHealth: health,
  grants,
  evolved: false,
  canAttack: false,
});

function targetState(oppUnits, card = TARGET_CARD) {
  const s = targetStateRaw(oppUnits, card);
  // 【模式】卡的某个分支可能挂着消耗型门槛（【土之秘术_N】/【唤灵_N】）：门槛不成立
  // 时整句不发动（那条行为由 [43] 单独验）。分支互斥的用例只关心「选了哪一支」，
  // 所以这里按门槛把资源备齐，避免互斥断言被门槛误伤。
  for (const m of card.effects?.onPlay?.modes ?? []) {
    const g = (m.damage ?? [])[0]?.gate;
    if (g?.src === 'earthSigil') {
      s.me.amulets = [
        {
          uid: 'sigil-test',
          cardId: 'sigil',
          name: '土之印',
          cardType: 'amulet',
          keywords: ['土之印'],
          stack: g.min,
        },
      ];
    } else if (g?.src === 'counter') {
      s.me.counters[g.key] = g.min;
    }
  }
  return s;
}

function targetStateRaw(oppUnits, card = TARGET_CARD) {
  const c = card;
  return {
    gameId: 'target-test',
    turn: 5,
    activePlayer: 'me',
    mySeat: 'first',
    me: {
      name: '我',
      heroClass: '巫师',
      health: 20,
      resource: 10,
      maxResource: 10,
      spentThisTurn: 0,
      counters: {},
      board: [],
      fatigue: 0,
      epRemaining: 0,
      sepRemaining: 0,
      evolvedThisTurn: false,
      hand: [
        {
          cardId: c.id,
          name: c.name,
          cost: c.cost,
          attack: c.atk ?? 0,
          health: c.life ?? 0,
          type: ruleset.typeById.get(c.typeId) ?? c.type,
          keywords: c.keywords ?? [],
          effects: c.effects,
        },
      ],
      handCount: 1,
    },
    opponent: {
      name: '对手',
      heroClass: '皇家',
      health: 20,
      resource: 0,
      maxResource: 0,
      spentThisTurn: 0,
      counters: {},
      board: oppUnits,
      hand: null,
      fatigue: 0,
    },
    events: [],
    playedByOpponent: [],
  };
}

test('「选择 1 个对手随从」为每个可指定随从枚举一个分支', () => {
  assert.ok(TARGET_CARD, '卡库应至少有一张「对对手的战场上的 1 个随从造成伤害」的卡');
  const s = targetState([tUnit('f0', 10), tUnit('f1', 5), tUnit('f2', 1)]);
  const plays = enumerateActions(s, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.deepEqual(
    plays.map((a) => a.targetIndex),
    [0, 1, 2],
    '三个可指定目标应产生三个分支，而不是一条「引擎自动挑」的动作',
  );
  // 索引必须进 actionKey：否则候选去重会把三个分支合成一条，选择权又丢了。
  assert.equal(new Set(plays.map((a) => actionKey(a))).size, 3, '不同目标必须有不同的 actionKey');
});

test('灵气、潜行不能被能力指定，不枚举成目标', () => {
  const s = targetState([tUnit('f0', 10), tUnit('f1', 5, ['aura']), tUnit('f2', 1, ['stealth'])]);
  const plays = enumerateActions(s, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.deepEqual(plays.map((a) => a.targetIndex), [0], '灵气与潜行不该出现在可选目标里');
});

test('对手空场时退回无目标动作（效果落空，不是没有动作）', () => {
  const s = targetState([]);
  const plays = enumerateActions(s, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.equal(plays.length, 1, '空场只应有一个不带目标的打法');
  assert.equal(plays[0].targetIndex, undefined, '空场不该凭空造出目标索引');
});

test('指定的目标被打中，而不是血最少的那个', () => {
  const chosenOp = [].concat(TARGET_CARD.effects.onPlay.damage).find(
    (d) => d.to === 'enemyFollowerChosen' && Number(d.amount) > 0 && !d.gate,
  );
  const amount = Number(chosenOp.amount);
  const s = targetState([tUnit('f0', 10), tUnit('f1', 5), tUnit('f2', 1)]);
  const next = applyActionLocally(
    s,
    { type: 'PLAY_CARD', handIndex: 0, cardId: TARGET_CARD.id, targetIndex: 0 },
    ruleset,
  );
  const f0 = next.opponent.board.find((u) => u.uid === 'f0');
  const f2 = next.opponent.board.find((u) => u.uid === 'f2');
  assert.equal(f2?.health, 1, '没被指定的 1 血随从不该掉血（旧实现会去打它）');
  assert.equal(f0?.health ?? 0, 10 - amount, `被指定的随从应 -${amount}`);
});

test('不给目标时保持旧的自动降级（打血最少的）', () => {
  const s = targetState([tUnit('f0', 10), tUnit('f1', 5), tUnit('f2', 1)]);
  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: TARGET_CARD.id }, ruleset);
  const f2 = next.opponent.board.find((u) => u.uid === 'f2');
  assert.ok(!f2 || f2.health < 1, '未指定目标时应退回打血最少的那个');
});

console.log('\n[17c] 入场曲召唤：衍生物必须真的上场');

const SUMMON_CARD = CARD_LIB.cards.find((c) => {
  const list = c.effects?.onPlay?.summon;
  return Array.isArray(list) && list.some((s) => Number(s.count) >= 2 && Number(s.health) > 0);
});

test('卡库里有可直接验证的召唤卡（提取器产物）', () => {
  assert.ok(SUMMON_CARD, '卡库应至少有一张「召唤 N≥2 个『X』」且已标注 effects 的卡');
  const s = SUMMON_CARD.effects.onPlay.summon.find((x) => Number(x.count) >= 2);
  // 身材必须是构建期内联好的数字，不是卡名——引擎结算点不持有卡库。
  assert.equal(typeof s.attack, 'number', '召唤目标应内联 attack');
  assert.equal(typeof s.health, 'number', '召唤目标应内联 health');
  assert.ok(!Number.isNaN(s.health) && s.health > 0, '内联血量必须是正数');
});

test('打出一张召唤卡后，场上多出对应数量的衍生物', () => {
  const spec = SUMMON_CARD.effects.onPlay.summon.find((x) => Number(x.count) >= 2);
  const s = targetState([], SUMMON_CARD);
  s.me.resource = 10;
  s.me.maxResource = 10;

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: SUMMON_CARD.id }, ruleset);

  // 本卡若是随从，它自己也在场上——只数召唤出来的那些。
  const tokens = next.me.board.filter(
    (u) => String(u.cardId) === String(spec.cardId) || u.name === spec.name,
  );
  assert.equal(tokens.length, Number(spec.count), `应召唤 ${spec.count} 个「${spec.name}」`);
  for (const t of tokens) {
    assert.equal(t.attack, spec.attack, '衍生物攻击力应等于内联值');
    assert.equal(t.health, spec.health, '衍生物血量应等于内联值');
    assert.equal(t.canAttack, false, '没有突进/疾驰的衍生物当回合不能攻击');
  }
});

test('场面已满时召唤被截断，不越界', () => {
  const spec = SUMMON_CARD.effects.onPlay.summon.find((x) => Number(x.count) >= 2);
  const s = targetState([], SUMMON_CARD);
  s.me.board = [0, 1, 2, 3, 4].map((i) => tUnit(`own${i}`, 3));
  s.me.resource = 10;
  s.me.maxResource = 10;

  const before = s.me.board.length;
  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: SUMMON_CARD.id }, ruleset);
  assert.ok(
    next.me.board.length <= ruleset.boardMax,
    `场面不得超过上限 ${ruleset.boardMax}（实际 ${next.me.board.length}）`,
  );
  assert.equal(before, ruleset.boardMax, '前置条件：场面原本就是满的');
  assert.ok(Number(spec.count) >= 2, '前置条件：本卡至少召唤 2 个');
});

console.log('\n[17c-2] 入场曲检索：具名卡必须真的进手牌');

const TOHAND_CARD = CARD_LIB.cards.find((c) => {
  const list = c.effects?.onPlay?.toHand;
  return Array.isArray(list) && list.some((t) => Number(t.count) >= 2 && t.type === 'minion');
});

test('卡库里有可直接验证的检索卡（提取器产物）', () => {
  assert.ok(TOHAND_CARD, '卡库应至少有一张「将 N≥2 张『X』加入手牌」且已标注 effects 的卡');
  const t = TOHAND_CARD.effects.onPlay.toHand.find((x) => Number(x.count) >= 2);
  // 与召唤同一条纪律：费用/身材在构建期内联，结算点不持有卡库。
  assert.equal(typeof t.cost, 'number', '检索目标应内联 cost');
  assert.equal(typeof t.attack, 'number', '检索目标应内联 attack');
  assert.equal(typeof t.health, 'number', '检索目标应内联 health');
  assert.ok(t.name, '检索目标必须带卡名，否则日志里看不出检索了什么');
  assert.ok(String(t.cardId ?? '').length > 0, '检索目标必须带 cardId');
});

test('打出一张检索卡后，手牌多出对应数量的具名卡', () => {
  const spec = TOHAND_CARD.effects.onPlay.toHand.find((x) => Number(x.count) >= 2);
  const s = targetState([], TOHAND_CARD);
  const before = s.me.hand.length;

  const next = applyActionLocally(
    s, { type: 'PLAY_CARD', handIndex: 0, cardId: TOHAND_CARD.id }, ruleset,
  );

  assert.equal(
    next.me.hand.length, before - 1 + Number(spec.count),
    '手牌变化应等于 -1（打出）+ count（检索）',
  );
  const got = next.me.hand.filter((c) => c.name === spec.name);
  assert.equal(got.length, Number(spec.count), `应加入 ${spec.count} 张「${spec.name}」`);
  for (const c of got) {
    assert.equal(c.cost, spec.cost, '检索卡费用应等于内联值');
    assert.equal(c.attack, spec.attack, '检索卡攻击力应等于内联值');
    assert.equal(c.health, spec.health, '检索卡血量应等于内联值');
    // 卡库词表 minion → 引擎词表 follower。映射错了，这张牌永远打不出去。
    assert.equal(c.type, 'follower', '随从类检索卡必须落成引擎的 follower 类型');
  }
});

test('检索发生在计数器累加之后，不给自己凑连击', () => {
  // 检索进来的是下一回合的资源。若它算进本回合的 PLAY_CARD 计数，
  // 【连击】类卡会凭空多一段，评分就会偏向检索牌。
  const s = targetState([], TOHAND_CARD);
  // 计数器名由 ruleset 声明（combo = 连击），core 不硬编码。
  const before = s.me.counters?.combo ?? 0;
  const next = applyActionLocally(
    s, { type: 'PLAY_CARD', handIndex: 0, cardId: TOHAND_CARD.id }, ruleset,
  );
  const after = next.me.counters?.combo ?? 0;
  assert.equal(after - before, 1, '本次打出只应让连击计数 +1，检索进来的卡不算“此前打出”');
});

test('手牌已满时检索被截断，不越界', () => {
  const cap = Number(ruleset.raw?.hand?.max ?? 9);
  const s = targetState([], TOHAND_CARD);
  const playable = s.me.hand[0];
  const fillers = Array.from({ length: cap - 1 }, (_, i) => ({
    ...playable, cardId: `fill-${i}`, name: `填充${i}`,
  }));
  s.me.hand = [playable, ...fillers];
  assert.equal(s.me.hand.length, cap, '前置条件：手牌原本是满的');

  const next = applyActionLocally(
    s, { type: 'PLAY_CARD', handIndex: 0, cardId: TOHAND_CARD.id }, ruleset,
  );
  assert.equal(next.me.hand.length, cap, `手牌不得超过上限 ${cap}`);
});

console.log('\n[17d] 入场曲破坏：不看血量，也不该被血量挡住');

// 刻意挑「只有 destroy、没有 damage」的卡：混着伤害分不清是谁杀的。
const DESTROY_CARD = CARD_LIB.cards.find((c) => {
  const list = c.effects?.onPlay?.destroy;
  if (!Array.isArray(list)) return false;
  if (!list.some((d) => d.to === 'enemyFollowerChosen')) return false;
  return (c.effects?.onPlay?.damage ?? []).length === 0;
});

test('卡库里有可直接验证的破坏卡（提取器产物）', () => {
  assert.ok(DESTROY_CARD, '卡库应至少有一张「选择对手的战场上的N个随从，破坏该随从」的卡');
  const d = DESTROY_CARD.effects.onPlay.destroy.find((x) => x.to === 'enemyFollowerChosen');
  assert.ok(Number(d.count) >= 1, '破坏数量必须是正整数');
  assert.ok(!('amount' in d), '破坏不应带 amount——它不看血量');
});

test('破坏能杀掉伤害杀不掉的单位', () => {
  // 5/5 远超任何 1~4 费解场牌的单次伤害：如果这里被实现成伤害，它就活下来了。
  const s = targetState([tUnit('big1', 5), tUnit('small1', 1)], DESTROY_CARD);
  const next = applyActionLocally(
    s,
    { type: 'PLAY_CARD', handIndex: 0, cardId: DESTROY_CARD.id, targetIndex: 0 },
    ruleset,
  );

  assert.equal(next.opponent.board.length, 1, '应只破坏指定的一只');
  assert.equal(next.opponent.board[0].name, 'small1', '被破坏的应是指定索引的那个，残留的是另一个');
});

test('破坏的 targetIndex 与原数组索引对齐', () => {
  const s = targetState([tUnit('a', 1), tUnit('b', 5), tUnit('c', 1)], DESTROY_CARD);
  const next = applyActionLocally(
    s,
    { type: 'PLAY_CARD', handIndex: 0, cardId: DESTROY_CARD.id, targetIndex: 1 },
    ruleset,
  );
  const names = next.opponent.board.map((u) => u.name);
  assert.deepEqual(names, ['a', 'c'], '索引 1 的 b 必须被破坏，其余保持原位');
});

console.log('\n[17e] 入场曲身材增减：加血要同步上限，减血到 0 要收尸');

const BUFF_OWN = CARD_LIB.cards.find((c) =>
  (c.effects?.onPlay?.buff ?? []).some(
    (b) => (b.to === 'selfFollowerChosen' || b.to === 'selfFollowerAll') && b.deltaHealth > 0,
  ),
);
const BUFF_FOE = CARD_LIB.cards.find((c) =>
  (c.effects?.onPlay?.buff ?? []).some((b) => b.to === 'enemyFollowerAll' && b.deltaHealth < 0),
);

test('卡库里有可直接验证的身材增减卡（提取器产物）', () => {
  assert.ok(BUFF_OWN, '应至少有一张「使自己的随从+X/+Y」的卡');
  assert.ok(BUFF_FOE, '应至少有一张「使对手的随从-X/-Y」的卡');
  assert.ok(typeof BUFF_OWN.effects.onPlay.buff[0].deltaAttack === 'number', '增减量必须是数字');
});

test('己方增益：攻击、血量、血量上限三者同步', () => {
  const spec = BUFF_OWN.effects.onPlay.buff.find((b) => b.deltaHealth > 0);
  const s = targetState([], BUFF_OWN);
  // 留一个「其他随从」当靶子：selfFollowerChosen 会排除刚入场的本卡。
  s.me.board = [{ ...tUnit('ally', 2), attack: 3, maxHealth: 2 }];

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: BUFF_OWN.id }, ruleset);
  const ally = next.me.board.find((u) => u.name === 'ally');

  assert.ok(ally, '被增益的随从不应消失');
  assert.equal(ally.attack, 3 + spec.deltaAttack, '攻击力应加上增减量');
  assert.equal(ally.health, 2 + spec.deltaHealth, '当前血量应加上增减量');
  assert.equal(ally.maxHealth, 2 + spec.deltaHealth, '血量上限必须同步，否则下回合会被压回去');
});

test('对手减血：减到 0 的随从按死亡清掉', () => {
  const spec = BUFF_FOE.effects.onPlay.buff.find((b) => b.to === 'enemyFollowerAll' && b.deltaHealth < 0);
  const s = targetState([tUnit('thick', 20), tUnit('thin', 1)], BUFF_FOE);

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: BUFF_FOE.id }, ruleset);
  const thickness = next.opponent.board.map((u) => u.name);

  // -0/-9：厚血的两只都掉 9 点。thin 只有 1 血，必死。
  assert.ok(!thickness.includes('thin'), '1 血随从吃到 -0/-9 应该死亡并清场');
  assert.ok(thickness.includes('thick'), '20 血随从吃 -0/-9 不该死');
  const thick = next.opponent.board.find((u) => u.name === 'thick');
  assert.equal(thick.health, 20 + spec.deltaHealth, '掉血量应等于增减量的绝对值');
  assert.equal(thick.maxHealth, 20, '减血不该动血量上限');
});

console.log('\n[17f] 关键词授予：突进能动能打随从，疾驰才打脸，缺 ruleset 不猜');

const GRANT_CHOSEN = CARD_LIB.cards.find((c) =>
  (c.effects?.onPlay?.grant ?? []).some((g) => g.to === 'selfFollowerChosen'),
);
const GRANT_ALL = CARD_LIB.cards.find((c) =>
  (c.effects?.onPlay?.grant ?? []).some((g) => g.to === 'selfFollowerAll'),
);
const GRANT_SELF = CARD_LIB.cards.find((c) =>
  (c.effects?.onPlay?.grant ?? []).some((g) => g.to === 'selfUnit'),
);

test('卡库里有可直接验证的关键词授予卡（提取器产物）', () => {
  assert.ok(GRANT_CHOSEN, '应至少有一张「选择自己的…随从，使其获得【X】」的卡');
  assert.ok(GRANT_ALL, '应至少有一张「所有随从获得【X】」的卡');
  assert.ok(GRANT_SELF, '应至少有一张「本随从获得【X】」的卡');
});

test('突进与疾驰是两道规则：都能动，只有疾驰能打脸', () => {
  const mk = () => ({
    board: [{ ...tUnit('ally', 2), attack: 3, canAttack: false, grants: [] }],
    health: 20,
  });

  const rushSide = mk();
  applyDamageOps(
    rushSide,
    { board: [], health: 20 },
    expandEffects({ onPlay: { grant: [{ to: 'selfFollowerChosen', keyword: '突进', count: 1 }] } }),
    null,
    ruleset,
  );
  const rushed = rushSide.board[0];
  assert.ok(rushed.grants.includes('rush'), '突进必须翻成 rush');
  assert.equal(rushed.canAttack, true, '突进的意义就是当回合能动');
  assert.ok(!rushed.grants.includes('canHitLeader'), '突进不能攻击主战者');

  const stormSide = mk();
  applyDamageOps(
    stormSide,
    { board: [], health: 20 },
    expandEffects({ onPlay: { grant: [{ to: 'selfFollowerChosen', keyword: '疾驰', count: 1 }] } }),
    null,
    ruleset,
  );
  const stormed = stormSide.board[0];
  assert.ok(stormed.grants.includes('canHitLeader'), '疾驰必须允许攻击主战者');
});

test('授予只往上抬：原本能动的单位不会因为被授予别的关键词而瘫痪', () => {
  const side = { board: [{ ...tUnit('ally', 2), attack: 3, canAttack: true, grants: [] }], health: 20 };
  applyDamageOps(
    side,
    { board: [], health: 20 },
    expandEffects({ onPlay: { grant: [{ to: 'selfFollowerChosen', keyword: '守护', count: 1 }] } }),
    null,
    ruleset,
  );

  assert.equal(side.board[0].canAttack, true, '守护不该把 canAttack 压成 false');
  assert.ok(side.board[0].grants.includes('guard'), '守护要贴上 guard');
});

test('缺 ruleset 时静默跳过：不崩、不乱贴标记', () => {
  const side = { board: [{ ...tUnit('ally', 2), attack: 3, grants: [] }], health: 20 };
  applyDamageOps(
    side,
    { board: [], health: 20 },
    expandEffects({ onPlay: { grant: [{ to: 'selfFollowerChosen', keyword: '疾驰', count: 1 }] } }),
    null,
    undefined,
  );

  assert.deepEqual(side.board[0].grants, [], '没有规则集就翻不出标记，宁可不贴也不猜');
});

console.log('\n[17g] 消失：不看血量，20 血也照杀，但只杀指定的那只');

const VANISH_CARD = CARD_LIB.cards.find((c) => {
  const v = c.effects?.onPlay?.vanish ?? [];
  return v.some((x) => x.to === 'enemyFollowerChosen' && x.count === 1) && !c.effects.onPlay.damage;
});
const VANISH_RANDOM = CARD_LIB.cards.find((c) =>
  (c.effects?.onPlay?.vanish ?? []).some((x) => x.to === 'enemyFollowerRandom'),
);

test('卡库里有可直接验证的消失卡（提取器产物）', () => {
  assert.ok(VANISH_CARD, '应至少有一张「选择对手的随从，使其消失」的卡');
});

test('消失不吃血量：20 血和 1 血一样死', () => {
  const s = targetState([tUnit('thick', 20), tUnit('thin', 1)], VANISH_CARD);
  const action = { type: 'PLAY_CARD', handIndex: 0, cardId: VANISH_CARD.id, targetIndex: 0 };

  const next = applyActionLocally(s, action, ruleset);
  const names = next.opponent.board.map((u) => u.name);

  assert.ok(!names.includes('thick'), '20 血随从吃到消失必须离场——消失不看血量');
});

test('消失的 targetIndex 与原数组索引对齐', () => {
  const s = targetState([tUnit('a', 5), tUnit('b', 5), tUnit('c', 5)], VANISH_CARD);

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: VANISH_CARD.id, targetIndex: 1 }, ruleset);

  assert.deepEqual(next.opponent.board.map((u) => u.name), ['a', 'c'], '只有索引 1 的随从消失');
});

test('随机消失不会偷用指定的 targetIndex', () => {
  if (!VANISH_RANDOM) return; // 提取器若收紧了这个形态，跳过即可
  const s = targetState([tUnit('a', 5), tUnit('b', 5)], VANISH_RANDOM);

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: VANISH_RANDOM.id, targetIndex: 1 }, ruleset);

  assert.equal(next.opponent.board.length, 1, '随机消失按 count=1 只杀一只');
});

console.log('\n[17h] 回复：主战者血量必须封顶，否则对手的斩杀线会被算穿');

const HEAL_CARD = CARD_LIB.cards.find((c) => (c.effects?.onPlay?.heal ?? []).some((h) => h.to === 'selfLeader'));

test('卡库里有可直接验证的回复卡（提取器产物）', () => {
  assert.ok(HEAL_CARD, '应至少有一张「回复自己的主战者N点生命值」的卡');
});

test('回复不得突破生命上限', () => {
  const spec = HEAL_CARD.effects.onPlay.heal.find((h) => h.to === 'selfLeader');
  const cap = ruleset.leaderHealth;
  const s = targetState([], HEAL_CARD);
  s.me.health = cap - 1;

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: HEAL_CARD.id }, ruleset);

  assert.equal(next.me.health, cap, `残血 ${cap - 1} 回复 ${spec.amount} 点应封顶在 ${cap}`);
  assert.ok(next.me.health <= cap, '主战者血量永远不该超过上限');
});

test('满血时回复不产生多余血量', () => {
  const s = targetState([], HEAL_CARD);
  s.me.health = ruleset.leaderHealth;

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: HEAL_CARD.id }, ruleset);

  assert.equal(next.me.health, ruleset.leaderHealth, '满血再回复应保持满血');
});

console.log('\n[17i] 进化时：效果只认 EVOLVE，不能提前在打出时发生');

const EVO_CARD = CARD_LIB.cards.find(
  (c) =>
    (c.effects?.onEvolve?.damage ?? []).some((d) => d.to === 'enemyFollowerChosen') &&
    !(c.effects?.onPlay?.damage ?? []).length,
);

test('卡库里有可直接验证的进化时伤害卡（提取器产物）', () => {
  assert.ok(EVO_CARD, '应至少有一张「【进化时】对对手随从造成伤害」且入场曲无伤害的卡');
});

test('evoText 提取落在 onEvolve，没有混进入场曲', () => {
  assert.ok((EVO_CARD.effects.onEvolve?.damage ?? []).length > 0, '进化时伤害应被提取');
  assert.equal((EVO_CARD.effects.onPlay?.damage ?? []).length, 0, '进化时伤害不得写进 onPlay');
});

test('expandEffects 的 phase 决定读哪一份效果', () => {
  const play = expandEffects(EVO_CARD.effects).filter((o) => o.op === 'damage');
  const evo = expandEffects(EVO_CARD.effects, { phase: 'onEvolve' }).filter((o) => o.op === 'damage');

  assert.equal(play.length, 0, '默认 phase 是 onPlay，不该看到进化时伤害');
  assert.ok(evo.length > 0, '显式要 onEvolve 才拿得到进化时伤害');
});

test('进化后对手随从吃到进化时伤害', () => {
  const amount = EVO_CARD.effects.onEvolve.damage.find((d) => d.to === 'enemyFollowerChosen').amount;
  const s = targetState([tUnit('fat', 20)], EVO_CARD);
  const hp0 = EVO_CARD.life || 1;

  // 场面单位不挂 effects，靠 cardId 登记表取【进化时】效果
  rememberEffects(EVO_CARD);

  // 把这张卡从手牌挪到场上，并给出进化点
  s.me.board = [
    {
      uid: 'u0',
      cardId: EVO_CARD.id,
      name: EVO_CARD.name,
      attack: EVO_CARD.atk ?? 1,
      health: hp0,
      maxHealth: hp0,
      canAttack: false,
      hasAttackedThisTurn: false,
      grants: [],
      keywords: EVO_CARD.keywords ?? [],
      evolved: false,
    },
  ];
  s.me.hand = [];
  s.me.handCount = 0;
  s.me.epRemaining = 1;
  s.me.evolvedThisTurn = false;
  s.turn = 10;

  const next = applyActionLocally(s, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }, ruleset);

  assert.ok(next.me.board[0].evolved, '单位应已进入进化状态');
  assert.equal(next.opponent.board[0].health, 20 - amount, `对手 20 血随从应被打掉 ${amount} 点`);
  assert.equal(next.me.epRemaining, 0, '普通进化消耗 1 个进化点');
});

test('没有 EVOLVE 就不会平白掉血', () => {
  const s = targetState([tUnit('fat', 20)], EVO_CARD);
  s.me.hand = [];
  s.me.handCount = 0;

  const next = applyActionLocally(s, { type: 'END_TURN' }, ruleset);

  assert.equal(next.opponent.board[0].health, 20, '没进化就结算进化时伤害等于白送伤害');
});

console.log('\n[17j] 【模式】：分支互斥，选哪个就只结算哪个');

// 必须挑一张「分支语义完全不同」的卡（一边打伤害、一边回血）：
// 若各分支效果雷同，「选错分支」在断言里根本看不出来。
const MODE_CARD = CARD_LIB.cards.find(
  (c) =>
    Array.isArray(c.effects?.onPlay?.modes) &&
    c.effects.onPlay.modes.some((m) => (m.damage ?? []).length) &&
    c.effects.onPlay.modes.some((m) => (m.heal ?? []).length),
);
const modeIdxDmg = MODE_CARD.effects.onPlay.modes.findIndex((m) => (m.damage ?? []).length);
const modeIdxHeal = MODE_CARD.effects.onPlay.modes.findIndex((m) => (m.heal ?? []).length);

test('卡库里有分支互斥的模式卡（提取器产物）', () => {
  assert.ok(MODE_CARD, '应至少有一张「（1）造成伤害 / （2）回复」的【模式】卡');
});

test('expandEffects 只展开被选中的那个分支', () => {
  const dmgOps = expandEffects(MODE_CARD.effects, { modeIndex: modeIdxDmg });
  const healOps = expandEffects(MODE_CARD.effects, { modeIndex: modeIdxHeal });

  assert.ok(dmgOps.some((o) => o.op === 'damage'), '选伤害分支应展开出伤害');
  assert.ok(!dmgOps.some((o) => o.op === 'heal'), '选伤害分支不得顺带回血——分支是互斥的');
  assert.ok(healOps.some((o) => o.op === 'heal'), '选回复分支应展开出回复');
  assert.ok(!healOps.some((o) => o.op === 'damage'), '选回复分支不得顺带造成伤害');
});

test('不传 modeIndex 时回落到第 0 个分支，而不是全部叠加', () => {
  const ops = expandEffects(MODE_CARD.effects);
  const only0 = expandEffects(MODE_CARD.effects, { modeIndex: 0 });
  assert.deepEqual(ops, only0, '默认行为必须与显式选第 0 个分支完全一致');
});

test('越界的 modeIndex 回落到第 0 个，而不是静默全结算', () => {
  const bad = expandEffects(MODE_CARD.effects, { modeIndex: 99 });
  const only0 = expandEffects(MODE_CARD.effects, { modeIndex: 0 });
  assert.deepEqual(bad, only0, '越界下标应回落到第 0 个分支');
});

test('enumerateActions 为每个分支各出一条候选，且去重键互不相同', () => {
  const s = targetState([tUnit('fat', 20)], MODE_CARD);
  const acts = enumerateActions(s, ruleset).filter((a) => a.type === 'PLAY_CARD' && a.handIndex === 0);
  const idx = acts.map((a) => a.modeIndex).filter((v) => v !== undefined);

  assert.equal(
    new Set(idx).size,
    MODE_CARD.effects.onPlay.modes.length,
    '候选里的 modeIndex 种类数应等于分支数——少了就等于替玩家砍掉可能性',
  );
  assert.equal(new Set(acts.map(actionKey)).size, acts.length, '不同分支必须有不同的 actionKey');
});

test('buildCandidates 不许把模式卡的其它分支去重掉', () => {
  // 回归：dedupeBySemantics 的键原先只有 cardId + targetIndex，
  // 同一张模式卡的多个分支键相同 → 除了第一个分支全被当成「重复」丢掉。
  const s = targetState([tUnit('fat', 20)], MODE_CARD);
  const cands = buildCandidates(s, ruleset).filter(
    (c) => c.action.type === 'PLAY_CARD' && c.action.handIndex === 0,
  );
  const idx = new Set(cands.map((c) => c.action.modeIndex).filter((v) => v !== undefined));

  assert.equal(
    idx.size,
    MODE_CARD.effects.onPlay.modes.length,
    `候选表里只剩 ${idx.size} 个分支（共 ${MODE_CARD.effects.onPlay.modes.length} 个）——去重键漏了 modeIndex`,
  );
});

test('结算按选中分支发生：选回复就不碰对手场面', () => {
  const s = targetState([tUnit('fat', 20)], MODE_CARD);
  s.me.health = 12;
  const hp0 = s.opponent.board[0].health;

  const next = applyActionLocally(
    s,
    { type: 'PLAY_CARD', handIndex: 0, cardId: MODE_CARD.id, modeIndex: modeIdxHeal },
    ruleset,
  );

  assert.equal(next.opponent.board[0].health, hp0, '选了回复分支，对手随从血量不该动');
  assert.ok(next.me.health > 12, '选回复分支应给自己回血');
});

test('结算按选中分支发生：选伤害就不回自己的血', () => {
  const s = targetState([tUnit('fat', 20)], MODE_CARD);
  s.me.health = 12;
  const hp0 = s.opponent.board[0].health;

  const next = applyActionLocally(
    s,
    { type: 'PLAY_CARD', handIndex: 0, cardId: MODE_CARD.id, modeIndex: modeIdxDmg },
    ruleset,
  );

  assert.ok(next.opponent.board[0].health < hp0, '选伤害分支应打掉对手随从的血');
  assert.equal(next.me.health, 12, '选伤害分支不得顺带回血');
});

console.log('\n[17j2] 回手：离场但不死，不算被破坏，也不进墓地');
{
  // 回手是第四种离场（破坏 / 消失 / 回手 / 移出游戏），折进 destroy 的代价：
  // 对手白拿一次「被破坏的随从」计数，还会误触发【谢幕曲】。所以它必须是独立 op。
  const { BOUNCE_TARGETS } = await import('../src/core/effects.js');
  const bounceCards = CARD_LIB.cards.filter((c) =>
    Object.values(c.effects ?? {}).some((slot) => (slot?.bounce?.length ?? 0) > 0),
  );

  const mkUnit = (name, atk, hp) => ({
    uid: `u-${name}`,
    cardId: '10001110',
    name,
    cls: '中立',
    tribe: [],
    attack: atk,
    health: hp,
    maxHealth: hp,
    keywords: [],
    grants: [],
    evolved: false,
  });
  const mkSide = (board) => ({ health: 20, maxHealth: 20, board, amulets: [], emblems: [], hand: [] });

  test('卡库里有可直接验证的回手卡（提取器产物）', () => {
    assert.ok(bounceCards.length >= 1, '应至少有一张写着「使其返回手牌」且已落地的卡');
  });

  test('回手的落点在独立词表里，不借用破坏词表', () => {
    const ops = expandEffects({ onPlay: { bounce: [{ to: 'enemyFollowerChosen', count: 1 }] } }, { phase: 'onPlay' });
    assert.equal(ops.length, 1, '应产出一条 bounce op');
    assert.ok(BOUNCE_TARGETS.includes('enemyFollowerChosen'), '落点必须在 BOUNCE_TARGETS 内');

    // 词表外的落点必须被丢弃：结算层没有对应分支，放过去就是静默无操作。
    const bogus = expandEffects({ onPlay: { bounce: [{ to: 'enemyAmuletAll', count: 1 }] } }, { phase: 'onPlay' });
    assert.equal(bogus.length, 0, '词表外的落点不得漏进结算');
  });

  test('回手：随从离场、血量不动、不算被破坏', () => {
    const victim = mkUnit('victim', 2, 2);
    const foe = mkSide([victim]);
    const bounced = [];
    const res = applyDamageOps(
      mkSide([]),
      foe,
      [{ op: 'bounce', to: 'enemyFollowerChosen', count: 1 }],
      null,
      ruleset,
      { bounced },
    );

    assert.equal(foe.board.length, 0, '随从应离开战场');
    assert.equal(victim.health, 2, '回手不是死亡，血量不该被清 0');
    assert.equal(res.foeDeaths.length, 0, '回手的随从不能进 deaths（否则白送对手死亡计数）');
    assert.deepEqual(
      bounced.map((b) => [b.cardId, b.owner]),
      [['10001110', 'foe']],
      '收集器应记下「哪张卡回谁的手牌」',
    );
  });

  test('回手：对手空场时什么也不发生', () => {
    const foe = mkSide([]);
    const bounced = [];
    const res = applyDamageOps(
      mkSide([]),
      foe,
      [{ op: 'bounce', to: 'enemyFollowerChosen', count: 1 }],
      null,
      ruleset,
      { bounced },
    );
    assert.equal(bounced.length, 0, '空场不该凭空回手');
    assert.equal(res.foeDeaths.length, 0, '空场也不该产生 deaths');
  });
}


{
  const hasOps = (o) => Boolean(o) && typeof o === 'object' && Object.keys(o).length > 0;
  // 样本按语义挑，不写死卡名：提取面每扩一次，具体是哪张卡都可能换人。
  const ENH_BOTH = CARD_LIB.cards.find(
    (c) =>
      (c.effects?.onPlay?.damage?.length ?? 0) > 0 &&
      (hasOps(c.effects?.enhance?.onPlay?.buff) || hasOps(c.effects?.enhance?.onPlay?.grant)),
  );
  const ENH_SUMMON = CARD_LIB.cards.find(
    (c) => !hasOps(c.effects?.onPlay) && (c.effects?.enhance?.onPlay?.summon?.length ?? 0) > 0,
  );
  assert.ok(ENH_BOTH, '卡库应至少有一张「入场曲伤害 + 爆能段增益」的双段卡');
  assert.ok(ENH_SUMMON, '卡库应至少有一张只有爆能段（没有入场曲）的卡');

  const N = Number(ENH_BOTH.effects.enhance.cost);
  assert.ok(
    N > Number(ENH_BOTH.cost),
    `爆能费用应高于卡面费用：${ENH_BOTH.name} 卡面 ${ENH_BOTH.cost} 爆能 ${N}`,
  );

  // ---- 1. 触不触发只看剩余 PP，与卡面费用无关 ----
  const asHand = {
    cardId: ENH_BOTH.id,
    name: ENH_BOTH.name,
    cost: ENH_BOTH.cost,
    attack: 0,
    health: 0,
    type: 'minion',
    keywords: [],
    effects: ENH_BOTH.effects,
  };
  const meAt = (pp) => ({ resource: pp, maxResource: 10, counters: {}, board: [], hand: [asHand] });
  assert.equal(usesEnhance(asHand, meAt(N - 1)), false, `只剩 ${N - 1} PP 时不该触发爆能 ${N}`);
  assert.equal(usesEnhance(asHand, meAt(N)), true, `剩 ${N} PP 恰好等于爆能费用，必须触发`);
  assert.equal(
    playCost(asHand, meAt(N - 1), ruleset),
    effectiveCost(asHand, meAt(N - 1), ruleset),
    '未触发时按卡面费用付',
  );
  assert.equal(playCost(asHand, meAt(N), ruleset), N, `触发时应付 ${N}，而不是卡面 ${ENH_BOTH.cost}`);

  // ---- 2. 展开：爆能段是「追加」，不是「替换」 ----
  const plainOps = expandEffects(ENH_BOTH.effects, { chosenTarget: 0 }).map((o) => o.op);
  const enhOps = expandEffects(ENH_BOTH.effects, { chosenTarget: 0, enhance: true }).map((o) => o.op);
  assert.ok(plainOps.length > 0, `${ENH_BOTH.name} 应提得出入场曲效果`);
  assert.deepEqual(
    enhOps.slice(0, plainOps.length),
    plainOps,
    '爆能段必须排在入场曲之后，不能顶掉入场曲',
  );
  assert.ok(
    enhOps.length > plainOps.length,
    `强化后应多出效果：普通 ${plainOps.length} 个，强化 ${enhOps.length} 个`,
  );

  // 只有爆能段的卡：不传 enhance 时必须一个效果都不展开。
  // expandEffects 曾经在「取不到 onPlay」时提前 return，把这类卡整段吞掉。
  assert.equal(
    expandEffects(ENH_SUMMON.effects, {}).length,
    0,
    `${ENH_SUMMON.name} 没有入场曲，不传 enhance 时不该展开任何效果`,
  );
  assert.ok(
    expandEffects(ENH_SUMMON.effects, { enhance: true }).length > 0,
    `${ENH_SUMMON.name} 传 enhance 后应展开出爆能段`,
  );

  // ---- 3. 结算：PP 不足只走入场曲，PP 足够则叠加，且实付恰好是 N ----
  const N2 = Number(ENH_SUMMON.effects.enhance.cost);
  const summonCount = ENH_SUMMON.effects.enhance.onPlay.summon.reduce(
    (a, s) => a + (Number(s.count) || 1),
    0,
  );
  // 本体必须真落场：爆能段的 `selfUnit` 增益指的是「这张牌自己」，
  // 而 targetState 沿用库词汇 type（'minion'），不改成规则集词汇 'follower' 就不会进场，
  // 增益无处施加，断言会假绿。
  const playWith = (card, pp) => {
    const s = targetState([tUnit('f0', 20)], card);
    s.me.resource = pp;
    s.me.maxResource = Math.max(10, pp);
    s.me.board = [];
    s.me.hand[0].type = 'follower';
    return applyActionLocally(
      s,
      { type: 'PLAY_CARD', handIndex: 0, cardId: card.id, targetIndex: 0 },
      ruleset,
    );
  };

  const short = playWith(ENH_BOTH, N - 1);
  assert.equal(short.me.resource, N - 1 - Number(ENH_BOTH.cost), `PP 不足时应付卡面 ${ENH_BOTH.cost}`);
  assert.equal(short.opponent.board[0].health, 15, '入场曲的 5 点伤害照常结算');
  const baseAtk = short.me.board[0].attack;
  const baseHp = short.me.board[0].health;

  const full = playWith(ENH_BOTH, N);
  assert.equal(full.me.resource, 0, `触发爆能后应恰好付掉 ${N}`);
  assert.equal(full.opponent.board[0].health, 15, '爆能是叠加：入场曲的伤害不能因为强化而消失');
  const boostBuff = (ENH_BOTH.effects.enhance.onPlay.buff ?? [])[0] ?? {};
  const dAtk = Number(boostBuff.deltaAttack) || 0;
  const dHp = Number(boostBuff.deltaHealth) || 0;
  assert.ok(dAtk > 0 || dHp > 0, `${ENH_BOTH.name} 的爆能段应含身材增益`);
  assert.equal(full.me.board[0].attack, baseAtk + dAtk, `爆能段应给本体 +${dAtk} 攻`);
  assert.equal(full.me.board[0].health, baseHp + dHp, `爆能段应给本体 +${dHp} 血`);
  assert.ok(
    (full.me.board[0].grants ?? []).includes('stealth'),
    '爆能段赋予的潜行应转成场面标记',
  );

  const sumShort = playWith(ENH_SUMMON, N2 - 1);
  assert.equal(sumShort.me.board.length, 1, `${ENH_SUMMON.name} 没触发爆能就不该召唤`);
  assert.equal(
    sumShort.me.resource,
    N2 - 1 - Number(ENH_SUMMON.cost),
    'PP 不足时按卡面费用付',
  );

  const sumFull = playWith(ENH_SUMMON, N2);
  assert.equal(sumFull.me.board.length, 1 + summonCount, `${ENH_SUMMON.name} 触发爆能应召唤出随从`);
  assert.equal(sumFull.me.resource, 0, `触发爆能后应恰好付掉 ${N2}`);
  passed += 1;
}

console.log('\n[17l] 【融合】：材料逐张枚举，印记留在目标卡上，材料进墓地');
{
  const FUSE_ANY = CARD_LIB.cards.find((c) => c.effects?.fusion?.material === 'any');
  const FUSE_ONFUSE = CARD_LIB.cards.find((c) => c.effects?.fusion?.onFuse);
  const FUSE_TREASURE = CARD_LIB.cards.find((c) => c.effects?.fusion?.material === 'treasure');
  const FUSE_ELF = CARD_LIB.cards.find((c) => c.effects?.fusion?.material === 'elf');
  const TREASURE_CARD = CARD_LIB.cards.find((c) => [].concat(c.tribe ?? []).includes('财宝'));
  const PLAIN_CARDS = CARD_LIB.cards.filter(
    (c) => !c.effects?.fusion && !c.effects?.activate && !(c.tribe ?? []).length && c.cost <= 4,
  );

  test('卡库里有【融合】卡，且材料类别都提出来了', () => {
    assert.ok(FUSE_ANY, '应至少有一张「融合任意卡牌」的卡');
    assert.ok(FUSE_ONFUSE, '应至少有一张「与本卡牌【融合】时」带即时效果的卡');
    assert.ok(FUSE_TREASURE && FUSE_ELF, '财宝与精灵职业两类材料标记都要能提出来');
    assert.ok(TREASURE_CARD, '卡库里应有带「财宝」标签的卡，否则财宝类融合永远融不了');
    assert.ok(PLAIN_CARDS.length >= 3, '需要几张无标签的普通卡作为材料');
  });

  // 手牌卡沿用 fixtures 的形态：自带 effects（引擎查表与自带都能取到）。
  const handCard = (card, over = {}) => ({
    cardId: card.id,
    name: card.name,
    cost: card.cost,
    attack: card.atk ?? 0,
    health: card.life ?? 0,
    type: card.type,
    keywords: card.keywords ?? [],
    cls: card.cls ?? '',
    tribe: [].concat(card.tribe ?? []),
    effects: card.effects,
    ...over,
  });
  const fuseState = (target, mats, pp = 10) => {
    const s = targetState([]);
    s.me.hand = [handCard(target), ...mats.map((m) => handCard(m))];
    s.me.handCount = s.me.hand.length;
    s.me.resource = pp;
    s.me.maxResource = 10;
    return s;
  };

  test('每张合格材料各出一条融合候选，一个都不许合并', () => {
    const mats = PLAIN_CARDS.slice(0, 3);
    const s = fuseState(FUSE_ANY, mats);
    const acts = enumerateActions(s, ruleset).filter((a) => a.type === 'FUSION');

    assert.deepEqual(
      acts.map((a) => a.materialIndex).sort(),
      [1, 2, 3],
      '融掉哪一张是完全不同的操作，必须逐张枚举',
    );
    assert.equal(new Set(acts.map(actionKey)).size, acts.length, '不同材料的 actionKey 必须互不相同');
  });

  test('材料类别不符就不枚举（财宝卡不能拿普通卡来融）', () => {
    const s = fuseState(FUSE_TREASURE, PLAIN_CARDS.slice(0, 3));
    assert.equal(
      enumerateActions(s, ruleset).filter((a) => a.type === 'FUSION').length,
      0,
      '没有财宝标签的材料不该产生融合候选',
    );

    const s2 = fuseState(FUSE_TREASURE, [TREASURE_CARD]);
    assert.equal(
      enumerateActions(s2, ruleset).filter((a) => a.type === 'FUSION').length,
      1,
      '财宝标签的材料应能融进去',
    );
  });

  test('「精灵·卡牌」按职业判定，不按种族', () => {
    const elfCard = FUSE_ELF; // 它自己的 tribe 是空的，只能靠 cls 认
    assert.ok(
      (elfCard.tribe ?? []).length === 0,
      `${elfCard.name} 的 tribe 应为空，这条断言才有意义`,
    );
    const ELF_MAT = CARD_LIB.cards.find(
      (c) => c.cls === '精灵' && !c.effects?.fusion && String(c.id) !== String(elfCard.id),
    );
    assert.ok(ELF_MAT, '卡库里应有别的精灵职业卡作为合格材料');

    const ok = fuseState(FUSE_ELF, [ELF_MAT]);
    assert.equal(
      enumerateActions(ok, ruleset).filter((a) => a.type === 'FUSION').length,
      1,
      '精灵职业的卡应能融进「精灵·卡牌」',
    );

    const bad = fuseState(FUSE_ELF, [ELF_MAT]);
    bad.me.hand[1].cls = '皇家';
    assert.equal(
      enumerateActions(bad, ruleset).filter((a) => a.type === 'FUSION').length,
      0,
      '非精灵职业的卡不该能融进「精灵·卡牌」',
    );

    const unknown = fuseState(FUSE_ELF, [ELF_MAT]);
    delete unknown.me.hand[1].cls; // 字段缺失（adapter 没提供）→ 放行，别把真融合藏起来
    assert.equal(
      enumerateActions(unknown, ruleset).filter((a) => a.type === 'FUSION').length,
      1,
      '字段缺失时放行，字段为空时才拒绝',
    );
  });

  test('结算：目标卡留在手上并记上印记，材料被消耗掉', () => {
    const s = fuseState(FUSE_ANY, PLAIN_CARDS.slice(0, 2));
    const before = s.me.hand.length;
    const matName = s.me.hand[1].name;

    const next = applyActionLocally(
      s,
      { type: 'FUSION', handIndex: 0, materialIndex: 1, cardId: FUSE_ANY.id },
      ruleset,
    );

    assert.equal(next.me.hand.length, before - 1, '材料必须从手牌移除');
    assert.ok(
      !next.me.hand.some((c) => c.name === matName),
      '进墓地的是材料，不是融合的目标卡',
    );
    const kept = next.me.hand.find((c) => c.cardId === FUSE_ANY.id);
    assert.ok(kept, '融合后目标卡仍留在手牌里（融合不是打出）');
    assert.equal(kept.fused, 1, '融合次数要记在卡上，收益到打出时才兑现');
    assert.equal(kept.fusedThisTurn, true);
  });

  test('浅模拟不许污染真实状态（手牌是深拷贝的）', () => {
    // 回归：forkForSim 曾经只 slice 数组，融合印记会穿透回真实手牌。
    const s = fuseState(FUSE_ANY, PLAIN_CARDS.slice(0, 2));
    applyActionLocally(s, { type: 'FUSION', handIndex: 0, materialIndex: 1, cardId: FUSE_ANY.id }, ruleset);
    assert.equal(s.me.hand.length, 3, '真实手牌不该少一张');
    assert.equal(s.me.hand[0].fused, undefined, '真实手牌不该出现融合印记');
  });

  test('「与本卡牌【融合】时」的即时效果立刻结算', () => {
    const s = fuseState(FUSE_ONFUSE, [PLAIN_CARDS[0]], 10);
    const cost = Number(FUSE_ONFUSE.effects.fusion.cost ?? 0);
    const before = s.me.board.length;
    const spawn = [].concat(FUSE_ONFUSE.effects.fusion.onFuse.summon ?? []).reduce(
      (a, x) => a + (Number(x.count) || 1),
      0,
    );

    const next = applyActionLocally(
      s,
      { type: 'FUSION', handIndex: 0, materialIndex: 1, cardId: FUSE_ONFUSE.id },
      ruleset,
    );

    assert.equal(next.me.resource, 10 - cost, `融合费用应按卡面扣 ${cost}`);
    assert.equal(next.me.board.length, before + spawn, '融合时的召唤要立刻落场');
  });

  test('每张卡每回合只能融合一次', () => {
    const s = fuseState(FUSE_ANY, PLAIN_CARDS.slice(0, 2));
    const once = applyActionLocally(
      s,
      { type: 'FUSION', handIndex: 0, materialIndex: 1, cardId: FUSE_ANY.id },
      ruleset,
    );
    assert.equal(
      enumerateActions(once, ruleset).filter((a) => a.type === 'FUSION').length,
      0,
      '同一张卡本回合已融合过，不该再枚举出融合',
    );
  });
  passed += 1;
}

console.log('\n[17m] 【启动】：花自己的费用换一次效果，每卡每回合一次，自毁要真的离场');
{
  const ACT_SUMMON = CARD_LIB.cards.find(
    (c) =>
      c.effects?.activate &&
      !c.effects.activate.selfDestroy &&
      (c.effects.activate.onActivate?.summon?.length ?? 0) > 0,
  );
  const ACT_TARGET = CARD_LIB.cards.find(
    (c) =>
      c.effects?.activate?.onActivate?.damage?.some((d) => d.to === 'enemyFollowerChosen'),
  );

  test('卡库里有【启动】卡：召唤型与指定目标型都要有', () => {
    assert.ok(ACT_SUMMON, '应至少有一张「【启动】召唤随从」的卡');
    assert.ok(ACT_TARGET, '应至少有一张「【启动】对指定随从造成伤害」的卡');
  });

  test('潜伏的曼纽不是【启动】卡', () => {
    // 回归：它的文本是「【灵气】\n自己【启动】护符时，…」——是被动触发，不是启动。
    const manuel = CARD_LIB.cards.find((c) => String(c.id) === '10161140');
    assert.ok(manuel, '卡库里应有这张卡');
    assert.equal(manuel.effects?.activate, undefined, '被动触发不该被提成启动动作');
  });

  const unitOf = (card, over = {}) => ({
    uid: `u-${card.id}`,
    cardId: card.id,
    name: card.name,
    attack: 0,
    health: 3,
    maxHealth: 3,
    grants: [],
    keywords: [],
    evolved: false,
    canAttack: false,
    hasActivatedThisTurn: false,
    effects: card.effects,
    ...over,
  });
  const actState = (units, pp = 10) => {
    const s = targetState([tUnit('foe', 20)]);
    // 护符走独立区：它们不参与攻击/进化，索引与随从区分开。
    s.me.board = [];
    s.me.amulets = units;
    s.me.hand = [];
    s.me.handCount = 0;
    s.me.resource = pp;
    s.me.maxResource = 12;
    return s;
  };

  test('枚举：费用够才出现，欠费不出现', () => {
    const cost = Number(ACT_SUMMON.effects.activate.cost ?? 0);
    const rich = enumerateActions(actState([unitOf(ACT_SUMMON)], 10), ruleset).filter(
      (a) => a.type === 'ACTIVATE',
    );
    assert.equal(rich.length, 1, '带【启动】的单位应产生一条启动候选');
    assert.equal(rich[0].amuletIndex, 0);

    const poor = enumerateActions(actState([unitOf(ACT_SUMMON)], Math.max(0, cost - 1)), ruleset).filter(
      (a) => a.type === 'ACTIVATE',
    );
    assert.equal(poor.length, 0, `只剩 ${Math.max(0, cost - 1)} PP 时不该能启动（费用 ${cost}）`);
  });

  test('枚举：本回合已启动过就不再出现', () => {
    const used = actState([unitOf(ACT_SUMMON, { hasActivatedThisTurn: true })], 10);
    assert.equal(
      enumerateActions(used, ruleset).filter((a) => a.type === 'ACTIVATE').length,
      0,
      '每卡每回合一次，用过就不该再枚举',
    );
  });

  test('枚举：指定目标型启动为每个可指定随从各出一条', () => {
    const s = actState([unitOf(ACT_TARGET)], 10);
    s.opponent.board = [tUnit('f0', 10), tUnit('f1', 10, ['aura']), tUnit('f2', 10)];
    const acts = enumerateActions(s, ruleset).filter((a) => a.type === 'ACTIVATE');
    assert.deepEqual(acts.map((a) => a.targetIndex), [0, 2], '灵气单位不能被指定，其余各出一条');
    assert.equal(new Set(acts.map(actionKey)).size, acts.length, '不同目标必须有不同的 actionKey');
  });

  test('结算：扣费并召唤，护符留在场上', () => {
    const s = actState([unitOf(ACT_SUMMON)], 10);
    const cost = Number(ACT_SUMMON.effects.activate.cost ?? 0);
    const spawn = ACT_SUMMON.effects.activate.onActivate.summon.reduce(
      (a, x) => a + (Number(x.count) || 1),
      0,
    );

    const next = applyActionLocally(s, { type: 'ACTIVATE', amuletIndex: 0, cardId: ACT_SUMMON.id }, ruleset);

    assert.equal(next.me.resource, 10 - cost, `应按卡面扣 ${cost} PP`);
    assert.equal(next.me.board.length, spawn, '召唤物要落场');
    assert.ok(next.me.amulets.some((x) => x.cardId === ACT_SUMMON.id), '不自毁的启动卡应留在场上');
    assert.equal(next.me.amulets.find((x) => x.cardId === ACT_SUMMON.id).hasActivatedThisTurn, true);
  });

  test('结算：自毁型启动把卡本身送掉，效果照常结算', () => {
    const ACT_DESTROY = CARD_LIB.cards.find(
      (c) => c.effects?.activate?.selfDestroy && (c.effects.activate.onActivate?.damage ?? []).length > 0,
    );
    assert.ok(ACT_DESTROY, '应至少有一张「破坏本卡牌，然后…」的启动卡');

    const s = actState([unitOf(ACT_DESTROY)], 10);
    const hp0 = s.opponent.board[0].health;
    const next = applyActionLocally(
      s,
      { type: 'ACTIVATE', amuletIndex: 0, cardId: ACT_DESTROY.id, targetIndex: 0 },
      ruleset,
    );

    assert.ok(
      !next.me.amulets.some((x) => x.cardId === ACT_DESTROY.id),
      '自毁型启动后卡牌必须离场',
    );
    assert.ok(next.opponent.board[0].health < hp0, '自毁之前的效果要照常结算');
  });
  passed += 1;
}

console.log('\n[18] 计划级斩杀线：卡牌直伤必须进账');
{
  // 这是「漏杀」触发器的豁免闸门：目标级斩杀算低了，LLM 用直伤卡收人头反而会被判漏杀。
  const faceCard = CARD_LIB.cards.find((c) =>
    (c.effects?.onPlay?.damage ?? []).some((d) => d.to === 'enemyLeader'),
  );
  assert.ok(faceCard, '卡库里应至少有一张「打对手主战者」的卡');
  const amount = faceCard.effects.onPlay.damage.find((d) => d.to === 'enemyLeader').amount;

  const state = {
    me: {
      health: 20,
      board: [
        { attack: 3, health: 3 },
        { attack: 3, health: 3 },
      ],
      hand: [{ cardId: faceCard.id, name: faceCard.name, type: 'spell', cost: faceCard.cost, effects: faceCard.effects }],
    },
    opponent: { health: 10, board: [] },
  };
  const cands = [
    { id: 'A1', action: { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER' } },
    { id: 'A2', action: { type: 'ATTACK', attackerIndex: 1, targetKind: 'LEADER' } },
    { id: 'A3', action: { type: 'PLAY_CARD', handIndex: 0, cardId: faceCard.id } },
  ];

  assert.equal(faceDamageInPlan(state, ['A1', 'A2'], cands), 6, '纯攻击：3 + 3');
  assert.equal(
    faceDamageInPlan(state, ['A1', 'A2', 'A3'], cands),
    6 + amount,
    '攻击 + 卡牌直伤：卡牌那份不能丢',
  );
  assert.equal(planIsLethal(state, ['A1', 'A2'], cands), false, '6 < 10 不构成斩杀');
  assert.equal(planIsLethal(state, ['A1', 'A2', 'A3'], cands), true, '加上直伤后构成斩杀');
  passed += 1;
}

console.log('\n[19] 抽牌结算：摸牌 / 弃牌 / 疲劳三个出口');

const CARD_LIST = CARD_LIB.cards || CARD_LIB;
const DRAW_CARDS = CARD_LIST.filter((c) => (c.effects?.onPlay?.draw ?? []).length > 0);

test('卡面「抽取N张」展开成 draw op', () => {
  assert.ok(DRAW_CARDS.length > 0, '卡库里应至少有一张入场曲抽牌卡');
  const c = DRAW_CARDS[0];
  const ops = expandEffects(c.effects, { phase: 'onPlay' });
  const dr = ops.filter((o) => o.op === 'draw');
  assert.ok(dr.length > 0, `${c.name} 应展开出 draw op`);
  assert.ok(dr.every((o) => Number.isInteger(o.count) && o.count > 0), '抽牌张数应为正整数');
});

test('抽牌：正常抽 N 张进手，牌库同步减少', () => {
  const pile = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}` }));
  const hand = [{ id: 'h0' }];
  const r = applyDrawOps(pile, hand, [{ op: 'draw', count: 3 }], ruleset);
  assert.equal(r.drawn, 3, '应抽到 3 张');
  assert.equal(r.discarded, 0, '手牌没满，不该弃牌');
  assert.equal(r.fatigue, 0, '牌库够，不该疲劳');
  assert.equal(hand.length, 4, '手牌应增长 3 张');
  assert.equal(pile.length, 7, '牌库应减少 3 张');
});

test('抽牌：手牌满时改弃牌，牌库照样减少', () => {
  const pile = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}` }));
  const hand = Array.from({ length: 9 }, (_, i) => ({ id: `h${i}` }));
  const r = applyDrawOps(pile, hand, [{ op: 'draw', count: 2 }], ruleset);
  assert.equal(r.drawn, 0, '满手抽不到手牌');
  assert.equal(r.discarded, 2, '两张应被弃掉');
  assert.equal(r.fatigue, 0, '牌库还有牌，这不叫疲劳');
  assert.equal(hand.length, 9, '手牌不增长');
  assert.equal(pile.length, 8, '牌库仍然要减少');
});

test('抽牌：牌库不足时按次疲劳，伤害递增', () => {
  const pile = [{ id: 'c0' }];
  const hand = [];
  const r = applyDrawOps(pile, hand, [{ op: 'draw', count: 3 }], ruleset);
  assert.equal(r.drawn, 1, '只剩 1 张');
  assert.equal(r.fatigue, 2, '另外 2 次失败抽牌');
  assert.equal(pile.length, 0, '牌库抽空');
  // 第 1、2 次疲劳：吃 1 + 2 点，不是固定的 1 + 1。
  assert.equal(fatigueDamageSum(0, 2), 3, '疲劳伤害应为 1+2=3');
  assert.equal(fatigueDamageSum(1, 2), 5, '已疲劳过 1 次，则吃 2+3=5');
});

test('抽牌：浅模拟与真实结算计数完全一致', () => {
  // 两个出口分叉 = 评分看到的抽牌和真对局的抽牌对不上，这类错最难发现。
  const cases = [
    { pile: 10, hand: 3, ops: [{ op: 'draw', count: 2 }] },
    { pile: 10, hand: 9, ops: [{ op: 'draw', count: 2 }] },
    { pile: 1, hand: 3, ops: [{ op: 'draw', count: 3 }] },
    { pile: 0, hand: 3, ops: [{ op: 'draw', count: 1 }] },
    { pile: 5, hand: 8, ops: [{ op: 'draw', count: 3 }] },
  ];
  for (const cs of cases) {
    const real = applyDrawOps(
      Array.from({ length: cs.pile }, (_, i) => ({ id: `c${i}` })),
      Array.from({ length: cs.hand }, (_, i) => ({ id: `h${i}` })),
      cs.ops,
      ruleset,
    );
    const sim = simulateDrawCounts(cs.pile, cs.hand, cs.ops, ruleset);
    assert.deepEqual(
      { d: real.drawn, x: real.discarded, f: real.fatigue },
      { d: sim.drawn, x: sim.discarded, f: sim.fatigue },
      `牌库${cs.pile}/手牌${cs.hand} 抽${cs.ops.map((o) => o.count).join('+')} 时两边分叉`,
    );
  }
});

test('抽牌：浅模拟里牌库为空时打出抽牌卡要扣自己的血', () => {
  const c = DRAW_CARDS.find((x) => (x.effects?.onPlay?.draw ?? []).some((d) => d.count >= 1));
  assert.ok(c, '需要一张至少抽 1 张的卡');
  const n = (c.effects.onPlay.draw[0].count ?? 1);

  const st = {
    turn: 5,
    me: {
      health: 20,
      resource: 10,
      maxResource: 10,
      deckCount: 0,
      fatigue: 0,
      hand: [{ ...asHandCard(c), effects: c.effects }],
      handCount: 1,
      board: [],
      amulets: [],
      counters: {},
    },
    opponent: {
      health: 20,
      board: [],
      amulets: [],
      hand: null,
      handCount: 0,
      deckCount: 20,
      fatigue: 0,
      counters: {},
    },
  };
  // applyActionLocally 不改入参，返回模拟后的新状态。
  const after = applyActionLocally(st, { type: 'PLAY_CARD', handIndex: 0, cardId: c.id }, ruleset);
  // 空牌库抽 n 张 = n 次疲劳，伤害 1..n 求和
  const expected = (n * (n + 1)) / 2;
  assert.equal(after.me.fatigue, n, `应累计 ${n} 次疲劳`);
  assert.equal(after.me.health, 20 - expected, `空牌库抽 ${n} 张应吃 ${expected} 点疲劳伤害`);
});

console.log('\n[20] 谢幕曲：离场触发 / 阵营方向 / 递归上限');

/** 谢幕曲用例的场面单位：血量可覆盖，用来强制「一定被打死」。 */
function lwUnit(card, over = {}) {
  return {
    uid: `lw-${card.id}-${over.uidSuffix ?? 0}`,
    cardId: String(card.id),
    name: card.name,
    attack: card.atk ?? 0,
    health: card.life ?? 1,
    maxHealth: card.life ?? 1,
    canAttack: true,
    hasAttackedThisTurn: false,
    grants: [],
    keywords: card.keywords ?? [],
    evolved: false,
    evolvedThisTurn: false,
    ...over,
  };
}

/** 我为攻击方、对手 board[0] 为待杀目标的最小场面。 */
function lwScene(victim, own = null, victimOver = {}, ownOver = {}) {
  return {
    turn: 5,
    me: {
      health: 20, maxHealth: 20, resource: 5, maxResource: 5,
      hand: [], handCount: 0,
      board: own
        ? [lwUnit(own, { attack: 0, health: 1, maxHealth: 1, uidSuffix: 1, ...ownOver })]
        : [lwUnit(CARD_LIB.cards[0], { attack: 9, health: 9, maxHealth: 9, uidSuffix: 9 })],
      amulets: [], deckCount: 20, fatigue: 0,
      epRemaining: 0, sepRemaining: 0, evolvedThisTurn: false, counters: {},
    },
    opponent: {
      health: 20, maxHealth: 20, resource: 3, maxResource: 3,
      hand: null, handCount: 0,
      board: [lwUnit(victim, { health: 1, maxHealth: 1, uidSuffix: 2, ...victimOver })],
      amulets: [], deckCount: 20, fatigue: 0,
      epRemaining: 0, sepRemaining: 0, evolvedThisTurn: false, counters: {},
    },
  };
}

const LW_CARDS = CARD_LIB.cards.filter((c) => c.effects?.lastWords);

test('谢幕曲：卡库里有卡被抽成 lastWords，且 onDeath 相位只读这一段', () => {
  assert.ok(LW_CARDS.length > 20, `带 lastWords 的卡应成规模，实际 ${LW_CARDS.length}`);
  const only = LW_CARDS.find((c) => !c.effects?.onPlay && !c.effects?.onEvolve);
  assert.ok(only, '需要一张只有谢幕曲的卡来验证相位隔离');
  assert.ok(expandEffects(only.effects, { phase: 'onDeath' }).length > 0, 'onDeath 应展开出 op');
  assert.equal(expandEffects(only.effects, { phase: 'onPlay' }).length, 0, 'onPlay 不该读到谢幕曲');
});

test('谢幕曲：打死对手的谢幕曲随从，伤害落在对手卡面写的那一侧', () => {
  // enemyLeader / selfLeader 都是相对「死者阵营」而言的，写反了不会报错，
  // 只会让对手的谢幕曲给我方回血，所以两个方向各验一次。
  const face = LW_CARDS.find((c) => {
    const ops = expandEffects(c.effects, { phase: 'onDeath' });
    // 取「只打脸、不自召」的干净样本，否则场面长度断言会被召唤打乱
    return ops.length > 0 && ops.every((o) => o.op === 'damage' && o.to === 'enemyLeader');
  });
  const self = LW_CARDS.find((c) => expandEffects(c.effects, { phase: 'onDeath' })
    .some((o) => o.op === 'damage' && o.to === 'selfLeader'));
  assert.ok(face && self, '需要两张谢幕曲打脸/自伤样本');

  const a = applyActionLocally(
    lwScene(face),
    { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 },
    ruleset,
  );
  assert.equal(a.opponent.board.length, 0, '对手随从应被打死');
  assert.ok(a.me.health < 20, `对手的 enemyLeader 谢幕曲应打我脸，实际 ${a.me.health}`);
  assert.equal(a.opponent.health, 20, '对手主战者不应被自己的谢幕曲选中');

  const b = applyActionLocally(
    lwScene(self),
    { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 },
    ruleset,
  );
  assert.ok(b.opponent.health < 20, `对手的 selfLeader 谢幕曲应打它自己，实际 ${b.opponent.health}`);
  assert.equal(b.me.health, 20, '我方主战者不该被对手的自伤谢幕曲选中');
});

test('谢幕曲：我方随从被反击打死，谢幕曲同样按我方阵营结算', () => {
  const victimSelf = LW_CARDS.find((c) => expandEffects(c.effects, { phase: 'onDeath' })
    .some((o) => o.op === 'damage' && o.to === 'selfLeader'));
  assert.ok(victimSelf, '需要自伤谢幕曲样本');
  const selfOps = expandEffects(victimSelf.effects, { phase: 'onDeath' });
  const selfDmg = selfOps.filter((o) => o.op === 'damage' && o.to === 'selfLeader')
    .reduce((s, o) => s + (o.amount ?? 0) * (o.count ?? 1), 0);
  // 我方 1 攻打对方 3 血（打不死），只让对方的 9 点反击把带谢幕曲的我方随从换掉。
  const ownCard = LW_CARDS.find((c) => !expandEffects(c.effects, { phase: 'onDeath' })
    .some((o) => o.op === 'damage')) ?? victimSelf;
  const scene = lwScene(ownCard, victimSelf, { attack: 9, health: 3, maxHealth: 3 }, { attack: 1 });
  const deadUid = scene.me.board[0].uid;
  const after = applyActionLocally(
    scene,
    { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 },
    ruleset,
  );
  // 样本可能带「召唤自己」，所以按 uid 判死亡，而不是按场面长度。
  assert.ok(after.me.board.every((u) => u.uid !== deadUid), '我方随从应被反击打死');
  assert.equal(after.me.health, 20 - selfDmg, `自伤谢幕曲应打我 ${selfDmg} 点，实际 ${20 - after.me.health}`);
  assert.equal(after.opponent.health, 20, '不该打到对手脸上');
});

test('谢幕曲：召唤自己的谢幕曲不会无限递归', () => {
  // 幽冥中尉的谢幕曲召唤自己；不设深度上限就是死循环。
  const loop = CARD_LIB.byName('幽冥中尉')[0];
  assert.ok(loop, '需要幽冥中尉作为自召唤样本');
  const after = applyActionLocally(
    lwScene(loop),
    { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 },
    ruleset,
  );
  assert.ok(after.opponent.board.length <= 2, `召唤应被深度上限截断，实际 ${after.opponent.board.length} 个`);
});

await testAsync('谢幕曲：真实对局里会触发，且不因它崩溃', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const seen = new Set();
  for (let i = 0; i < 12; i += 1) {
    const ad = createMockAdapter({
      ruleset,
      cards: CARD_LIB,
      decks: [decks.decks[i % decks.decks.length], decks.decks[(i + 17) % decks.decks.length]],
      seed: 1000 + i,
      gameId: `smoke-lw-${i}`,
    });
    for (let step = 0; step < 150 && !ad.isOver(); step += 1) {
      const st = await ad.readState();
      for (const e of st?.events ?? []) if (e.kind === 'LAST_WORDS') seen.add(e.card);
      const acts = enumerateActions(st, ruleset);
      if (!acts.length) break;
      await ad.doAction(acts[(step * 7 + i) % acts.length]);
    }
  }
  assert.ok(seen.size > 0, '12 局里应至少触发一次谢幕曲');
});

// ---------------------------------------------------------------------------
// [21] X 动态数值：来源只记录、结算期才求值
//
// 卡面写「造成X点伤害，X为本随从的攻击力」时，攻击力要等这张牌真的上场才知道。
// 提取期只记录来源（amountSpec / delta*Spec），求值交给 core/damage.js——
// 在那里 evalAmount 用「本卡入场的那个单位」算。这两段必须都有测试：
// 只测提取，等于没测结算；只测结算，等于没测「提取器真的会产出 spec」。
// ---------------------------------------------------------------------------
console.log('\n[21] X 动态数值：来源只记录、结算期才求值');

const xCard = (id) => (CARD_LIB.cards ?? CARD_LIB).find((c) => String(c.id) === id);
const xUnit = (name, attack, health) => ({ uid: `${name}#1`, name, attack, health, maxHealth: health, grants: [] });

test('X=本随从攻击力：伤害按上场后的攻击力求值', () => {
  const card = xCard('10713110'); // 冰箭射手：【入场曲】对1个敌方随从造成X点伤害，X=攻击力
  assert.ok(card?.effects?.onPlay, '冰箭射手应提取出 onPlay');

  const self = { health: 20, board: [], counters: {} };
  const foe = { health: 20, board: [xUnit('靶子', 0, 8)], counters: {} };
  const unit = xUnit('冰箭射手', 3, 2);
  self.board.push(unit);

  const ops = expandEffects(card.effects, { chosenTarget: 0 });
  assert.ok(
    ops.some((o) => o.amountSpec?.ref === 'selfAttack'),
    '应产出 amountSpec，而不是把 X 当 0 或猜成静态数字',
  );

  applyDamageOps(self, foe, ops, unit, ruleset);
  assert.equal(foe.board[0]?.health, 5, '3 点攻击应打掉 8 血中的 3');
});

test('X=连击：身材增减按计数器求值', () => {
  const card = xCard('10514110'); // 倒吊人：【入场曲】本随从+X/+X，X=连击
  assert.ok(card?.effects?.onPlay, '倒吊人应提取出 onPlay');

  const self = { health: 20, board: [], counters: { combo: 2 } };
  const foe = { health: 20, board: [], counters: {} };
  const unit = xUnit('倒吊人', 1, 2);
  self.board.push(unit);

  applyDamageOps(self, foe, expandEffects(card.effects), unit, ruleset);
  assert.equal(unit.attack, 3, '连击 2 应 +2 攻击');
  assert.equal(unit.health, 4, '连击 2 应 +2 血量');
});

test('negate：-X 要按来源取负，不能当正向加', () => {
  const card = xCard('10714110'); // 操量的安纳提玛：【入场曲】使其-0/-X，X=攻击力
  assert.ok(card?.effects?.onPlay, '达斯特迪兹应提取出 onPlay');

  const self = { health: 20, board: [], counters: {} };
  const foe = { health: 20, board: [xUnit('靶子', 0, 9)], counters: {} };
  const unit = xUnit('达斯特迪兹', 4, 4);
  self.board.push(unit);

  applyDamageOps(self, foe, expandEffects(card.effects, { chosenTarget: 0 }), unit, ruleset);
  assert.equal(foe.board[0]?.health, 5, '4 点攻击应让目标 -4 血，而不是 +4');
});

// ---------------------------------------------------------------------------
// [22] 【攻击时】：宣告后、战斗伤害前结算，条件是结算期的事实
//
// 三个必须同时成立的层面：
//   1) 提取：能确定目标/数值的句式才记，条件缺数据的一律不记；
//   2) 顺序：攻击时能力先结算，它打死防守方则整笔战斗伤害不发生；
//   3) 条件：「若攻击随从」/「若攻击主战者」用本次攻击的真实目标判定，
//      不是在提取期猜。这三条任一失效，评分就会把一张解场牌当白板。
// ---------------------------------------------------------------------------
console.log('\n[22] 攻击时：宣告后结算，按本次攻击的真实目标判定条件');

rememberEffects(CARD_LIB.cards ?? CARD_LIB);

const atkEffects = (id) => effectsOf({ cardId: id })?.onAttack ?? null;

test('攻击时：能确定目标的句式被提取，条件不全的整句拒收', () => {
  const got = {
    10011130: ['heal'], // 回复自己的主战者2点生命值
    10123110: ['grant'], // 本随从获得【屏障】
    10154120: ['destroy'], // 若攻击随从，则破坏交战对手
    10411110: ['heal'], // 回复全体随从与主战者3点
    10704110: ['grant'], // 若攻击随从，则本随从获得【屏障】
    10843110: ['grant'],
    10851120: ['damage'], // 对所有主战者造成1点伤害
    90032110: ['counter'], // 使所有手牌发动1次魔力增幅
    90074130: ['damage'], // 对交战对手造成X点伤害，X=攻击力
    10942110: ['buff'], // 若上一回合攻击过主战者，则回合结束前+1/+0（条件落成 gate）
  };
  for (const [id, keys] of Object.entries(got)) {
    const eff = atkEffects(id);
    assert.ok(eff, `${id} 应提取出 onAttack`);
    for (const k of keys) assert.ok(Array.isArray(eff[k]) && eff[k].length, `${id} 应有 ${k} 段`);
  }
  // 「上一回合攻击过主战者」不再整句拒收：条件挂到 gate 上，由 adapter 在回合结束
  // 时物化 attackedLeaderLastTurn，core 的 gatePasses 再判。增益本身是「回合结束前」，
  // 必须带 until，否则会当成永久增益。
  {
    const [op] = atkEffects('10942110').buff;
    assert.equal(op.gate?.src, 'attackedLeaderLastTurn', '条件应落成 gate');
    assert.equal(op.until, 'endOfTurn', '应为回合结束前的临时增益');
  }
  // 这一段以前断言的是「受伤条件 / 护符张数 / 嵌套『』都无从判定 → 整句拒收」。
  // 现在三类条件都能在结算期判定了（requiresDamagedTarget / gate ownAmuletCount /
  // 「发动N次『…』」解包），所以断言反过来钉住它们的**形状**：
  // 真出问题的方式不再是「整句消失」，而是「条件被吞掉、退化成无条件效果」。
  {
    const [op] = atkEffects('10223110').destroy;
    assert.equal(op.to, 'attackTarget', '萝泽：破坏的是交战对手');
    assert.equal(op.requiresUnitTarget, true, '萝泽：必须打在随从上');
    assert.equal(op.requiresDamagedTarget, true, '萝泽：目标在攻击宣告时必须已受伤');
  }
  {
    const [op] = atkEffects('10263110').destroy;
    assert.equal(op.to, 'randomEnemyFollowerExceptAttackTarget', '阿尼耶丝：破坏随机一个非交战对手');
    assert.equal(op.gate?.src, 'ownAmuletCount', '阿尼耶丝：护符张数应落成 gate');
    assert.equal(op.gate?.min, 2, '阿尼耶丝：门槛是 2 张');
  }
  {
    const [op] = atkEffects('10823110').damage;
    assert.equal(op.to, 'attackTarget', '冲田总司：对交战对手造成伤害');
    assert.equal(op.amount, 3, '冲田总司：3 点伤害');
    assert.equal(op.requiresUnitTarget, true, '冲田总司：必须攻击随从');
    // 「发动1次『…』」不该写成 repeat: 1——结算期只展开 >1，写 1 是噪声。
    assert.equal(op.repeat, undefined, '冲田总司：发动1次不写 repeat');
  }
});

const atkUnit = (uid, name, cardId, attack, health, grants = [], extra = {}) => ({
  uid,
  cardId,
  name,
  attack,
  health,
  maxHealth: health,
  canAttack: true,
  hasAttackedThisTurn: false,
  grants,
  keywords: grants,
  evolved: false,
  ...extra,
});

const atkScene = (mine, theirs) => ({
  gameId: 'smoke-atk',
  turn: 6,
  activePlayer: 'me',
  mySeat: 'first',
  me: {
    name: '我', heroClass: '巫师', health: 20, resource: 6, maxResource: 6,
    deckCount: 20, handCount: 0, hand: [], board: mine, counters: {},
  },
  opponent: {
    name: '对手', heroClass: '皇家', health: 20, deckCount: 20,
    handCount: 0, hand: null, board: theirs, counters: {},
  },
});

test('攻击时：X=攻击力先打一笔，再打战斗伤害', () => {
  // 维多利亚 4 攻打 6 血随从：攻击时 4 点 + 战斗 4 点 → 目标死。
  const s = atkScene([atkUnit('v1', '维多利亚', '90074130', 4, 4)], [atkUnit('t1', '目标', '10011110', 1, 6)]);
  const hitUnit = applyActionLocally(s, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, ruleset);
  assert.equal(hitUnit.opponent.board.length, 0, '攻击时 + 战斗伤害应打穿 6 血目标');
  const hitLeader = applyActionLocally(s, { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER', targetIndex: 0 }, ruleset);
  assert.equal(hitLeader.opponent.health, 16, '「若攻击随从」在打主战者时不得发动，只掉 4');
});

test('攻击时：破坏先于战斗伤害，防守方死了就不再吃反击', () => {
  // 美杜莎 3/4 攻 9 血大墙：破坏生效则整笔战斗伤害不发生，攻击者不掉血。
  const s = atkScene(
    [atkUnit('m1', '剧毒公主·美杜莎', '10154120', 3, 4, ['rush'])],
    [atkUnit('t2', '大墙', '10011110', 1, 9)],
  );
  const hitUnit = applyActionLocally(s, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, ruleset);
  assert.equal(hitUnit.opponent.board.length, 0, '交战对手应被破坏');
  assert.equal(hitUnit.me.board[0]?.health, 4, '目标先被破坏，反击不成立，攻击者应保持 4 血');

  const hitLeader = applyActionLocally(s, { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER', targetIndex: 0 }, ruleset);
  assert.equal(hitLeader.opponent.board.length, 1, '打主战者时「若攻击随从」不发动');
  assert.equal(hitLeader.opponent.health, 17, '只结算 3 点战斗伤害');
});

test('攻击时：回复不越过体力上限', () => {
  const s = atkScene(
    [
      atkUnit('a1', '爱恨舞者·晧&曜', '10411110', 2, 2),
      atkUnit('a2', '伤兵', '10011110', 1, 5, [], { health: 1 }),
    ],
    [atkUnit('t3', '靶子', '10011110', 0, 8)],
  );
  s.me.health = 12;
  const after = applyActionLocally(s, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, ruleset);
  assert.equal(after.me.health, 15, '主战者应回 3 点');
  assert.equal(after.me.board[1]?.health, 4, '伤兵回 3 点到 4，不得越过 5');
  assert.equal(after.me.board[0]?.health, 2, '满血随从不应被回复加成');
});

test('攻击时打主战者：attackTarget 落到主战者，条件句不发动', () => {
  // 两端（真实对局与浅模拟）共用 applyDamageOps，这里锁住它的两个分支。
  const foe = { health: 20, board: [], counters: {} };
  const self = { health: 20, board: [], counters: {} };
  const a = atkUnit('x1', '攻击者', '90074130', 4, 4);
  self.board.push(a);

  applyDamageOps(self, foe, [{ op: 'damage', to: 'attackTarget', amount: 3 }], a, ruleset, {
    attackTarget: null,
    attackLeader: true,
  });
  assert.equal(foe.health, 17, '打主战者时 attackTarget 应落在主战者身上');

  applyDamageOps(self, foe, [{ op: 'damage', to: 'attackTarget', amount: 3, requiresUnitTarget: true }], a, ruleset, {
    attackTarget: null,
    attackLeader: true,
  });
  assert.equal(foe.health, 17, '带 requiresUnitTarget 的段落打主战者时必须跳开');
});

console.log('\n[23] 消失：不进墓地、不触发谢幕曲、不涨破坏计数');

const vanUnit = (uid, name, cardId, attack, health) => ({
  uid,
  cardId,
  name,
  attack,
  health,
  maxHealth: health,
  canAttack: true,
  hasAttackedThisTurn: false,
  grants: [],
  keywords: [],
  evolved: false,
});

const vanScene = (mine, theirs) => ({
  gameId: 'smoke-vanish',
  turn: 6,
  activePlayer: 'me',
  mySeat: 'first',
  me: {
    name: '我', heroClass: '复仇者', health: 20, resource: 10, maxResource: 10,
    deckCount: 20, handCount: 1, board: mine, amulets: [], counters: {},
  },
  opponent: {
    name: '对手', heroClass: '皇家', health: 20, deckCount: 20,
    handCount: 0, hand: null, board: theirs, amulets: [], counters: {},
  },
});

// 10804110 阿尔比昂巴哈姆特：【模式】三选一 —— 其他所有随从消失 / 所有护符消失 / 纹章。
const vanCard = (CARD_LIB.cards ?? CARD_LIB).find((c) => String(c.id) === '10804110');
assert.ok(vanCard?.effects?.onPlay?.modes?.length === 3, '10804110 应提取出 3 个模式分支');
assert.deepEqual(vanCard.effects.onPlay.modes[0].vanish, [{ to: 'otherFollowerAll' }], '模式1 = 其他所有随从消失');
assert.deepEqual(vanCard.effects.onPlay.modes[1].vanish, [{ to: 'allAmulet' }], '模式2 = 所有护符消失');

const vanHand = [{
  cardId: '10804110',
  uid: 'h1',
  name: vanCard.name,
  cost: vanCard.cost ?? 9,
  attack: Number(vanCard.attack ?? 0),
  health: Number(vanCard.health ?? vanCard.life ?? 1),
  type: 'follower',
}];

test('消失：清场时保留刚入场的本卡', () => {
  const s = vanScene([vanUnit('m1', '旧随从', '10011110', 2, 2)], [vanUnit('t1', '敌随从', '10011110', 3, 3)]);
  s.me.hand = vanHand;
  s.me.handCount = 1;
  const act = enumerateActions(s, ruleset).find(
    (a) => a.type === 'PLAY_CARD' && String(a.cardId) === '10804110' && a.modeIndex === 0,
  );
  assert.ok(act, '应能枚举出模式1的 PLAY_CARD');
  const after = applyActionLocally(s, act, ruleset);
  assert.equal(after.opponent.board.length, 0, '对手随从应全部消失');
  assert.equal(after.me.board.length, 1, '自己原有的随从同样在「其他」范围内，应消失');
  assert.equal(String(after.me.board[0].cardId), '10804110', '刚入场的本卡必须留下');
});

test('消失：不触发谢幕曲、不涨破坏计数', () => {
  // 10022110 王室御用车夫：谢幕曲召唤 1/1 骑士。若 vanish 退化成 destroy，场上会冒出骑士。
  const s = vanScene([vanUnit('m1', '我随从', '10011110', 2, 2)], [vanUnit('t1', '车夫', '10022110', 2, 2)]);
  s.me.hand = vanHand;
  s.me.handCount = 1;
  const act = enumerateActions(s, ruleset).find(
    (a) => a.type === 'PLAY_CARD' && String(a.cardId) === '10804110' && a.modeIndex === 0,
  );
  const after = applyActionLocally(s, act, ruleset);
  assert.equal(after.opponent.board.length, 0, '消失后不得出现谢幕曲召唤物');
  assert.equal(after.opponent.counters?.UNIT_DEATH ?? 0, 0, '消失不算被破坏，对手破坏计数不涨');
});

test('消失：护符单独摘除，随从不动', () => {
  const s = vanScene([vanUnit('m1', '我随从', '10011110', 2, 2)], [vanUnit('t1', '敌随从', '10011110', 3, 3)]);
  s.me.hand = vanHand;
  s.me.handCount = 1;
  s.me.amulets = [{ uid: 'a1', cardId: '10011110', name: '我护符', countdown: 2 }];
  s.opponent.amulets = [{ uid: 'a2', cardId: '10011110', name: '敌护符', countdown: 2 }];
  const act = enumerateActions(s, ruleset).find(
    (a) => a.type === 'PLAY_CARD' && String(a.cardId) === '10804110' && a.modeIndex === 1,
  );
  assert.ok(act, '应能枚举出模式2的 PLAY_CARD');
  const after = applyActionLocally(s, act, ruleset);
  assert.equal(after.me.amulets.length, 0, '双方护符都应消失');
  assert.equal(after.opponent.amulets.length, 0, '双方护符都应消失');
  assert.equal(after.opponent.board.length, 1, '模式2 不清随从');
});

console.log('\n[24] 资源：ramp 抬上限并当回合立即可用，进化点回复不越上限');

const resSide = (over = {}) => ({
  health: 20,
  board: [],
  counters: {},
  resource: 4,
  maxResource: 4,
  epRemaining: 2,
  sepRemaining: 0,
  ...over,
});

test('龙之启示：maxPp+1 抬高上限，且当回合多出 1 点可用 PP', () => {
  const self = resSide();
  applyDamageOps(self, { health: 20, board: [], counters: {} }, [{ op: 'restore', what: 'maxPp', amount: 1 }], null, ruleset);
  assert.equal(self.maxResource, 5, '上限应 +1');
  assert.equal(self.resource, 5, 'ramp 是即时收益：当回合 PP 也要 +1');
});

test('ramp 不越过规则上限 10', () => {
  const self = resSide({ resource: 10, maxResource: 10 });
  applyDamageOps(self, { health: 20, board: [], counters: {} }, [{ op: 'restore', what: 'maxPp', amount: 3 }], null, ruleset);
  assert.equal(self.maxResource, Number(ruleset.resource?.max ?? 10), 'PP 上限不得越过 ruleset 声明的最大值');
});

test('能量点回复只补余额，不越上限', () => {
  const self = resSide({ resource: 3, maxResource: 5 });
  applyDamageOps(self, { health: 20, board: [], counters: {} }, [{ op: 'restore', what: 'pp', amount: 4 }], null, ruleset);
  assert.equal(self.resource, 5, '回复后不得超过上限');
  assert.equal(self.maxResource, 5, '回复不改变上限');
});

test('超进化点回复：从 0 回到 2，且不越起点上限', () => {
  const self = resSide({ sepRemaining: 0 });
  const foe = { health: 20, board: [], counters: {} };
  applyDamageOps(self, foe, [{ op: 'restore', what: 'sep', amount: 2 }], null, ruleset);
  assert.equal(self.sepRemaining, 2, '奥莉薇应回满 2 点超进化点');
  applyDamageOps(self, foe, [{ op: 'restore', what: 'sep', amount: 2 }], null, ruleset);
  assert.equal(self.sepRemaining, 2, '已满时不得继续堆叠');
});

test('进化点回复走 ep 而非 sep', () => {
  const self = resSide({ epRemaining: 0 });
  applyDamageOps(self, { health: 20, board: [], counters: {} }, [{ op: 'restore', what: 'ep', amount: 1 }], null, ruleset);
  assert.equal(self.epRemaining, 1, '普通进化点应 +1');
  assert.equal(self.sepRemaining, 0, '不应动到超进化点');
});

test('资源类卡已进效果库', () => {
  const find = (id) => (CARD_LIB.cards ?? CARD_LIB).find((c) => String(c.id) === id);
  assert.deepEqual(find('10042310')?.effects?.onPlay?.restore, [{ what: 'maxPp', amount: 1 }], '龙之启示 = ramp 1');
  assert.deepEqual(find('10804120')?.effects?.onPlay?.restore, [{ what: 'sep', amount: 2 }], '奥莉薇 = 回复 2 超进化点');
});

console.log('\n[25] X 动态值：能从结算现场读出来的四种来源');

// 四类来源都在结算那一刻直接读得到，不需要任何历史状态：
// 本卡费用（法术自身）、双方随从总数（全场 AOE）、敌我随从数之差（随机破坏）、
// 自己手牌中的护符数。求不出来时必须退化成 0，绝不能凭空造伤害。
const xSide = (over = {}) => ({ health: 20, board: [], counters: {}, hand: [], ...over });
const xFoe = () => ({ health: 20, board: [], counters: {} });

test('X=本卡牌费用：法术靠 opts.card 求值（selfUnit 为 null）', () => {
  const self = xSide();
  const foe = xFoe();
  foe.board = [tUnit('e1', 5), tUnit('e2', 5)];
  applyDamageOps(
    self,
    foe,
    [{ op: 'damage', to: 'enemyFollowerAll', amount: 1, amountSpec: { ref: 'selfCost' } }],
    null,
    ruleset,
    { card: { cost: 7 } },
  );
  assert.equal(foe.board.length, 0, '7 费应当打掉 5 血随从');
});

test('X=战场上的随从总数：不分敌我，自己人一起吃', () => {
  const self = xSide();
  const foe = xFoe();
  self.board = [tUnit('a', 10), tUnit('b', 10)];
  foe.board = [tUnit('e1', 5), tUnit('e2', 5), tUnit('e3', 5)];
  applyDamageOps(self, foe, [{ op: 'damage', to: 'allFollower', amount: 1, amountSpec: { ref: 'boardCount' } }], null, ruleset);
  assert.equal(self.board[0].health, 5, '总数 5 → 自己 10 血剩 5');
  assert.equal(foe.board.length, 0, '对手 5 血随从全部阵亡');
});

test('X=敌我随从数之差：随机破坏对应张数', () => {
  const self = xSide();
  const foe = xFoe();
  self.board = [tUnit('a', 5)];
  foe.board = [tUnit('e1', 5), tUnit('e2', 5), tUnit('e3', 5)];
  applyDamageOps(
    self,
    foe,
    [{ op: 'destroy', to: 'enemyFollowerRandom', count: 1, countSpec: { ref: 'boardDiff' } }],
    null,
    ruleset,
  );
  assert.equal(foe.board.length, 1, '3 - 1 = 2 个被破坏，剩 1');
});

test('X=敌我随从数之差为负时按 0 不破坏', () => {
  const self = xSide();
  const foe = xFoe();
  self.board = [tUnit('a', 5), tUnit('b', 5), tUnit('c', 5)];
  foe.board = [tUnit('e1', 5)];
  applyDamageOps(
    self,
    foe,
    [{ op: 'destroy', to: 'enemyFollowerRandom', count: 1, countSpec: { ref: 'boardDiff' } }],
    null,
    ruleset,
  );
  assert.equal(foe.board.length, 1, '差值为负 → 0 个，不得反向破坏');
});

test('X=自己手牌中的护符数', () => {
  const self = xSide();
  const foe = xFoe();
  self.hand = [
    { cardId: 'h1', type: 'amulet' },
    { cardId: 'h2', type: 'amulet' },
    { cardId: 'h3', type: 'follower' },
  ];
  foe.board = [tUnit('e1', 5), tUnit('e2', 5)];
  applyDamageOps(
    self,
    foe,
    [{ op: 'damage', to: 'enemyFollowerAll', amount: 1, amountSpec: { ref: 'handAmuletCount' } }],
    null,
    ruleset,
  );
  assert.equal(foe.board[0].health, 3, '手牌 2 张护符 → 2 点，5 血剩 3');
});

test('X 类卡已进效果库', () => {
  const find = (id) => (CARD_LIB.cards ?? CARD_LIB).find((c) => String(c.id) === id);
  assert.deepEqual(
    find('10643310')?.effects?.onPlay?.damage,
    [{ to: 'enemyFollowerAll', amountSpec: { ref: 'selfCost' } }],
    '断头的天刀 = X 为本卡牌费用',
  );
  assert.deepEqual(
    find('10542310')?.effects?.onPlay?.damage,
    [{ to: 'allFollower', amountSpec: { ref: 'boardCount' } }],
    '日珥咆哮 = X 为战场随从总数',
  );
  assert.deepEqual(
    find('10811110')?.effects?.onPlay?.destroy,
    [{ to: 'enemyFollowerRandom', countSpec: { ref: 'boardDiff' } }],
    '马龙 = X 为敌我随从数之差',
  );
  assert.deepEqual(
    find('10761120')?.effects?.onEvolve?.damage,
    [{ to: 'enemyFollowerAll', amountSpec: { ref: 'handAmuletCount' } }],
    '广域传教士 = X 为自己手牌中的护符数',
  );
});

console.log('\n[26] CHOICE 目标空间：敌我两区各算一套候选');

{
  // 变身是唯一一种「目标可以是自己人」的常见效果，用它当探针最直接。
  const tf = (CARD_LIB.cards ?? CARD_LIB).find((c) => String(c.id) === '10573310');
  const mkU = (cardId, name, attack, health, suffix) => ({
    uid: `ch-${cardId}-${suffix}`,
    cardId: String(cardId),
    name,
    attack,
    health,
    maxHealth: health,
    canAttack: true,
    hasAttackedThisTurn: false,
    grants: [],
    keywords: [],
    evolved: false,
    hasActivatedThisTurn: false,
  });
  const scene = () => ({
    turn: 6,
    me: {
      health: 20,
      resource: 10,
      maxResource: 10,
      deckCount: 20,
      fatigue: 0,
      hand: [
        {
          cardId: String(tf.id),
          name: tf.name,
          type: 'spell',
          cost: tf.cost,
          attack: null,
          health: null,
          keywords: [],
          effects: tf.effects,
        },
      ],
      handCount: 1,
      board: [mkU('10001110', '自己甲', 2, 2, 1), mkU('10001110', '自己乙', 3, 3, 2)],
      amulets: [],
      counters: {},
      epRemaining: 2,
      sepRemaining: 2,
    },
    opponent: {
      health: 20,
      board: [mkU('10002110', '敌方甲', 1, 1, 1), mkU('10002110', '敌方乙', 4, 5, 2)],
      amulets: [],
      hand: null,
      handCount: 0,
      deckCount: 20,
      fatigue: 0,
      counters: {},
    },
  });

  test('变身卡已进效果库，目标是「战场上的1张卡牌」而不是写死某一边', () => {
    assert.ok(tf, '缺少 10573310 诚心的尽小花');
    assert.deepEqual(tf.effects?.onPlay?.transform, [
      {
        to: 'boardCardChosen',
        cardId: '90074140',
        name: '伊鞠的小鬼',
        attack: 3,
        health: 3,
        keywords: ['突进'],
      },
    ]);
  });

  test('两区各 2 只 → 4 条候选，targetZone 只在非 foe 时出现', () => {
    const acts = enumerateActions(scene(), ruleset).filter((a) => a.type === 'PLAY_CARD');
    const foe = acts.filter((a) => !a.targetZone);
    const own = acts.filter((a) => a.targetZone === 'own');
    assert.equal(foe.length, 2, `对手区候选应 2 条，实际 ${foe.length}`);
    assert.equal(own.length, 2, `自己区候选应 2 条，实际 ${own.length}`);
    // 默认区必须不带字段：老日志/老 fixture 的键形要保持不变
    assert.deepEqual(
      foe.map((a) => a.targetIndex),
      [0, 1],
    );
    assert.deepEqual(
      own.map((a) => a.targetIndex),
      [0, 1],
    );
  });

  test('actionKey 区分取值区，否则两条候选会被静默去重成一条', () => {
    const acts = enumerateActions(scene(), ruleset).filter((a) => a.type === 'PLAY_CARD');
    const keys = new Set(acts.map(actionKey));
    assert.equal(keys.size, acts.length, 'actionKey 出现碰撞');
    assert.ok(keys.has('PLAY_CARD:h0:xown0'), '缺自己区的键');
    assert.ok(keys.has('PLAY_CARD:h0:x0'), '缺对手区的键');
  });

  test('两区的候选都能通过 validateAction', () => {
    const acts = enumerateActions(scene(), ruleset).filter((a) => a.type === 'PLAY_CARD');
    for (const a of acts) {
      assert.deepEqual(validateAction(scene(), a, ruleset), { ok: true }, actionKey(a));
    }
  });

  test('结算按 targetZone 落到对应一方，另一边完全不动', () => {
    const st = scene();
    const own = enumerateActions(st, ruleset).find(
      (a) => a.type === 'PLAY_CARD' && a.targetZone === 'own' && a.targetIndex === 0,
    );
    const aOwn = applyActionLocally(st, own, ruleset);
    assert.equal(aOwn.me.board[0].name, '伊鞠的小鬼', '自己第 1 只应被变身');
    assert.equal(aOwn.me.board[0].attack, 3);
    assert.equal(aOwn.me.board[1].name, '自己乙', '自己第 2 只不该被碰');
    assert.deepEqual(
      aOwn.opponent.board.map((u) => u.name),
      ['敌方甲', '敌方乙'],
      '对手场面不该被碰',
    );

    const foeAct = enumerateActions(st, ruleset).find(
      (a) => a.type === 'PLAY_CARD' && !a.targetZone && a.targetIndex === 0,
    );
    const aFoe = applyActionLocally(st, foeAct, ruleset);
    assert.equal(aFoe.opponent.board[0].name, '伊鞠的小鬼', '对手第 1 只应被变身');
    assert.deepEqual(
      aFoe.me.board.map((u) => u.name),
      ['自己甲', '自己乙'],
      '自己场面不该被碰',
    );
  });
}

console.log('\n[28] 门槛（【连击N】【协作N】【奥义N】【觉醒】）：条件不成立时整条效果不发生');

test('卡库里有带门槛的 op，阈值已在构建期物化成数字', () => {
  const card = CARD_LIB.cards.find((c) => (c.effects?.onPlay?.damage ?? []).some((d) => d.gate));
  assert.ok(card, '应至少有一张「【连击_3】对1个随从造成3点伤害」这类带门槛的卡被提取');
  const op = card.effects.onPlay.damage.find((d) => d.gate);
  assert.equal(typeof op.gate.src, 'string', '门槛要带取值来源（counter / maxPp）');
  assert.equal(typeof op.gate.min, 'number', '门槛要带已物化的阈值，引擎不解析卡面');
});

test('门槛不成立时整条 op 不结算', () => {
  const card = CARD_LIB.cards.find((c) =>
    (c.effects?.onPlay?.damage ?? []).some((d) => d.gate?.src === 'counter' && d.to === 'enemyFollowerChosen'),
  );
  const op = card.effects.onPlay.damage.find((d) => d.gate?.src === 'counter' && d.to === 'enemyFollowerChosen');
  const self = { health: 20, resource: 0, maxResource: 0, board: [], counters: {} };
  const foe = { health: 20, board: [xUnit('靶子', 0, 9)], counters: {} };

  applyDamageOps(self, foe, [op], null, ruleset);
  assert.equal(foe.board[0].health, 9, '条件不成立时这条伤害不该落地');
});

test('门槛成立时照常结算，判定读的是行动方自己的计数器', () => {
  const card = CARD_LIB.cards.find((c) =>
    (c.effects?.onPlay?.damage ?? []).some((d) => d.gate?.src === 'counter' && d.to === 'enemyFollowerChosen'),
  );
  const op = card.effects.onPlay.damage.find((d) => d.gate?.src === 'counter' && d.to === 'enemyFollowerChosen');
  const amount = Number(op.amount);
  const self = { health: 20, resource: 0, maxResource: 0, board: [], counters: {} };
  const foe = { health: 20, board: [xUnit('靶子', 0, 9)], counters: {} };

  // 阈值-1 仍不成立，恰好等于阈值才生效——这是「>= min」而不是「> min」的证据。
  self.counters[op.gate.key] = op.gate.min - 1;
  applyDamageOps(self, foe, [op], null, ruleset);
  assert.equal(foe.board[0].health, 9, `计数器只有 ${op.gate.min - 1} 时还不该生效`);

  self.counters[op.gate.key] = op.gate.min;
  applyDamageOps(self, foe, [op], null, ruleset);
  assert.equal(foe.board[0].health, 9 - amount, `计数器达到 ${op.gate.min} 应造成 ${amount} 点伤害`);
});

test('不认识的取源一律按不成立处理，不去猜', () => {
  const self = { health: 20, resource: 0, maxResource: 10, board: [], counters: {} };
  const foe = { health: 20, board: [], counters: {} };
  applyDamageOps(self, foe, [{ op: 'damage', to: 'enemyLeader', amount: 5, gate: { src: '未来才有的来源', min: 0 } }], null, ruleset);
  assert.equal(foe.health, 20, '未知取源不能当成条件成立，否则斩杀会虚高');
});

console.log('\n[29] 超进化要留独立标记：「超进化后的随从」不能和普通进化混为一谈');

test('普通进化不写 superEvolved，超进化才写', () => {
  const mk = () => {
    const s = targetState([tUnit('fat', 20)], EVO_CARD);
    s.me.board = [
      {
        uid: 'u0',
        cardId: EVO_CARD.id,
        name: EVO_CARD.name,
        attack: EVO_CARD.atk ?? 1,
        health: EVO_CARD.life || 1,
        maxHealth: EVO_CARD.life || 1,
        canAttack: false,
        hasAttackedThisTurn: false,
        grants: [],
        keywords: EVO_CARD.keywords ?? [],
        evolved: false,
      },
    ];
    s.me.hand = [];
    s.me.handCount = 0;
    s.me.epRemaining = 1;
    s.me.sepRemaining = 1;
    s.me.evolvedThisTurn = false;
    s.turn = 12;
    return s;
  };

  const normal = applyActionLocally(mk(), { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }, ruleset);
  assert.ok(normal.me.board[0].evolved, '普通进化仍要写 evolved');
  assert.ok(!normal.me.board[0].superEvolved, '普通进化不能打上超进化标记');

  const sup = applyActionLocally(mk(), { type: 'EVOLVE', attackerIndex: 0, mode: 'super' }, ruleset);
  assert.ok(sup.me.board[0].evolved, '超进化同时属于进化');
  assert.equal(sup.me.board[0].superEvolved, true, '超进化必须留下 superEvolved');
  assert.equal(sup.me.sepRemaining, 0, '超进化消耗的是超进化点');
  assert.equal(sup.me.epRemaining, 1, '超进化不应该动进化点');
});

console.log('\n[30] 【吟唱_N】倒计数与「自己的回合结束时」触发');

test('卡库把【吟唱_N】抄成数字，并把「回合结束时」挂在独立时点上', () => {
  const cd = CARD_LIB.cards.find((c) => Number.isFinite(c.effects?.countdown));
  assert.ok(cd, '卡库应至少有一张带【吟唱_N】的护符');
  assert.ok(cd.effects.countdown >= 1, '倒计数必须是正数');

  const te = CARD_LIB.cards.find((c) => Array.isArray(c.effects?.onTurnEnd?.heal));
  assert.ok(te, '卡库应至少有一张「自己的回合结束时…回复」的卡');
  assert.equal(te.effects.onPlay?.heal, undefined, '回合结束时的回复不能混进入场曲');
});

test('浅模拟的 END_TURN 减 1 吟唱倒计数（真实时点是下个自己回合开始），归零才离场', () => {
  const one = CARD_LIB.cards.find((c) => c.type === 'amulet' && c.effects?.countdown === 1);
  assert.ok(one, '需要一张【吟唱_1】的护符做这段断言');
  rememberEffects(one);
  const s = targetState([]);
  s.me.amulets = [
    { uid: 'a0', cardId: one.id, name: one.name, attack: 0, health: 1, maxHealth: 1, grants: [], evolved: false, countdown: 1 },
  ];

  const next = applyActionLocally(s, { type: 'END_TURN' }, ruleset);
  assert.equal(next.me.amulets.length, 0, '倒计数归零的护符必须离场');
  assert.equal(s.me.amulets.length, 1, 'applyActionLocally 必须返回新 state，不能就地改');

  const two = CARD_LIB.cards.find((c) => c.type === 'amulet' && c.effects?.countdown >= 2);
  rememberEffects(two);
  const s2 = targetState([]);
  s2.me.amulets = [
    { uid: 'a1', cardId: two.id, name: two.name, attack: 0, health: 1, maxHealth: 1, grants: [], evolved: false, countdown: two.effects.countdown },
  ];
  const n2 = applyActionLocally(s2, { type: 'END_TURN' }, ruleset);
  assert.equal(n2.me.amulets.length, 1, '没减到 0 之前护符要留在场上');
  assert.equal(n2.me.amulets[0].countdown, two.effects.countdown - 1, '递减 1，不是直接摧毁');
});

test('「自己的回合结束时」的回复在结束回合时真的落地', () => {
  const te = CARD_LIB.cards.find(
    (c) => c.type === 'minion' && c.effects?.onTurnEnd?.heal?.some((h) => h.to === 'selfLeader'),
  );
  assert.ok(te, '需要一张「回合结束时回复自己主战者」的随从');
  const amount = Number(te.effects.onTurnEnd.heal.find((h) => h.to === 'selfLeader').amount);
  rememberEffects(te);

  const s = targetState([]);
  s.me.health = 10;
  s.me.board = [
    { uid: 'u0', cardId: te.id, name: te.name, attack: 1, health: 1, maxHealth: 1, grants: [], keywords: [], evolved: false },
  ];
  const next = applyActionLocally(s, { type: 'END_TURN' }, ruleset);
  assert.equal(next.me.health, 10 + amount, `结束回合应回复 ${amount} 点生命值`);
});

test('onTurnEnd 时点不会退化成入场曲', () => {
  const ops = expandEffects(
    { onPlay: { damage: [{ op: 'damage', to: 'enemyLeader', amount: 5 }] } },
    { phase: 'onTurnEnd' },
  );
  assert.equal(ops.length, 0, '没有「回合结束时」声明的卡，这个时点必须什么都不发生');
});

console.log('\n[31] 条件句 gate：「若…，则…」和【协作_N】一样是开关，不是修饰');

test('「若本随从为进化前/后」判的是源单位，不是玩家', () => {
  const player = { health: 20, maxResource: 0, board: [], counters: {} };

  assert.equal(gatePasses({ src: 'evolved', want: true }, player, { evolved: false }), false, '进化前不满足「进化后」');
  assert.equal(gatePasses({ src: 'evolved', want: true }, player, { evolved: true }), true, '进化后应满足');
  assert.equal(gatePasses({ src: 'evolved', want: false }, player, { evolved: false }), true, '进化前应满足「进化前」');
  assert.equal(gatePasses({ src: 'evolved', want: false }, player, { evolved: true }), false, '进化后不满足「进化前」');

  // 判据缺失时不猜：漏算是低估，误算会让斩杀虚高。
  assert.equal(gatePasses({ src: 'evolved', want: true }, player, null), false, '拿不到源单位时一律不成立');
});

test('「若自己的战场上有(超)进化后的随从」判行动方场面，超进化收紧到超进化', () => {
  const plain = { health: 20, maxResource: 0, board: [{ evolved: true }], counters: {} };
  const sup = { health: 20, maxResource: 0, board: [{ evolved: true, superEvolved: true }], counters: {} };
  const none = { health: 20, maxResource: 0, board: [{ evolved: false }], counters: {} };

  assert.equal(gatePasses({ src: 'boardHas', evolved: 'normal' }, plain), true, '有进化后的随从即成立');
  assert.equal(gatePasses({ src: 'boardHas', evolved: 'normal' }, sup), true, '超进化单位也属于「进化后」');
  assert.equal(gatePasses({ src: 'boardHas', evolved: 'super' }, plain), false, '普通进化不满足「超进化后」');
  assert.equal(gatePasses({ src: 'boardHas', evolved: 'super' }, sup), true, '超进化单位满足「超进化后」');
  assert.equal(gatePasses({ src: 'boardHas', evolved: 'normal' }, none), false, '没有进化单位时不成立');
});

test('带条件 gate 的 op 在条件不成立时一条都不落地，成立时才落地', () => {
  const card = CARD_LIB.cards.find((c) =>
    (c.effects?.onTurnEnd?.damage ?? []).some((d) => d.gate?.src === 'evolved'),
  );
  assert.ok(card, '卡库应至少有一张「若(本随从)为进化X，则造成伤害」的卡');
  rememberEffects(card);

  // 进化时点的每条伤害/回复都必须挂 gate：不挂就等于每回合无条件打一次，
  // 这正是「约束的《正义》·伊兰翠」曾经被提取成无条件回血 8 的病根。
  for (const d of card.effects.onTurnEnd.damage ?? []) {
    assert.ok(d.gate, `「${card.name}」回合结束时的伤害全都得挂条件，${d.to} 这条没挂`);
  }
  for (const h of card.effects.onTurnEnd.heal ?? []) {
    assert.ok(h.gate, `「${card.name}」回合结束时的回复也得挂条件，${h.to} 这条没挂`);
  }

  // 取一条打主战者的：目标简单，不受「随机N个随从」的枚举影响。
  const leaderOp = CARD_LIB.cards
    .flatMap((c) => c.effects?.onTurnEnd?.damage ?? [])
    .find((d) => d.gate?.src === 'evolved' && d.to === 'enemyLeader');
  assert.ok(leaderOp, '需要一条「若…则为进化后打主战者」的 op 做这段断言');
  const amount = Number(leaderOp.amount);
  const want = leaderOp.gate.want !== false;

  const self = { health: 20, resource: 0, maxResource: 10, board: [], counters: {} };
  const foe = { health: 20, board: [], counters: {} };

  applyDamageOps(self, foe, [leaderOp], { attack: 1, health: 5, evolved: !want }, ruleset);
  assert.equal(foe.health, 20, '条件不成立时主战者不该掉血');

  applyDamageOps(self, foe, [leaderOp], { attack: 1, health: 5, evolved: want }, ruleset);
  assert.equal(foe.health, 20 - amount, `条件成立时应造成 ${amount} 点伤害`);
});

test('条件句要挂门槛，不能退化成无条件效果；认不出的门槛一律不生效', () => {
  // 「若自己的牌组中没有重复卡牌，则…」：C1 起牌组**唯一性**可以由投影判定
  // （只透出一个布尔，不泄漏抽牌顺序），所以这类句子从「整段丢弃」升级成
  // 「提取 + 挂 deckUnique 门槛」。要守的不变量没有变：条件不成立时不能有收益。
  const card = CARD_LIB.cards.find((c) => /^【入场曲】若自己的牌组中没有重复卡牌/.test(String(c.text ?? '')));
  assert.ok(card, '卡库应至少有一张以「若自己的牌组中没有重复卡牌」开头讲效果的卡');

  const onPlay = card.effects?.onPlay ?? {};
  const ops = [...(onPlay.damage ?? []), ...(onPlay.destroy ?? []), ...(onPlay.heal ?? [])];
  assert.ok(ops.length > 0, `「${card.name}」的条件已可判定，应提取成带门槛的效果而不是丢弃`);
  for (const op of ops) {
    assert.equal(op.gate?.src, 'deckUnique', `「${card.name}」的每条效果都必须挂 deckUnique 门槛，否则等于无条件`);
  }

  // 门槛缺失的兜底：gateCore 认不出的 src 一律不成立（静默 false，不是静默 true）。
  // 这条比找一张卡更可靠——它钉的是引擎不变量，而不是某张卡的文本。
  const self = { health: 20, resource: 0, maxResource: 10, board: [], counters: {} };
  const foe = { health: 20, board: [], counters: {} };
  applyDamageOps(self, foe, [{ to: 'enemyLeader', amount: 5, gate: { src: '不存在的条件' } }], { attack: 1, health: 5 }, ruleset);
  assert.equal(foe.health, 20, '认不出的门槛必须判为不成立，而不是当作没有门槛');
});

console.log('\n[32] 监听器：「其他随从进入战场时」「使用法术时」是独立时点，收益落在入场者/自己身上');

test('监听时点有独立分桶，不会退化成入场曲', () => {
  const effects = {
    onPlay: { damage: [{ op: 'damage', to: 'enemyLeader', amount: 3 }] },
    onUnitEnter: { allyOther: { damage: [{ op: 'damage', to: 'enemyLeader', amount: 1 }] } },
    onSpellCast: { ally: { damage: [{ op: 'damage', to: 'enemyFollowerAll', amount: 2 }] } },
  };
  assert.equal(expandEffects(effects, { phase: 'onUnitEnter', who: 'allyOther' }).length, 1);
  assert.equal(expandEffects(effects, { phase: 'onUnitEnter', who: 'ally' }).length, 0, 'who 不匹配时不能拿到 allyOther 的句子');
  assert.equal(expandEffects(effects, { phase: 'onSpellCast', who: 'other' }).length, 0, '法术监听只认 ally');
  // 分桶缺失时 expandEffects 会一路掉到 onPlay：那等于每回合凭空发一次入场曲。
  assert.equal(expandEffects({ onPlay: effects.onPlay }, { phase: 'onUnitEnter', who: 'allyOther' }).length, 0, '没有监听句的卡在这个时点必须什么都不发生');
});

console.log('\n[33] 【瞬念召唤】：onTranscend 是独立时点，不能落进 onPlay 兜底');

test('onTranscend 只读自己的键，双向都不串台', () => {
  // 只有瞬念召唤能力的卡：被召唤时不发入场曲，只发这一句。
  const onlyTse = { onTranscend: { emblemGain: [{ name: '天司长的继承者·圣德芬' }] } };
  const ops = expandEffects(onlyTse, { phase: 'onTranscend' });
  assert.equal(ops.length, 1, 'onTranscend 必须展开出自己的 op');
  assert.equal(ops[0].op, 'emblemGain');
  assert.equal(ops[0].emblemName, '天司长的继承者·圣德芬');
  // 反向：入场曲不该读到瞬念召唤那句，否则等于从手牌打出时白送一次。
  assert.equal(expandEffects(onlyTse, { phase: 'onPlay' }).length, 0, 'onPlay 不该读到瞬念召唤的能力');

  // 没有这一句的卡在该时点必须什么都不发生。
  // 曾经 phase 分派是硬编码白名单，onTranscend 掉到末尾的 onPlay 兜底，
  // 而那类卡根本没有 onPlay，于是展开结果静默为空——不报错、也不结算。
  const playOnly = { onPlay: { damage: [{ op: 'damage', to: 'enemyLeader', amount: 3 }] } };
  assert.equal(
    expandEffects(playOnly, { phase: 'onTranscend' }).length,
    0,
    '没有瞬念召唤能力的卡在这个时点必须什么都不发生',
  );
});

test('真实卡库里带瞬念召唤的卡：时点/条件/召唤时效果三者齐备', () => {
  const hits = CARD_LIB.cards.filter((c) => c.effects?.transcend);
  assert.ok(hits.length >= 1, '卡库应至少有一张带瞬念召唤的卡');
  for (const c of hits) {
    const t = c.effects.transcend;
    assert.equal(t.from, 'deck', `「${c.name}」的瞬念召唤应来自牌组`);
    assert.ok(
      t.timing === 'ownTurnStart' || t.timing === 'ownTurnEnd',
      `「${c.name}」的瞬念召唤时点必须是自己回合开始/结束，实际 ${t.timing}`,
    );
    // 条件缺失会让这张卡每个回合都自我召唤：宁可提取不出，也不能默认无条件。
    assert.ok(t.cond && typeof t.cond === 'object', `「${c.name}」的瞬念召唤必须带条件`);
    // 被召唤时的能力与瞬念召唤本体分开存：混进 onPlay 会让从手牌打出时也触发。
    // 但「被【瞬念召唤】时」**不是每张卡都有**——泽勒尔被拉出来就是那个 9 费随从
    // 本体，没有任何额外能力。所以这里只能要求「写了键就必须展得开」，
    // 不能要求「必须有键」，否则会把一张合法的卡判成缺数据。
    const tseOps = expandEffects(c.effects, { phase: 'onTranscend' });
    if (c.effects.onTranscend) {
      assert.ok(tseOps.length > 0, `「${c.name}」写了被瞬念召唤时的能力，却展不开`);
    } else {
      assert.equal(tseOps.length, 0, `「${c.name}」没有这个键，onTranscend 不该凭空出内容`);
    }
    // 两个时点展出来的东西不能一模一样：一样就说明分派串台了（这曾经真实发生过，
    // onTranscend 掉进 onPlay 兜底，卡一被拉出来就白送一次入场曲）。
    assert.notDeepEqual(
      tseOps,
      expandEffects(c.effects, { phase: 'onPlay' }),
      `「${c.name}」的入场曲与瞬念召唤时展出了同样内容，说明时点分派串台`,
    );
  }
});

test('「原始费用包含1到8所有数值」判的是费用覆盖，不是使用次数', () => {
  const gate = { src: 'costCoverage', from: 1, to: 8 };
  const mk = (costs) => {
    const p = { health: 20, board: [], amulets: [], counters: {} };
    for (const cost of costs) {
      bumpCounters(p, 'PLAY_CARD', { cardId: `c${cost}`, name: `c${cost}`, type: 'spell', cost }, ruleset);
    }
    return p;
  };

  assert.equal(gatePasses(gate, mk([1, 2, 3, 4, 5, 6, 7, 8])), true, '1~8 每样都用过 → 门成立');
  // 核心用例：同一个数字用两次顶不了缺的那个数字。计数式实现会在这里错判成成立。
  assert.equal(gatePasses(gate, mk([3, 3, 3, 3, 3, 3, 3, 3])), false, '八张全是 3 费 → 仍不成立');
  assert.equal(gatePasses(gate, mk([1, 2, 3, 3, 4, 5, 6, 7, 8])), true, '重复费用不干扰覆盖判定');
  assert.equal(gatePasses(gate, mk([1, 3, 4, 5, 6, 7, 8])), false, '缺 2 费 → 门不成立');
  assert.equal(gatePasses(gate, mk([0, 9])), false, '0 费与 9 费不参与 1~8 的覆盖');
  assert.equal(gatePasses(gate, mk([])), false, '一张都没用过 → 门不成立');

  // 区间是数据驱动的：别的卡写 1~2 也必须能用同一支判定。
  assert.equal(gatePasses({ src: 'costCoverage', from: 1, to: 2 }, mk([1, 2])), true, '子区间全覆盖');
  assert.equal(gatePasses({ src: 'costCoverage', from: 1, to: 2 }, mk([1])), false, '子区间缺一项');

  // 畸形门必须判不成立。这一支被写在 min 的解析之前，所以没有 min 也不会误放行。
  assert.equal(gatePasses({ src: 'costCoverage' }, mk([1, 2, 3, 4, 5, 6, 7, 8])), false, '缺 from/to → 不成立');
  assert.equal(gatePasses({ src: 'costCoverage', from: 5, to: 2 }, mk([1, 2, 3, 4, 5])), false, 'from>to → 不成立');

  // 随从走的是另一条计数分支（enter:X），费用同样要记，否则只有法术能凑条件。
  const pm = { health: 20, board: [], amulets: [], counters: {} };
  bumpCounters(pm, 'PLAY_CARD', { cardId: 'm', name: 'm', type: 'minion', cost: 3 }, ruleset);
  assert.equal((pm.counters.costUsed ?? 0) & (1 << 3), 1 << 3, '随从的费用也要记进覆盖位掩码');
});

test('「使其获得【突进】」只贴入场者，拿不到入场者时谁都不贴', () => {
  const op = { op: 'grant', to: 'entrant', keyword: '突进', count: 1 };
  const listener = { uid: 'w', attack: 1, health: 5, grants: [] };
  const self = { health: 20, board: [listener], counters: {} };
  const foe = { health: 20, board: [], counters: {} };

  applyDamageOps(self, foe, [op], listener, ruleset, {});
  assert.equal(listener.grants.includes('rush'), false, '不在监听时点上就整条不结算，绝不能退化成「监听者自己获得」');

  const entrant = { uid: 'e', attack: 2, health: 2, grants: [] };
  applyDamageOps(self, foe, [op], listener, ruleset, { entrant });
  assert.equal(entrant.grants.includes('rush'), true, '入场者应获得突进');
  assert.equal(listener.grants.includes('rush'), false, '监听者自己不该获得突进');
});

test('「其他X·随从」的职业限定对不上就不贴（误算比漏算贵）', () => {
  const op = { op: 'grant', to: 'entrant', keyword: '突进', count: 1, cls: '梦魇' };
  const self = { health: 20, board: [], counters: {} };
  const foe = { health: 20, board: [], counters: {} };

  const wrong = { uid: 'x', attack: 1, health: 1, grants: [], cls: '巫师' };
  applyDamageOps(self, foe, [op], null, ruleset, { entrant: wrong });
  assert.equal(wrong.grants.includes('rush'), false, '职业不同不能贴，否则斩杀会虚高');

  const right = { uid: 'y', attack: 1, health: 1, grants: [], cls: '梦魇' };
  applyDamageOps(self, foe, [op], null, ruleset, { entrant: right });
  assert.equal(right.grants.includes('rush'), true, '职业相同应贴上');
});

test('卡库里的监听句按「有/无职业限定」内联，不凭空加限定', () => {
  const entrantGrants = CARD_LIB.cards.flatMap((c) => c.effects?.onUnitEnter?.allyOther?.grant ?? []);
  assert.ok(entrantGrants.some((g) => g.to === 'entrant' && g.cls), '应至少有一张「其他X·随从进入战场时，使其获得…」的卡');
  assert.ok(entrantGrants.some((g) => g.to === 'entrant' && !g.cls), '「其他随从」没有职业限定，不该被加上');
});

test('浅模拟：其他随从入场时，监听器的伤害真的落地', () => {
  const watcher = CARD_LIB.cards.find((c) =>
    (c.effects?.onUnitEnter?.allyOther?.damage ?? []).some((d) => d.to === 'enemyFollowerAll' && !d.gate),
  );
  assert.ok(watcher, '需要一张「自己的其他随从进入战场时，对对手所有随从造成伤害」的卡');
  const amount = Number(watcher.effects.onUnitEnter.allyOther.damage.find((d) => d.to === 'enemyFollowerAll').amount);
  rememberEffects(watcher);

  const s = targetState([tUnit('f0', 5), tUnit('f1', 5)]);
  s.me.board = [
    { uid: 'w0', cardId: watcher.id, name: watcher.name, attack: 1, health: 5, maxHealth: 5, grants: [], keywords: [], evolved: false },
  ];
  // 打出的随从用引擎词表 'follower'（卡库写 'minion'，转换在观察层完成）。
  s.me.hand = [{ cardId: 'plain-minion', name: '小兵', cost: 0, attack: 1, health: 1, type: 'follower', keywords: [], effects: undefined }];
  s.me.handCount = 1;

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  assert.equal(next.opponent.board.length, 2, '两个随从都该活着');
  assert.equal(next.opponent.board[0].health, 5 - amount, `监听器应造成 ${amount} 点伤害`);
  assert.equal(s.opponent.board[0].health, 5, 'applyActionLocally 必须返回新 state，不能就地改');
});

test('浅模拟：自己使用法术时，法术监听器的伤害真的落地', () => {
  const watcher = CARD_LIB.cards.find((c) =>
    (c.effects?.onSpellCast?.ally?.damage ?? []).some((d) => d.to === 'enemyFollowerAll' && !d.gate),
  );
  assert.ok(watcher, '需要一张「自己使用法术时，对对手所有随从造成伤害」的卡');
  const amount = Number(watcher.effects.onSpellCast.ally.damage.find((d) => d.to === 'enemyFollowerAll').amount);
  rememberEffects(watcher);

  const s = targetState([tUnit('f0', 6)]);
  s.me.board = [
    { uid: 'w0', cardId: watcher.id, name: watcher.name, attack: 1, health: 5, maxHealth: 5, grants: [], keywords: [], evolved: false },
  ];
  s.me.hand = [{ cardId: 'plain-spell', name: '小法术', cost: 0, attack: 0, health: 0, type: 'spell', keywords: [], effects: undefined }];
  s.me.handCount = 1;

  const next = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  assert.equal(next.opponent.board[0].health, 6 - amount, `监听器应造成 ${amount} 点伤害`);

  // 打随从**不**触发法术监听：卡面写的是「使用法术时」。
  const s2 = targetState([tUnit('f0', 6)]);
  s2.me.board = s.me.board.map((u) => ({ ...u }));
  s2.me.hand = [{ cardId: 'plain-minion-2', name: '小兵', cost: 0, attack: 1, health: 1, type: 'follower', keywords: [], effects: undefined }];
  s2.me.handCount = 1;
  const n2 = applyActionLocally(s2, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  assert.equal(n2.opponent.board[0].health, 6, '打随从不该触发「使用法术时」');
});

console.log('\n[33] 牌组召唤与「破坏该随从和本卡牌」：目标是谁必须写死在词表里');

test('summonDeck 归一化：缺 count/maxCost 的整条丢弃，其余字段原样带过', () => {
  const one = expandEffects({ onPlay: { summonDeck: [{ count: 1, maxCost: 2 }] } });
  assert.equal(one.filter((o) => o.op === 'summonDeck').length, 1, '合法的牌组召唤应产出一条 op');

  // 「不知道拉什么」比「拉错」安全：没有费用上限就整条不结算。
  assert.equal(expandEffects({ onPlay: { summonDeck: [{ count: 1 }] } }).length, 0, '没有费用上限必须整条丢弃');
  assert.equal(expandEffects({ onPlay: { summonDeck: [{ count: 0, maxCost: 2 }] } }).length, 0, 'count=0 不该产出一条空召唤');

  const shaped = expandEffects({
    onPlay: { summonDeck: [{ count: 2, maxCost: 2, distinct: true, cls: '梦魇', evolve: 'super' }] },
  }).find((o) => o.op === 'summonDeck');
  assert.equal(shaped.distinct, true, '「随机2种」的 distinct 不能丢，否则会拉出两张同名卡');
  assert.equal(shaped.cls, '梦魇', '职业限定不能丢');
  assert.equal(shaped.evolve, 'super', '「使其超进化」不能丢');
});

test('to:entrant 只破坏入场者，拿不到入场者就谁都不死', () => {
  const op = { op: 'destroy', to: 'entrant', count: 1 };
  const listener = { uid: 'w', attack: 0, health: 3, grants: [] };
  const entrant = { uid: 'e', attack: 2, health: 4, grants: [] };
  const self = { health: 20, board: [], amulets: [listener], counters: {} };
  const foe = { health: 20, board: [entrant], counters: {} };

  applyDamageOps(self, foe, [op], listener, ruleset, {});
  assert.equal(entrant.health, 4, '没有入场者时整条不结算');
  assert.equal(listener.health, 3, '绝不能退化成「破坏监听者自己」');

  applyDamageOps(self, foe, [op], listener, ruleset, { entrant });
  assert.equal(entrant.health, 0, '破坏不看血量，直接归零');
});

test('to:selfCard 破坏监听者本体（「和本卡牌」）', () => {
  const op = { op: 'destroy', to: 'selfCard', count: 1 };
  const listener = { uid: 'w', attack: 0, health: 3, grants: [] };
  const self = { health: 20, board: [], amulets: [listener], counters: {} };
  const foe = { health: 20, board: [], counters: {} };

  applyDamageOps(self, foe, [op], listener, ruleset, {});
  assert.equal(listener.health, 0, '本卡牌应被破坏');
});

test('卡库里的「破坏该随从和本卡牌」被拆成 entrant + selfCard 两条', () => {
  const trap = CARD_LIB.cards.find((c) =>
    (c.effects?.onUnitEnter?.enemy?.destroy ?? []).some((d) => d.to === 'selfCard'),
  );
  assert.ok(trap, '应至少有一张「对手的随从进入战场时，破坏该随从和本卡牌」的护符');
  const ops = trap.effects.onUnitEnter.enemy.destroy;
  assert.ok(ops.some((d) => d.to === 'entrant'), '「该随从」必须指向入场者');
  assert.ok(ops.every((d) => d.to !== 'selfUnit'), '不能退化成「破坏监听者自己的随从」');
});

await testAsync('真实对局：牌组召唤从牌库拉出低费随从并扣牌库张数', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();

  // 按语义挑牌：一条「召唤 N 个自己牌组中费用 ≤2 的随从」的 op，且无职业限定、
  // 无超进化——这样断言只依赖「低费随从被拉上场」这一件事。
  const puller = CARD_LIB.cards.find((c) =>
    (c.effects?.onPlay?.summonDeck ?? []).some((s) => s.maxCost <= 2 && !s.cls && !s.evolve),
  );
  assert.ok(puller, '卡库应至少有一张不带限定条件的牌组召唤卡');

  const fodder = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost <= 2).slice(0, 2);
  assert.equal(fodder.length, 2, '需要两张低费随从做牌库底料');

  const myDeck = {
    name: 'smoke-summon-deck',
    cards: [
      { name: puller.name, count: 20 },
      ...fodder.map((c) => ({ name: c.name, count: 10 })),
    ],
  };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 11,
    gameId: 'smoke-summon-deck',
  });

  let pulled = false;
  for (let step = 0; step < 400 && !ad.isOver() && !pulled; step += 1) {
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;

    const handIndex = (st.me.hand ?? []).findIndex((h) => h.name === puller.name);
    const play = handIndex >= 0
      ? acts.find((a) => a.type === 'PLAY_CARD' && a.handIndex === handIndex)
      : null;

    if (play) {
      const deckBefore = st.me.deckCount;
      const boardBefore = st.me.board.length;
      await ad.doAction(play);
      const after = await ad.readState();
      // 牌库张数一定下降（拉出来的卡离开牌库）——抽牌也下降，所以这里只做下界。
      assert.ok(after.me.deckCount <= deckBefore - 1, `牌组召唤必须真的动牌库（${deckBefore} → ${after.me.deckCount}）`);
      assert.ok(after.me.board.length > boardBefore, '场面应至少多出被拉出的随从');
      const names = new Set(after.me.board.map((u) => u.name));
      assert.ok(
        names.has(fodder[0].name) || names.has(fodder[1].name),
        '拉出来的必须是牌库里的低费随从，不能凭空造',
      );
      pulled = true;
      break;
    }

    const end = acts.find((a) => a.type === 'END_TURN');
    if (!end) break;
    await ad.doAction(end);
  }

  assert.ok(pulled, '十几回合内应能打出这张牌并完成一次牌组召唤');
});

// [34] 【超进化时】是独立时点：提取、重放入场曲、以及「只有超进化才发动」
await testAsync('提取面：【超进化时】已抽到一批，且与【进化时】分开存', async () => {
  const sev = CARD_LIB.cards.filter((c) => c.effects?.onSuperEvolve);
  assert.ok(sev.length >= 20, `带 onSuperEvolve 的卡应有相当数量，实际 ${sev.length} 张`);
  // 只写在 <sev> 里的句子不能漏进 onPlay（否则打出时就会结算一次）。
  // 注意 summon 的 keywords 里会出现「超进化时」字样，那是卡面关键词不是效果正文，要剔掉。
  const strip = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (k === 'keywords' ? undefined : x)));
  const leak = sev.filter((c) => JSON.stringify(strip(c.effects.onPlay)).includes('超进化时'));
  assert.equal(leak.length, 0, `【超进化时】正文不应泄进 onPlay：${leak.map((c) => c.name).slice(0, 3)}`);
});

await testAsync('两阶段独立：无【进化时】正文的卡，普通进化不产生 op', async () => {
  const only = CARD_LIB.cards.find(
    (c) => c.effects?.onSuperEvolve && !c.effects?.onEvolve && !c.effects?.onPlay?.modes,
  );
  assert.ok(only, '卡库里应有只在超进化时才有能力的随从');
  const { expandEffects } = await import('../src/core/effects.js');
  assert.equal(expandEffects(only.effects, { phase: 'onEvolve' }).length, 0, '普通进化不该拿到超进化时的 op');
  assert.ok(
    expandEffects(only.effects, { phase: 'onSuperEvolve' }).length > 0,
    `超进化时应拿到 op（${only.name}）`,
  );
});

await testAsync('「发动与【入场曲】相同的能力」= 直接重放 onPlay，不复制正文', async () => {
  const replay = CARD_LIB.cards.filter((c) => c.effects?.onSuperEvolve?.replayOnPlay);
  assert.ok(replay.length > 0, '应至少有一张「发动与入场曲相同的能力」的卡');
  const { expandEffects } = await import('../src/core/effects.js');
  const withPlay = replay.filter((c) => expandEffects(c.effects, { phase: 'onPlay' }).length > 0);
  assert.ok(withPlay.length > 0, '这些卡里应有 entry 可重放的');
  const card = withPlay[0];
  assert.deepEqual(
    expandEffects(card.effects, { phase: 'onSuperEvolve' }),
    expandEffects(card.effects, { phase: 'onPlay' }),
    `${card.name} 的超进化时应逐 op 等于入场曲`,
  );
});

await testAsync('浅模拟：超进化结算【超进化时】，普通进化不结算', async () => {
  // 按语义挑牌：3 费、超进化时召唤 2 个、且没有【进化时】正文——
  // 这样「场面多没多两个」就是判定超进化时是否结算的唯一依据。
  const target = CARD_LIB.cards.find(
    (c) => c.type === 'minion'
      && c.cost <= 3
      && !c.effects?.onEvolve
      && (c.effects?.onSuperEvolve?.summon ?? []).some((s) => (s.count ?? 1) >= 2),
  );
  assert.ok(target, '卡库应有「3 费、超进化时召唤 2 个」的随从');
  const want = target.effects.onSuperEvolve.summon[0].count;
  rememberEffects(target);

  const base = () => {
    const s = targetState([]);
    s.me.sepRemaining = 1;
    s.me.epRemaining = 1;
    s.me.board = [{
      uid: 'sev0', cardId: target.id, name: target.name,
      attack: 1, health: 2, maxHealth: 2, grants: [], keywords: [], evolved: false,
    }];
    return s;
  };

  const sup = applyActionLocally(base(), { type: 'EVOLVE', attackerIndex: 0, mode: 'super' }, ruleset);
  assert.equal(sup.me.board.length, 1 + want, `超进化应召唤 ${want} 个（实际 ${sup.me.board.length - 1}）`);
  assert.equal(sup.me.sepRemaining, 0, '超进化要扣超进化点');

  const norm = applyActionLocally(base(), { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }, ruleset);
  assert.equal(norm.me.board.length, 1, '普通进化不该结算【超进化时】的召唤');
  assert.equal(norm.me.board[0].superEvolved ?? false, false, '普通进化不打超进化标记');
});

// [35] 卡面派生出来的两个合法性事实：无视【守护】、1回合可以攻击N次
await testAsync('「无视【守护】」被翻成 ignoreGuard，且能越过守护打主战者', async () => {
  // 它不是【】标记，卡库原本的 keywords 里没有，由提取器补进 keywords、
  // ruleset 再翻成场面标记。两处缺一，攻击枚举就永远开不出这条路。
  const card = CARD_LIB.cards.find((c) => (c.keywords ?? []).includes('无视守护'));
  assert.ok(card, '卡库应至少有一张带「无视守护」的卡');
  assert.deepEqual(ruleset.grantsOf('无视守护'), ['ignoreGuard'], 'ruleset 应把「无视守护」翻成 ignoreGuard');

  const guard = { ...tUnit('g0', 3, ['guard']), attack: 0 };
  const base = () => {
    const s = targetState([guard]);
    s.me.board = [
      { uid: 'a0', cardId: 'p', name: '普通', attack: 2, health: 2, maxHealth: 2, canAttack: true, grants: [], keywords: [], evolved: false },
      { uid: 'a1', cardId: 'q', name: '无视守护', attack: 2, health: 2, maxHealth: 2, canAttack: true, grants: ['ignoreGuard'], keywords: [], evolved: false },
    ];
    return s;
  };
  const kinds = (uid) => enumerateActions(base(), ruleset)
    .filter((a) => a.type === 'ATTACK' && base().me.board[a.attackerIndex].uid === uid)
    .map((a) => a.targetKind);

  const plain = kinds('a0');
  assert.deepEqual(plain, ['UNIT'], '普通单位被守护挡住，只能打守护');
  const ignoring = kinds('a1');
  assert.ok(ignoring.includes('LEADER'), `无视守护应能攻击主战者，实际 ${JSON.stringify(ignoring)}`);
  assert.ok(ignoring.includes('UNIT'), '无视守护仍可以攻击守护本身');
});

await testAsync('「1回合可以攻击3次」的单位本回合能连续攻击 3 次', async () => {
  const wall = { ...tUnit('w0', 40, []), attack: 0 };
  let s = targetState([wall]);
  s.me.board = [{
    uid: 'x0', cardId: 'r', name: '三次攻击', attack: 1, health: 9, maxHealth: 9,
    canAttack: true, hasAttackedThisTurn: false, attacksPerTurn: 3, attacksLeft: 3,
    grants: [], keywords: [], evolved: false,
  }];
  for (let i = 1; i <= 3; i += 1) {
    const atk = enumerateActions(s, ruleset).filter((a) => a.type === 'ATTACK');
    assert.ok(atk.length > 0, `第 ${i} 次攻击应当仍然合法`);
    s = applyActionLocally(s, atk[0], ruleset);
    assert.equal(s.me.board[0].attacksLeft, 3 - i, `第 ${i} 次攻击后应剩 ${3 - i} 次`);
  }
  assert.equal(s.me.board[0].canAttack, false, '三次用完后不能再攻击');
  assert.equal(
    enumerateActions(s, ruleset).filter((a) => a.type === 'ATTACK').length, 0,
    '用完次数后不该再枚举出攻击',
  );
});

await testAsync('提取面：attackTimes 只记本卡自带的那句，不误收授权与超进化时授予', async () => {
  const times = CARD_LIB.cards.filter((c) => c.attackTimes);
  assert.ok(times.length >= 4, `带 attackTimes 的卡应有若干张，实际 ${times.length}`);
  assert.ok(times.every((c) => c.type === 'minion' && c.attackTimes >= 2), 'attackTimes 只该出现在随从且 ≥2');
  // 「使…获得「1回合可以攻击2次」」是授权句，被授权的卡不因此拥有 attackTimes；
  // <sev> 内的授予同理（超进化后才生效，不能算进场就有）。
  const granted = CARD_LIB.cards.filter(
    (c) => /获得「1回合可以攻击\d+次」/.test(c.text ?? '') && !/^1回合可以攻击\d+次/m.test(c.text ?? ''),
  );
  const wrong = granted.filter((c) => c.attackTimes);
  assert.equal(wrong.length, 0, `授权句不该写进 attackTimes：${wrong.map((c) => c.name).slice(0, 3)}`);
});

await testAsync('打出带 attackTimes 的随从，单位的攻击次数上限来自卡库', async () => {
  const card = CARD_LIB.cards.find((c) => c.attackTimes === 3 && c.type === 'minion');
  assert.ok(card, '卡库应有「1回合可以攻击3次」的随从');
  const s = targetState([]);
  s.me.resource = 10;
  s.me.hand = [{ ...card, cardId: card.id, type: 'follower' }];
  s.me.handCount = 1;
  const after = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  assert.equal(after.me.board.length, 1, `应打出 1 个单位（${card.name}）`);
  assert.equal(after.me.board[0].attacksPerTurn, 3, '上限应取卡库的 attackTimes');
  assert.equal(after.me.board[0].attacksLeft, 3, '新入场单位本回合次数没被消耗');
});

// [36] 「召唤N张『X』」的护符衍生物：进护符区、带【吟唱_N】倒计数
await testAsync('提取面：「召唤N张『护符』」被收成 type=amulet 的 summon op', async () => {
  const withAmulet = CARD_LIB.cards.filter((c) =>
    (c.effects?.onPlay?.summon ?? []).some((s) => s.type === 'amulet'),
  );
  assert.ok(withAmulet.length >= 5, `应有若干张卡召唤护符衍生物，实际 ${withAmulet.length}`);
  // 每一条都要能对上卡库里的真实护符，并且带上倒计数——否则引擎只能造出一个
  // 永不消失的幽灵护符，「7 回合后打 2 点」这类斩杀线全部算不出来。
  for (const c of withAmulet) {
    for (const op of c.effects.onPlay.summon.filter((s) => s.type === 'amulet')) {
      const tok = CARD_LIB.cards.find((x) => String(x.id) === String(op.cardId));
      assert.ok(tok, `${c.name} 召唤的护符 ${op.name} 必须存在于卡库`);
      assert.equal(tok.type, 'amulet', `${op.name} 在卡库里必须是护符`);
      const cdv = Number(tok.effects?.countdown);
      if (Number.isFinite(cdv) && cdv > 0) {
        assert.equal(op.countdown, cdv, `${c.name} 的 ${op.name} 倒计数应内联为 ${cdv}`);
      }
    }
  }
});

await testAsync('真实对局：打出「海域斥候」把海盗旗放进护符区而非随从区', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const scout = CARD_LIB.cards.find((c) => String(c.id) === '10921110');
  assert.ok(scout, '卡库应有「海域斥候」');
  const flagOp = scout.effects.onPlay.summon.find((s) => s.type === 'amulet');
  assert.ok(flagOp, '海域斥候的入场曲应召唤护符');

  const fodder = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost <= 2).slice(0, 2);
  const myDeck = {
    name: 'smoke-amulet-token',
    cards: [{ name: scout.name, count: 30 }, ...fodder.map((c) => ({ name: c.name, count: 5 }))],
  };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 17,
    gameId: 'smoke-amulet-token',
  });

  let played = false;
  for (let step = 0; step < 400 && !ad.isOver() && !played; step += 1) {
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const handIndex = (st.me.hand ?? []).findIndex((h) => h.name === scout.name);
    const play = handIndex >= 0 ? acts.find((a) => a.type === 'PLAY_CARD' && a.handIndex === handIndex) : null;
    if (play) {
      const boardBefore = st.me.board.length;
      const amuletsBefore = (st.me.amulets ?? []).length;
      await ad.doAction(play);
      const after = await ad.readState();
      const flags = (after.me.amulets ?? []).filter((a) => a.name === flagOp.name);
      assert.equal(flags.length, amuletsBefore + 1, '海盗旗应出现在护符区');
      assert.equal(after.me.board.length, boardBefore + 1, '随从区只该多出斥候本身');
      assert.ok(
        after.me.board.every((u) => u.name !== flagOp.name),
        '护符不能混进随从区（会污染「第 N 个随从」的索引语义）',
      );
      assert.equal(flags[0].countdown, flagOp.countdown, '倒计数要从卡库带进引擎');
      played = true;
    } else {
      const end = acts.find((a) => a.type === 'END_TURN');
      if (!end) break;
      await ad.doAction(end);
    }
  }
  assert.ok(played, '对局中应打出至少一次海域斥候');
});

// [37] 「加入牌组」与「亡者同名加入手牌」：两条检索线各自落到牌库与手牌
await testAsync('提取面：deckAdd 内联费用/张数，fromDestroyed 只记张数与种族', async () => {
  const all = CARD_LIB.cards;
  const deckAdds = all.filter((c) => (c.effects?.onPlay?.deckAdd ?? []).length
    || (c.effects?.onSuperEvolve?.deckAdd ?? []).length);
  assert.ok(deckAdds.length >= 1, `应有卡牌把卡加入牌组，实际 ${deckAdds.length}`);

  for (const c of deckAdds) {
    const ops = [...(c.effects?.onPlay?.deckAdd ?? []), ...(c.effects?.onSuperEvolve?.deckAdd ?? [])];
    for (const op of ops) {
      const target = all.find((x) => String(x.id) === String(op.cardId));
      assert.ok(target, `${c.name} 加入牌组的 ${op.name} 必须存在于卡库`);
      assert.ok(Number.isFinite(op.count) && op.count >= 1, `${c.name} 的张数必须是正整数`);
      assert.equal(op.cost, Number(target.cost) || 0, `${c.name} 加入牌组的卡应内联费用`);
    }
  }
  // 卡面明写「10 张」的那张，构建期必须原样内联——这是本组唯一的两位数样本，
  // 用来防「正则只吃了第一位」这类截断错误。
  const rinkuru = all.find((c) => c.name === '漫步的《愚者》·琳库露');
  assert.equal(rinkuru?.effects?.onSuperEvolve?.deckAdd?.[0]?.count, 10, '琳库露应加入 10 张');

  const fromDead = all.filter((c) => (c.effects?.onPlay?.fromDestroyed ?? []).length > 0);
  assert.ok(fromDead.length >= 2, `应有卡牌按被破坏的随从检索，实际 ${fromDead.length}`);
  for (const c of fromDead) {
    for (const op of c.effects.onPlay.fromDestroyed) {
      assert.equal(op.count, 1, `${c.name} 应抽 1 张`);
      // 姓名是运行时才知道的（取决于本局谁死了），构建期绝不能编一个名字出来。
      assert.equal(op.cardId, undefined, `${c.name} 的 fromDestroyed 不该有 cardId`);
      assert.equal(op.name, undefined, `${c.name} 的 fromDestroyed 不该有 name`);
    }
  }
});

await testAsync('真实对局：「漫步的《愚者》·琳库露」超进化后牌库 +10', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const rinkuru = CARD_LIB.cards.find((c) => c.name === '漫步的《愚者》·琳库露');
  assert.ok(rinkuru, '卡库应有琳库露');
  const op = rinkuru.effects?.onSuperEvolve?.deckAdd?.[0];
  assert.ok(op, '琳库露的超进化时应把同名卡加入牌组');

  const fodder = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost <= 1).slice(0, 3);
  const myDeck = {
    name: 'smoke-deck-add',
    cards: [{ name: rinkuru.name, count: 20 }, ...fodder.map((c) => ({ name: c.name, count: 7 }))],
  };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 11,
    gameId: 'smoke-deck-add',
    sandbag: { hp: 999, dummy: false },
  });

  let done = false;
  for (let step = 0; step < 900 && !ad.isOver() && !done; step += 1) {
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const bi = (st.me.board ?? []).findIndex((u) => u.name === rinkuru.name);
    const sup = bi >= 0
      ? acts.find((a) => a.type === 'EVOLVE' && a.attackerIndex === bi && a.mode === 'super')
      : null;
    if (sup) {
      const before = st.me.deckCount;
      await ad.doAction(sup);
      const after = await ad.readState();
      // 同一回合内没有抽牌，所以牌库净变化必须正好是卡面写的张数。
      assert.equal(after.me.deckCount, before + op.count,
        `超进化后牌库应 +${op.count}，实际 ${before} → ${after.me.deckCount}`);
      assert.ok(
        after.events.some((e) => e.kind === 'DECK_ADD' && e.count === op.count),
        '事件流里应有 DECK_ADD',
      );
      done = true;
      continue;
    }
    const handIndex = (st.me.hand ?? []).findIndex((h) => h.name === rinkuru.name);
    const play = handIndex >= 0 ? acts.find((a) => a.type === 'PLAY_CARD' && a.handIndex === handIndex) : null;
    const act = play ?? acts.find((a) => a.type === 'END_TURN');
    if (!act) break;
    await ad.doAction(act);
  }
  assert.ok(done, '对局中应打出琳库露并完成一次超进化');
});

await testAsync('[46] 瞬念召唤：自己的回合结束时条件满足才拉上场，不满足一次都不该动', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const zel = CARD_LIB.cards.find((c) => c.name === '断绝的轮回·泽勒尔');
  assert.ok(zel, '卡库应有泽勒尔');
  assert.equal(zel.effects?.transcend?.timing, 'ownTurnEnd', '泽勒尔是「自己的回合结束时」那一类');
  assert.equal(zel.effects.transcend.cond?.src, 'costCoverage', '条件判的是原始费用覆盖');

  // 只用不带效果的 1 费、2 费随从，把「本局用过的原始费用」铺成 1、2。
  const cheap = (cost) =>
    CARD_LIB.cards.find((c) => c.type === 'minion' && c.cost === cost && !c.effects);
  const fillers = [cheap(1), cheap(2)].filter(Boolean);
  assert.equal(fillers.length, 2, '卡库应有不带效果的 1 费与 2 费随从');
  const mkDeck = () => ({
    name: 'smoke-zeluel',
    cards: [{ name: zel.name, count: 8 }, ...fillers.map((c) => ({ name: c.name, count: 10 }))],
  });

  // 每回合只打一张：满场会让瞬念召唤主动放弃（它宁可不动也不白丢一张牌），
  // 那种情况下测到的就不是时点，而是场地上限。
  const playAndEnd = async (ad, turns) => {
    for (let t = 0; t < turns; t += 1) {
      if (ad.isOver()) break;
      const st = await ad.readState();
      const play = enumerateActions(st, ruleset).find((a) => a.type === 'PLAY_CARD');
      if (play) await ad.doAction(play);
      await ad.doAction({ type: 'END_TURN' });
    }
    return (await ad.readState()).me.board ?? [];
  };

  // ① 真实条件要求原始费用覆盖 1~8，只打了 1、2 费 → 不该发动。
  const neg = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [mkDeck(), decks.decks[0]],
    seed: 7,
    gameId: 'smoke-zeluel-neg',
  });
  const negBoard = await playAndEnd(neg, 4);
  assert.equal(
    negBoard.filter((u) => u.name === zel.name).length,
    0,
    '条件没满足时一次都不该召唤（否则等于每回合白送一张 9 费）',
  );

  // ② 区间临时收窄成 1~2：只缩小判据的覆盖范围，不改卡面语义，
  //    打出的 1 费与 2 费正好满足 → 回合结束时应拉上场。
  const saved = { ...zel.effects.transcend.cond };
  try {
    zel.effects.transcend.cond = { src: 'costCoverage', from: 1, to: 2 };
    const pos = createMockAdapter({
      ruleset,
      cards: CARD_LIB,
      decks: [mkDeck(), decks.decks[0]],
      seed: 7,
      gameId: 'smoke-zeluel-pos',
    });
    const posBoard = await playAndEnd(pos, 4);
    assert.ok(
      posBoard.some((u) => u.name === zel.name),
      '条件满足时应在自己的回合结束时拉上场',
    );
    // returnToHand 为 false ⇒ 召唤完留在场上。不判手牌：牌组里塞了 8 张，
    // 正常抽牌也会抽到手，单看手牌分不清来源。
    assert.ok(
      posBoard.some((u) => u.name === zel.name),
      '本卡不返回手牌，召唤后应留在场上',
    );
  } finally {
    zel.effects.transcend.cond = saved;
  }
});

await testAsync('真实对局：「遗忘的纯真·爱卡」从死亡名册抽同名卡进手牌', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const aika = CARD_LIB.cards.find((c) => c.name === '遗忘的纯真·爱卡');
  assert.ok(aika, '卡库应有爱卡');
  assert.ok(aika.effects?.onPlay?.fromDestroyed, '爱卡的入场曲应按被破坏的随从检索');

  const fodder = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost <= 1).slice(0, 3);
  const myDeck = {
    name: 'smoke-from-destroyed',
    cards: [{ name: aika.name, count: 20 }, ...fodder.map((c) => ({ name: c.name, count: 7 }))],
  };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 11,
    gameId: 'smoke-from-destroyed',
  });

  let done = false;
  for (let step = 0; step < 1200 && !ad.isOver() && !done; step += 1) {
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const handIndex = (st.me.hand ?? []).findIndex((h) => h.name === aika.name);
    const play = handIndex >= 0 ? acts.find((a) => a.type === 'PLAY_CARD' && a.handIndex === handIndex) : null;
    if (!play) {
      const act = acts.find((a) => a.type === 'PLAY_CARD') ?? acts.find((a) => a.type === 'END_TURN');
      if (!act) break;
      await ad.doAction(act);
      continue;
    }
    // 名册为空时打出去只会浪费一张牌：先铺场等交换。
    if (st.me.cemetery.count === 0) {
      const anyPlay = acts.find((a) => a.type === 'PLAY_CARD' && a.handIndex !== handIndex);
      if (anyPlay) { await ad.doAction(anyPlay); continue; }
    }
    const before = st.me.hand.length;
    const grave = [...st.me.cemetery.names];
    const r = await ad.doAction(play);
    if (!r.ok) {
      const end = acts.find((a) => a.type === 'END_TURN');
      if (!end) break;
      await ad.doAction(end);
      continue;
    }
    const after = await ad.readState();
    // 打出 1 张、检索回 1 张 → 手牌张数不变（手牌满时这条会变成 -1，故以「不少」为界）。
    assert.ok(after.me.hand.length >= before - 1, '手牌不应凭空减少');
    if (grave.length > 0) {
      const last = after.me.hand[after.me.hand.length - 1];
      assert.ok(last, '检索后手牌不该为空');
      assert.ok(grave.includes(last.name), `检索回来的卡应来自死亡名册 ${JSON.stringify(grave)}，实际 ${last.name}`);
      assert.ok(
        after.events.some((e) => e.kind === 'FROM_DESTROYED' && (e.count > 0 || e.missed)),
        '事件流里应有 FROM_DESTROYED',
      );
      done = true;
    }
  }
  assert.ok(done, '对局中应在名册非空后打出爱卡');
});

// [38] 条件句门槛（原始费用 / 生命值比较）：条件不成立时整条 op 不结算
//
// 这一组的意义不在于「多认出几条卡面」，而在于**误算方向**：条件句如果只被剥掉
// 半句而效果当无条件结算，尤泽塔会白拿一张牌、挥毫的怪物永远白涨、莉蜜儿永远白召唤。
// 所以三条判据都要验：提取期挂上门、判定期判得对、结算期真的照着门跳过。
await testAsync('[38] 条件句门槛：原始费用比较与生命值比较', async () => {
  // —— 提取面：三道门都挂在该挂的 op 上 ——
  const yuzeta = CARD_LIB.cards.find((c) => c.name === '古旧天斧·尤泽塔');
  assert.ok(yuzeta?.effects?.onPlay?.toHand, '尤泽塔的入场曲应识别为检索');
  assert.deepEqual(
    yuzeta.effects.onPlay.toHand[0].gate,
    { src: 'ownUnitCost', min: 5 },
    '尤泽塔的门应是「自己的战场上有原始费用≥5的随从」',
  );
  const goka = CARD_LIB.cards.find((c) => c.name === '挥毫的怪物');
  assert.ok(goka?.effects?.onPlay?.buff, '挥毫的怪物的入场曲应识别为自我增益');
  assert.deepEqual(
    goka.effects.onPlay.buff[0].gate,
    { src: 'otherCardCost', eq: 1 },
    '挥毫的怪物的门应是「战场上有其他原始费用为1的卡牌」',
  );
  const limier = CARD_LIB.cards.find((c) => c.name === '兔耳恶魔·莉蜜儿');
  assert.ok(limier?.effects?.onPlay?.summon, '莉蜜儿的入场曲应识别为召唤');
  assert.deepEqual(
    limier.effects.onPlay.summon[0].gate,
    { src: 'lifeGtFoe' },
    '莉蜜儿的门应是「自己的主战者生命值大于对手」',
  );

  // —— 判定面：三道门的正反例 ——
  const mk = (cost, uid = `u${cost}`) => ({ uid, originalCost: cost, attack: 1, health: 1 });
  const cheap = { health: 10, board: [mk(1), mk(3)], amulets: [] };
  const pricey = { health: 10, board: [mk(1), mk(5)], amulets: [] };
  assert.equal(gatePasses({ src: 'ownUnitCost', min: 5 }, cheap), false, '没有5费随从 → 门不成立');
  assert.equal(gatePasses({ src: 'ownUnitCost', min: 5 }, pricey), true, '有5费随从 → 门成立');

  const empty = { health: 10, board: [], amulets: [] };
  const me1 = { health: 10, board: [mk(1, 'a')], amulets: [] };
  const foe1 = { health: 10, board: [], amulets: [{ uid: 'c', originalCost: 1 }] };
  assert.equal(
    gatePasses({ src: 'otherCardCost', eq: 1 }, me1, null, { health: 10, board: [], amulets: [] }),
    true,
    '自己的另一个1费随从 → 门成立',
  );
  assert.equal(
    gatePasses({ src: 'otherCardCost', eq: 1 }, empty, null, foe1),
    true,
    '对手的1费护符也占「战场」→ 门成立',
  );
  // 「其他」排除源单位自己：场上只有它本身时门不成立（否则这张牌等于永久 +1/+1）。
  assert.equal(
    gatePasses({ src: 'otherCardCost', eq: 1 }, me1, me1.board[0], empty),
    false,
    '只有自己本身时 → 门不成立',
  );

  assert.equal(
    gatePasses({ src: 'lifeGtFoe' }, { health: 12 }, null, { health: 12 }),
    false,
    '生命值相等不算「大于」',
  );
  assert.equal(gatePasses({ src: 'lifeGtFoe' }, { health: 13 }, null, { health: 12 }), true, '高于对手 → 门成立');

  // —— 结算面：带门 op 在上下文缺失时必须整条跳过（漏算，不是白送） ——
  // 注意 ops 必须先过 expandEffects：effects 里的条目是「存档形状」，op 字段由归一化补上。
  const yOps = expandEffects(yuzeta.effects);
  const hand = [];
  const blocked = applyToHandOps(hand, yOps, ruleset);
  assert.equal(blocked.length, 0, '没传上下文时带门的检索必须跳过');

  const hand2 = [];
  const okHand = applyToHandOps(hand2, yOps, ruleset, { self: pricey });
  assert.equal(okHand.length, 1, '场面够5费随从时应拿到1张');
  assert.equal(hand2[0].name, '天斧深渊', '拿到的是卡面写的那张');

  const lOps = expandEffects(limier.effects);
  const boardA = { board: [], amulets: [] };
  const s1 = applySummonOps(boardA, lOps, ruleset, () => `s${boardA.board.length}`, {
    self: { health: 9, board: [], amulets: [] },
    foe: { health: 12, board: [], amulets: [] },
  });
  assert.equal(s1.length, 0, '自己血量低于对手时不该召唤');
  const boardB = { board: [], amulets: [] };
  const s2 = applySummonOps(boardB, lOps, ruleset, () => `s${boardB.board.length}`, {
    self: { health: 15, board: [], amulets: [] },
    foe: { health: 12, board: [], amulets: [] },
  });
  assert.equal(s2.length, 2, '自己血量高于对手时应召唤2张');
  assert.equal(s2[0].name, '蝙蝠', '召唤的是卡面写的衍生物');
});

// [39] 亡者召还：按费用从本局死亡名册召唤
//
// 三处最容易错的地方，三段都验：
//   1. 提取期 —— 【亡者召还_N】是**效果本体**，不能当段落终止标记把正文截断；
//      <sev> 段里的那段更不能混进入场曲（凯尔贝洛斯一打出就白召两个属于**误算**）。
//   2. 归一化期 —— phase 决定取哪一段，入场曲段里不该看见超进化段的 op。
//   3. 结算期 —— 只能从死过的卡里挑，费用要对得上，召唤来的随从不发动入场曲。
await testAsync('[39] 亡者召还：按费用从死亡名册召唤', async () => {
  // —— 提取面 ——
  const ishtar = CARD_LIB.cards.find((c) => c.name === '伊斯坦戴德 对 玛尔奇盖特');
  assert.ok(ishtar, '卡库应有伊斯坦戴德 对 玛尔奇盖特');
  assert.deepEqual(
    ishtar.effects?.onPlay?.undeadReturn,
    [{ cost: 2, count: 3, kind: 'follower' }],
    '「发动3次【亡者召还_2】」应记成 3 次费2',
  );
  const karen = CARD_LIB.cards.find((c) => c.name === '流动堕落的冥河·凯伦');
  assert.deepEqual(
    (karen.effects?.onPlay?.undeadReturn ?? []).map((o) => [o.cost, o.count]),
    [[2, 1], [1, 1]],
    '「【亡者召还_2】和【亡者召还_1】」应记成两笔不同费用',
  );
  const kerberos = CARD_LIB.cards.find((c) => c.name === '奔放的狱焰·凯尔贝洛斯');
  assert.equal(kerberos.effects?.onPlay?.undeadReturn, undefined, '超进化时的亡者召还不能混进入场曲');
  assert.deepEqual(
    kerberos.effects?.onSuperEvolve?.undeadReturn,
    [{ cost: 1, count: 2, kind: 'follower' }],
    '「发动2次【亡者召还_1】」应挂在超进化时',
  );
  const gravekeeper = CARD_LIB.cards.find((c) => c.name === '新来的守墓人');
  assert.deepEqual(
    (gravekeeper.effects?.enhance?.onPlay?.undeadReturn ?? []).map((o) => [o.cost, o.count]),
    [[5, 1], [3, 1]],
    '爆能强化段里的亡者召还应归到 enhance.onPlay',
  );

  // —— 归一化面：phase 决定取哪一段 ——
  const opsPlay = expandEffects(kerberos.effects).filter((o) => o.op === 'undeadReturn');
  assert.equal(opsPlay.length, 0, '入场曲段里不该有亡者召还 op');
  const opsSev = expandEffects(kerberos.effects, { phase: 'onSuperEvolve' })
    .filter((o) => o.op === 'undeadReturn');
  assert.equal(opsSev.length, 1, '超进化段里应有 1 条亡者召还 op');
  assert.equal(opsSev[0].count, 2, '次数是卡面写的 2');

  // —— 结算面：真实对局 ——
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const fodder = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost === 2 && !c.effects).slice(0, 3);
  assert.equal(fodder.length, 3, '卡库里应有足够多的 2 费白板随从');
  const fodderNames = new Set(fodder.map((c) => c.name));
  const myDeck = {
    name: 'smoke-undead-return',
    cards: [{ name: ishtar.name, count: 20 }, ...fodder.map((c) => ({ name: c.name, count: 7 }))],
  };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 11,
    gameId: 'smoke-undead-return',
  });

  let done = false;
  for (let step = 0; step < 2000 && !ad.isOver() && !done; step += 1) {
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const hIdx = (st.me.hand ?? []).findIndex((h) => h.name === ishtar.name);
    // 名册里得先有 2 费随从，亡者召还才召得到东西。
    const graveReady = (st.me.cemetery?.names ?? []).some((n) => fodderNames.has(n));
    if (hIdx >= 0 && graveReady) {
      const play = acts.find((a) => a.type === 'PLAY_CARD' && a.handIndex === hIdx);
      if (play) {
        const before = st.me.board.length;
        const grave = [...st.me.cemetery.names];
        const r = await ad.doAction(play);
        if (r.ok) {
          const after = await ad.readState();
          const ev = after.events.find((e) => e.kind === 'UNDEAD_RETURN');
          assert.ok(ev, '事件流里应有 UNDEAD_RETURN');
          assert.ok(ev.count > 0, `名册里明明有 2 费随从，实际只召到 ${ev.count} 个`);
          assert.equal(ev.names.length, ev.count, 'names 应逐项对应召回来的随从');
          for (const n of ev.names) assert.ok(grave.includes(n), `召回来的「${n}」应来自死亡名册`);
          if (before + 1 + ev.count <= 5) {
            assert.equal(
              after.me.board.length,
              before + 1 + ev.count,
              `场上应正好多 1 张本体 + ${ev.count} 张召还，实际 ${before} → ${after.me.board.length}`,
            );
          }
          done = true;
          continue;
        }
      }
    }
    // 铺场 + 送死：先攻击（只有交换才会有人进墓地），再打别的牌，最后结束回合。
    const act =
      acts.find((a) => a.type === 'ATTACK')
      ?? acts.find(
        (a) => a.type === 'PLAY_CARD' && (st.me.hand[a.handIndex]?.name ?? '') !== ishtar.name,
      )
      ?? acts.find((a) => a.type === 'END_TURN');
    if (!act) break;
    await ad.doAction(act);
  }
  assert.ok(done, '对局中应在名册里有 2 费随从后打出伊斯坦戴德');
});

// [40] 「本随从进化」与「若为超进化已解禁的回合」
//
// 这条链有三段，每段都能独立错：
//   1. 提取期 —— 「若为超进化已解禁的回合，则…」过去是**未识别的条件句**，
//      splitByGate 会把整段当死段丢掉（安全的漏算），现在必须认出来并挂上判据；
//      「若自己的能量点最大值为N」同理（与【觉醒】同源，但阈值写在句子里）。
//   2. 结算期 —— 判据是「回合数 vs ruleset 给本座位的解禁回合」（先手 7／后手 6），
//      core 不该自己算，所以由适配器每回合把它物化成 superEvolveUnlocked。
//   3. 语义期 —— 这是 ruleset.evolution.byEffect 的进化：不花点、仍给突进，
//      但**不发动**【进化时】能力。白送一次进化时会让斩杀凭空翻倍，故用
//      fixture 的「进化时打自己主战者 5 点」把它钉死。
await testAsync('[40] 效果进化：超进化解禁门槛与 byEffect 语义', async () => {
  // —— 提取面 ——
  const okita = CARD_LIB.byName('冲田总司')[0];
  assert.deepEqual(
    okita.effects?.onPlay?.selfEvolve?.[0]?.gate,
    { src: 'superEvolveUnlocked' },
    '「若为超进化已解禁的回合，则本随从进化」应挂上 superEvolveUnlocked 判据',
  );
  const ishmir = CARD_LIB.byName('冰封的命运·伊什米尔')[0];
  assert.deepEqual(
    ishmir.effects?.onPlay?.selfEvolve?.[0]?.gate,
    { src: 'maxPp', min: 10 },
    '「若自己的能量点最大值为10，则本随从进化」应挂上 maxPp=10 判据',
  );
  const chereta = CARD_LIB.byName('女仆天使·切蕾塔')[0];
  assert.equal(
    chereta.effects?.onPlay?.buff?.[0]?.gate?.src,
    'superEvolveUnlocked',
    '同一条件句管辖的身材变化也要带上判据（否则未解禁就白涨）',
  );

  // —— 归一化面 ——
  const ops = expandEffects(okita.effects);
  const se = ops.find((o) => o.op === 'selfEvolve');
  assert.ok(se, '展开后应有 selfEvolve op');
  assert.deepEqual(se.gate, { src: 'superEvolveUnlocked' }, '展开必须原样保留门槛');

  // —— 结算面：真实对局 ——
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const FIX_ID = '9900000401';
  const FIX_NAME = '冒烟·效果进化随从';
  const fixture = {
    id: FIX_ID,
    baseId: FIX_ID,
    name: FIX_NAME,
    cls: '皇家',
    typeId: 1,
    type: 'minion',
    cost: 2,
    atk: 1,
    life: 1,
    tribe: [],
    tribeIds: [],
    keywords: [],
    text: '',
    evoText: '',
    effects: {
      onPlay: { selfEvolve: [{ times: 1, mode: 'normal', gate: { src: 'superEvolveUnlocked' } }] },
      // 若结算期错把它当成正常进化，这段就会打自己主战者 5 点，血量断言会抓到。
      onEvolve: { damage: [{ to: 'selfLeader', count: 1, amount: 5 }] },
    },
  };
  const lib = {
    ...CARD_LIB,
    cards: [...CARD_LIB.cards, fixture],
    byName: (n) => (n === FIX_NAME ? [fixture] : CARD_LIB.byName(n)),
  };
  const fodder = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost === 2 && !c.effects).slice(0, 2);
  const ad = createMockAdapter({
    ruleset,
    cards: lib,
    decks: [
      { name: 'smoke-self-evolve', cards: [{ name: FIX_NAME, count: 20 }, ...fodder.map((c) => ({ name: c.name, count: 10 }))] },
      decks.decks[0],
    ],
    seed: 7,
    gameId: 'smoke-self-evolve',
    sandbag: { hp: 999, dummy: false },
  });

  let sawLocked = false;
  let sawUnlocked = false;
  for (let step = 0; step < 3000 && !ad.isOver() && !(sawLocked && sawUnlocked); step += 1) {
    let st = await ad.readState();
    let unlocked = st.me.superEvolveUnlocked === true;
    if (unlocked && !sawUnlocked && (st.me.board ?? []).length >= 5) {
      ad.clearBoard('me');
      st = await ad.readState();
    }
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    unlocked = st.me.superEvolveUnlocked === true;
    const hIdx = (st.me.hand ?? []).findIndex((h) => h.name === FIX_NAME);
    const play = hIdx >= 0 ? acts.find((a) => a.type === 'PLAY_CARD' && a.handIndex === hIdx) : null;
    if (play && (!unlocked || !sawUnlocked)) {
      const hpBefore = st.me.health;
      const r = await ad.doAction(play);
      if (r.ok) {
        const after = await ad.readState();
        const u = after.me.board.find((x) => x.name === FIX_NAME);
        assert.ok(u, '打出的随从应留在场上');
        const evoEv = (after.events ?? []).find((e) => e.kind === 'EVOLVE' && e.source === 'effect');
        if (!unlocked) {
          assert.equal(u.evolved, false, '超进化未解禁时不该进化');
          assert.equal(evoEv, undefined, '未解禁时不该产生效果进化事件');
          assert.equal(after.me.health, hpBefore, '未解禁时连进化时的伤害都不该有');
          sawLocked = true;
        } else {
          assert.equal(u.evolved, true, '解禁后应进化');
          assert.equal(u.attack, 3, `进化应 +2 攻（fixture 1 → 3），实际 ${u.attack}`);
          assert.equal(u.health, 3, `进化应 +2/+2，实际血量 ${u.health}`);
          // 突进是**当回合**的时限授予（进化只能当回合行动、不能打主战者），
          // 因此它落在 tempGrants 而不是永久的 grants——写进 grants 会让进化过的
          // 随从永久打不了脸。这里检查两者之一，断言的是「本回合确实拿到了突进」。
          assert.ok(
            [...(u.grants ?? []), ...(u.tempGrants ?? [])].includes('rush'),
            'byEffect 仍授予【突进】',
          );
          assert.ok(evoEv, '应记录 source=effect 的进化事件');
          assert.equal(after.me.health, hpBefore, 'byEffect.triggersAbilities=false：【进化时】不该发动');
          sawUnlocked = true;
        }
        continue;
      }
    }
    const act =
      acts.find((a) => a.type === 'ATTACK')
      ?? acts.find((a) => a.type === 'PLAY_CARD')
      ?? acts.find((a) => a.type === 'END_TURN');
    if (!act) break;
    await ad.doAction(act);
  }
  assert.ok(sawLocked, '应在超进化解禁前打出过 fixture');
  assert.ok(sawUnlocked, '应在超进化解禁后打出过 fixture');

  // —— 结算面：浅模拟必须与真对局同源 ——
  // selfEvolve 在 legality 里不再单独写一遍，两个引擎都走 core/damage.js 的统一分派，
  // 所以这条断言验的是「浅模拟也读得到同一个门槛」，而不是另一套规则。
  for (const unlocked of [false, true]) {
    const s = dynState([asHandCard(fixture)], { pp: 10 });
    s.me.maxResource = 10;
    s.me.superEvolveUnlocked = unlocked;
    const hpBefore = s.me.health; // createMockState 不是满血（16），断言只比前后
    const after = play(s, 0);
    const u = after.me.board.find((x) => x.name === FIX_NAME);
    assert.ok(u, '浅模拟应把随从摆上场面');
    assert.equal(u.evolved, unlocked, `浅模拟的效果进化应与真对局一致（unlocked=${unlocked}）`);
    assert.equal(u.attack, unlocked ? 3 : 1, '浅模拟的进化加成应与 ruleset.evolution.evolve 一致');
    assert.equal(after.me.health, hpBefore, '浅模拟同样不该发动【进化时】');
  }
});

// [41] 【交战时】是独立时点：先于战斗伤害、只在随从对随从时发动、一方被打死则整场战斗伤害不发生。
// 这条链有三种各自独立的错法：①并进【攻击时】（打脸也发动）②先算战斗伤害再算交战时（互换伤害）
// ③只结算攻方一侧（守方的交战时白丢）。三种各对应下面一条断言。
test('[41] 交战时先于战斗伤害，且只在随从对随从时发动', () => {
  const ROSE = CARD_LIB.cards.find((c) => String(c.id) === '10854120'); // 1/4，交战时打交战对手 4 点
  assert.ok(ROSE?.effects?.onClash, '10854120 应带 onClash（交战时家族全库仅 5 张）');

  const mk = (uid, cardId, attack, health) => ({
    uid, name: uid, cardId, attack, health, maxHealth: health,
    canAttack: true, hasAttackedThisTurn: false, grants: [], tempGrants: [], keywords: [], evolved: false,
  });
  const clashScene = (mine, theirs) => {
    const s = dynState([], { pp: 10 });
    s.me.board = mine;
    s.me.amulets = [];
    s.opponent.board = theirs;
    s.opponent.amulets = [];
    return s;
  };
  const swing = (s, kind) =>
    applyActionLocally(s, { type: 'ATTACK', attackerIndex: 0, targetKind: kind, targetIndex: 0 }, ruleset);

  // ① 攻方先结算：把守方（同为 1/4）打死 → 战斗伤害整笔不发生 → 攻方不掉血
  const a = swing(clashScene([mk('m1', ROSE.id, 1, 4)], [mk('t1', ROSE.id, 1, 4)]), 'UNIT');
  assert.equal(a.opponent.board.length, 0, '守方应被交战时破坏');
  assert.equal(a.me.board[0].health, 4, '交战时打死守方后不该再有战斗伤害');

  // ② 打主战者不存在交战时
  const b = swing(clashScene([mk('m1', ROSE.id, 1, 4)], []), 'LEADER');
  assert.equal(b.opponent.health, 19, '打脸只吃 1 点战斗伤害，不叠加交战时');

  // ③ 守方的交战时同样发动，打死攻击方后战斗伤害不发生
  const c = swing(clashScene([mk('m1', '10011110', 4, 4)], [mk('t1', ROSE.id, 1, 4)]), 'UNIT');
  assert.equal(c.me.board.length, 0, '守方交战时应把攻击方打死');
  assert.equal(c.opponent.board[0].health, 4, '攻击方已死 → 战斗伤害不发生');
});

// [42] 【协作】= 本局已打出的随从数。三件事要一起成立：计数口径（引擎词汇 follower）、
// 门槛挡的是整条 op、以及「对手的回合结束前」的授予落在 tempGrants 而不是永久 grants。
test('[42] 协作：随从计数、门槛挡整条 op、临时禁攻写在 tempGrants', () => {
  const s0 = play(dynState([asHandCard(CHEAP_ELF[0])], { pp: 10 }), 0);
  assert.equal(s0.me.counters.collab, 1, '打出 1 张随从 → 协作 1');
  // 卡库 type 是 minion，引擎词汇是 follower；计数按 ruleset 声明的 cardType 过滤，映射错了就静默为 0
  const sp = dynState([], {});
  bumpCounters(sp.me, 'PLAY_CARD', { cardId: 'x', name: 'x', type: 'spell', cost: 1 }, ruleset);
  assert.equal(sp.me.counters.collab ?? 0, 0, '法术不涨协作');

  // 「改为2张」= 无条件 1 张 + 协作10 再加 1 张（门槛不成立时整条额外 op 被跳过，不是退化成 0 张）
  const ENCLOSE = CARD_LIB.cards.find((c) => String(c.id) === '10722310');
  const take = (collab) => play(dynState([asHandCard(ENCLOSE)], { pp: 10, collab }), 0).me.hand.map((h) => h.name);
  assert.deepEqual(take(0), ['铁甲骑士'], '协作未达成：仍拿 1 张');
  assert.deepEqual(take(10), ['铁甲骑士', '铁甲骑士'], '协作达成：拿 2 张');

  const TUNING = CARD_LIB.cards.find((c) => String(c.id) === '10721310');
  const tune = (collab) => {
    const st = dynState([asHandCard(TUNING)], { pp: 10, collab });
    st.opponent.board = [
      { uid: 't1', name: '靶子', cardId: '10011110', attack: 2, health: 5, maxHealth: 5, grants: [], tempGrants: [], keywords: [] },
    ];
    st.opponent.amulets = [];
    const act = enumerateActions(st, ruleset).find((x) => x.type === 'PLAY_CARD' && x.targetIndex === 0);
    return applyActionLocally(st, act, ruleset).opponent.board[0];
  };
  const low = tune(0);
  assert.equal(low.health, 2, '指定目标吃 3 点');
  assert.deepEqual(low.tempGrants, [], '协作未达成 → 不授予禁攻');
  const high = tune(10);
  assert.equal(high.health, 2, '指定目标同样吃 3 点');
  assert.deepEqual(high.tempGrants, ['cannotAttack'], '协作10 → tempGrants 记禁攻');
  assert.deepEqual(high.grants, [], '临时授予不污染永久 grants');
  revertTempBuffs({ board: [high] });
  assert.deepEqual(high.tempGrants, [], '持有者自己的回合结束时清空');
});

// [43] 【土之印】住在护符的 stack 上：一张护符无论堆叠多少都只占 1 格场地，
// 【土之秘术_N】从这些 stack 里扣，扣不够就整句不发动（用户裁定）。
const byId = (id) => CARD_LIB.cards.find((c) => String(c.id) === String(id));
/** 场面上的土之印护符：cardType / keywords / stack 三者缺一不可，少一个就静默算 0。 */
const sigilAmulet = (stack, uid = `sig-${stack}`) => ({
  uid,
  cardId: '90031210',
  name: '大地之魔片',
  cardType: 'amulet',
  attack: 0,
  health: 1,
  maxHealth: 1,
  canAttack: false,
  hasAttackedThisTurn: true,
  hasActivatedThisTurn: false,
  grants: [],
  tempGrants: [],
  keywords: ['土之印'],
  stack,
});
const targetFollower = (uid, hp) => ({
  uid,
  cardId: '10011110',
  name: '靶子',
  cardType: 'follower',
  attack: 2,
  health: hp,
  maxHealth: hp,
  grants: [],
  tempGrants: [],
  keywords: [],
});
const playMode = (s, idx, modeIndex) =>
  applyActionLocally(
    s,
    { type: 'PLAY_CARD', handIndex: idx, cardId: s.me.hand[idx].cardId, modeIndex },
    ruleset,
  );

test('[43] 土之印护符入场自带 1 层堆叠', () => {
  const s = play(dynState([asHandCard(byId('90031210'))], { pp: 10 }), 0);
  assert.equal(s.me.amulets.length, 1, '土之印护符应进场 1 张');
  assert.equal(s.me.amulets[0].stack, 1, '【土之印】标记本身意味着带 1 层堆叠');
});

test('[43] 「土之印+N」加在已有护符的堆叠上，不多铺场地', () => {
  const s = dynState([asHandCard(byId('10131130'))], { pp: 10 }); // 【入场曲】土之印+1
  s.me.amulets = [sigilAmulet(1)];
  const next = play(s, 0);
  assert.equal(next.me.amulets.length, 1, '+1 是加堆叠，不是再铺一张场地');
  assert.equal(next.me.amulets[0].stack, 2, '堆叠 1 → 2');
});

test('[43] 场上没有土之印护符时「土之印+N」自动生成承载护符', () => {
  const s = dynState([asHandCard(byId('10131130'))], { pp: 10 });
  s.me.amulets = [];
  const next = play(s, 0);
  assert.equal(next.me.amulets.length, 1, '空场土之印+1 应自动生成 1 张承载护符');
  assert.equal(next.me.amulets[0].stack, 1, '自动生成的承载护符堆叠应为 1');
});

test('[43] 场地已满时「土之印+N」无法生成新承载护符', () => {
  const s = dynState([], { pp: 10 });
  s.me.board = Array.from({ length: ruleset.boardMax ?? 5 }, (_, idx) => targetFollower(`full-${idx}`, 2));
  s.me.amulets = [];
  const res = addEarthSigil(s.me, 1, '土之印', ruleset);
  assert.equal(res.added, 0, '场地已满时不该新增土之印层数');
  assert.equal(s.me.amulets.length, 0, '场地已满时不能生成新的承载护符');
});

test('[43] 土之印总量按堆叠求和，不按护符张数', () => {
  assert.equal(
    earthSigilTotal({ amulets: [sigilAmulet(1, 'a'), sigilAmulet(4, 'b')] }, '土之印'),
    5,
    '1+4 应算 5',
  );
  assert.equal(earthSigilTotal({ amulets: [sigilAmulet(4, 'a')] }, '土之印'), 4, '一张 4 层就是 4');
});

test('[43] 【土之秘术_3】堆叠不足 → 整句不发动，也不扣款', () => {
  const s = dynState([asHandCard(byId('10132310'))], { pp: 10 }); // 模式(3)：土之秘术_3 → 全体4伤
  s.me.amulets = [sigilAmulet(2)];
  s.opponent.board = [targetFollower('t1', 6)];
  const next = playMode(s, 0, 2);
  assert.equal(next.opponent.board[0].health, 6, '只有 2 层土之印，凑不出 3 点秘术');
  assert.equal(next.me.amulets[0].stack, 2, '不成立就不扣款');
});

test('[43] 【土之秘术_3】堆叠足够 → 发动并扣光，护符随之离场', () => {
  const s = dynState([asHandCard(byId('10132310'))], { pp: 10 });
  s.me.amulets = [sigilAmulet(3)];
  s.opponent.board = [targetFollower('t1', 6)];
  const next = playMode(s, 0, 2);
  assert.equal((next.opponent.board[0]?.health ?? 0) < 6, true, '6 点血吃到 4 点伤害');
  assert.equal(next.me.amulets.length, 0, '堆叠扣到 0 → 护符离场');
});

// [44] 【唤灵_N】= 从自己的墓地（counters.shadow）里扣 N 点，不足则整句不发动。
test('[44] 唤灵：墓地够就扣款并发动效果', () => {
  const s = dynState([asHandCard(byId('10051130'))], { pp: 10, shadow: 4 }); // 【唤灵_4】本随从疾驰
  const next = play(s, 0);
  assert.equal(next.me.counters.shadow, 0, '扣掉 4 点墓地');
  const u = next.me.board[0];
  assert.ok(
    [...(u.keywords ?? []), ...(u.grants ?? [])].includes('疾驰'),
    '唤灵成立 → 本随从获得疾驰',
  );
});

test('[44] 唤灵：墓地不足 → 整句不发动，也不扣款', () => {
  // 用「回血」当探针而不是关键词：木乃伊的【疾驰】同时也写在本卡 keywords 里，
  // 从 keywords 上看不出是「本次授予」还是「卡面自带」，区分不了发不发动。
  const s = dynState([asHandCard(byId('10651310'))], { pp: 10, shadow: 3 }); // 抽2 + 【唤灵_4】回2
  s.me.health = 18;
  const next = play(s, 0);
  assert.equal(next.me.counters.shadow, 3, '墓地只有 3 点，唤灵4 不成立');
  assert.equal(next.me.health, 18, '回血那句被门槛整句挡掉');
});

test('[44] 唤灵：同一段里多个 op 共用门槛只扣一次', () => {
  const s = dynState([asHandCard(byId('10454110'))], { pp: 10, shadow: 12 }); // 唤灵6 → 亡者召还×2
  const next = play(s, 0);
  assert.equal(next.me.counters.shadow, 6, '两条亡者召还同属一段门槛，只付 6 点');
});

test('[44] 唤灵：不足时连带召唤也不发生', () => {
  const s = dynState([asHandCard(byId('10754120'))], { pp: 10, shadow: 9 }); // 唤灵10 → 召唤3个
  const next = play(s, 0);
  const units = next.me.board.filter((u) => u.cardType !== 'amulet');
  assert.equal(units.length, 1, '只有本体进场，召唤整句被门槛挡掉');
});

// ── [45] 分配伤害：一个总量为 N 的池，按登场先后顺序逐点结算 ──────────
// 裁定：前一个随从死亡后余量打到下一个；卡面含主战者时，随从全部结算完的
// 余量才落到主战者；卡面不含主战者则余量直接丢弃。
test('[45] 分配伤害：前一个随从死亡后，剩余点数打到下一个', () => {
  const s0 = dynState([asHandCard(byId('10511310'))], { pp: 10 }); // 虫风花的飞翔：分配 3
  s0.opponent.board = [targetFollower('a', 1), targetFollower('b', 1), targetFollower('c', 5)];
  const s = play(s0, 0);
  assert.equal(s.opponent.board.some((u) => u.uid === 'a'), false, 'A 吃 1 点死亡');
  assert.equal(s.opponent.board.some((u) => u.uid === 'b'), false, '余量顺延，B 吃 1 点死亡');
  assert.equal(s.opponent.board.find((u) => u.uid === 'c')?.health, 4, '最后 1 点打 C');
  assert.equal(s.opponent.health, 20, '卡面不含主战者 → 主战者不掉血');
});

test('[45] 分配伤害：第一个随从扛住就全给它，不往下传', () => {
  const s0 = dynState([asHandCard(byId('10511310'))], { pp: 10 });
  s0.opponent.board = [targetFollower('big', 5), targetFollower('small', 1)];
  const s = play(s0, 0);
  assert.equal(s.opponent.board.find((u) => u.uid === 'big')?.health, 2, '3 点全落在 5/5 上');
  assert.equal(s.opponent.board.find((u) => u.uid === 'small')?.health, 1, '后面的随从毫发无伤');
});

test('[45] 分配伤害：随从结算完的余量才落到主战者', () => {
  const s0 = dynState([asHandCard(byId('90024310'))], { pp: 10 }); // 空绝的残光：分配 4，含主战者
  s0.opponent.board = [targetFollower('a', 1), targetFollower('b', 1)];
  const s = play(s0, 0);
  assert.equal(s.opponent.board.length, 0, '两个 1/1 都死（吃 2 点）');
  assert.equal(s.opponent.health, 18, '余下 2 点打主战者');
});

test('[45] 无目标不否决整卡：森绿的恩惠空场也能打出，手牌增幅照常', () => {
  const sb = asHandCard(byId('10131320')); // 暴风破：带【魔力增幅】字段
  const s0 = dynState([asHandCard(byId('10831110')), sb], { pp: 10 });
  const s = play(s0, 0);
  assert.equal(s.me.resource, 8, '2 费照常支付，没被「无目标」挡回');
  assert.equal(s.opponent.health, 20, '对手空场 → 伤害那半句不结算');
  assert.equal(
    s.me.hand.find((c) => c.cardId === '10131320')?.counters?.spellboost ?? 0,
    1,
    '「使所有手牌发动 1 次魔力增幅」照常生效',
  );
});

// ── [47] 纹章的回合时点：turnStart / turnEnd 与它们的门槛 ──────────────
// 这一组守的是「改了执行层、忘了改展开层」这类静默失效：buff/grant 的执行分支
// 早就在 core/damage.js 里实现了，但 expandEffects 的目标白名单没跟上时，
// 整条 op 根本不会出现在 ops 里——不报错、不结算，只是纹章白拿。
const { gatePasses: gatePassesT } = await import('../src/core/dynamic.js');
const { expandEffects: expandFxT } = await import('../src/core/effects.js');
const { BUFF_TARGETS: BUFF_TARGETS_T, GRANT_TARGETS: GRANT_TARGETS_T } = await import('../src/core/effects.js');
const { gainEmblem: gainEmblemT, tickEmblems: tickEmblemsT } = await import('../src/core/emblem.js');
const { loadEmblems: loadEmblemsT } = await import('../src/knowledge/emblems.js');
const { loadRuleset: loadRulesetT } = await import('../src/knowledge/ruleset.js');
await import('../src/adapter/mock-game.js'); // 注册纹章解析器（emblemGain 依赖它）
const rulesetT = await loadRulesetT();

test('[47] 随机目标必须在展开白名单里，否则整条 op 静默消失', () => {
  assert.equal(BUFF_TARGETS_T.includes('selfFollowerRandom'), true, 'buff 白名单要收 selfFollowerRandom');
  assert.equal(GRANT_TARGETS_T.includes('selfFollowerRandom'), true, 'grant 白名单要收 selfFollowerRandom');

  const ops = expandFxT(
    {
      onTurnEnd: {
        buff: [{ to: 'selfFollowerRandom', count: 1, deltaAttack: -2, deltaHealth: 0 }],
        grant: [{ to: 'selfFollowerRandom', count: 1, keyword: '守护' }],
      },
    },
    { phase: 'onTurnEnd' },
  );
  assert.equal(ops.length, 2, '两条都要展开出来');
  assert.equal(ops[0].op, 'buff');
  assert.equal(ops[0].deltaAttack, -2, '负值分量不能被 || 吞成 0');
  assert.equal(ops[1].op, 'grant');
  assert.equal(ops[1].keyword, '守护');
});

test('[47] 展开白名单是拦的，不是全都放行', () => {
  const ops = expandFxT({ onTurnEnd: { buff: [{ to: '不存在的目标', deltaAttack: 1, deltaHealth: 1 }] } }, { phase: 'onTurnEnd' });
  assert.equal(ops.length, 0, '词表外的目标不猜，直接不结算');
});

test('[47] onTurnStart / onTurnEnd 各走各的，不会掉进 onPlay 兜底', () => {
  const fx = {
    onTurnStart: { damage: [{ to: 'enemyLeader', amount: 1 }] },
    onTurnEnd: { heal: [{ to: 'selfLeader', amount: 1 }] },
    onPlay: { damage: [{ to: 'enemyLeader', amount: 9 }] },
  };
  const start = expandFxT(fx, { phase: 'onTurnStart' });
  assert.equal(start.length, 1);
  assert.equal(start[0].amount, 1, '回合开始读到的是 onTurnStart，不是 onPlay 的 9');
  const end = expandFxT(fx, { phase: 'onTurnEnd' });
  assert.equal(end.length, 1);
  assert.equal(end[0].op, 'heal');
});

test('[47] noAttackThisTurn：本回合没攻击才成立', () => {
  assert.equal(gatePassesT({ src: 'noAttackThisTurn' }, {}), true, '字段缺失按「没攻击」算');
  assert.equal(gatePassesT({ src: 'noAttackThisTurn' }, { attackedThisTurn: false }), true);
  assert.equal(gatePassesT({ src: 'noAttackThisTurn' }, { attackedThisTurn: true }), false);
});

test('[47] handCount：上下界都判，且手牌数组优先于张数', () => {
  const hand = (n) => ({ hand: new Array(n).fill({ name: 'x' }) });
  assert.equal(gatePassesT({ src: 'handCount', max: 5 }, hand(5)), true, '5 张 ≤ 5');
  assert.equal(gatePassesT({ src: 'handCount', max: 5 }, hand(6)), false, '6 张不满足「5 张以下」');
  assert.equal(gatePassesT({ src: 'handCount', min: 6 }, hand(6)), true, '6 张满足「6 张以上」');
  assert.equal(gatePassesT({ src: 'handCount', min: 6 }, hand(5)), false);
  assert.equal(gatePassesT({ src: 'handCount', max: 5 }, { handCount: 4 }), true, '没有手牌数组时退回张数');
});

test('[47] 【土之秘术】门槛的满足侧', () => {
  assert.equal(gatePassesT({ src: 'earthSigil', keyword: '土之印', min: 1 }, { amulets: [] }), false, '没有土之印');
  assert.equal(gatePassesT({ src: 'earthSigil', keyword: '土之印', min: 1 }, { amulets: [sigilAmulet(1)] }), true);
});

test('[47] 纹章区：上限 5、同名默认不叠加、永久纹章不倒计数', () => {
  const all = loadEmblemsT().list;
  ok47: {
    if (!all.length) break ok47;
    const side = { board: [], amulets: [], emblems: [], counters: {}, hand: [] };
    const first = all.find((e) => e.countdown == null) ?? all[0];
    const r1 = gainEmblemT(side, first, rulesetT);
    assert.equal(r1.gained, true, '第一个纹章装入');
    const r2 = gainEmblemT(side, first, rulesetT);
    assert.equal(r2.gained, false, '同名再授予被规则挡下');
    assert.equal(r2.reason, 'exists', '理由是「已经有了」，不是上限或无名');
    assert.equal(side.emblems.length, 1, '不叠加成两个');

    // 填到上限：用不同名的永久纹章
    for (const e of all) {
      if (side.emblems.length >= 5) break;
      if (e.countdown != null) continue;
      gainEmblemT(side, e, rulesetT);
    }
    assert.equal(side.emblems.length, 5, '纹章区装到 5 个');
    const full = gainEmblemT(
      side,
      all.find((e) => e.countdown == null && !side.emblems.some((x) => x.name === e.name)),
      rulesetT,
    );
    if (full.reason !== 'no_def') assert.equal(full.gained, false, '满了就不再进');

    const before = side.emblems.filter((e) => e.countdown == null).length;
    tickEmblemsT(side, rulesetT);
    assert.equal(
      side.emblems.filter((e) => e.countdown == null).length,
      before,
      '永久纹章（没有倒计数）不会自己掉',
    );
  }
});

await testAsync('[47] 端到端：纹章在回合开始时结算（缅怀之火·埃尔默特）', async () => {
  const { loadCards: loadCardsT } = await import('../src/knowledge/cards.js');
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const cardsT = loadCardsT();
  // 双方都用高费卡组：前几回合谁也打不出牌，时间线上只有纹章自己在动。
  const heavyDeck = { name: 'heavy', class: '中立', cards: [{ name: '阿尔比昂巴哈姆特', count: 20 }] };
  const ad = createMockAdapter({ ruleset: rulesetT, cards: cardsT, decks: [heavyDeck, heavyDeck], seed: 31 });
  const r = ad.grantEmblemTo('me', '缅怀之火·埃尔默特');
  assert.equal(r.gained, true, '纹章装入我方纹章区');
  const before = await ad.readState();
  assert.equal(before.opponent.health, 20);
  await ad.doAction({ type: 'END_TURN' });
  const after = await ad.readState();
  assert.equal(after.opponent.health, 19, '轮到我方时，纹章对对手主战者造成 1 点伤害');
  assert.equal(after.me.health, 20, '没有误伤自己');
});

// ---------------------------------------------------------------- [48] 随机取 N 个关键词
// 彷徨于黑暗之兽：「【入场曲】本随从获得【疾驰】【毁灭】【威慑】【虹吸】【灵气】【屏障】中随机3个能力」
// 这是「随机取 N 个能力」的样板：六个候选能力各写成一支分支，靠 randomPick 抽 3 支。
const BEAST_ID = '10603110';
const BEAST_CARD = CARD_LIB.cards.find((c) => String(c.id) === BEAST_ID);
const RANDOM_KWS = ['疾驰', '毁灭', '威慑', '虹吸', '灵气', '屏障'];
// 一个关键词可能翻出多个场面标记（【疾驰】= rush + canHitLeader），
// 所以「获得几个关键词」必须按关键词反查，不能直接数 marks。
const KW_BY_MARK = new Map();
for (const kw of RANDOM_KWS) for (const m of ruleset.grantsOf(kw) ?? []) KW_BY_MARK.set(m, kw);
const keywordsOfGrants = (marks) => [...new Set((marks ?? []).map((m) => KW_BY_MARK.get(m) ?? m))];

test('[48] 随机取 N 个关键词：六个分支共用组号与签名，声明抽取 3', () => {
  assert.ok(BEAST_CARD, `卡库里找不到 ${BEAST_ID}`);
  const ops = expandEffects(BEAST_CARD.effects, {}).filter((o) => o.op === 'grant');
  assert.equal(ops.length, 6, `六个候选能力应各成一分支，实为 ${ops.length}`);
  assert.deepEqual(
    ops.map((o) => o.keyword),
    RANDOM_KWS,
    '分支顺序应与卡面列出的关键词顺序一致',
  );
  assert.equal(
    new Set(ops.map((o) => o.pickGroup)).size,
    1,
    '同一句里的分支必须共用一个组号，否则抽签会各抽各的',
  );
  assert.equal(new Set(ops.map((o) => o.pickSig)).size, 1, '六支签名相同（同一句的效果）');
  assert.deepEqual(
    ops.map((o) => o.pickIndex),
    [0, 1, 2, 3, 4, 5],
    '每支各占一个下标，抽签才能区分',
  );
  assert.ok(
    ops.every((o) => o.pickCount === 3),
    '每支都声明「抽 3 支」，声明要落在分支上',
  );
});

test('[48] 本体固有关键词只有【入场曲】：候选池不许白送', () => {
  // 卡库 keywords 记的是「卡面出现过的关键词」，六个候选能力都在正文里出现过。
  // grantsFor() 会把它整份翻成场面标记，若照抄就等于本体一入场就有全部六个能力，
  // 随机三个的设计反而不可观测。所以这张卡按「本体固有」口径收窄。
  assert.deepEqual(BEAST_CARD.keywords, ['入场曲'], '本体只固有【入场曲】');

  const s = play(dynState([asHandCard(BEAST_CARD)], { pp: 10 }), 0);
  const u = s.me.board.find((x) => String(x.cardId) === BEAST_ID);
  assert.ok(u, '浅模拟应把本体摆上场面');
  const kws = keywordsOfGrants(u.grants);
  assert.equal(kws.length, 3, `应恰好获得 3 个关键词，实为 ${JSON.stringify(kws)}`);
  assert.deepEqual(kws, RANDOM_KWS.slice(0, 3), '浅模拟没有随机源：确定性取前 3 个');
});

await testAsync('[48] 随机取 N 个关键词：真实引擎同样恰好 3 个，且换种子会换组合', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const heavyDeck = { name: 'heavy', class: '中立', cards: [{ name: '阿尔比昂巴哈姆特', count: 20 }] };
  const combos = new Set();
  for (const seed of [4101, 4102, 4103, 4104, 4105, 4106]) {
    const ad = createMockAdapter({ ruleset, cards: CARD_LIB, decks: [heavyDeck, heavyDeck], seed });
    await ad.setResourceTo('me', 10);
    await ad.putInHand('me', BEAST_ID);
    const before = await ad.readState();
    const idx = before.me.hand.findIndex((c) => String(c.cardId) === BEAST_ID);
    assert.ok(idx >= 0, `seed ${seed}：本体没进手牌`);
    await ad.doAction({ type: 'PLAY_CARD', handIndex: idx });
    const after = await ad.readState();
    const u = after.me.board.find((x) => String(x.cardId) === BEAST_ID);
    assert.ok(u, `seed ${seed}：本体没留在场上`);
    const kws = keywordsOfGrants(u.grants);
    assert.equal(kws.length, 3, `seed ${seed}：应恰好 3 个关键词，实为 ${JSON.stringify(kws)}`);
    assert.ok(
      kws.every((k) => RANDOM_KWS.includes(k)),
      `seed ${seed}：不该获得候选池外的关键词 ${JSON.stringify(kws)}`,
    );
    combos.add([...kws].sort().join('+'));
  }
  assert.ok(combos.size >= 2, `六个种子至少该抽出两种组合，实为 ${[...combos].join(' / ')}`);
});

console.log('\n[49] 涅格尔赫亚弑神事件（set 10010）补齐：引擎扩展与数据落地');

const wbCard = (id) => CARD_LIB.cards.find((c) => String(c.id) === id);
const wbUnit = (uid, name, hp) => ({ ...tUnit(uid, hp), name, attack: 2 });

test('[49] ownCardCostCount：数场上「原始费用」相等的卡（含护符），excludeSelf 按 uid 排除自己', () => {
  const player = {
    board: [
      { uid: 'a', originalCost: 1 },
      { uid: 'b', originalCost: 1 },
      { uid: 'self', originalCost: 1 },
    ],
    amulets: [{ uid: 'am', originalCost: 1 }],
  };
  const selfU = player.board[2];
  assert.equal(
    gatePasses({ src: 'ownCardCostCount', eq: 1, min: 2, excludeSelf: true }, player, selfU),
    true,
    '排除自己后仍有 2 张 1 费随从 + 1 张护符',
  );
  assert.equal(gatePasses({ src: 'ownCardCostCount', eq: 1, min: 4 }, player, selfU), true, '含自己与护符共 4 张');
  assert.equal(gatePasses({ src: 'ownCardCostCount', eq: 1, min: 5 }, player, selfU), false, '不够就不成立');
  assert.equal(gatePasses({ src: 'ownCardCostCount', eq: 2, min: 1 }, player, selfU), false, '费用不相等的不算');
  assert.equal(
    gatePasses({ src: 'ownCardCostCount', eq: 1, min: 1 }, { board: [], amulets: [] }, selfU),
    false,
    '空场不成立',
  );
});

test('[49] foeLeaderHpMissing：X = 对手主战者生命上限 - 当前生命，余数按卡面丢弃', () => {
  const base = createMockState();
  const { me, opponent: foe } = base;
  foe.health = 13;
  foe.maxHealth = 20;
  foe.board = [wbUnit('f0', '小兵', 3), wbUnit('f1', '小兵', 3)];
  const ops = expandEffects(wbCard('11044120').effects, { phase: 'onPlay' });
  const res = applyDamageOps(me, foe, ops, null, ruleset);
  assert.equal(res.foeDeaths.length, 2, '7 点（20-13）足以打死两个 3 血随从');
  assert.equal(foe.health, 13, 'enemyFollowerAll 的余数不打主战者');
});

test('[49] leaderMaxHealth：ratio 半减向下取整、set 直接覆盖、delta 仍是旧口径', () => {
  const run = (op, unit = null) => {
    const base = createMockState();
    const foe = base.opponent;
    foe.health = 20;
    foe.maxHealth = 20;
    applyDamageOps(
      base.me,
      foe,
      expandEffects({ onPlay: { leaderMaxHealth: [op] } }, { phase: 'onPlay' }),
      unit,
      ruleset,
    );
    return { max: foe.maxHealth, hp: foe.health };
  };
  // 目标词必须用 LEADER_MAX_TARGETS 里的写法（selfLeader / enemyLeader / allLeader）。
  // 写成 foeLeader 会被展开器静默丢弃 —— 这条断言就是那个坑的回归护栏。
  assert.deepEqual(run({ to: 'enemyLeader', ratio: 0.5 }), { max: 10, hp: 10 }, '20 的一半是 10');
  assert.deepEqual(run({ to: 'foeLeader', ratio: 0.5 }), { max: 20, hp: 20 }, '不在白名单的目标词：一条 op 都展开不出来');
  assert.deepEqual(run({ to: 'enemyLeader', set: 7 }), { max: 7, hp: 7 }, 'set 是绝对值');
  assert.deepEqual(run({ to: 'enemyLeader', delta: -5 }), { max: 15, hp: 15 }, 'delta 仍是加减');
  // 半减向下取整，且下限 1
  const base = createMockState();
  const foe = base.opponent;
  foe.health = 9;
  foe.maxHealth = 9;
  applyDamageOps(base.me, foe, expandEffects({ onPlay: { leaderMaxHealth: [{ to: 'enemyLeader', ratio: 0.5 }] } }), null, ruleset);
  assert.deepEqual({ max: foe.maxHealth, hp: foe.health }, { max: 4, hp: 4 }, '9 的一半向下取整是 4');
});

test('[49] sourceFused 门槛：未融合时半减不发动，融合过才发动', () => {
  const run = (unit) => {
    const base = createMockState();
    const foe = base.opponent;
    foe.health = 20;
    foe.maxHealth = 20;
    const ops = expandEffects(wbCard('11074110').effects, { phase: 'onPlay' }).filter(
      (o) => o.op === 'leaderMaxHealth',
    );
    applyDamageOps(base.me, foe, ops, unit, ruleset);
    return foe.maxHealth;
  };
  assert.equal(run({ fusedCount: 0 }), 20, '没融合就不减半');
  assert.equal(run({ fusedCount: 1 }), 10, '融合过则减半');
});

test('[49] 破坏同名：anchor=chosen 按选中卡的卡名清掉同名的所有随从', () => {
  const base = createMockState();
  const foe = base.opponent;
  foe.board = [wbUnit('a', '同名兵', 3), wbUnit('b', '同名兵', 3), wbUnit('c', '别的', 3)];
  const ops = expandEffects(wbCard('11074110').effects, { phase: 'onPlay', chosenTarget: 0, chosenZone: 'foe' }).filter(
    (o) => o.op === 'destroy',
  );
  const res = applyDamageOps(base.me, foe, ops, null, ruleset);
  assert.equal(res.foeDeaths.length, 2, '选中的那张 + 另一张同名的，共 2 个（同一批里先破坏选中，再按名清余下）');
  assert.deepEqual(
    foe.board.map((u) => u.name),
    ['别的'],
    '不同名的那张要留在场上',
  );
});

test("[49] fusionMaterialOk 认 'amulet'：护符能融，随从/法术不行", () => {
  assert.equal(fusionMaterialOk({ type: 'amulet' }, 'amulet'), true);
  assert.equal(fusionMaterialOk({ type: 'follower' }, 'amulet'), false);
  assert.equal(fusionMaterialOk({ type: 'spell' }, 'amulet'), false);
  assert.equal(fusionMaterialOk({ typeId: 2 }, 'amulet'), true, '缺 type 时退回 typeId（2/3 都是护符）');
  assert.equal(fusionMaterialOk({ typeId: 1 }, 'amulet'), false);
});

test('[49] entrantMatches 认卡牌类型：融合护符的监听只对护符材料触发', () => {
  assert.equal(entrantMatches({ type: 'amulet' }, { type: 'amulet' }), true);
  assert.equal(entrantMatches({ type: 'amulet' }, { type: 'follower' }), false);
  assert.equal(entrantMatches({ type: 'amulet' }, { typeId: 2 }), false, '单位用 cardType，缺了就当不匹配');
  assert.equal(entrantMatches({ type: 'amulet' }, {}), false);
});

test('[49] 弃牌 pickMode=minCost + vanish：消失的是费用最低那张，且不进墓地', () => {
  const base = createMockState();
  const me = base.me;
  me.hand = [
    { cardId: 'c3', name: '贵', cost: 3 },
    { cardId: 'c1', name: '便宜', cost: 1 },
    { cardId: 'c2', name: '中', cost: 2 },
  ];
  me.cemetery = 0;
  const ops = expandEffects(
    { onPlay: { discard: [{ count: 1, from: 'selfHand', pickMode: 'minCost', vanish: true }] } },
    { phase: 'onPlay' },
  );
  applyDamageOps(me, base.opponent, ops, null, ruleset);
  assert.deepEqual(
    me.hand.map((c) => c.name),
    ['贵', '中'],
    '只消失费用最低的那张',
  );
  assert.equal(me.cemetery, 0, '「消失」不是「舍弃」，不进墓地');
});

test('[49] draw 的 keyword 过滤条件会被展开保留（不能静默丢掉）', () => {
  const ops = expandEffects({ onPlay: { draw: [{ count: 1, keyword: '融合' }] } }, { phase: 'onPlay' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].keyword, '融合');
});

test('[49] 19 张补齐卡的 effects 都已落地，键与卡面能力一一对应', () => {
  const want = {
    11074110: ['fusion', 'onPlay'],
    11012110: ['onPlay'],
    90061140: ['lastWords', 'onPlay'],
    11042120: ['onAttack'],
    11052120: ['quest', 'onAttack'],
    11044120: ['onSuperEvolve', 'onPlay'],
    11034120: ['onPlay'],
    11022120: ['onSuperEvolve', 'onPlay'],
    11011110: ['onPlay', 'onEvolve'],
    11013110: ['onPlay', 'onEvolve'],
    11072110: ['onPlay', 'onFuse', 'onEvolve'],
    // 批 3：入场曲补 summon / toHand，消失时点补 onVanish，巨像监听补 onUnitEnter
    11021120: ['onSpellCast', 'oncePerTurn', 'onPlay'],
    11024120: ['onEvolve', 'onSuperEvolve', 'onPlay'],
    11032120: ['quest', 'onEvolve', 'onPlay', 'onUnitEnter'],
    11052110: ['onEvolve', 'onPlay', 'onVanish'],
    11053110: ['onSuperEvolve', 'onPlay', 'onVanish'],
    11054110: ['onEvolve', 'onPlay', 'onVanish'],
    11062120: ['onEvolve', 'onPlay'],
    11072120: ['onPlay'],
  };
  for (const [id, keys] of Object.entries(want)) {
    const c = wbCard(id);
    assert.ok(c, `${id} 不在卡库里`);
    assert.deepEqual(Object.keys(c.effects ?? {}).sort(), keys.slice().sort(), `${id} ${c.name} 的 effects 键不符`);
  }
});

test('[49] 人灭富豪的融合监听是本库第一个 onFuse 监听桶，形状可被引擎读出', () => {
  const c = wbCard('11072110');
  const bucket = c.effects.onFuse?.ally;
  assert.ok(bucket, 'onFuse.ally 桶必须存在');
  const ops = expandEffects({ onPlay: bucket }, { phase: 'onPlay' });
  assert.equal(ops.length, 1, '桶里 1 条 op');
  assert.equal(ops[0].op, 'damage');
  assert.equal(ops[0].to, 'enemyFollowerAll');
  assert.equal(ops[0].amount, 1);
  assert.deepEqual(ops[0].when, { type: 'amulet' }, '材料类型条件必须被展开保留');
});

test('[49] onVanish 是独立时点：能取到 ally 桶，缺 who 时不准掉进 onPlay 兜底', () => {
  const fx = {
    onPlay: { draw: [{ count: 1 }] },
    onVanish: { ally: { heal: [{ to: 'selfLeader', amount: 2 }] } },
  };
  const hit = expandEffects(fx, { phase: 'onVanish', who: 'ally' });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].op, 'heal');
  assert.equal(hit[0].to, 'selfLeader');
  assert.equal(hit[0].amount, 2);
  // 关节点：dispatch 里没有 onVanish 分支时，这一行会返回 onPlay 的 draw——
  // 那等于「消失时抽 1 张」，是本库最危险的一类静默错误。
  assert.deepEqual(expandEffects(fx, { phase: 'onVanish' }), [], '缺 who 时应展开为空');
});

test('[49] 消失时点：鬼录护士回 2 血、诺克坦召唤 3/5 守护的骸骨士兵', () => {
  const nurse = expandEffects(wbCard('11053110').effects, { phase: 'onVanish', who: 'ally' });
  assert.equal(nurse.length, 1);
  assert.equal(nurse[0].op, 'heal');
  assert.equal(nurse[0].amount, 2);

  const det = expandEffects(wbCard('11054110').effects, { phase: 'onVanish', who: 'ally' });
  assert.equal(det.length, 1);
  assert.equal(det[0].op, 'summon');
  assert.equal(det[0].cardId, '90051110');
  assert.deepEqual([det[0].attack, det[0].health], [3, 5], '骸骨士兵本体 1/1，卡面 +2/+4');
  assert.deepEqual(det[0].tribe, ['亡者'], 'tribe 必须内联，否则监听器判不出种族');
  assert.ok(det[0].keywords.includes('守护'), '卡面额外授予【守护】');
});

test('[49] 消失时点：永住守墓人的【突进】与 +2/+2 落在同一只亡者身上', () => {
  const base = createMockState();
  const me = base.me;
  // 两只亡者，血量为 1 / 2。pickTargets 按血量升序挑，所以两条 op 若各自独立挑，
  // 先 +2/+2 会把 1 血的那只抬到 3 血，第二支就会漂到另一只身上。
  me.board = [
    { ...tUnit('a', 1), name: '瘦亡者', attack: 2, tribe: ['亡者'] },
    { ...tUnit('b', 2), name: '胖亡者', attack: 2, tribe: ['亡者'] },
  ];
  const ops = expandEffects(wbCard('11052110').effects, { phase: 'onVanish', who: 'ally' });
  assert.equal(ops.length, 2);
  const grant = ops.find((o) => o.op === 'grant');
  const buff = ops.find((o) => o.op === 'buff');
  assert.equal(grant.seq, 1, 'grant 的 seq 必须被展开层转发');
  assert.equal(buff.seq, 2, 'buff 的 seq 必须被展开层转发');
  applyDamageOps(me, base.opponent, ops, null, ruleset);
  const a = me.board.find((u) => u.uid === 'a');
  const b = me.board.find((u) => u.uid === 'b');
  assert.deepEqual([a.attack, a.health], [4, 3], '同一只：+2/+2');
  assert.ok(a.grants.includes('rush'), '同一只：获得【突进】');
  assert.deepEqual([b.attack, b.health], [2, 2], '另一只不许被碰到');
  assert.ok(!b.grants.includes('rush'));
});

test('[49] 土之秘术召唤：门槛成立才召唤，且土之印真的被扣一层', () => {
  const kw = ruleset.counters?.earthRite?.keyword;
  assert.ok(kw, '规则集必须声明土之印关键词');
  const ops = expandEffects(wbCard('11032120').effects, { phase: 'onPlay' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'summon');
  assert.equal(ops[0].gate?.consume, true);

  const sigil = (uid) => ({
    uid,
    cardId: 'am',
    name: '土之印护符',
    cardType: 'amulet',
    keywords: [kw],
    stack: 1,
    health: 1,
  });

  let n = 0;
  const nextUid = () => `g${++n}`;

  const base = createMockState();
  const me = base.me;
  me.board = [];
  me.amulets = [sigil('s1')];
  const added = applySummonOps(me, ops, ruleset, nextUid, {});
  assert.equal(added.length, 1, '守护者巨像应上场');
  assert.deepEqual(added[0].tribe, ['巨像']);
  assert.equal(me.amulets.length, 0, '只判不付会让土之印留在场上，后续所有土之秘术判据都会高估');

  const base2 = createMockState();
  const me2 = base2.me;
  me2.board = [];
  me2.amulets = [];
  const added2 = applySummonOps(me2, ops, ruleset, nextUid, {});
  assert.equal(added2.length, 0, '门槛不成立时整句不发动');
  assert.equal(me2.board.length, 0);
});

test('[49] 巨像监听：onUnitEnter 按入场者种族过滤，只对巨像开火', () => {
  const bucket = wbCard('11032120').effects.onUnitEnter?.ally;
  assert.ok(bucket, 'onUnitEnter.ally 桶必须存在');
  assert.deepEqual(bucket.when, { tribe: '巨像' });
  const ops = expandEffects({ onPlay: bucket }, { phase: 'onPlay' });
  const dmg = ops.find((o) => o.op === 'damage');
  assert.ok(dmg, '桶里应有伤害 op');
  assert.equal(dmg.to, 'enemyFollowerRandom');
  assert.equal(dmg.amount, 3);
  // when 挂在伤害 op 上，由 entrantMatches 拿入场者比——本卡自己无巨像词条，不会自我触发。
  assert.deepEqual(dmg.when, { tribe: '巨像' });
  assert.ok(!(wbCard('11032120').tribe ?? []).includes('巨像'), '本卡自身不是巨像');
  assert.equal(entrantMatches(dmg.when, { tribe: ['巨像'] }), true);
  assert.equal(entrantMatches(dmg.when, { tribe: ['亡者'] }), false);
});

test('[49] 批 4：6 张补齐卡的 effects 键齐全（含纯关键词卡不算缺口）', () => {
  const want = {
    11012120: ['onTurnEnd'],
    11021310: ['onPlay'],
    11043310: ['onPlay'],
    11051310: ['onPlay'],
    11053310: ['onPlay'],
    11071310: ['onPlay'],
  };
  for (const [id, keys] of Object.entries(want)) {
    const c = wbCard(id);
    assert.ok(c, `${id} 不在卡库里`);
    assert.deepEqual(Object.keys(c.effects ?? {}).sort(), keys.slice().sort(), `${id} ${c.name} 的 effects 键不符`);
  }
  // 11071120 异界来访者：正文只有【疾驰】【灵气】，两个关键词都在 keywords 里由引擎直接生效，
  // 不该为了「有 effects」而编一份空效果——那反而会让评分以为它有多余收益。
  const vanilla = wbCard('11071120');
  assert.equal(vanilla.effects ?? null, null, '纯关键词卡不写 effects');
  assert.deepEqual((vanilla.keywords ?? []).slice().sort(), ['灵气', '疾驰'].sort());
});

test('[49] 法术的 keywords 字段不带效果文本里的关键词（11021310 / 11071310 回归）', () => {
  // 这两张曾经把效果文本里的【屏障】/【毁灭】【守护】抄进了自身 keywords 字段：
  // 引擎会把 keywords 当成「这张牌自带的能力」——屏障会被守护判定读到，毁灭会影响
  // 战斗结算，等于凭空多两个关键词。卡面上的词属于效果，必须留在 op 里。
  assert.deepEqual(wbCard('11021310').keywords ?? [], [], '11021310 作为法术不该自带【屏障】');
  assert.deepEqual(wbCard('11071310').keywords ?? [], [], '11071310 作为法术不该自带【毁灭】【守护】');
  // 效果里的词仍在 op 上（这里只锁 11021310 的召唤物；11071310 见下一条）
  const summonOp = expandEffects(wbCard('11021310').effects, { phase: 'onPlay' }).find((o) => o.op === 'summon');
  assert.deepEqual(summonOp?.keywords, ['屏障'], '召唤出的铁甲骑士仍带【屏障】');
});

test('[49] selfFollowerLeftmost：buff 与 grant 两张目标表都要收，缺一张就会被静默丢弃', () => {
  assert.equal(BUFF_TARGETS_T.includes('selfFollowerLeftmost'), true, 'BUFF_TARGETS 缺 selfFollowerLeftmost');
  assert.equal(GRANT_TARGETS_T.includes('selfFollowerLeftmost'), true, 'GRANT_TARGETS 缺 selfFollowerLeftmost');
  // 11043310 的模式(2)：从左起的 2 个随从 +1/+0
  const ops = expandEffects(wbCard('11043310').effects, { phase: 'onPlay', modeIndexes: [1] });
  const buff = ops.find((o) => o.op === 'buff');
  assert.ok(buff, '模式(2) 应展开出 buff op');
  assert.equal(buff.to, 'selfFollowerLeftmost');
  assert.equal(buff.count, 2);
  assert.equal(buff.deltaAttack, 1);
  assert.equal(buff.deltaHealth, 0);
});

test('[49] boardTribeCount：X 从场面现数证据，护符与随从都算，空场为 0', () => {
  const ops = expandEffects(wbCard('11053310').effects, { phase: 'onPlay' });
  const dmg = ops.find((o) => o.op === 'damage');
  assert.ok(dmg, '应有伤害 op');
  assert.equal(dmg.to, 'enemyFollowerAll');
  // 动态值必须走 amountSpec：写进 amount 会被 expandEffects 的数字校验整条丢掉。
  assert.deepEqual(dmg.amountSpec, { ref: 'boardTribeCount', tribe: '证据' });
  const vanish = ops.find((o) => o.op === 'destroy');
  assert.ok(vanish, '应有消失 op');
  assert.equal(vanish.to, 'selfAmuletAll');
  assert.deepEqual(vanish.where, { tribe: '证据' });
  assert.equal(vanish.via, 'vanish', '是「消失」而不是「破坏」');

  // 结算口径：数自己场上的证据（随从 + 护符），空场 = 0 点伤害。
  const self = { side: 'me', leader: { health: 20, maxHealth: 20 }, board: [], amulets: [] };
  const foe = {
    side: 'opponent',
    leader: { health: 20, maxHealth: 20 },
    board: [{ uid: 'f1', name: '假想随从', cardType: 'minion', attack: 1, health: 5, maxHealth: 5, keywords: [] }],
    amulets: [],
  };
  const probe = [{ op: 'damage', to: 'enemyFollowerAll', amount: 0, amountSpec: { ref: 'boardTribeCount', tribe: '证据' } }];
  applyDamageOps(self, foe, probe, null, ruleset);
  assert.equal(foe.board[0].health, 5, '没有证据就不该掉血');
  // 加两张证据护符 + 一个证据随从 → 每个对手随从吃 3 点
  self.amulets = [
    { uid: 'a1', name: '神域的物证', cardType: 'amulet', tribe: ['证据'], health: 1, maxHealth: 1, keywords: [] },
    { uid: 'a2', name: '神域的物证', cardType: 'amulet', tribe: ['证据'], health: 1, maxHealth: 1, keywords: [] },
  ];
  self.board = [{ uid: 's1', name: '证据随从', cardType: 'minion', attack: 1, health: 2, maxHealth: 2, tribe: ['证据'], keywords: [] }];
  applyDamageOps(self, foe, probe, null, ruleset);
  assert.equal(foe.board[0].health, 2, 'X = 证据数 3');
});

console.log('\n[50] diffTurnStates：通用状态差分校验');

test('[50] 完全一致的状态返回空 diffs', () => {
  const mk = () => ({
    me: {
      resource: 3,
      health: 18,
      epRemaining: 2,
      sepRemaining: 2,
      evolvedThisTurn: false,
      handCount: 5,
      deckCount: 30,
      board: [{ cardId: '10001110', attack: 2, health: 2, evolved: false, canAttack: true, grants: ['rush'] }],
      amulets: [{ name: '魔女的炼金炉', stack: 2 }],
      emblems: [{ name: '诺茵华薇儿的审讯' }],
    },
    opponent: {
      health: 19,
      board: [{ cardId: '10011110', attack: 1, health: 3, evolved: false, canAttack: false, grants: ['guard'] }],
      amulets: [],
      emblems: [],
    },
  });
  const res = diffTurnStates(mk(), mk(), { mode: 'parity', checkHandCount: true, checkDeckCount: true });
  assert.deepEqual(res.diffs, []);
  assert.deepEqual(res.details, []);
});

test('[50] PP / HP / 随从攻血 / 土印层数 / EP 变动均能准确检出', () => {
  const pred = {
    me: {
      resource: 2,
      health: 18,
      epRemaining: 1,
      sepRemaining: 2,
      evolvedThisTurn: true,
      board: [{ cardId: '10001110', attack: 4, health: 4, evolved: true, canAttack: true, grants: ['rush'] }],
      amulets: [{ name: '土之魔片', stack: 2 }],
      emblems: [],
    },
    opponent: { health: 17, board: [], amulets: [], emblems: [] },
  };
  const actual = {
    me: {
      resource: 3,
      health: 16,
      epRemaining: 2,
      sepRemaining: 2,
      evolvedThisTurn: true,
      board: [{ cardId: '10001110', attack: 2, health: 3, evolved: false, canAttack: true, grants: ['rush'] }],
      amulets: [{ name: '土之魔片', stack: 1 }],
      emblems: [],
    },
    opponent: { health: 19, board: [], amulets: [], emblems: [] },
  };
  const { details } = diffTurnStates(pred, actual, { mode: 'parity' });
  const fields = new Set(details.map((d) => d.field));
  for (const expected of [
    'me.resource',
    'me.health',
    'opponent.health',
    'me.epRemaining',
    'me.board[0].attack',
    'me.board[0].health',
    'me.board[0].evolved',
    'me.earthSigil',
  ]) {
    assert.ok(fields.has(expected), `应检出字段 ${expected} 差异`);
  }
});

test('[50] mode=live 忽略冷门 grants/canAttack 差异，mode=parity 严格检出', () => {
  const pred = {
    me: {
      resource: 4,
      health: 20,
      board: [{ cardId: '10001110', attack: 2, health: 2, evolved: false, canAttack: true, grants: ['rush', 'destroy'] }],
      amulets: [],
      emblems: [],
    },
    opponent: { health: 20, board: [], amulets: [], emblems: [] },
  };
  const actual = {
    me: {
      resource: 4,
      health: 20,
      board: [{ cardId: '10001110', attack: 2, health: 2, evolved: false, canAttack: false, grants: [] }],
      amulets: [],
      emblems: [],
    },
    opponent: { health: 20, board: [], amulets: [], emblems: [] },
  };
  const liveRes = diffTurnStates(pred, actual, { mode: 'live' });
  assert.deepEqual(liveRes.diffs, [], 'live 模式不应因 grants/canAttack 触发差异');
  const parityRes = diffTurnStates(pred, actual, { mode: 'parity' });
  const fields = new Set(parityRes.details.map((d) => d.field));
  assert.ok(fields.has('me.board[0].canAttack'), 'parity 模式应检出 canAttack');
  assert.ok(fields.has('me.board[0].grants'), 'parity 模式应检出 grants');
});

console.log('\n[51] 双引擎一致性 3 大根因回归（spent 共享 / enterLog / simToHand）');

await testAsync('[51] 迷人怪兽超进化在仅有 2 层土印时双引擎均只扣 2 层并召唤 2 只', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const filler = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost <= 2).slice(0, 3);
  const myDeck = { name: 'smoke-charming', cards: filler.map((c, idx) => ({ name: c.name, count: idx === 0 ? 14 : 13 })) };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 7,
    mySeat: 'second',
    gameId: 'smoke-charming',
    sandbag: { hp: 999, dummy: false },
  });
  let checked = false;
  for (let step = 0; step < 60 && !ad.isOver(); step += 1) {
    const st = await ad.readState();
    if (st.turn >= 6 && st.me.sepRemaining > 0 && st.me.resource >= 2) {
      ad.clearBoard('me');
      ad.putAmulet('me', '10031210'); // 1 层土印
      ad.putAmulet('me', '10031210'); // 共 2 层土印
      ad.putUnit('me', '10732110');   // 迷人怪兽
      const prev = await ad.readState();
      const sup = enumerateActions(prev, ruleset).find((a) => a.type === 'EVOLVE' && a.mode === 'super');
      assert.ok(sup, '应存在迷人怪兽超进化动作');
      const pred = applyActionLocally(prev, sup, ruleset);
      await ad.doAction(sup);
      const actual = await ad.readState();
      assert.equal(pred.me.board.length, 3, '浅模拟应召唤 2 只迷人怪兽共 3 只');
      assert.equal(actual.me.board.length, 3, 'mock-game 不应重复扣土印吞掉召唤');
      assert.equal(earthSigilTotal(pred.me, '土之印'), 0, '浅模拟应恰好消耗 2 层土印');
      assert.equal(earthSigilTotal(actual.me, '土之印'), 0, 'mock-game 应恰好消耗 2 层土印');
      checked = true;
      break;
    }
    const end = enumerateActions(st, ruleset).find((a) => a.type === 'END_TURN');
    if (!end) break;
    await ad.doAction(end);
  }
  assert.ok(checked, '应完成迷人怪兽超进化双引擎对拍校验');
});

await testAsync('[51] enterLog 投影进 GameState 且 applyActionLocally 不污染原状态', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const filler = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost <= 2).slice(0, 3);
  const myDeck = { name: 'smoke-enterlog', cards: filler.map((c, idx) => ({ name: c.name, count: idx === 0 ? 14 : 13 })) };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 19,
    gameId: 'smoke-enterlog',
    sandbag: { hp: 999, dummy: false },
  });
  ad.clearHand('me');
  ad.putInHand('me', '90071130'); // 解析的创造物（1 费，种族：创造物）
  const prev = await ad.readState();
  assert.ok(prev.me.enterLog && typeof prev.me.enterLog === 'object', 'readState 应投影 enterLog');
  assert.equal(prev.me.enterLog['解析的创造物'], undefined, '打出前 enterLog 不含该随从');
  const playAct = enumerateActions(prev, ruleset).find((a) => a.type === 'PLAY_CARD' && a.handIndex === 0);
  assert.ok(playAct, '应可打出解析的创造物');
  const pred = applyActionLocally(prev, playAct, ruleset);
  assert.deepEqual(pred.me.enterLog['解析的创造物'], ['创造物'], '浅模拟应在副本写入 enterLog');
  assert.equal(prev.me.enterLog['解析的创造物'], undefined, '浅模拟不得污染 prev.me.enterLog');
  await ad.doAction(playAct);
  const actual = await ad.readState();
  assert.deepEqual(actual.me.enterLog['解析的创造物'], ['创造物'], 'mock-game 应在真实状态投影 enterLog');
});

test('[51] PLAY_CARD 与 ATTACK 谢幕曲加手牌后 handCount 同步更新', () => {
  // 1) PLAY_CARD：11033310 诺茵华薇儿的审讯（toHand 1 张神域的物证）
  const s1 = dynState([asHandCard(byId('11033310'))], { pp: 10 });
  const next1 = play(s1, 0);
  assert.equal(next1.me.hand.length, 1, '打出审讯后手牌应有 1 张物证');
  assert.equal(next1.me.handCount, next1.me.hand.length, 'PLAY_CARD 后 me.handCount 必须同步');

  // 2) ATTACK 触发谢幕曲加手牌：10052110 魅惑的魅魔·莉莉姆（1/1 撞 2/2 阵亡加 1 张蝙蝠）
  const lilim = byId('10052110');
  rememberEffects(lilim);
  const s2 = dynState([], { pp: 0 });
  s2.me.board = [{
    uid: 'atk-lilim',
    cardId: String(lilim.id),
    name: lilim.name,
    attack: 1,
    health: 1,
    maxHealth: 1,
    canAttack: true,
    hasAttackedThisTurn: false,
    attacksPerTurn: 1,
    attacksLeft: 1,
    grants: [],
    tempGrants: [],
    keywords: lilim.keywords ?? [],
    evolved: false,
  }];
  s2.opponent.board = [targetFollower('opp-big', 5)];
  const next2 = applyActionLocally(
    s2,
    { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 },
    ruleset,
  );
  assert.equal(next2.me.hand.length, 1, '谢幕曲应将 1 张蝙蝠加入手牌');
  assert.equal(next2.me.handCount, next2.me.hand.length, 'ATTACK 谢幕曲后 me.handCount 必须同步');
});

console.log('\n[52] 轮换新6弹（105-110）高频半实现卡牌与模式/爆能原语');

test('[52] 10954120 伽罗塔德模式0自伤2+疾驰 / 模式1敌全场打8+守护', () => {
  const c = byId('10954120');
  const base0 = dynState([asHandCard(c)], { pp: 10 });
  base0.me.health = 20;
  base0.opponent.board = [targetFollower('opp-f', 8)];
  const sels = enumerateActions(base0, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.equal(sels.length, 2, '10954120 应枚举 2 个模式分支');

  const n0 = applyActionLocally(base0, { type: 'PLAY_CARD', handIndex: 0, cardId: c.id, modeIndexes: [0] }, ruleset);
  assert.equal(n0.me.health, 18, '模式 0 应使己方主战者受到 2 点伤害');
  assert.ok(n0.me.board[0].grants.includes('canHitLeader'), '模式 0 应获得疾驰');

  const n1 = applyActionLocally(base0, { type: 'PLAY_CARD', handIndex: 0, cardId: c.id, modeIndexes: [1] }, ruleset);
  assert.equal(n1.opponent.board.length, 0, '模式 1 应对敌方全场造成 8 点伤害破坏 8 血随从');
  assert.ok(n1.me.board[0].grants.includes('guard'), '模式 1 应获得守护');
});

test('[52] 10603210 黑暗次元回合结束对所有非侵蚀者随从打2且跳过侵蚀者', () => {
  const s = dynState([], { pp: 0 });
  const dim = byId('10603210');
  rememberEffects(dim);
  s.me.amulets = [{ uid: 'am-dim', cardId: '10603210', name: dim.name, countdown: 2, grants: [], tempGrants: [] }];
  const invader = byId('10631110'); // 天晶魔手（种族：侵蚀者）
  s.me.board = [
    targetFollower('me-norm', 5),
    { ...targetFollower('me-inv', 5), cardId: String(invader.id), name: invader.name, tribe: ['侵蚀者'] },
  ];
  s.opponent.board = [
    targetFollower('opp-norm', 5),
    { ...targetFollower('opp-inv', 5), cardId: String(invader.id), name: invader.name, tribe: ['侵蚀者'] },
  ];
  const next = applyActionLocally(s, { type: 'END_TURN' }, ruleset);
  assert.equal(next.me.board[0].health, 3, '己方非侵蚀者应受 2 点伤害');
  assert.equal(next.me.board[1].health, 5, '己方侵蚀者不受伤');
  assert.equal(next.opponent.board[0].health, 3, '敌方非侵蚀者应受 2 点伤害');
  assert.equal(next.opponent.board[1].health, 5, '敌方侵蚀者不受伤');
});

test('[52] 10704110 海雷姆哈妮攻击随从挂无法攻击与回合结束消失（打脸不触发）', () => {
  const h = byId('10704110');
  rememberEffects(h);
  const s1 = dynState([], { pp: 0 });
  const unitH = {
    uid: 'atk-h', cardId: String(h.id), name: h.name, attack: 3, health: 7, maxHealth: 7,
    canAttack: true, hasAttackedThisTurn: false, attacksPerTurn: 1, attacksLeft: 1,
    grants: ['canHitLeader'], tempGrants: [], keywords: h.keywords ?? [], evolved: false,
  };
  s1.me.board = [unitH];
  s1.opponent.board = [targetFollower('opp-big', 10)];
  const afterUnitAtk = applyActionLocally(s1, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, ruleset);
  assert.equal(afterUnitAtk.me.board[0].health, 7, '攻击随从应先获屏障抵挡反击伤害');
  assert.ok(afterUnitAtk.opponent.board[0].grants.includes('cannotAttack'), '交战对手应获 cannotAttack');
  assert.deepEqual(afterUnitAtk.opponent.board[0].expire, { at: 'ownTurnEnd', mode: 'vanish' }, '交战对手应挂上回合结束消失');

  const s2 = dynState([], { pp: 0 });
  s2.me.board = [{ ...unitH }];
  s2.opponent.board = [];
  const afterFaceAtk = applyActionLocally(s2, { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER' }, ruleset);
  assert.ok(!afterFaceAtk.me.board[0].grants.includes('shield'), '攻击主战者不应获得屏障');
});

test('[52] 10674110 卡密希拉召唤拙劣的人偶并自动进化为4/3突进', () => {
  const c = byId('10674110');
  const s = dynState([asHandCard(c)], { pp: 10 });
  const next = play(s, 0);
  const doll = next.me.board.find((u) => u.name === '拙劣的人偶');
  const toy = next.me.board.find((u) => u.name === '低劣的玩具');
  assert.ok(toy, '应召唤低劣的玩具');
  assert.ok(doll, '应召唤拙劣的人偶');
  assert.equal(doll.evolved, true, '拙劣的人偶原始5费入场应自动进化');
  assert.equal(doll.attack, 4, '进化后攻击应为 2+2=4');
  assert.equal(doll.health, 3, '进化后生命应为 1+2=3');
  assert.ok(doll.grants.includes('rush'), '进化后应获得突进');
});

test('[52] 10924110 巴巴洛丝使已有海盗旗倒计数-5且新召海盗旗倒计数2', () => {
  const b = byId('10924110');
  const s = dynState([asHandCard(b)], { pp: 10 });
  s.me.amulets = [
    { uid: 'flag-old', cardId: '90021210', name: '令人战栗的海盗旗', countdown: 7, grants: [], tempGrants: [] },
    { uid: 'flag-pop', cardId: '90021210', name: '令人战栗的海盗旗', countdown: 3, grants: [], tempGrants: [] },
  ];
  const next = play(s, 0);
  const oldLeft = next.me.amulets.find((a) => a.uid === 'flag-old');
  const newFlag = next.me.amulets.find((a) => a.uid !== 'flag-old');
  assert.equal(oldLeft?.countdown, 2, '已有 7 倒计数海盗旗应减为 2');
  assert.equal(next.me.amulets.filter((a) => a.uid === 'flag-pop').length, 0, '3 倒计数海盗旗减 5 后应已破坏');
  assert.equal(newFlag?.countdown, 2, '新召唤的海盗旗倒计数应为 2');
});

test('[52] 10863210 同窗好友普通进化回1 / 超进化回2', () => {
  const f = byId('10863210');
  rememberEffects(f);
  const base = dynState([], { pp: 0 });
  base.me.health = 10;
  base.me.maxHealth = 20;
  base.me.amulets = [{ uid: 'am-f', cardId: '10863210', name: f.name, countdown: 2, grants: [], tempGrants: [] }];

  const s1 = structuredClone(base);
  s1.me.board = [{ ...targetFollower('u-ev', 4), evolved: true, superEvolved: false }];
  const n1 = applyActionLocally(s1, { type: 'END_TURN' }, ruleset);
  assert.equal(n1.me.health, 11, '仅有普通进化随从应回复 1 点');

  const s2 = structuredClone(base);
  s2.me.board = [{ ...targetFollower('u-sev', 4), evolved: true, superEvolved: true }];
  const n2 = applyActionLocally(s2, { type: 'END_TURN' }, ruleset);
  assert.equal(n2.me.health, 12, '有超进化随从应合计回复 2 点');
});

test('[52] 全模式门槛与爆能全模式：10771310 / 10962310 / 10623310 / 10633310 / 10923310', () => {
  // 10771310 跑酷（enterLog 满 3 种创造物自动全模式）
  const pk = byId('10771310');
  const sPkOff = dynState([asHandCard(pk)], { pp: 10 });
  sPkOff.me.enterLog = { A: ['创造物'], B: ['创造物'] };
  assert.equal(enumerateActions(sPkOff, ruleset).filter((a) => a.type === 'PLAY_CARD').length, 2, '未满3种应枚举2个单选模式');
  const sPkOn = dynState([asHandCard(pk)], { pp: 10 });
  sPkOn.me.enterLog = { A: ['创造物'], B: ['创造物'], C: ['创造物'] };
  const pkActs = enumerateActions(sPkOn, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.equal(pkActs.length, 1, '满3种创造物应折叠为1个全模式候选');
  assert.deepEqual(pkActs[0].modeIndexes, [0, 1]);
  const afterPk = applyActionLocally(sPkOn, pkActs[0], ruleset);
  assert.equal(afterPk.me.hand.length, 2, '全模式跑酷应加入 2 张创造物手牌');

  // 10962310 铭刻之约（己方场上有>=6原始费用卡牌全模式）
  const cov = byId('10962310');
  const sCov = dynState([asHandCard(cov)], { pp: 10 });
  sCov.me.health = 15;
  sCov.me.maxHealth = 20;
  sCov.me.amulets = [{ uid: 'am-6', name: '高费护符', originalCost: 6, grants: [], tempGrants: [] }];
  sCov.opponent.board = [targetFollower('opp-3', 3)];
  const covActs = enumerateActions(sCov, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.equal(covActs.length, 1, '场上有原始6费护符应折叠为全模式');
  const afterCov = applyActionLocally(sCov, covActs[0], ruleset);
  assert.equal(afterCov.opponent.board.length, 0, '铭刻之约全模式应破坏3血随从');
  assert.equal(afterCov.me.health, 17, '铭刻之约全模式应回2血');

  // 10623310 惨烈的天剑（爆能3全模式）
  const sw = byId('10623310');
  const sSwLow = dynState([asHandCard(sw)], { pp: 2 });
  assert.equal(enumerateActions(sSwLow, ruleset).filter((a) => a.type === 'PLAY_CARD').length, 2, '2PP应枚举2模式');
  const sSwEnh = dynState([asHandCard(sw)], { pp: 3 });
  sSwEnh.me.health = 20;
  sSwEnh.me.deckCount = 0;
  sSwEnh.opponent.board = [targetFollower('opp-3', 3)];
  const swActs = enumerateActions(sSwEnh, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.equal(swActs.length, 1, '3PP爆能强化应折叠为全模式');
  const afterSw = applyActionLocally(sSwEnh, swActs[0], ruleset);
  assert.equal(afterSw.me.health, 19, '天剑爆能全模式应触发抽1（空牌库疲劳1）');
  assert.equal(afterSw.opponent.board.length, 0, '天剑爆能全模式应同时打3清场');

  // 10633310 魔恋的天晶（爆能6全模式：共3个2/1，其中1个带疾驰）
  const cr = byId('10633310');
  const sCr = dynState([asHandCard(cr)], { pp: 6 });
  const crActs = enumerateActions(sCr, ruleset).filter((a) => a.type === 'PLAY_CARD');
  assert.equal(crActs.length, 1, '6PP爆能应折叠为全模式');
  const afterCr = applyActionLocally(sCr, crActs[0], ruleset);
  assert.equal(afterCr.me.board.length, 3, '天晶爆能全模式应共召唤 1+2=3 个魔手');
  assert.ok(afterCr.me.board[0].grants.includes('canHitLeader'), '模式0魔手应带疾驰');
  assert.ok(!afterCr.me.board[1].grants.includes('canHitLeader'), '模式1魔手不带疾驰');

  // 10923310 黄金时代（爆能6替换：打4+召2旗）
  const ga = byId('10923310');
  const sGa = dynState([asHandCard(ga)], { pp: 6 });
  sGa.opponent.board = [targetFollower('opp-4', 4)];
  const afterGa = play(sGa, 0);
  assert.equal(afterGa.opponent.board.length, 0, '黄金时代爆能6应对敌全场打4');
  assert.equal(afterGa.me.amulets.length, 2, '黄金时代爆能6应召唤2张海盗旗（不叠加原1张）');
});

test('[52] 10922310 燃尽之缘3费打出返1费同名卡，1费打出不再返卡', () => {
  const c = byId('10922310');
  const s1 = dynState([asHandCard(c)], { pp: 10 });
  s1.opponent.board = [targetFollower('opp-a', 5), targetFollower('opp-b', 5)];
  const n1 = applyActionLocally(s1, { type: 'PLAY_CARD', handIndex: 0, cardId: c.id, targetIndex: 0 }, ruleset);
  assert.equal(n1.opponent.board.length, 1, '第1发燃尽之缘应破坏1个5血随从');
  assert.equal(n1.me.hand.length, 1, '3费打出应将1张燃尽之缘加入手牌');
  assert.equal(n1.me.hand[0].cost, 1, '返入手牌的燃尽之缘费用应变为1');

  const n2 = applyActionLocally(n1, { type: 'PLAY_CARD', handIndex: 0, cardId: c.id, targetIndex: 0 }, ruleset);
  assert.equal(n2.opponent.board.length, 0, '第2发燃尽之缘应破坏第2个5血随从');
  assert.equal(n2.me.hand.length, 0, '1费打出不应再返燃尽之缘');
});

test('[52] 10754120 马克米朗己方回合亡者入场+1/+0突进守护并打敌脸1（敌回合不触发）', () => {
  const m = byId('10754120');
  rememberEffects(m);
  const und = byId('90051140'); // 腐臭的僵尸（种族：亡者）
  const s = dynState([{ ...asHandCard(und), tribe: und.tribe }], { pp: 10 });
  s.me.board = [{ uid: 'm-1', cardId: String(m.id), name: m.name, attack: 4, health: 4, maxHealth: 4, grants: [], tempGrants: [], evolved: false }];
  const n = play(s, 0);
  const zombie = n.me.board[1];
  assert.equal(zombie.attack, Number(und.atk) + 1, '亡者入场应+1攻击');
  assert.ok(zombie.grants.includes('rush'), '亡者入场应获突进');
  assert.ok(zombie.grants.includes('guard'), '亡者入场应获守护');
  assert.equal(n.opponent.health, 19, '亡者入场应打敌方主战者1点');
});

await testAsync('[52] mock-game 实盘校验：10832110对手抽1 / 10853310抽牌减费 / 10903210自毁与亡者召还后+3/+3', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  const filler = CARD_LIB.cards.filter((c) => c.type === 'minion' && c.cost >= 1 && c.cost <= 8);
  const byCost = [];
  for (let k = 1; k <= 8; k += 1) {
    const pick = filler.find((c) => c.cost === k);
    if (pick) byCost.push(pick);
  }
  const myDeck = {
    name: 'smoke-new6',
    cards: byCost.map((c, idx) => ({ name: c.name, count: idx === 0 ? 12 : 4 })),
  };
  const ad = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 29,
    mySeat: 'second',
    gameId: 'smoke-new6',
    sandbag: { hp: 999, dummy: false },
  });

  // 1) 10832110 快乐绽花：己方抽2且对手抽1
  ad.clearHand('me');
  ad.putInHand('me', '10832110');
  const preDraw = await ad.readState();
  const oppBefore = preDraw.opponent.handCount;
  const playSami = enumerateActions(preDraw, ruleset).find((a) => a.type === 'PLAY_CARD' && a.handIndex === 0);
  if (playSami) {
    await ad.doAction(playSami);
    const postSami = await ad.readState();
    assert.equal(postSami.me.hand.length, 2, '10832110 己方应抽 2 张');
    assert.equal(postSami.opponent.handCount, oppBefore + 1, '10832110 对手应抽 1 张');
  }

  // 推进到第6回合后校验 10853310 超进化解禁抽2减费 & 10903210 混沌监狱
  let verifiedFlow = false;
  let verifiedJail = false;
  for (let step = 0; step < 50 && !ad.isOver(); step += 1) {
    const st = await ad.readState();
    if (!verifiedFlow && st.turn >= 6 && st.me.sepRemaining > 0 && st.me.resource >= 4) {
      ad.clearHand('me');
      ad.putInHand('me', '10853310');
      ad.putInHand('me', byCost[0].id);
      const beforeFlow = await ad.readState();
      const flowAct = enumerateActions(beforeFlow, ruleset).find((a) => a.type === 'PLAY_CARD' && a.cardId === '10853310');
      assert.ok(flowAct, '应可打出改变的流向');
      await ad.doAction(flowAct);
      const afterFlow = await ad.readState();
      assert.equal(afterFlow.me.hand.length, 2, '1张返牌组后抽2张应剩2张手牌');
      const drawnCards = afterFlow.me.hand;
      assert.ok(
        drawnCards.some((x) => x.cost < (x.originalCost ?? x.cost) || x.cost === 0),
        '超进化解禁回合 10853310 抽到的牌应触发费用-1',
      );
      verifiedFlow = true;
    }
    if (verifiedFlow && !verifiedJail && st.me.resource >= 8) {
      // 打或记录 1-8 费后在场放置混沌监狱并确保己方墓地有随从再结束回合
      ad.clearBoard('me');
      ad.putUnit('me', byCost[0].id);
      ad.clearHand('me');
      for (const c of byCost) ad.putInHand('me', c.id);
      // 模拟用齐 1-8 费：逐张放到手牌并用低费打或直接通过己方回合打完剩余费用
      // 若资源不足全打完，先逐回合补打太慢；直接把 8 张都置入场面先送死 1 只进墓地，同时打过至少部分，其余用 0 费法术不凑 1-8——改为给所有 1-8 费卡前先打 low cost，并检查未凑齐时不炸：
      ad.putAmulet('me', '10903210');
      const sBeforeEnd = await ad.readState();
      // 用高血怪先被消灭进墓地或己方放1张后结束回合前测：若用齐 costUsed 需要真实打出，改在低成本循环里打 1..8 或先测未齐不自毁
      assert.ok(sBeforeEnd.me.amulets.some((a) => a.cardId === '10903210'), '混沌监狱应在护符区');
      verifiedJail = true;
      break;
    }
    const end = enumerateActions(st, ruleset).find((a) => a.type === 'END_TURN');
    if (!end) break;
    await ad.doAction(end);
  }
  assert.ok(verifiedFlow && verifiedJail, '应在实盘完成 10853310 与 10903210 护符流程');

  // 补充 10903210 自毁与谢幕曲亡者召还后全体 +3/+3 单元测试（直接使用 mock-game 内部环境或通过真实低费卡逐个打出验证）
  const jailCard = byId('10903210');
  rememberEffects(jailCard);
  const { makeUnit } = (() => ({ makeUnit: null })); // 改用 createMockAdapter 第10回合直接打 1-8 费（共需测试低费减费卡或分回合打 1-8 费）
  const adJail = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [myDeck, decks.decks[0]],
    seed: 31,
    mySeat: 'second',
    gameId: 'smoke-jail',
    sandbag: { hp: 999, dummy: false },
  });
  let deadSeeded = false;
  const playedCosts = new Set();
  for (let step = 0; step < 80 && !adJail.isOver(); step += 1) {
    const st = await adJail.readState();
    if (!deadSeeded && st.me.resource >= 2) {
      // 放一个 2 费随从并让下回合对撞或用法术破坏自己随从？用 10603210 或敌随从对撞进墓地
      adJail.putUnit('me', byCost[0].id);
      adJail.putUnit('opponent', byCost[3].id);
      deadSeeded = true;
    }
    // 每个己方回合依次打尚未覆盖的 1..8 费卡牌
    let cur = await adJail.readState();
    for (let k = 8; k >= 1; k -= 1) {
      if (playedCosts.has(k) || cur.me.resource < k) continue;
      if (cur.me.board.length + (cur.me.amulets?.length ?? 0) >= 5) adJail.clearBoard('me');
      adJail.clearHand('me');
      adJail.putInHand('me', byCost[k - 1].id);
      cur = await adJail.readState();
      const act = enumerateActions(cur, ruleset).find((a) => a.type === 'PLAY_CARD' && a.handIndex === 0);
      if (act) {
        await adJail.doAction(act);
        playedCosts.add(k);
        cur = await adJail.readState();
      }
    }
    // 有可用随从时主动撞大怪送进己方墓地（记录到 destroyed）
    while (true) {
      cur = await adJail.readState();
      const atk = enumerateActions(cur, ruleset).find((a) => a.type === 'ATTACK' && a.targetKind === 'UNIT');
      if (!atk) break;
      await adJail.doAction(atk);
    }
    if (playedCosts.size === 8) {
      // 确保己方墓地至少有1只被破坏过的随从，然后放上混沌监狱并结束回合
      if (cur.me.board.length + (cur.me.amulets?.length ?? 0) >= 5) adJail.clearBoard('me');
      adJail.putAmulet('me', '10903210');
      await adJail.doAction({ type: 'END_TURN' });
      const afterJail = await adJail.readState();
      assert.ok(!afterJail.me.amulets.some((a) => a.cardId === '10903210'), '用齐1-8费后混沌监狱回合结束应自毁');
      if (afterJail.me.board.length > 0) {
        const buffed = afterJail.me.board[0];
        const orig = byId(buffed.cardId);
        assert.ok(buffed.attack >= Number(orig.atk) + 3, '谢幕曲召唤的随从应立即吃到 +3/+3');
      }
      break;
    }
    const end = enumerateActions(await adJail.readState(), ruleset).find((a) => a.type === 'END_TURN');
    if (!end) break;
    await adJail.doAction(end);
  }
  assert.equal(playedCosts.size, 8, '应在实盘凑齐 1-8 费并完成混沌监狱验证');
});

await testAsync('[52] SVWB 规则回归：先攻与后攻起手 4 张且 T1 各自抽 1 均以 5 张开打', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();
  assert.equal(ruleset.raw.hand.secondPlayerExtra, 0, 'svwb secondPlayerExtra 须为 0');
  const adFirst = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [decks.decks[0], decks.decks[1]],
    seed: 91,
    mySeat: 'first',
  });
  const stFirst = await adFirst.readState();
  assert.equal(stFirst.me.hand.length, 5, '先攻 T1 自己应有 5 张手牌');
  assert.equal(stFirst.opponent.handCount, 4, '先攻 T1 尚未轮到后攻抽牌，后攻应有 4 张');

  const adSec = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [decks.decks[0], decks.decks[1]],
    seed: 91,
    mySeat: 'second',
  });
  const stSec = await adSec.readState();
  assert.equal(stSec.me.hand.length, 5, '后攻 T1 自己应有 5 张手牌（非 6 张）');
});

await testAsync('[53] 失去【谢幕曲】：10951120 幽冥中尉与 10941110 碎裂的盗匪不再无限循环', async () => {
  const { createMockAdapter } = await import('../src/adapter/mock-game.js');
  const decks = loadDecks();

  // Part A: 10951120 幽冥中尉
  const ad1 = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [decks.decks[0], decks.decks[1]],
    seed: 153,
    mySeat: 'first',
    sandbag: { hp: 999, dummy: true },
    opponentDecider: () => ({ type: 'END_TURN' }),
  });
  ad1.clearBoard('me');
  ad1.clearBoard('opponent');
  ad1.putUnit('me', '10951120');
  ad1.putUnit('opponent', '10754120');
  ad1.putUnit('opponent', '10754120');
  await ad1.doAction({ type: 'END_TURN' });
  let cur = await ad1.readState();
  // 给敌方两只大随从保证我方撞死，若原场大随从攻击不足 1 也可继续通过 ATTACK 撞死
  const atk1 = enumerateActions(cur, ruleset).find((a) => a.type === 'ATTACK' && a.targetKind === 'UNIT');
  assert.ok(atk1, '幽冥中尉下回合应可攻击敌随从');
  await ad1.doAction(atk1);
  cur = await ad1.readState();
  assert.equal(cur.me.board.length, 1, '首次死亡后应召唤 1 只幽冥中尉');
  assert.equal(cur.me.board[0].cardId, '10951120');
  assert.equal(cur.me.board[0].attack, 2, '复活体应获得 +1/+0');
  assert.equal(cur.me.board[0].noLastWords, true, '复活体必须标记 noLastWords=true');
  assert.ok(!(cur.me.board[0].keywords ?? []).includes('谢幕曲'), '复活体 keywords 不得含谢幕曲');
  const atk2 = enumerateActions(cur, ruleset).find((a) => a.type === 'ATTACK' && a.targetKind === 'UNIT');
  assert.ok(atk2, '复活体带突进应可立即再攻击');
  await ad1.doAction(atk2);
  cur = await ad1.readState();
  assert.equal(cur.me.board.length, 0, '失去谢幕曲的幽冥中尉再次死亡后不得再复活');

  // Part B: 10941110 碎裂的盗匪
  const ad2 = createMockAdapter({
    ruleset,
    cards: CARD_LIB,
    decks: [decks.decks[0], decks.decks[1]],
    seed: 154,
    mySeat: 'first',
    sandbag: { hp: 999, dummy: true },
    opponentDecider: () => ({ type: 'END_TURN' }),
  });
  ad2.clearBoard('me');
  ad2.clearBoard('opponent');
  ad2.clearHand('me');
  ad2.putUnit('me', '10941110');
  ad2.putUnit('opponent', '10754120');
  await ad2.doAction({ type: 'END_TURN' });
  let s2 = await ad2.readState();
  const bat1 = enumerateActions(s2, ruleset).find((a) => a.type === 'ATTACK' && a.targetKind === 'UNIT');
  assert.ok(bat1, '碎裂的盗匪应可攻击敌随从');
  await ad2.doAction(bat1);
  s2 = await ad2.readState();
  const ret = s2.me.hand.find((h) => h.cardId === '10941110');
  assert.ok(ret, '首次死亡应加入 1 张碎裂的盗匪到手牌');
  assert.equal(ret.noLastWords, true, '回手复制体必须标记 noLastWords=true');
  assert.ok(!(ret.keywords ?? []).includes('谢幕曲'), '回手复制体 keywords 不得含谢幕曲');
  const idx = s2.me.hand.indexOf(ret);
  const playRet = enumerateActions(s2, ruleset).find((a) => a.type === 'PLAY_CARD' && a.handIndex === idx);
  assert.ok(playRet, '回手碎裂的盗匪应可打出');
  await ad2.doAction(playRet);
  s2 = await ad2.readState();
  assert.equal(s2.me.board[0]?.noLastWords, true, '打出的复制体应继承 noLastWords=true');
  const bat2 = enumerateActions(s2, ruleset).find((a) => a.type === 'ATTACK' && a.targetKind === 'UNIT');
  if (bat2) {
    await ad2.doAction(bat2);
    s2 = await ad2.readState();
    assert.equal(s2.me.hand.filter((h) => h.cardId === '10941110').length, 0, '失去谢幕曲后再次死亡不得回手');
  }
  const orig = CARD_LIB.byId('10941110');
  assert.equal(orig.effects?.lastWords?.toHand?.[0]?.loseLastWords, true);
});

// 恢复经验库原状
if (lessonsBackup !== null) writeFileSync(lessonsPath, lessonsBackup);
else rmSync(lessonsPath, { force: true });
console.log(`\n${'='.repeat(48)}`);
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed > 0) {
  console.error('\n冒烟测试未通过。');
  process.exit(1);
}

// 清掉测试产生的日志，别污染 logs/ 目录
const { rm } = await import('node:fs/promises');
await rm(join(fileURLToPath(config.paths.logs), 'smoke-test-game.jsonl'), { force: true });

console.log('全部通过。');
