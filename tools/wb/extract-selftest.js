// 提取器自检。`node tools/wb/extract-effects.js --selftest` 调用它。
//
// 为什么需要它：提取纪律（「只匹配完全确定的句式，宁可少算也不能算错」）此前只写在
// 注释里，没有任何机制约束。放宽一个字符的正则，可能在几十张卡上凭空造出效果，
// 而工具的输出只是「命中 858 张」这样一个数字——比上一版的 747 大，看起来像进步。
// 漏算只是低估，误算会让斩杀判定失真，且事后极难定位到是哪条正则放的。
//
// 三段：
//   [A] 手写负样例：明确「这种句子不许提取」，锁住最容易放宽的几种句式。
//       这些样例的期望值全部来自实测，不是猜的。
//   [B] 全库快照比对：把提取器在**已审核状态**下对 904 张卡的完整产出存成
//       data/cards/effects-baseline.json，每次自检逐卡逐形状比对。
//       任何规则改动只要影响了任一张卡，就必须显式 --update-baseline 并看 diff。
//   [C] 快照自身完整性：规则命中数对不上、快照里有已消失的卡，都要红。
//
// 关键设计：快照记的是**提取器的产出**，不是卡库现状。卡库里有手工维护的更细字段
// （onSuperEvolve 的 replacesOnEvolve、quest 的具体门槛数值等），拿卡库当基准会被
// 手工字段淹没，真漂移反而看不见。快照是提取器自己的历史，两者的差就是规则改动的信号。
//
// 用法：
//   node tools/wb/extract-effects.js --selftest          # 比对，差异即失败
//   node tools/wb/extract-effects.js --update-baseline   # 人工确认差异后刷新快照

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractEffects, extractAll } from './extract-effects.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cardsPath = path.join(root, 'data/cards/sv-cards.json');
const baselinePath = path.join(root, 'data/cards/effects-baseline.json');

const loadCards = () => {
  const raw = JSON.parse(fs.readFileSync(cardsPath, 'utf8'));
  return raw.cards ?? raw;
};

// 键序归一：同一份 effects 由不同代码路径拼出来时键序可能不同，
// 直接 JSON.stringify 会把「键序变了」误报成「效果变了」。
const canon = (v) => {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
    return o;
  }
  return v;
};

// ---- [A] 负样例 ---------------------------------------------------------
// 每条都在锁定一种具体的放宽事故。forbid 里的路径是点号路径前缀，
// 表示「这个位置不许出现任何东西」；没有 expect 也没有 forbid 的，断言整卡无产出。
const REJECT = [
  {
    id: '回合结束时伤害不得进入场曲',
    why: '同一句「对对手的战场上的随机2个随从造成N点伤害」在两种时点下语义完全不同，'
      + '不按句子判上下文就会给入场曲凭空多算一份伤害。',
    text: '自己的回合结束时，对对手的战场上的随机2个随从造成2点伤害。',
    expect: { onTurnEnd: { damage: [{ to: 'enemyFollowerRandom', count: 2, amount: 2 }] } },
    forbid: ['onPlay'],
  },
  {
    id: '没有入场曲前缀的伤害不得进入场曲',
    why: '伤害句必须由 isOnPlayClause 认领。裸句子的归属是未知的，猜成入场曲就是造数。',
    text: '对对手的主战者造成3点伤害。',
    forbid: ['onPlay'],
  },
  {
    id: '条件句必须带门槛，不许当无条件效果',
    why: '「若…则…」丢掉条件就是白送身材。gate 必须跟着走，否则斩杀会虚高。',
    text: '【入场曲】若自己的战场上有『假日中的王女·普莉姆』，则本随从+1/+1且获得【毁灭】。',
    expect: {
      onPlay: {
        buff: [{ to: 'selfUnit', deltaAttack: 1, deltaHealth: 1, count: 1, gate: { src: 'boardHasName', name: '假日中的王女·普莉姆' } }],
      },
    },
    forbid: ['onPlay.buff.0.gate.__missing__'],
    requireGate: 'onPlay.buff',
  },
  {
    id: '超进化段落不得混进入场曲',
    why: '超进化要付费解锁，把它当入场曲等于免费给效果。',
    text: '【入场曲】对对手的主战者造成2点伤害。\n<sev>【超进化时】对对手的主战者造成4点伤害。</sev>',
    expect: {
      onPlay: { damage: [{ to: 'enemyLeader', amount: 2 }] },
      onSuperEvolve: { damage: [{ to: 'enemyLeader', amount: 4 }] },
    },
  },
  {
    id: '模式分支不得平铺叠加',
    why: '平铺结算会让「二选一」变成「全都要」，一次打出拿到两份收益。',
    text: '【模式】选择1个能力发动。<ridx=1>对对手的主战者造成2点伤害。</ridx><ridx=2>回复自己的主战者3点生命值。</ridx>',
    expect: { onPlay: { modes: [{ damage: [{ to: 'enemyLeader', amount: 2 }] }, { heal: [{ to: 'selfLeader', amount: 3 }] }] } },
    forbid: ['onPlay.damage', 'onPlay.heal'],
  },
  {
    id: '授权句不得记成本卡的攻击次数',
    why: '「即「获得「1回合可以攻击N次」的能力」」是给别人的授权说明，'
      + '记在本卡身上会让一个只能打一次的随从被算成连击两次。',
    text: '本随从获得「1回合可以攻击2次」的能力。（即「获得「1回合可以攻击2次」的能力」）',
  },
  {
    id: '自己随从入场是光环，不是入场曲',
    why: '「自己的随从进入战场时，使其+N/+N」是持续光环，写成 onPlay 就只在打出那一下生效。',
    text: '自己的随从进入战场时，使其+1/+1。',
    expect: { aura: { scope: 'board', atk: 1, hp: 1 } },
    forbid: ['onPlay'],
  },
  {
    id: 'X 没有定义不得造数',
    why: 'X 的取值来自 x 声明或卡面定义。找不到来源就当 0 或当固定值，都是凭空造伤害。',
    text: '【入场曲】对对手的主战者造成X点伤害。',
  },
  {
    id: '无效果文本不得产出',
    why: '最基础的兜底：不认识的文本一律不产出 effects。',
    text: '这是一张没有任何效果的卡。',
  },
  {
    id: '空文本不得产出',
    why: '同上，且防止正则对空串意外匹配（`*` 类量词的经典事故）。',
    text: '',
  },
  {
    id: '【入场曲】墓地加算目前不支持（锁住现状）',
    why: '已知缺口，不是「该提但没提」而是「还没有承载字段」。锁住它，将来实现时'
      + '这条会红，提醒把新形状写进快照，而不是悄悄改变产出。',
    text: '【入场曲】使自己的墓场+3。',
  },
  {
    id: '对手随从入场的减身材目前不支持（锁住现状）',
    why: '同上。漏算方向安全，但别让它在没人注意的时候被"顺手"实现成错形状。',
    text: '对手的随从进入战场时，使其-1/-1。',
  },
];

// ---- 断言工具 -----------------------------------------------------------
// 深包含：expected 的每个键/元素都必须在 actual 里原样存在。
// 只查 expected 声明的部分，容许实际产出更丰富——手写样例要断言的是语义要点，
// 不是完整复刻每一个字段（完整复刻交给 [B] 段的快照比对）。
function contains(actual, expected, at = '') {
  const bad = [];
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${at || '<root>'} 期望数组，实际是 ${JSON.stringify(actual)}`];
    if (actual.length < expected.length) bad.push(`${at} 数组长度 ${actual.length} < ${expected.length}`);
    expected.forEach((e, i) => bad.push(...contains(actual[i], e, `${at}.${i}`)));
    return bad;
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
      return [`${at || '<root>'} 期望对象，实际是 ${JSON.stringify(actual)}`];
    }
    for (const [k, v] of Object.entries(expected)) {
      if (!(k in actual)) {
        bad.push(`${at}.${k} 缺失`);
        continue;
      }
      bad.push(...contains(actual[k], v, at ? `${at}.${k}` : k));
    }
    return bad;
  }
  if (actual !== expected) bad.push(`${at} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  return bad;
}

const hasPath = (obj, dotted) => {
  let cur = obj;
  for (const seg of dotted.split('.')) {
    if (cur == null || typeof cur !== 'object') return false;
    if (Array.isArray(cur)) {
      // 数组里任何元素带这个键算存在——负样例关心「这个概念出现没有」。
      return cur.some((el) => hasPath(el, seg));
    }
    if (!(seg in cur)) return false;
    cur = cur[seg];
  }
  return true;
};

const fakeCard = (text) => ({
  id: 'T0001', name: '自检样例', cls: '皇家', type: 'minion', cost: 1, atk: 1, life: 1,
  keywords: [], text,
});

// ---- 快照 ---------------------------------------------------------------
function snapshot(cards) {
  const byName = new Map();
  for (const c of cards) if (c?.name && !byName.has(c.name)) byName.set(c.name, c);
  const { annotated, byRule } = extractAll(cards);
  const out = {};
  for (const a of annotated) out[String(a.card.id)] = canon(a.effects);
  return {
    version: 1,
    total: cards.length,
    hit: annotated.length,
    rules: Object.fromEntries([...byRule.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
    cards: Object.fromEntries(Object.entries(out).sort((a, b) => a[0].localeCompare(b[0]))),
  };
}

export function updateBaseline() {
  const cards = loadCards();
  const snap = snapshot(cards);
  fs.writeFileSync(baselinePath, JSON.stringify(snap, null, 2) + '\n');
  console.log(`已写入快照 ${path.relative(root, baselinePath)}`);
  console.log(`  卡库 ${snap.total} 张，命中有产出 ${snap.hit} 张`);
  return snap;
}

// ---- 主流程 -------------------------------------------------------------
export function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (cond, label, detail) => {
    if (cond) {
      pass += 1;
      console.log(`  ✓ ${label}`);
    } else {
      fail += 1;
      console.log(`  ✗ ${label}${detail ? `\n      ${String(detail).split('\n').join('\n      ')}` : ''}`);
    }
  };
  const section = (t) => console.log(`\n[${t}]`);
  const cards = loadCards();
  const byName = new Map();
  for (const c of cards) if (c?.name && !byName.has(c.name)) byName.set(c.name, c);
  const ctx = { byName };

  section('A 负样例：这些句式不许被提取');
  for (const t of REJECT) {
    const card = fakeCard(t.text);
    const r = extractEffects(card, ctx);
    const fx = r?.effects ?? null;
    const problems = [];
    if (t.expect) problems.push(...contains(fx, t.expect));
    if (t.requireGate) {
      const gate = hasPath(fx, `${t.requireGate}.0.gate`) || hasPath(fx, `${t.requireGate}.0.gate.src`);
      if (!gate) problems.push(`${t.requireGate} 少了 gate，条件被丢掉了`);
    }
    for (const f of t.forbid ?? []) if (hasPath(fx, f)) problems.push(`${f} 不该出现`);
    if (!t.expect && !t.forbid && !t.requireGate && fx) problems.push(`期望无产出，实际 ${JSON.stringify(fx).slice(0, 160)}`);
    ok(problems.length === 0, t.id, problems.length ? `${problems.join('\n')}\n理由：${t.why}` : '');
  }

  section('B 全库快照比对');
  if (!fs.existsSync(baselinePath)) {
    ok(false, '快照存在', `缺少 ${path.relative(root, baselinePath)}；先跑 --update-baseline`);
  } else {
    const base = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    const now = snapshot(cards);
    // 逐卡比形状，而不是只比「有没有 effects」：数值从 2 改成 3 同样是一次语义改动，
    // 只比有无的话这类改动永远不会浮出水面。
    const added = [];
    const removed = [];
    const changed = [];
    for (const [id, ex] of Object.entries(now.cards)) {
      if (!(id in base.cards)) added.push(id);
      else if (JSON.stringify(base.cards[id]) !== JSON.stringify(ex)) changed.push(id);
    }
    for (const id of Object.keys(base.cards)) if (!(id in now.cards)) removed.push(id);

    ok(added.length === 0, `没有新增提取（${Object.keys(now.cards).length} 张）`, added.length ? `新增 ${added.length} 张：${added.slice(0, 10).map((id) => `${id} ${byName.get(id)?.name ?? cards.find((c) => String(c.id) === id)?.name ?? '?'}`).join('、')}${added.length > 10 ? ' …' : ''}` : '');
    ok(removed.length === 0, '没有丢失提取', removed.length ? `丢失 ${removed.length} 张：${removed.slice(0, 10).join('、')}${removed.length > 10 ? ' …' : ''}` : '');
    if (changed.length === 0) ok(true, '已提取卡的效果形状与快照一致');
    else {
      const sample = changed.slice(0, 6).map((id) => {
        const name = cards.find((c) => String(c.id) === id)?.name ?? '?';
        return `${id} ${name}\n  快照 ${JSON.stringify(base.cards[id]).slice(0, 150)}\n  现在 ${JSON.stringify(now.cards[id]).slice(0, 150)}`;
      });
      ok(false, `已提取卡的效果形状与快照一致`, `${changed.length} 张形状变了：\n${sample.join('\n')}`);
    }

    section('C 快照自身完整性');
    const ruleDiff = [];
    for (const [id, n] of Object.entries(now.rules)) {
      if ((base.rules[id] ?? -1) !== n) ruleDiff.push(`${id}: 快照 ${base.rules[id] ?? '(无)'} → 现在 ${n}`);
    }
    for (const id of Object.keys(base.rules)) if (!(id in now.rules)) ruleDiff.push(`${id}: 快照有、现在没有这条规则`);
    ok(ruleDiff.length === 0, '各规则命中数与快照一致', ruleDiff.join('\n'));
    ok(base.total === now.total, '卡库张数与快照一致', `快照 ${base.total} → 现在 ${now.total}（卡库被重新构建过就要重出快照）`);
    console.log(`  快照 ${Object.keys(base.cards).length} 张 / ${Object.keys(base.rules).length} 条规则`);
  }

  console.log(`\n通过 ${pass}，失败 ${fail}`);
  if (fail > 0) {
    console.log('\n改完规则后如果确认新行为是对的，跑 --update-baseline 刷新快照，');
    console.log('并在提交信息里写清哪条规则、影响哪些卡、为什么。别让快照变成"点一下就绿"。');
    process.exitCode = 1;
  }
  return fail === 0;
}
