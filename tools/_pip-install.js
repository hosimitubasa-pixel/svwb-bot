// 无 pip 安装纯 Python wheel：从 PyPI 取 py3-none-any wheel 并解压进 embeddable 的 site-packages。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const toolsDir = fileURLToPath(new URL('../.tools/', import.meta.url));
const sitePackages = path.join(toolsDir, 'python', 'Lib', 'site-packages');

const names = process.argv.slice(2);
if (!names.length) {
  console.log('用法: node tools/_pip-install.js <包名> [包名...]');
  process.exit(1);
}

for (const name of names) {
  try {
    const meta = await (
      await fetch(`https://pypi.org/pypi/${name}/json`, { headers: { 'user-agent': UA } })
    ).json();
    const v = meta.info.version;
    const files = meta.releases[v] ?? [];
    // 优先纯 Python wheel；否则取 win_amd64 的 cp312 wheel
    const f =
      files.find((r) => r.filename.endsWith('py3-none-any.whl')) ??
      files.find((r) => r.filename.includes('cp312') && r.filename.includes('win_amd64') && r.filename.endsWith('.whl'));
    if (!f) {
      console.log(`✗ ${name} ${v}: 无可用的 wheel`);
      continue;
    }
    console.log(`↓ ${name} ${v}  ${(f.size / 1024).toFixed(0)} KB  ${f.filename}`);
    const r = await fetch(f.url, { headers: { 'user-agent': UA } });
    const buf = Buffer.from(await r.arrayBuffer());
    const zipPath = path.join(toolsDir, `${name}-tmp.zip`);
    fs.writeFileSync(zipPath, buf);
    execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${sitePackages}' -Force`],
      { stdio: 'inherit' },
    );
    fs.unlinkSync(zipPath);
    console.log(`  ✓ 已解压到 site-packages`);
  } catch (e) {
    console.log(`✗ ${name}: ${e.message}`);
  }
}
