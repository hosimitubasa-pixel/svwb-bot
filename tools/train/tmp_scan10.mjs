// 临时扫描：定位 130vs10 里「手牌多张安娜提玛 + 场面大姐大」的对局帧，并打印原始字段核对显示。
import { readFileSync } from 'node:fs';

const D = JSON.parse(readFileSync(process.argv[2] ?? 'tmp_replay_130v10.json', 'utf8'));
const KEY = /安娜提玛|大姐大|舍弟头|舎弟頭/;

for (const g of D.games) {
  const hits = g.steps.filter((s) => (s.me?.hand ?? []).some((c) => KEY.test(c.name)));
  if (!hits.length) continue;
  console.log(`\n===== seed ${g.seed} (${g.result}) 共 ${g.steps.length} 帧 =====`);
  for (const s of g.steps) {
    const t = s.turnOf ?? s.turn;
    if (t < 3 || t > 6) continue;
    const hand = (s.me?.hand ?? []).map((c) => `${c.name}(${c.cost})`).join(' | ');
    const my = (s.me?.board ?? []).map((u) => `${u.name} ${u.attack}/${u.health}/${u.maxHealth}${u.evolved ? '✦' : ''}`).join(' | ');
    const op = (s.op?.board ?? []).map((u) => `${u.name} ${u.attack}/${u.health}/${u.maxHealth}${u.evolved ? '✦' : ''}`).join(' | ');
    console.log(`[f${s.i}] T${t} ${s.actor ?? '-'} ${s.actionText}`);
    console.log(`   我 hp${s.me.health} pp${s.me.resource}/${s.me.maxResource} ep${s.me.ep} sep${s.me.sep}`);
    console.log(`   手: ${hand || '空'}`);
    console.log(`   我场: ${my || '空'}`);
    console.log(`   敌 hp${s.op.health} 场: ${op || '空'}`);
  }
}
