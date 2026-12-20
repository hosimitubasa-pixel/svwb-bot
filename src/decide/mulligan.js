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

  /** 拉拉土4（SVWB 5v5 分座寻优 +6.99pp, t=1.84）：先手 ≤1费+炼金炉/戏法/歌剧/审讯(+8.3pp)；后手 ≤2费+元素支配者/甜蜜猎食者/饕餮魔咒/可爱杰作(+5.8pp)。 */
  lala4: Object.freeze({
    label: 'lala4',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10031210', '11031120', '11033110', '11033310']),
      maxCost: 1,
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10533110', '10732120', '10733310', '10734120']),
      maxCost: 2,
    }),
  }),

  /** 打脸龙（Round 1 Step B pos1 1680局 3种子PK 43.57%，较旧预设 40.80% +2.77pp）：先手留1费快攻+尘土/意志，后手留低费铺场+利牙/绝倒/尘土。 */
  facedragon: Object.freeze({
    label: 'facedragon',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10041110', '10941110', '10941310', '10943110', '10803310']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10041110', '10941110', '10943310', '10942110', '10941310', '10942310', '10943110']),
    }),
  }),

  /** 控制跳费龙（+12.0pp, t=2.92）：精准保留跳费与关键核心（波摇花·夕夜/古旧天刀·波菈莱/禁牙的变貌·诺玛格达拉/龙之启示）。 */
  ctrldragon: Object.freeze({
    label: 'ctrldragon',
    keepCardIds: Object.freeze(['10544120', '10644120', '10944120', '10042310']),
  }),

  /** 证据皇2（Round 8 Step B low_curve 3种子PK 53.93%，较 off 51.25% +2.68pp，3/3 胜，worst=+0.70pp）：先手保卖报人/设计师/无音包围/理想国/伊德梅塔/须臾剑士；后手保卖报人/无音包围/伊德梅塔/问答。 */
  evidenceroyal2: Object.freeze({
    label: 'evidenceroyal2',
    first: Object.freeze({
      keepCardIds: Object.freeze(['11021110', '11022110', '10722310', '11003210', '10624120', '10021110']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['11021110', '10722310', '10624120', '11023310']),
    }),
  }),

  /** 快攻梦魇1（Round 4 Step B pos1 1680局 3种子PK 44.49%，较旧预设 43.21% +1.28pp，分座去幽冥/木乃伊先手滞留）。 */
  aggronm: Object.freeze({
    label: 'aggronm',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10851120', '10052110', '10954120', '10753310', '10851130', '10951110']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10851130', '10051130', '10851120', '10052110', '10951110', '10753310']),
    }),
  }),

  /** 控制证据皇（Round 13 Step B low_curve 3种子PK 59.66%，较 off 56.88% +2.79pp，3/3 胜，worst=+1.48pp）：先手留卖报人/设计师/伊德梅塔/日常/无音包围；后手留设计师/卖报人/无音包围/伊德梅塔/日常/谍报兵。 */
  ctrlroyal: Object.freeze({
    label: 'ctrlroyal',
    first: Object.freeze({
      keepCardIds: Object.freeze(['11021110', '11022110', '10624120', '10823310', '10722310']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['11022110', '11021110', '10722310', '10624120', '10823310', '10722110']),
    }),
  }),

  /** 拉拉证据土（ev_c1c2 3种子450局PK 47.78% vs 旧预设45.78% +2.00pp, 2/3胜, 后手34.2%→40.9% +6.7pp）：先手≤1费+审讯/小型怪兽/无聊顾问/炼金炉/拉拉；后手≤2费+无聊顾问/炼金炉/小型怪兽/戏法女巫/迷人怪兽/甜美存在。 */
  lalaevidence: Object.freeze({
    label: 'lalaevidence',
    first: Object.freeze({
      keepCardIds: Object.freeze(['11033310', '10731120', '11032110', '10031210', '10734110']),
      maxCost: 1,
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['11032110', '10031210', '10731120', '11031120', '10732110', '10733110']),
      maxCost: 2,
    }),
  }),
  /** 进化兔教1（1680局3种子PK E2_pos1 56.16%，较 off 54.11% +2.05pp，最低种子也有 54.91%）。 */
  evobishop: Object.freeze({
    label: 'evobishop',
    first: Object.freeze({
      keepCardIds: Object.freeze(['11061110', '10864110', '11063310', '10962120', '10864120', '11062110']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10864110', '10864120', '10861110', '11062110', '11062310', '10962120', '11064110']),
    }),
  }),
  /** 兔教2（Round 14 Step B pos_top4 3种子PK 54.87%，较旧预设 53.52% +1.35pp，2/3 胜）：先手留拉碧妲赫特/莉迪耶尔/迪纳梅斯/莉莉尤姆；后手留羽翼石像/威胁的残渣/迪纳梅斯/矫正者。 */
  rabbit2: Object.freeze({
    label: 'rabbit2',
    first: Object.freeze({
      keepCardIds: Object.freeze(['11064110', '10864120', '11002110', '10861110']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10062210', '10862310', '11002110', '11063110']),
    }),
  }),
  /** 造物仇1（Round 2 Step B pos3 1680局 3种子PK 43.42%，较 off 40.57% +2.86pp，3/3 种子全胜）。 */
  artifact: Object.freeze({
    label: 'artifact',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10874120', '10974110', '10573310', '10773110', '10773310']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['11071120', '10874120', '10774120']),
    }),
  }),

  /** 中速梦魇2（2 制造麻烦的唤灵师版本 M2 双种子 1,120 局 +1.30pp vs M0）：先手留莉莉姆/拉兹/幽冥中尉/格莫瑞/迪纳梅斯/夜之歌/渊底上校/猫咪/唤灵师；后手留莉莉姆/拉兹/幽冥中尉/夜之歌/渊底上校/唤灵师/猫咪。 */
  midnm: Object.freeze({
    label: 'midnm',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10851120', '10751120', '10951120', '11054120', '11002110', '10753310', '10952110', '10752110', '10552110']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10851120', '10751120', '10951120', '10753310', '10952110', '10552110', '10752110']),
    }),
  }),

  /** 证据梦魇1（干净引擎 P2 分座寻优 +8.71pp, t=2.40）：先手留亨莉雅妲/拉兹/猫咪/演唱会/幽冥中尉/迪纳梅斯/告别入殓师/审讯/格莫瑞(+9.2pp)；后手留亨莉雅妲/拉兹/猫咪/演唱会/幽冥中尉/迪纳梅斯(+8.3pp)。 */
  evidencenm: Object.freeze({
    label: 'evidencenm',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10002110', '10751120', '10752110', '10753310', '10951120', '11002110', '11051110', '11053310', '11054120']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10002110', '10751120', '10752110', '10753310', '10951120', '11002110']),
    }),
  }),

  /** 中速梦魇1（干净引擎 P2 分座寻优 +8.92pp, t=3.40）：先手留大游戏世界/猫咪/赛蕾丝/幽冥中尉/告别入殓师/审讯/格莫瑞(+6.7pp)；后手留大游戏世界/猫咪/徒姬/赛蕾丝/幽冥中尉/伽罗塔德/告别入殓师/永住守墓人(+10.8pp)。 */
  gremorynm: Object.freeze({
    label: 'gremorynm',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10503210', '10752110', '10854120', '10951120', '11051110', '11053310', '11054120']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10503210', '10752110', '10754110', '10854120', '10951120', '10954120', '11051110', '11052110']),
    }),
  }),

  /** 打脸龙1（Round 3 Step B curve 1680局 3种子PK 41.99%，较旧预设 39.79% +2.20pp，3/3 种子全胜）：剔除决断龙人，先手强化1-2费及尘土，后手留低费+阿尔菲德/波菈莱。 */
  gilvadragon: Object.freeze({
    label: 'gilvadragon',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10941110', '10941310', '10942110', '11043310', '10943110', '10842120']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10941110', '10941310', '10802110', '10942110', '10644120', '10842120']),
    }),
  }),

  /** 兔教1（Round 3 588g PK 57.99%，较旧预设 55.02% +2.98pp，t=1.72，先手+6.0pp）：先手保拉碧妲赫特/莉迪耶尔/迪纳梅斯/莉莉尤姆；后手保迪纳梅斯/珂蕾特/证言/艾克夏丝/莉莉尤姆/羽翼石像。 */
  rabbit1: Object.freeze({
    label: 'rabbit1',
    first: Object.freeze({
      keepCardIds: Object.freeze(['11064110', '10864120', '11002110', '10861110']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['11002110', '10863110', '11063310', '11001110', '10861110', '10062210']),
    }),
  }),

  /** 证据皇3（升级强敌 P2 分座寻优 +9.63pp, t=2.59）：先手 ≤1费 + 剑士/罗德诺艾尔/伊德梅塔/响爪分队长/塞扎尔/俏皮设计师(+7.5pp)；后手 ≤2费 + 剑士/无音包围/响爪/吉尔达利娅/塞扎尔/玛尔斯/设计师/诺·莱芙(+11.2pp)。 */
  evidenceroyal3: Object.freeze({
    label: 'evidenceroyal3',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10021110', '10624110', '10624120', '10723110', '10724120', '11022110']),
      maxCost: 1,
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10021110', '10722310', '10723110', '10724110', '10724120', '10824120', '11022110', '11024110']),
      maxCost: 2,
    }),
  }),

  /** 节奏妖（Round 6 Step B + 后手1费曲线补全 3种子PK 61.33%，较旧版 60.22% +1.22pp，后手+2.44pp，d=[+1.00, 0.00, +2.67]）。 */
  tempoelf: Object.freeze({
    label: 'tempoelf',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10503210', '11013310', '10501110', '10514120', '10814110', '11012110', '10711120']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10503210', '10501110', '10711120', '11012110', '11012310', '10814120', '10514120', '11013310', '11014110']),
    }),
  }),

  /** 连击妖倒吊人（Round 11 Step B engine_low 3种子PK 52.92%，较 comboelf 51.02% +1.90pp，2/3 胜）。 */
  hangedelf: Object.freeze({
    label: 'hangedelf',
    first: Object.freeze({
      keepCardIds: Object.freeze(['10503210', '10714110', '10912110', '11001110', '10514120', '10914110']),
    }),
    second: Object.freeze({
      keepCardIds: Object.freeze(['10503210', '10714110', '11001110', '10614120', '10913110', '10912110', '10514120']),
    }),
  }),

  /** 连击妖先后手统一留牌。 */
  comboelf: Object.freeze({
    label: 'comboelf',
    keepCardIds: Object.freeze(['10503210', '10714110', '11001110', '10912110']),
    keepNames: Object.freeze(['大游戏世界', '操量的安纳提玛·达斯特迪兹', '爱意天使·艾克夏丝', '根延潜伏者']),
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
  lalaevidence: 'lalaevidence',
  facedragon: 'facedragon',
  ctrldragon: 'ctrldragon',
  evidenceroyal2: 'evidenceroyal2',
  evidenceroyal3: 'evidenceroyal3',
  aggronm: 'aggronm',
  ctrlroyal: 'ctrlroyal',
  midnm: 'midnm',
  evidencenm: 'evidencenm',
  gremorynm: 'gremorynm',
  gilvadragon: 'gilvadragon',
  rabbit1: 'rabbit1',
  evobishop: 'evobishop',
  rabbit2: 'rabbit2',
  rabbit: 'rabbit2',
  artifact: 'artifact',
  tempoelf: 'tempoelf',
  hangedelf: 'hangedelf',
  comboelf: 'comboelf',
});

/** 把单个规则对象编译成 `(hc) => boolean` 判定器。 */
function compileMulliganRule(rule) {
  const r = rule && typeof rule === 'object' ? rule : {};
  const ids = new Set((r.keepCardIds ?? []).map((x) => String(x)));
  const names = new Set((r.keepNames ?? []).map((x) => String(x)));
  const maxCost = Number.isFinite(r.maxCost) ? Number(r.maxCost) : null;
  return (hc) => {
    if (!hc || typeof hc !== 'object') return false;
    const id = hc.cardId ?? hc.id;
    if (id != null && ids.has(String(id))) return true;
    if (maxCost !== null && Number(hc.cost ?? 99) <= maxCost) return true;
    return hc.name != null && names.has(String(hc.name));
  };
}

/**
 * 把预设名编译成引擎要的 `{ label, keep }`。
 * 支持统一规则或 `{ first, second }` 分座规则。
 *
 * @param {string|object|null} spec 预设名（大小写不敏感）或内联规格。
 * @returns {{ label: string, keep: (hc: object, seat?: string) => boolean }|null} `null` = 不换牌。
 */
export function makeMulligan(spec) {
  if (spec == null) return null;
  const name = typeof spec === 'string' ? spec.trim() : 'custom';
  if (typeof spec === 'string' && (name === '' || name.toLowerCase() === 'none' || name === '0')) {
    return null;
  }

  const resolved = typeof spec === 'string'
    ? MULLIGAN_PRESETS[ALIASES[name.toLowerCase()] ?? name]
    : spec;
  if (resolved == null) {
    // 名字打错时**抛错**而不是静默不换牌：静默会让「换了半天没效果」的 bench
    // 看起来像策略无效，排查成本远高于直接失败。
    throw new Error(`makeMulligan: 未知的换牌预设「${name}」（可用：${Object.keys(MULLIGAN_PRESETS).join(', ')}）`);
  }

  const baseFn = compileMulliganRule(resolved);
  const firstFn = resolved.first && typeof resolved.first === 'object' ? compileMulliganRule(resolved.first) : baseFn;
  const secondFn = resolved.second && typeof resolved.second === 'object' ? compileMulliganRule(resolved.second) : baseFn;

  return {
    label: resolved.label ?? 'custom',
    keep(hc, seat = 'first') {
      return seat === 'second' ? secondFn(hc) : firstFn(hc);
    },
  };
}

/** 预设名列表，给 CLI 的 usage 文本用。 */
export function mulliganPresetNames() {
  return Object.keys(MULLIGAN_PRESETS);
}
