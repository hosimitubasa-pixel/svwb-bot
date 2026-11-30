// 卡组库 × 卡表 的内部一致性自检。不发网络请求，只读本地数据。
//
// 运行: node tools/_probe-consistency.js
//
// 这里检查的是「数据自己是否自洽」。需要人工对照官方站点的部分（卡名、费用、
// 技能文本、hash 对应的真实卡组）不在本脚本范围内，见 data/decks/_schema.md。

import fs from 'node:fs';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';

const lib = loadCards();
const deckLib = loadDecks();
const ruleset = await loadRuleset();
const problems = [];
const warn = [];

const CARD_TYPES = new Set(['minion', 'amulet', 'spell']);
const DECK_SIZE = 40;

function problem(where, msg) {
  problems.push(`${where}: ${msg}`);
}
function warning(where, msg) {
  warn.push(`${where}: ${msg}`);
}

let checkedCards = 0;
let checkedDecklistCards = 0;

for (const d of deckLib.decks) {
  const where = d.id ?? '(无 id)';

  // ---- decklist：代表视图，必须是一套真实合法的 40 张卡表 ----
  if (!Array.isArray(d.decklist)) {
    problem(where, 'decklist 缺失');
  } else {
    const sum = d.decklist.reduce((s, c) => s + (c.count ?? 0), 0);
    if (sum !== DECK_SIZE) problem(where, `decklist 合计 ${sum} 张，应为 ${DECK_SIZE}`);

    for (const c of d.decklist) {
      checkedDecklistCards++;
      const real = lib.byId(c.id);
      if (!real) {
        problem(where, `decklist 卡 id ${c.id} 在卡表中不存在`);
        continue;
      }
      if (real.name !== c.name) {
        problem(where, `decklist 卡 ${c.id} 名不符：文件=${c.name} 卡表=${real.name}`);
      }
      if (c.count < 1 || c.count > 3) {
        problem(where, `decklist 卡 ${c.name} 张数 ${c.count} 超出一代 3 张上限`);
      }
      // 职业一致性：非中立卡必须属于该卡组的职业
      if (real.cls !== '中立' && real.cls !== d.class) {
        problem(where, `decklist 卡 ${c.name} 属 ${real.cls}，但卡组职业是 ${d.class}`);
      }
    }
  }

  // ---- costCurve：应等于 decklist 的费用分布 ----
  if (d.costCurve && Array.isArray(d.decklist)) {
    const fromList = {};
    for (const c of d.decklist) {
      const real = lib.byId(c.id);
      if (!real) continue;
      fromList[real.cost] = (fromList[real.cost] ?? 0) + c.count;
    }
    const curveSum = Object.values(d.costCurve).reduce((s, v) => s + v, 0);
    if (curveSum !== DECK_SIZE) problem(where, `costCurve 合计 ${curveSum}，应为 ${DECK_SIZE}`);
    for (const [k, v] of Object.entries(fromList)) {
      if ((d.costCurve[k] ?? 0) !== v) {
        problem(where, `costCurve[${k}]=${d.costCurve[k] ?? 0}，但代表卡表里是 ${v} 张`);
      }
    }
  }

  // ---- cards：并集视图，驱动推断 ----
  if (!Array.isArray(d.cards) || d.cards.length === 0) {
    problem(where, 'cards 为空，推断层拿不到任何证据');
  } else {
    for (const c of d.cards) {
      checkedCards++;
      const real = lib.byId(c.id);
      if (!real) {
        problem(where, `cards 卡 id ${c.id} (${c.name}) 在卡表中不存在`);
        continue;
      }
      if (real.name !== c.name) {
        problem(where, `cards 卡 ${c.id} 名不符：文件=${c.name} 卡表=${real.name}`);
      }
      if (real.cost !== c.cost) {
        problem(where, `cards 卡 ${c.name} 费用不符：文件=${c.cost} 卡表=${real.cost}`);
      }
      if (real.type !== c.type) {
        problem(where, `cards 卡 ${c.name} 类型不符：文件=${c.type} 卡表=${real.type}`);
      }
      if (c.presence < 0 || c.presence > 1) {
        problem(where, `cards 卡 ${c.name} presence=${c.presence} 超出 [0,1]`);
      }
      if (c.avgCount != null && c.avgCount < 0) {
        problem(where, `cards 卡 ${c.name} avgCount 为负`);
      }
      // expectedTurn 由 build-decks 直接取费用，0 费卡为 0 属正常
      if (c.expectedTurn != null && (c.expectedTurn < 0 || c.expectedTurn > 10)) {
        warning(where, `cards 卡 ${c.name} expectedTurn=${c.expectedTurn} 异常`);
      }
    }

    // presence 全 0/1 说明退回了「代表卡表」，推断会退化成数命中张数。
    // 但簇内只有 1 套样本时 presence 只能是 0 或 1，属数学必然，不算问题——
    // 那种情况由下面的「样本量」统计单独报告。
    const samples = d.source?.sampleDecks ?? 1;
    const binary = d.cards.filter((c) => c.presence === 0 || c.presence === 1).length;
    if (binary === d.cards.length && d.cards.length > 5 && samples > 1) {
      problem(where, `cards 的 presence 全是 0/1（${d.cards.length} 张，样本 ${samples} 套），并集视图退化`);
    }
  }

  // ---- signature：必须在 cards 里，且不能是跨职业通用卡 ----
  for (const s of d.signature ?? []) {
    const inCards = (d.cards ?? []).some((c) => c.name === s);
    if (!inCards) problem(where, `signature「${s}」不在 cards 里`);
    const real = lib.byName(s);
    if (real.length === 0) problem(where, `signature「${s}」在卡表中查不到`);
    else if (real[0].cls !== '中立' && real[0].cls !== d.class) {
      problem(where, `signature「${s}」属 ${real[0].cls}，但卡组职业是 ${d.class}`);
    }
  }

  // ---- 基本字段 ----
  if (typeof d.prior !== 'number' || d.prior <= 0) problem(where, 'prior 缺失或非正数');
  if (!d.class) problem(where, 'class 缺失');
  if (!d.name) problem(where, 'name 缺失');

  // ---- 官方 hash 交叉验证 ----
  // hash 形如 1.<class_id>.<牌码>...，第 2 段就是官方职业编号。
  // 拿它和解析出的职业对撞，能抓出整条解析链上的职业错位。
  const h = d.source?.representative?.hash;
  if (h) {
    const parts = h.split('.');
    const clsIdInHash = Number(parts[1]);
    const idByName = ruleset.classById
      ? [...ruleset.classById.entries()].find(([, n]) => n === d.class)?.[0]
      : null;
    if (idByName != null && Number(idByName) !== clsIdInHash) {
      problem(where, `hash 里的职业编号 ${clsIdInHash} 与解析出的 ${d.class}(${idByName}) 不一致`);
    }
    // hash 的牌码个数应等于代表卡表总张数
    const nCodes = parts.length - 2;
    if (Array.isArray(d.decklist)) {
      const sum = d.decklist.reduce((s, c) => s + (c.count ?? 0), 0);
      if (nCodes !== sum) {
        problem(where, `hash 含 ${nCodes} 个牌码，但代表卡表合计 ${sum} 张`);
      }
    }
  }
}

// ---- 卡表自身 ----
const ids = new Set();
for (const c of lib.cards) {
  if (ids.has(c.id)) problem('卡表', `卡 id 重复: ${c.id}`);
  ids.add(c.id);
  if (!CARD_TYPES.has(c.type)) problem('卡表', `${c.id} ${c.name} 类型异常: ${c.type}`);
  if (c.cost == null || c.cost < 0) problem('卡表', `${c.id} ${c.name} 费用异常: ${c.cost}`);
}
if (lib.cards.length !== 904) warning('卡表', `卡数 ${lib.cards.length}，预期 904`);

// ---- 样本量统计：这是卡组库质量的根本约束 ----
const oneShot = deckLib.decks.filter((d) => (d.source?.sampleDecks ?? 0) === 1);
const totalSamples = deckLib.decks.reduce((s, d) => s + (d.source?.sampleDecks ?? 0), 0);
if (oneShot.length > deckLib.decks.length * 0.3) {
  warning(
    '卡组库',
    `${oneShot.length}/${deckLib.decks.length} 个原型只有 1 套样本（全库仅 ${totalSamples} 套），` +
      `这些原型的 presence 恒为 1.0、统计量无意义；官方站点每职业可抓 1000 套`,
  );
}

// ---- 报告 ----
const priorSum = deckLib.decks.reduce((s, d) => s + (d.prior ?? 0), 0);
console.log(`卡表 ${lib.cards.length} 张，卡组 ${deckLib.decks.length} 套（样本合计 ${totalSamples} 套）`);
console.log(`校验：卡组内 cards[] ${checkedCards} 条、decklist[] ${checkedDecklistCards} 条`);
console.log(`prior 合计 ${priorSum.toFixed(4)}（各原型出场率之和，聚类分桶后 <1 属正常）`);
console.log('');

if (warn.length) {
  console.log(`提醒 ${warn.length} 条：`);
  for (const w of warn.slice(0, 20)) console.log(`  ! ${w}`);
  if (warn.length > 20) console.log(`  ... 另有 ${warn.length - 20} 条`);
  console.log('');
}

if (problems.length) {
  console.log(`问题 ${problems.length} 条：`);
  for (const p of problems.slice(0, 40)) console.log(`  ✗ ${p}`);
  if (problems.length > 40) console.log(`  ... 另有 ${problems.length - 40} 条`);
  process.exit(1);
} else {
  console.log('问题 0 条');
}
