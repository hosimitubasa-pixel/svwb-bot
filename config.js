// 全局配置。所有可调参数集中在这里，其他模块不硬编码常量。

export const config = {
  // 回合计时预算（毫秒）。详见 docs/architecture.md 第 4 节。
  timeBudget: {
    turnTotal: 75_000, // 一回合的总时长上限（游戏规则给的）
    render: 100,
    infer: 50,
    enumerate: 200,
    llm: 10_000, // 单次 LLM 调用超时 → 超时即降级
    parse: 100,
    maxReplan: 1, // 一回合内最多重规划次数
    actionReserve: 30_000, // 预留给动画/网络的执行余量，不参与决策
  },

  // 候选动作
  // 不再截断：合法动作必须全量交给下游（评分/搜索/日志）。
  // 截断只允许发生在「渲染给 LLM」那一层，因为那里截掉的是 token，不是决策空间；
  // 在枚举/评分层截断会把最优解直接切掉，且不同局面被切掉的东西完全不可预测。
  maxCandidates: Infinity,
  maxPlanSteps: 5, // LLM 一次最多输出几步

  // 卡组推断
  deckConfidenceFloor: 0.35, // 低于此值判定为「未识别卡组」
  signatureBonus: 3.0, // 命中特征卡的加分
  rhythmWeight: 0.2, // 节奏特征权重
  presencePenalty: 0.3, // 时间窗反证惩罚（必须远小于正向证据）

  llm: {
    enabled: true, // false = 纯启发式（dry 模式）
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    temperature: 0.2, // 决策任务需要可复现
    maxTokens: 400, // 只要 JSON，不需要长输出
    apiKey: process.env.DEEPSEEK_API_KEY || '',
  },

  // 当前对局所用的规则集。换游戏 = 换这一份数据 + 换 adapter，core 不动。
  ruleset: 'svwb',

  // 路径用相对 config.js 自身的 URL 解析，这样任何 cwd 下运行都对
  paths: {
    decks: new URL('./data/decks/', import.meta.url),
    cards: new URL('./data/cards/sv-cards.json', import.meta.url),
    emblems: new URL('./data/emblems.json', import.meta.url),
    rulesets: new URL('./data/rulesets/', import.meta.url),
    logs: new URL('./logs/', import.meta.url),
  },

  verbose: true,
};

// 当前阶段可跑通的开关：没有 API key 时自动降级为启发式
export function llmAvailable() {
  return config.llm.enabled && Boolean(config.llm.apiKey);
}
