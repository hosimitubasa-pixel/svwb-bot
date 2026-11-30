#!/usr/bin/env node
/**
 * 从官方原始归档里抽出「纹章」清单。
 *
 * 纪律（与 wb/ 下其它脚本一致）：build-* 只做本地解析，永远不碰网络。
 * 输入：data/cards/raw/sv-wb-cards-raw.json（fetch-cards.js 的原样归档）
 * 输出：data/emblems.json
 *
 * 为什么需要这个文件：sv-cards.json 里 0 张卡带 emblem 字段，纹章的能力正文
 * **在任何机读源里都不存在**（官网 66 张「涉及纹章的卡」正文全是
 * 「使自己获得『纹章：X』」这一句授予语，纹章本体不在 904 张卡之列；
 * 本体资源 sv2/textassets 里 Chs.bytes 只有 2 次「纹章」，且不含卡牌正文）。
 * 所以这里能拿到的只有三样东西，但三样都硬：
 *   1. 纹章名本身（= 唯一的身份标识，引擎按名字去重叠加）
 *   2. 授予途径（哪张卡、什么时机、给谁）——决定动作编码与触发点
 *   3. 官方 FAQ 里顺带写出的效果片段（「自己的每回合中可触发1次，对自己的
 *      主战者造成1点伤害」「倒计数会-1」这种），是效果正文的唯一可信碎片
 *
 * 用法：node tools/wb/build-emblems.js
 */

import fs from 'node:fs';

const RAW = 'data/cards/raw/sv-wb-cards-raw.json';
const OUT = 'data/emblems.json';

const strip = (s) => String(s ?? '').replace(/<[^>]+>/g, '');

/** 从一段文本里抽出「使自己/使对手获得『纹章：X』」 */
function gainClauses(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/使(自己|对手)获得『纹章：([^』]{1,40})』/g)) {
    out.push({ who: m[1] === '自己' ? 'self' : 'foe', name: m[2] });
  }
  return out;
}

/** 一句话所属的时机标签（【入场曲】/【进化时】…）。纹章授予一律挂在某个时机上。 */
function timingOf(text, index) {
  const head = String(text).slice(0, index);
  const tags = [...head.matchAll(/【([^】]{1,8})】/g)].map((m) => m[1]);
  return tags.length ? tags[tags.length - 1] : null;
}

const raw = JSON.parse(fs.readFileSync(RAW, 'utf8'));
const byName = new Map();

function touch(name) {
  if (!byName.has(name)) {
    byName.set(name, {
      name,
      // 授予方：可能多张卡（同名卡的异画、或同一纹章被两种途径给出）
      grants: [],
      // 官方 FAQ 里关于这个纹章的一手说明。效果正文缺失时，这是唯一依据。
      faq: [],
      // 纹章本体是否存在倒计数：只有 FAQ 提到「倒计数」时才为 true（见 setCountdown）
      countdownMentioned: false,
    });
  }
  return byName.get(name);
}

for (const c of raw) {
  const k = c?.common ?? {};
  const cardId = k.card_id;
  const name = k.name;
  if (!cardId) continue;

  // 三处正文都要看：本体、进化后、起始卡（starter_card 是新手卡池的同一张卡）
  const fields = [
    ['common.skill_text', k.skill_text],
    ['evo.skill_text', c.evo?.skill_text],
    ['starter.skill_text', k.starter_card?.skill_text],
  ];
  const seen = new Set();
  for (const [field, text] of fields) {
    if (!text) continue;
    // 先剥掉 <color=Keyword> 之类的标签：官方正文里「【入场曲】」写作
    // 【<color=Keyword>入场曲</color>】，不剥就取不到时机标签。
    const clean = strip(text);
    for (const g of gainClauses(clean)) {
      const key = `${g.who}|${g.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const e = touch(g.name);
      // 同一张卡的入场曲/进化时可能各给一次，按 (卡, 时机, 对象) 去重
      const at = clean.search(/使(自己|对手)获得『纹章：/);
      const timing = timingOf(clean, at < 0 ? 0 : at);
      if (e.grants.some((x) => x.cardId === cardId && x.timing === timing && x.who === g.who)) continue;
      e.grants.push({ cardId, cardName: name, who: g.who, timing, field });
    }
  }

  for (const q of k.questions ?? []) {
    const qq = strip(q.question);
    const aa = strip(q.answer);
    if (!qq.includes('纹章')) continue;
    for (const m of qq.matchAll(/纹章：([^』]{1,40})/g)) {
      const e = touch(m[1].trim());
      e.faq.push({ cardId, question: qq, answer: aa });
      if (/倒计数/.test(qq) || /倒计数/.test(aa)) e.countdownMentioned = true;
    }
  }
}

const list = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
const out = {
  // ⚠️ 这个脚本只做**本地纯解析**，产出的是**骨架**（name / grants / 推断的 countdown）。
  // 它会整个覆盖 data/emblems.json，把已有的 body 与派生 effects 全部清掉。
  // 正文的正源是官网 API 的 data.specific_effect_card_info（id = 授予卡 id + 2），
  // 由 logs/_refetch_bycard.mjs 之类抓取补齐。除非明确就是想重建骨架，否则别跑本脚本。
  _note:
    '纹章（emblem）清单。**正文**来自官网 CardList API 的 data.specific_effect_card_info' +
    '（specific_effect_type===1 即纹章，id 恒为授予卡 id + 2，63/63 已核对），写在各条目的 body 字段。' +
    '**注意**：本脚本自身不联网，重跑只重建骨架并覆盖掉 body/effects。' +
    '引擎按 name 去重（官方 FAQ 三处一致：已有同名纹章时不会获得第二个）。' +
    'countdown 可为 null —— 纹章不一定有倒计数，null 表示永久、永不递减。',
  _source: 'data/cards/raw/sv-wb-cards-raw.json',
  _builtAt: new Date().toISOString().slice(0, 10),
  rules: {
    // 官方 FAQ 三处一致回答「不会」（已有的同名纹章不会再获得一个）
    stacking: 'IGNORE',
    // 纹章区独立于场地，上限 5（2026-02 规则确认）
    zoneMax: 5,
    // 纹章不占场地格：场地 5 格只由随从 + 护符占用
    occupiesBoard: false,
  },
  count: list.length,
  emblems: list,
};

fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(`纹章 ${list.length} 个 → ${OUT}`);
const withFaq = list.filter((e) => e.faq.length).length;
const withCd = list.filter((e) => e.countdownMentioned).length;
console.log(`  带官方 FAQ 说明 ${withFaq} 个；明确有倒计数 ${withCd} 个`);
console.log(`  授予途径合计 ${list.reduce((n, e) => n + e.grants.length, 0)} 条`);
for (const e of list.slice(0, 6)) {
  const g = e.grants[0];
  console.log(`  - ${e.name}  ← ${g ? `${g.cardId} ${g.cardName} [${g.timing ?? '—'}] → ${g.who}` : '?'}`);
}
