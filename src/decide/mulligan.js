// 起手换牌（mulligan）预设。
//
// 引擎侧的钩子早就有了：`src/adapter/mock-game.js` 的 `createGame({ mulligan })`
// 接 `{ keep: (handCard) => boolean }`，`src/train/vec_env.js` 也已经一路透传，
// `tools/train/bench.mjs` 还有 `--mulligan-ids / --mulligan-tier1 / --mulligan-tier2 /
// --mulligan-max-cost` 四个 flag。所以**缺的从来不是钩子，而是「留什么」的口径**。
//
// ⚠ 先看这条已被实测否定的历史结论（`bench.mjs` L1146-1156，deck 142、32 seeds × 120 局、
// k=36、r12mix1）：
//   不换牌（基线）                      = 88.98
//   tier1 三张（= 用户口径无条件留）     = 82.18  ⇒ −6.80
//   tier2 两张                          = 78.45  ⇒ −10.53
//   tier1 + tier2 五张（= 用户口径全集） = 83.93  ⇒ −5.05
// 用户口述「起手留 大游戏世界 / 安娜 / 爱意天使 / 根延潜伏者，其余换掉」**机械执行是亏的**，
// 原因不是钩子有 bug，而是那张名单是「关键卡」，名单之外被换掉的是**低费连击垫子**
// （发芽组员 1 费、枝叶大姐大 2 费、虫风花的飞翔 2 费）——用户自己说的「靠正常场面交换
// 混到进化回合」正是靠这批垫子，换掉等于每局自己拆引擎。
//
// 所以这里给三个预设，`user` 是口述原文（留档 + 可复现），`keepEngine` 是**它对意图的
// 修正版**：留全部 `cost <= 2` 的牌 + 安娜本体，只把 6/7 费终端与 4 费橙醉换掉。
// 后者才是「留关键卡、也留垫子」的合理读法，且是本文档写就时**尚未测过**的新假设。

/**
 * 卡组 142 各预设。
 *
 * 一律用 **cardId**（稳定）匹配；`keepNames` 只作兜底，给手工造 HandCard 的测试用。
 * `maxCost` = 费用 <= N 的牌也留（口述之外的「保垫子」开关）。
 */
export const MULLIGAN_PRESETS = Object.freeze({
  /** 口述原文：四张关键卡必留，其余全换。**已实测 −5.05，留档用**。 */
  user: Object.freeze({
    label: 'user',
    keepCardIds: Object.freeze(['10503210', '10714110', '11001110', '10912110']),
    keepNames: Object.freeze(['大游戏世界', '操量的安纳提玛·达斯特迪兹', '爱意天使·艾克夏丝', '根延潜伏者']),
  }),

  /**
   * 口述意图的修正版：**留垫子**。
   *   · `maxCost: 2` ⇒ 发芽组员/艾克夏丝/虫风花的飞翔/根延潜伏者/细剑师/枝叶大姐大 全留；
   *   · 额外保安娜本体（4 费，是唯一必留的高费卡）；
   *   · 被换掉的只有 6 费鹿王、7 费塞德斯&梅希亚、4 费绯岸橙醉、3 费魅禄/曲千代。
   * 6/7 费终端在起手是纯死牌（前 5 回合打不出），换掉它们换回低费垫子才是净收益。
   */
  keepEngine: Object.freeze({
    label: 'keepEngine',
    keepCardIds: Object.freeze(['10714110']),
    maxCost: 2,
  }),

  /** 只留安娜本体（最小干预对照臂）。 */
  anaOnly: Object.freeze({
    label: 'anaOnly',
    keepCardIds: Object.freeze(['10714110']),
  }),

  /** 土片巫师（deck 63 证据土法）：留低费产土载体/润滑/引擎（炼金炉/小型怪兽/智慧光辉/暴食的零嘴/审讯）与迷歌侦探，换掉奇美拉/明越花/小憩/无聊顾问。 */
  earth63: Object.freeze({
    label: 'earth63',
    keepCardIds: Object.freeze(['10031210', '10731120', '10031310', '10732310', '11033310', '11034110']),
  }),

  /** 土片巫师（deck 51 6费拉拉安瑟姆轴）：留低费产土/护脸（炼金炉/小型怪兽/甜蜜猎食者/暴食的零嘴/炼金炎爆/迷人怪兽）与 6 费拉拉安瑟姆，换掉 7/8 费终局牌。 */
  earth51: Object.freeze({
    label: 'earth51',
    keepCardIds: Object.freeze(['10031210', '10731120', '10732120', '10732310', '10433310', '10732110', '10734110']),
  }),

  /** 愚者增幅巫师（主力最优留牌）：留琪可+琳库露+大游戏世界+小憩(早蹭增幅)+1费控场/过牌（理想国/解谜/暴风破/智慧光辉/炼金炉），换掉高费减费随从与2费法术。 */
  fool: Object.freeze({
    label: 'fool',
    keepCardIds: Object.freeze(['10503210', '11003210', '10534110', '10031310', '10131320', '10831310', '11032310', '10833310', '10833110', '10031210']),
  }),

  /** 愚者增幅巫师（精准找琪可+琳库露+大游戏世界版）：前期全力找琪可防被打死，只留琪可/琳库露/大游戏世界/暴风破/智慧光辉/炼金炉，果断换掉小憩/理想国/解谜/余韵/萨米/坦忒拉/阿罗。 */
  foolTico: Object.freeze({
    label: 'foolTico',
    keepCardIds: Object.freeze(['10833110', '10534110', '10503210', '10831310', '10031310', '10031210']),
  }),

  /** 愚者增幅巫师（v4 提速留坦忒拉版）：留大游戏世界/理想国/琳库露/智慧光辉/解谜/小憩/琪可/坦忒拉(早蹭增幅)/炼金炉，换掉不抽牌暴风破。 */
  foolTatra: Object.freeze({
    label: 'foolTatra',
    keepCardIds: Object.freeze(['10503210', '11003210', '10534110', '10031310', '11032310', '10833310', '10833110', '10834110', '10031210']),
  }),

  /** 拉拉土法（先手678/后手567连拍版）：必留拉拉安瑟姆 + 1~2费产土/过牌（炼金炉/解谜旋律/理想国/大游戏世界/小型怪兽/暴食的零嘴/审讯/智慧光辉），换掉高费奇美拉/歌剧助手/甜美存在/饕餮魔咒/无聊顾问。 */
  lala: Object.freeze({
    label: 'lala',
    keepCardIds: Object.freeze(['10734110', '10031210', '11032310', '11003210', '10503210', '10731120', '10732310', '11033310', '10031310']),
  }),

  /** 拉拉土4（对齐实机留牌）：必留拉拉安瑟姆(10734110)、3费迷人怪兽(10732110)及全部 ≤2 费低费卡，换掉 4~8 费高费牌。 */
  lala4: Object.freeze({
    label: 'lala4',
    keepCardIds: Object.freeze(['10734110', '10732110']),
    maxCost: 2,
  }),
});

/** 预设名的别名（`--mulligan-preset` 不区分大小写）。 */
const ALIASES = Object.freeze({
  user: 'user',
  verbal: 'user',
  keepengine: 'keepEngine',
  engine: 'keepEngine',
  anaonly: 'anaOnly',
  ana: 'anaOnly',
  earth63: 'earth63',
  earth51: 'earth51',
  fool: 'fool',
  fooltico: 'foolTico',
  fooltatra: 'foolTatra',
  lala: 'lala',
  lala4: 'lala4',
});

/**
 * 把预设名编译成引擎要的 `{ label, keep }`。
 *
 * @param {string|object|null} spec 预设名（大小写不敏感）或内联规格。
 * @returns {{ label: string, keep: (hc: object) => boolean }|null} `null` = 不换牌。
 */
export function makeMulligan(spec) {
  if (spec == null) return null;
  const name = String(spec).trim();
  if (name === '' || name.toLowerCase() === 'none' || name === '0') return null;

  const resolved = typeof spec === 'string'
    ? MULLIGAN_PRESETS[ALIASES[name.toLowerCase()] ?? name]
    : spec;
  if (resolved == null) {
    // 名字打错时**抛错**而不是静默不换牌：静默会让「换了半天没效果」的 bench
    // 看起来像策略无效，排查成本远高于直接失败。
    throw new Error(`makeMulligan: 未知的换牌预设「${name}」（可用：${Object.keys(MULLIGAN_PRESETS).join(', ')}）`);
  }

  const ids = new Set((resolved.keepCardIds ?? []).map((x) => String(x)));
  const names = new Set((resolved.keepNames ?? []).map((x) => String(x)));
  const maxCost = Number.isFinite(resolved.maxCost) ? Number(resolved.maxCost) : null;

  return {
    label: resolved.label ?? 'custom',
    keep(hc) {
      if (!hc || typeof hc !== 'object') return false;
      const id = hc.cardId ?? hc.id;
      if (id != null && ids.has(String(id))) return true;
      if (maxCost !== null && Number(hc.cost ?? 99) <= maxCost) return true;
      return hc.name != null && names.has(String(hc.name));
    },
  };
}

/** 预设名列表，给 CLI 的 usage 文本用。 */
export function mulliganPresetNames() {
  return Object.keys(MULLIGAN_PRESETS);
}
