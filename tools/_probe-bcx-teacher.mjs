// 探针：读 .bcx 头部，报每份缓存的教师模式/局数/是否镜像。只读，不改任何文件。
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? 'E:/bc';
const rows = [];
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.bcx'))) {
  const p = path.join(dir, f);
  const size = fs.statSync(p).size;
  // 只读 44 字节头：缓存可以有 6 GB，整份读进来会撞 2 GiB 上限
  const fd = fs.openSync(p, 'r');
  const b = Buffer.alloc(44);
  try {
    fs.readSync(fd, b, 0, 44, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (b.toString('latin1', 0, 4) !== 'BCX1') continue;
  rows.push({
    file: f,
    kb: Math.round(size / 1024),
    ver: b.readUInt32LE(4),
    games: b.readUInt32LE(28),
    teacher: b.readUInt32LE(32) === 1 ? 'search' : 'heuristic',
    mirror: b.readUInt32LE(36) === 1,
  });
}
rows.sort((a, b) => b.kb - a.kb);
for (const r of rows) {
  console.log(
    `${r.file.padEnd(24)} v${r.ver}  teacher=${r.teacher.padEnd(9)} games=${String(r.games).padStart(6)}  mirror=${r.mirror ? 'Y' : 'N'}  ${String(r.kb).padStart(7)} KB`,
  );
}
console.log(`共 ${rows.length} 份`);
