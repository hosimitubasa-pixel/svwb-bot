// 状态 → 紧凑文本。LLM 看到的一切都从这里出来。
// 格式规范见 docs/state-format.md —— 改动渲染格式等于改动 prompt，必须同步更新文档。
//
// 去具体游戏专名：场面标记一律经 ruleset.grantLabels 翻译，本文件不认 taunt / divineShield
// 这类词，只认 grant。关键词的中文说明表也不在这里维护，由 ruleset 提供。

/**
 * 渲染一个玩家的场面行。
 * 合法性标记（守护/突进/屏障…）走 grant → 中文；决策关键词（入场曲/谢幕曲…）原样带出，
 * 因为 LLM 需要它们评估威胁与节奏。
 *
 * @param {import('../core/types.js').Unit[]} board
 * @param {object} ruleset
 */
function renderBoard(board, ruleset) {
  if (!board?.length) return '无';
  return board
    .map((m, i) => {
      const tags = [...ruleset.grantLabels(m.grants ?? [])];
      if (m.evolved) tags.push('已进化');
      if (m.hasAttackedThisTurn) tags.push('本回合已攻击');
      else if (m.canAttack) tags.push('可攻击');
      const tagStr = tags.length ? ` (${tags.join(',')})` : '';

      const kw = (m.keywords ?? []).filter((k) => ruleset.isDecision(k));
      const kwStr = kw.length ? ` {${kw.join('·')}}` : '';

      return `[${i + 1}] ${m.attack}/${m.health} ${m.name}${tagStr}${kwStr}`;
    })
    .join('  ');
}

/** 渲染我方面板（手牌可见）。 */
function renderMe(me, ruleset) {
  const label = ruleset.resource?.label ?? '资源';
  const hand = me.hand
    .map((c) => {
      const body = c.type === 'follower' ? `${c.cost}费 ${c.attack}/${c.health}` : `${c.cost}费`;
      const kw = (c.keywords ?? []).filter((k) => ruleset.isDecision(k));
      return `${c.name}(${body}${kw.length ? ` {${kw.join('·')}}` : ''})`;
    })
    .join(' ');

  return [
    `[我方] ${me.heroClass} | 血 ${me.health} | ${label} ${me.resource}/${me.maxResource} | 手 ${me.handCount} 库 ${me.deckCount} | 疲劳 ${me.fatigue ?? 0}`,
    `  进化点 EP ${me.epRemaining ?? 0} / 超进化点 SEP ${me.sepRemaining ?? 0}${me.evolvedThisTurn ? ' (本回合已进化)' : ''}`,
    `  手牌: ${hand || '无'}`,
    `  场面: ${renderBoard(me.board, ruleset)}`,
  ].join('\n');
}

/** 渲染对手面板。隐藏信息必须标注 (未知)/(推断)，见 docs/state-format.md 第 1 节。 */
function renderOpponent(opp, ruleset) {
  const label = ruleset.resource?.label ?? '资源';
  // 三档信息分级：公开不带标记、(推断) 由已出牌推出、(未知) 完全不可见。
  // 手牌张数是公开的，手牌内容不是——必须分开标注，否则 LLM 会以为自己看得见。
  const hidden = opp.hand === null || opp.hand === undefined;
  return [
    `[对手] ${opp.heroClass} | 血 ${opp.health} | ${label} ${opp.maxResource}(推断) | 手牌 ${opp.handCount}张(未知) | 库 ${opp.deckCount}`,
    hidden && opp.handCount > 0 ? '  手牌内容未知, 仅公开张数' : '',
    `  场面: ${renderBoard(opp.board, ruleset)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** 渲染本回合的增量事件——这是「每回合日志」的核心。 */
function renderEvents(events) {
  if (!events?.length) return '[上回合事件]\n  无';
  const lines = events.map((e) => {
    const who = e.by === 'opponent' ? '对手' : '我方';
    switch (e.kind) {
      case 'PLAY_CARD':
        return `  ${who} 打出 ${e.card}${e.note ? ` → ${e.note}` : ''}`;
      case 'ATTACK':
        return `  ${who} ${e.attacker} 攻击 ${e.target}${e.damage ? ` → ${e.damage} 点` : ''}`;
      case 'EVOLVE':
        return `  ${who} ${e.card} 进化${e.mode === 'super' ? '（超进化）' : ''}`;
      case 'END_TURN':
        return `  ${who} 结束回合`;
      case 'DEATH':
        return `  ${who} ${e.card} 死亡`;
      default:
        return `  ${who} ${JSON.stringify(e)}`;
    }
  });
  return `[上回合事件]\n${lines.join('\n')}`;
}

/** 渲染对手累计已打出的牌——卡组推断的证据来源，也是 LLM 自己复核推断的依据。 */
function renderPlayed(state) {
  const played = state.playedByOpponent ?? [];
  if (played.length === 0) return '[对手已打出的牌] (用于卡组推断, 累计)\n  无';
  const counts = new Map();
  for (const c of played) counts.set(c, (counts.get(c) ?? 0) + 1);
  const body = [...counts].map(([c, n]) => `${c} ×${n}`).join('  ');
  return `[对手已打出的牌] (用于卡组推断, 累计)\n  ${body}`;
}

/** 渲染卡组推断结果。 */
function renderInference(inference, counterplay) {
  const { candidates, unknown } = inference;
  if (!candidates.length) {
    return `[卡组推断]\n  暂无信息（对手尚未出牌）\n\n[应对要点]\n${(counterplay.lines ?? []).map((l) => `  · ${l}`).join('\n')}`;
  }
  const top3 = candidates.slice(0, 3).map((c, i) => {
    const bar = '█'.repeat(Math.max(1, Math.round(c.confidence * 10)));
    const ev = c.evidence.length ? `依据: ${c.evidence.join(', ')}` : '';
    return `  #${i + 1} ${c.name}  置信 ${c.confidence.toFixed(2)}  ${bar}  ${ev}`;
  });
  const head = unknown ? '[卡组推断] 未识别（置信度不足，按通用策略）' : '[卡组推断]';
  const cp = `[应对要点] (${counterplay.label})\n${(counterplay.lines ?? [])
    .map((l) => `  · ${l}`)
    .join('\n')}`;
  return `${head}\n${top3.join('\n')}\n\n${cp}`;
}

/**
 * 渲染候选动作列表。编号在此固定，LLM 只能引用这些编号。
 * @param {Array<{id: string, summary: string, score: number}>} candidates
 */
function renderCandidates(candidates) {
  const lines = candidates.map((c) => `  ${c.id}  ${c.summary}`);
  return `[候选动作] 本地枚举并评分排序, 你只能从下列编号中选择\n${lines.join('\n')}`;
}

/**
 * 渲染本局经验。
 *
 * 这里只排版，不做判定——「哪条经验此刻适用」由 memory 层的触发器决定，
 * 传进来的 lines 已经是筛选过的。没有触发的经验不该出现在 prompt 里：
 * 一条「别强攻守护」的建议在对手没有守护时纯属噪声，会稀释真正相关的信息。
 */
function renderLessons(lines) {
  if (!lines?.length) return null;
  return [
    '[本局经验] (此前对局中经 A/B 验证, 优先级高于通用纪律)',
    ...lines.map((l, i) => `  ${i + 1}. ${l}`),
  ].join('\n');
}

/**
 * 渲染完整的一回合视图。
 * @param {import('../core/types.js').GameState} state
 * @param {{inference: Object, counterplay: Object, candidates: Array, ruleset: Object, lessons?: string[]}} ctx
 * @returns {string}
 */
export function renderTurn(state, { inference, counterplay, candidates, ruleset, lessons }) {
  if (!ruleset) throw new Error('renderTurn 需要 ruleset：资源池名与场面标记都由规则集声明');
  const side = state.activePlayer === 'me' ? '我方行动' : '对手行动';
  const parts = [
    `=== T${state.turn} ${side} ===`,
    '',
    renderMe(state.me, ruleset),
    '',
    renderOpponent(state.opponent, ruleset),
    '',
    renderEvents(state.events),
    '',
    renderPlayed(state),
    '',
    renderInference(inference, counterplay),
  ];
  // 经验放在推断之后、候选之前：先建立对局势的理解，再看经验，最后才看选项。
  const lessonBlock = renderLessons(lessons);
  if (lessonBlock) parts.push('', lessonBlock);
  parts.push('', renderCandidates(candidates));
  return parts.join('\n');
}
