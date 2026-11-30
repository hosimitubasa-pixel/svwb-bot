// 为 embeddable Python 手动安装 numpy：从 PyPI 取 cp312 win_amd64 wheel 并解压到 site-packages。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const toolsDir = fileURLToPath(new URL('../.tools/', import.meta.url));

const meta = await (await fetch('https://pypi.org/pypi/numpy/json', { headers: { 'user-agent': UA } })).json();
const cmp = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pb[i] - pa[i];
  return 0;
};
const versions = Object.keys(meta.releases)
  .filter((v) => /^2\.[3-9]/.test(v) && !/[a-zA-Z]/.test(v))
  .sort(cmp);
console.log(`满足 >=2.3,<3 的稳定版：${versions.slice(0, 6).join(', ')} …`);

let picked = null;
for (const v of versions) {
  const f = meta.releases[v].find(
    (r) => r.filename.includes('cp312') && r.filename.includes('win_amd64') && r.filename.endsWith('.whl'),
  );
  if (f) {
    picked = { v, f };
    break;
  }
}
if (!picked) {
  console.log('✗ 未找到 cp312 win_amd64 wheel');
  process.exit(1);
}
console.log(`选中 numpy ${picked.v}  ${picked.f.filename}  ${(picked.f.size / 1048576).toFixed(1)} MB`);

const r = await fetch(picked.f.url, { headers: { 'user-agent': UA } });
if (!r.ok) {
  console.log(`✗ 下载失败 HTTP ${r.status}`);
  process.exit(1);
}
const buf = Buffer.from(await r.arrayBuffer());
const dest = path.join(toolsDir, 'numpy.whl');
fs.writeFileSync(dest, buf);
console.log(`✓ 已存 ${(buf.length / 1048576).toFixed(1)} MB → ${dest}`);
