// Compare Rust turn searches under the same seeds. No model writes.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { writeBattle } from './battle-file.mjs';
import { basename, join } from 'node:path';
import { buildMatchupSchedule, loadDeckFile } from './meta-pool.mjs';
import { createEvalPool, compareEvaluations } from './parallel-eval.mjs';

const games = Number(process.argv[2] ?? 320);
const seed = Number(process.argv[3] ?? 22461213);
if (!Number.isSafeInteger(games) || games < 2 || !Number.isSafeInteger(seed)) throw Error('Usage: bench-key-reply.mjs [games] [seed]');
const deck = loadDeckFile('data/decks/z-meta-精灵-连击妖终极4.json');
const modelPath = 'data/phi-learned-comboelf-v2-pw.json';
mkdirSync('logs/traces', {recursive:true});
const dir = mkdtempSync('logs/traces/key-reply-' + seed + '-');
const out = join('logs/train_v', basename(dir));
mkdirSync(out, {recursive:true});
console.log({dir, out});
const pool = createEvalPool({profile:'strong', includeLalaMirror:true, oppArm:'te',
  oppTeNodeCap:6000, backend:'rust', workers:12});
const {schedule} = buildMatchupSchedule(pool.pool, games, seed);
const reply = {replyTopK:3, replyNodeCap:120, replyWeight:0.35};
const variants = {
  base: {},
  public: reply,
  forecast: {...reply,keyCardTopK:2},
  followup: {...reply,keyCardTopK:2,followupNodeCap:96},
};
const rows = [];
let base;
try {
  for (const [kind, teOptsOverride] of Object.entries(variants)) {
    let turns = 0, covered = 0, top1 = 0, top2 = 0, steps = 0;
    const res = await pool.evaluate(deck, {meArm:'te',teNodeCap:6000,modelPath,
      mulliganMode:'off',schedule,teOptsOverride,
      onMatch(game,task) {
        const ds = game.decisions;
        steps += ds.length;
        for (let i = 0; i < ds.length - 1; i++) {
          if (ds[i].side !== 'me' || ds[i].chosen.type !== 'END_TURN' || ds[i+1].side !== 'opponent') continue;
          turns++;
          const predictions = ds[i].keyForecast ?? [];
          if (!predictions.length) continue;
          covered++;
          const played = new Set();
          for (let j = i+1; j < ds.length && ds[j].side === 'opponent'; j++) {
            const a = ds[j].chosen;
            if (a.type === 'PLAY_CARD' && (!a.playMode || a.playMode === 'normal')) played.add(a.cardId);
          }
          if (played.has(predictions[0].cardId)) top1++;
          if (predictions.some(p => played.has(p.cardId))) top2++;
        }
        const payload = {version:1,stage:'test',kind,lambda:null,task,teOptsOverride,...game};
        writeBattle(join(dir,kind+'-'+game.gameIdx+'.json.gz'),payload);
      }});
    base ??= res;
    const row = {kind,teOptsOverride,steps,turns,covered,top1,top2,elapsedMs:Math.round(res.elapsedMs),
      rejects:res.rejects,errors:res.deciderErrors,winrate:res.weightedWinrate,
      ...compareEvaluations(res,base,pool.pool)};
    rows.push(row);
    console.log(JSON.stringify(row));
    writeFileSync(join(out,'summary.json'),JSON.stringify({seed,games,modelPath,dir,rows},null,2));
    writeFileSync(join(out,kind+'.json'),JSON.stringify(res));
  }
} finally {
  await pool.close();
}
