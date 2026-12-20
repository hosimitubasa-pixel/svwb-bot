use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

/// 触发时机枚举（与 JS `effects.js` 一一对应）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PhaseId {
  OnPlay,
  OnEvolve,
  OnSuperEvolve,
  OnTranscend,
  OnActivate,
  OnAllyActivate,
  LastWords,
  OnAttack,
  OnClash,
  OnDamaged,
  OnTurnStart,
  OnTurnEnd,
  OnOpponentTurnEnd,
  OnUnitEnter,
  OnSpellCast,
  OnPlayMinion,
  OnEnhanceUse,
  OnDraw,
  OnFuse,
  OnVanish,
  OnLeaderHeal,
  OnOwnCardPlayed,
}

impl PhaseId {
  pub fn from_top_key(key: &str) -> Option<Self> {
    match key {
      "onPlay" => Some(Self::OnPlay),
      "onEvolve" => Some(Self::OnEvolve),
      "onSuperEvolve" => Some(Self::OnSuperEvolve),
      "onTranscend" => Some(Self::OnTranscend),
      "onActivate" => Some(Self::OnActivate),
      "onAllyActivate" => Some(Self::OnAllyActivate),
      "lastWords" => Some(Self::LastWords),
      "onAttack" => Some(Self::OnAttack),
      "onClash" => Some(Self::OnClash),
      "onDamaged" => Some(Self::OnDamaged),
      "onTurnStart" => Some(Self::OnTurnStart),
      "onTurnEnd" => Some(Self::OnTurnEnd),
      "onOpponentTurnEnd" => Some(Self::OnOpponentTurnEnd),
      "onUnitEnter" => Some(Self::OnUnitEnter),
      "onSpellCast" => Some(Self::OnSpellCast),
      "onPlayMinion" => Some(Self::OnPlayMinion),
      "onEnhanceUse" => Some(Self::OnEnhanceUse),
      "onDraw" => Some(Self::OnDraw),
      "onFuse" => Some(Self::OnFuse),
      "onVanish" => Some(Self::OnVanish),
      "onLeaderHeal" => Some(Self::OnLeaderHeal),
      "onOwnCardPlayed" => Some(Self::OnOwnCardPlayed),
      _ => None,
    }
  }
}

/// 标准化的 op 词表（涵盖 JS `effects.js` 全量 49 种 op 及控制流/修饰键）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CompiledOpKind {
  Damage,
  Destroy,
  Silence,
  LeaderDamageUp,
  Bounce,
  Restore,
  Buff,
  Grant,
  AttackTimes,
  Transform,
  Heal,
  LeaderMaxHealth,
  Expire,
  Summon,
  Draw,
  ToHand,
  Discard,
  ReturnHand,
  ReturnHandToDeck,
  SelfEvolve,
  EvolveBoard,
  SetAttack,
  SetHealth,
  Counter,
  EarthSigil,
  Cemetery,
  DeckAdd,
  DeckBuff,
  DeckCostHalf,
  DedupeDeck,
  VanishDeck,
  SummonDeck,
  SummonHandCopy,
  SummonAmuletByRoster,
  TransformHand,
  TransformRandom,
  HandBuff,
  HandCost,
  EmblemGain,
  EmblemRemove,
  EmblemCountdown,
  AmuletCountdown,
  UndeadReturn,
  SelfCopy,
  CopyCard,
  CopyFoeHandCard,
  FromDestroyed,
  GrantDeathSummon,
  GrantTurnEnd,
  RemoveKeyword,
  RandomUnfired,
  SequentialUnfired,
  RandomPick,
  Vanish,
  SelfDestroy,
  ReplayOnPlay,
  Modes,
  AtkMod,
  HpMod,
  CountdownDec,
}

impl CompiledOpKind {
  pub fn from_key(key: &str) -> Option<Self> {
    match key {
      "damage" => Some(Self::Damage),
      "destroy" => Some(Self::Destroy),
      "silence" => Some(Self::Silence),
      "leaderDamageUp" => Some(Self::LeaderDamageUp),
      "bounce" => Some(Self::Bounce),
      "restore" => Some(Self::Restore),
      "buff" => Some(Self::Buff),
      "grant" => Some(Self::Grant),
      "attackTimes" => Some(Self::AttackTimes),
      "transform" => Some(Self::Transform),
      "heal" => Some(Self::Heal),
      "leaderMaxHealth" => Some(Self::LeaderMaxHealth),
      "expire" => Some(Self::Expire),
      "summon" => Some(Self::Summon),
      "draw" => Some(Self::Draw),
      "toHand" => Some(Self::ToHand),
      "discard" => Some(Self::Discard),
      "returnHand" => Some(Self::ReturnHand),
      "returnHandToDeck" => Some(Self::ReturnHandToDeck),
      "selfEvolve" => Some(Self::SelfEvolve),
      "evolveBoard" => Some(Self::EvolveBoard),
      "setAttack" => Some(Self::SetAttack),
      "setHealth" => Some(Self::SetHealth),
      "counter" => Some(Self::Counter),
      "earthSigil" => Some(Self::EarthSigil),
      "cemetery" => Some(Self::Cemetery),
      "deckAdd" => Some(Self::DeckAdd),
      "deckBuff" => Some(Self::DeckBuff),
      "deckCostHalf" => Some(Self::DeckCostHalf),
      "dedupeDeck" => Some(Self::DedupeDeck),
      "vanishDeck" => Some(Self::VanishDeck),
      "summonDeck" => Some(Self::SummonDeck),
      "summonHandCopy" => Some(Self::SummonHandCopy),
      "summonAmuletByRoster" => Some(Self::SummonAmuletByRoster),
      "transformHand" => Some(Self::TransformHand),
      "transformRandom" => Some(Self::TransformRandom),
      "handBuff" => Some(Self::HandBuff),
      "handCost" => Some(Self::HandCost),
      "emblemGain" => Some(Self::EmblemGain),
      "emblemRemove" => Some(Self::EmblemRemove),
      "emblemCountdown" => Some(Self::EmblemCountdown),
      "amuletCountdown" => Some(Self::AmuletCountdown),
      "undeadReturn" => Some(Self::UndeadReturn),
      "selfCopy" => Some(Self::SelfCopy),
      "copyCard" => Some(Self::CopyCard),
      "copyFoeHandCard" => Some(Self::CopyFoeHandCard),
      "fromDestroyed" => Some(Self::FromDestroyed),
      "grantDeathSummon" => Some(Self::GrantDeathSummon),
      "grantTurnEnd" => Some(Self::GrantTurnEnd),
      "removeKeyword" => Some(Self::RemoveKeyword),
      "randomUnfired" => Some(Self::RandomUnfired),
      "sequentialUnfired" => Some(Self::SequentialUnfired),
      "randomPick" => Some(Self::RandomPick),
      "vanish" => Some(Self::Vanish),
      "selfDestroy" => Some(Self::SelfDestroy),
      "replayOnPlay" => Some(Self::ReplayOnPlay),
      "modes" => Some(Self::Modes),
      "atk" => Some(Self::AtkMod),
      "hp" => Some(Self::HpMod),
      "countdownDec" => Some(Self::CountdownDec),
      _ => None,
    }
  }
}

#[derive(Debug, Clone)]
pub struct CompiledOp {
  pub kind: CompiledOpKind,
  pub raw: Value,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileStats {
  pub compiled_ops_count: usize,
  pub unknown_ops_count: usize,
  pub unknown_op_keys: BTreeSet<String>,
}

/// 属于阶段包装/元数据的键（不算作未知 op，也不直接作为执行 op）。
fn is_container_or_meta_key(k: &str) -> bool {
  matches!(
    k,
    "ally"
      | "allyOther"
      | "enemy"
      | "even"
      | "odd"
      | "onPlay"
      | "onActivate"
      | "onTurnEnd"
      | "onAllyActivate"
      | "onAllyEnter"
      | "onAllyEvolve"
      | "onAllyLeave"
      | "onAllySuperEvolve"
      | "onEarthRite"
      | "onEnemySuperEvolve"
      | "onFuse"
      | "onPlayCard"
      | "replacesOnEvolve"
      | "modesAllGate"
      | "modeCount"
      | "allWhen"
      | "cond"
      | "scope"
      | "timing"
      | "cost"
      | "from"
      | "oncePerTurn"
      | "amulet"
      | "base"
      | "per"
      | "counts"
      | "material"
      | "maxCost"
      | "minCost"
      | "boost"
      | "replaceOnPlay"
      | "allModes"
      | "countdown"
  )
}

/// 编译单个 phase 对象中的 op；未知 op 静默跳过并只计数。
pub fn compile_phase_value(
  val: &Value,
  out: &mut Vec<CompiledOp>,
  stats: &mut CompileStats,
) {
  let Some(obj) = val.as_object() else {
    return;
  };
  for (k, v) in obj {
    match k.as_str() {
      // 桶式容器（listener / draw 奇偶 / 内嵌时点）
      "ally" | "allyOther" | "enemy" | "even" | "odd" | "onPlay" | "onActivate"
      | "onTurnEnd" | "onAllyActivate" | "onAllyEnter" | "onAllyEvolve"
      | "onAllyLeave" | "onAllySuperEvolve" | "onEarthRite" | "onEnemySuperEvolve"
      | "onFuse" | "onPlayCard" | "amulet" => {
        compile_phase_value(v, out, stats);
      }
      "modes" => {
        if let Some(arr) = v.as_array() {
          out.push(CompiledOp {
            kind: CompiledOpKind::Modes,
            raw: v.clone(),
          });
          stats.compiled_ops_count += 1;
          for branch in arr {
            compile_phase_value(branch, out, stats);
          }
        }
      }
      "replayOnPlay" => {
        if v.as_bool() == Some(true) {
          out.push(CompiledOp {
            kind: CompiledOpKind::ReplayOnPlay,
            raw: v.clone(),
          });
          stats.compiled_ops_count += 1;
        }
      }
      _ => {
        if let Some(kind) = CompiledOpKind::from_key(k) {
          if let Some(arr) = v.as_array() {
            for item in arr {
              if item.is_object() {
                out.push(CompiledOp {
                  kind,
                  raw: item.clone(),
                });
                stats.compiled_ops_count += 1;
              }
            }
          } else if v.is_object() || v.as_bool() == Some(true) {
            out.push(CompiledOp {
              kind,
              raw: v.clone(),
            });
            stats.compiled_ops_count += 1;
          }
        } else if !is_container_or_meta_key(k) {
          stats.unknown_ops_count += 1;
          stats.unknown_op_keys.insert(k.clone());
        }
      }
    }
  }
}

/// 校验一个 `CompiledOp` 在 `expandEffects` 中是否会被保留为至少一条可执行 op。
/// 用于精确对齐 JS `hasEvolveEffect`（在 982 张卡上需 100% 匹配）。
pub fn is_valid_expanded_op(op: &CompiledOp) -> bool {
  let obj = match op.raw.as_object() {
    Some(m) => m,
    None => return matches!(op.kind, CompiledOpKind::ReplayOnPlay) && op.raw.as_bool() == Some(true),
  };

  match op.kind {
    CompiledOpKind::Silence => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(
        to,
        "enemyFollowerChosen"
          | "selfFollowerChosen"
          | "boardCardChosen"
          | "enemyFollowerAll"
          | "selfFollowerAll"
          | "selfUnit"
      )
    }
    CompiledOpKind::Damage => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      if !matches!(
        to,
        "enemyLeader"
          | "selfLeader"
          | "bothLeader"
          | "lowestLeader"
          | "otherTargetRandom"
          | "distributeHandCount"
          | "byGuardHealth"
          | "highestHealthFollowers"
          | "highestHealthLeaders"
          | "enemyFollowerAll"
          | "enemyFollowerRandom"
          | "enemyFollowerChosen"
          | "enemyAnyChosen"
          | "enemyTargetRandom"
          | "allFollower"
          | "otherFollowerAll"
          | "enemyAll"
          | "attackTarget"
          | "boardCardChosen"
      ) {
        return false;
      }
      if obj.get("amountSpec").and_then(|x| x.as_object()).is_some() {
        return true;
      }
      obj.get("amount").and_then(|x| x.as_f64()).is_some_and(|a| a.is_finite() && a > 0.0)
    }
    CompiledOpKind::Destroy => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(
        to,
        "enemyFollowerChosen"
          | "enemyFollowerRandom"
          | "selfFollowerChosen"
          | "selfFollowerRandom"
          | "selfCardRandom"
          | "attackTarget"
          | "randomEnemyFollowerExceptAttackTarget"
          | "otherFollowerRandom"
          | "otherFollowerAll"
          | "allFollower"
          | "enemyFollowerAll"
          | "selfFollowerAll"
          | "selfOtherCardAll"
          | "enemyFollowerSameName"
          | "enemyInjuredAll"
          | "allAmulet"
          | "enemyAmuletAll"
          | "selfAmuletAll"
          | "selfAmuletPick"
          | "boardCardChosen"
          | "entrant"
          | "selfCard"
      )
    }
    CompiledOpKind::Vanish => true,
    CompiledOpKind::Summon => {
      let name = obj.get("name").and_then(|x| x.as_str()).unwrap_or("");
      let count = obj.get("count").and_then(|x| x.as_f64()).unwrap_or(0.0);
      !name.is_empty() && count.is_finite() && count > 0.0
    }
    CompiledOpKind::Draw => {
      if obj.get("countSpec").and_then(|x| x.as_object()).is_some() {
        return true;
      }
      obj.get("count").and_then(|x| x.as_f64()).is_some_and(|c| c.is_finite() && c > 0.0)
    }
    CompiledOpKind::ToHand | CompiledOpKind::DeckAdd => {
      let name = obj.get("name").and_then(|x| x.as_str()).unwrap_or("");
      let count = obj.get("count").and_then(|x| x.as_f64()).unwrap_or(0.0);
      let ty = obj.get("type").and_then(|x| x.as_str()).unwrap_or("");
      !name.is_empty()
        && count.is_finite()
        && count > 0.0
        && matches!(ty, "minion" | "spell" | "amulet")
    }
    CompiledOpKind::Buff => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(
        to,
        "enemyFollowerChosen"
          | "enemyFollowerAll"
          | "selfFollowerChosen"
          | "selfFollowerAll"
          | "selfFollowerRandom"
          | "selfFollowerLeftmost"
          | "otherSelfFollowerAll"
          | "selfUnit"
          | "boardCardChosen"
          | "entrant"
          | "selfDeckFollowerAll"
          | "selfFollowerRandomRush"
          | "enemyFollowerRandomCombo"
      )
    }
    CompiledOpKind::Grant | CompiledOpKind::Expire => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(
        to,
        "selfUnit"
          | "selfFollowerChosen"
          | "selfFollowerAll"
          | "selfFollowerRandom"
          | "selfFollowerLeftmost"
          | "otherSelfFollowerAll"
          | "enemyFollowerChosen"
          | "enemyFollowerAll"
          | "enemyFollowerRandom"
          | "boardCardChosen"
          | "attackTarget"
          | "entrant"
      )
    }
    CompiledOpKind::AttackTimes => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(
        to,
        "selfUnit"
          | "selfFollowerChosen"
          | "selfFollowerAll"
          | "otherSelfFollowerAll"
          | "enemyFollowerAll"
          | "entrant"
      )
    }
    CompiledOpKind::Heal => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(to, "selfLeader" | "selfUnit" | "selfFollowerAll" | "selfUnitAndLeaderByRecovery")
    }
    CompiledOpKind::Restore => {
      let what = obj.get("what").and_then(|x| x.as_str()).unwrap_or("");
      matches!(what, "pp" | "maxPp" | "ep" | "sep")
    }
    CompiledOpKind::Bounce => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(
        to,
        "enemyFollowerChosen"
          | "selfFollowerChosen"
          | "selfOtherCardChosen"
          | "enemyFollowerAll"
          | "selfCard"
      )
    }
    CompiledOpKind::Transform => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(
        to,
        "boardCardChosen"
          | "selfFollowerChosen"
          | "enemyFollowerChosen"
          | "otherFollowerAll"
          | "selfFollowerAll"
      )
    }
    CompiledOpKind::LeaderMaxHealth => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(to, "selfLeader" | "enemyLeader" | "allLeader")
    }
    CompiledOpKind::LeaderDamageUp => {
      let to = obj.get("to").and_then(|x| x.as_str()).unwrap_or("");
      matches!(to, "foeLeader" | "selfLeader")
    }
    CompiledOpKind::Modes | CompiledOpKind::AtkMod | CompiledOpKind::HpMod => false,
    _ => true,
  }
}
