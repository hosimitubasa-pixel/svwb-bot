// 下载 Python embeddable 包到项目内 .tools/（免安装，不改 PATH、不写注册表）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const destDir = fileURLToPath(new URL('../.tools/', import.meta.url));
fs.mkdirSync(destDir, { recursive: true });

for (const v of ['3.12.10', '3.12.9', '3.12.8', '3.13.2', '3.13.1', '3.11.9']) {
  const url = `https://www.python.org/ftp/python/${v}/python-${v}-embed-amd64.zip`;
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA } });
    console.log(`HTTP ${r.status}  ${v}`);
    if (!r.ok) continue;
    const buf = Buffer.from(await r.arrayBuffer());
    const dest = path.join(destDir, `python-embed.zip`);
    fs.writeFileSync(dest, buf);
    fs.writeFileSync(path.join(destDir, 'python-version.txt'), v, 'utf8');
    console.log(`✓ 采用 ${v}，${(buf.length / 1048576).toFixed(1)} MB → ${dest}`);
    break;
  } catch (e) {
    console.log(`✗ ${v}: ${e.message}`);
  }
}
