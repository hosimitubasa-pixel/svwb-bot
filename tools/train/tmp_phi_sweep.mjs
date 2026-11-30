// sigilWeight 面板：同一套卡组、同一批 seed，只改 deck.phi.sigilWeight，跑 bench 对照。
// 用法：node tools/train/tmp_phi_sweep.mjs --values 1.5,3,5 --games 120 --arms heur,r12mix1
// 结束后把卡组文件恢复原状（原字节备份在 logs/tmp_deck63_v2.json）。
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
};

const DECK_FILE = 'data/decks/svwb-巫师-16.json';
const BACKUP = 'logs/tmp_deck63_v2.json';
const VALUES = String(arg('--values', '1.5,3,5')).split(',').map(Number);
const GAMES = String(arg('--games', '120'));
const ARMS = String(arg('--arms', 'heur,r12mix1'));
const SEEDS = String(arg('--seeds', '20260101,20260102,20260103,20260104'));
const OPP = String(arg('--opp', 'heur'));

const orig = fs.readFileSync(DECK_FILE, 'utf8');
fs.writeFileSync(BACKUP, orig, 'utf8');
const base = JSON.parse(orig);
const rows = [];

try {
  for (const v of VALUES) {
    const deck = JSON.parse(orig);
    deck.phi = { ...(deck.phi ?? {}), sigilWeight: v };
    fs.writeFileSync(DECK_FILE, JSON.stringify(deck, null, 2) + '\n', 'utf8');
    const out = `logs/train/sweep_sw_${String(v).replace('.', 'p')}.json`;
    const r = spawnSync(
      process.execPath,
      ['tools/train/bench.mjs', '--deck-index', '63', '--arms', ARMS, '--opp', OPP,
        '--games', GAMES, '--seeds', SEEDS, '--out', out],
      { stdio: 'inherit' },
    );
    if (r.status !== 0) { process.stderr.write(`bench failed for sigilWeight=${v}\n`); continue; }
    const j = JSON.parse(fs.readFileSync(out, 'utf8'));
    const get = (arm) => j.summary.find((s) => s.arm === arm)?.mean ?? NaN;
    rows.push({
      sw: v,
      heur: get('heur'),
      mix: get('r12mix1'),
      pairedMix: j.paired.find((p) => p.arm === 'r12mix1')?.mean ?? NaN,
      pairedSe: j.paired.find((p) => p.arm === 'r12mix1')?.se ?? NaN,
    });
  }
} finally {
  fs.writeFileSync(DECK_FILE, orig, 'utf8');
  process.stdout.write('\n卡组文件已恢复\n');
}

process.stdout.write('\nsigilWeight\theur\tr12mix1\tmix−heur\tse\n');
for (const r of rows) {
  process.stdout.write(`${r.sw}\t${r.heur.toFixed(2)}\t${r.mix.toFixed(2)}\t${(r.mix - r.heur >= 0 ? '+' : '') + (r.mix - r.heur).toFixed(2)}\t${Number.isFinite(r.pairedSe) ? r.pairedSe.toFixed(2) : '-'}\n`);
}
process.stdout.write(`\n基线 phi = ${JSON.stringify(base.phi)}\n`);
