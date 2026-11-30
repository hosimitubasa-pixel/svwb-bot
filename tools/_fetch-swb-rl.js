// 抓取 GitHub 上的 SWB-RL 仓库元信息、文件树与 README，供离线参考。
import fs from 'node:fs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const dir = new URL('../data/cards/raw/swb-rl/', import.meta.url);
fs.mkdirSync(dir, { recursive: true });

const api = async (url) => {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/vnd.github+json' } });
  if (!r.ok) {
    console.log(`  !! ${r.status} ${url}`);
    return null;
  }
  return r.json();
};

const repo = await api('https://api.github.com/repos/jacklee12312/SWB-RL');
if (!repo) process.exit(1);
console.log(`默认分支: ${repo.default_branch}`);
console.log(`体积: ${repo.size} KB | 主语言: ${repo.language} | star: ${repo.stargazers_count}`);
console.log(`更新: ${repo.pushed_at}`);
console.log(`描述: ${repo.description}`);
const branch = repo.default_branch || 'main';

const tree = await api(`https://api.github.com/repos/jacklee12312/SWB-RL/git/trees/${branch}?recursive=1`);
if (tree?.tree) {
  const files = tree.tree.filter((t) => t.type === 'blob');
  const kb = files.reduce((s, f) => s + (f.size || 0), 0) / 1024;
  console.log(`\n文件数 ${files.length}，合计 ${kb.toFixed(0)} KB`);
  fs.writeFileSync(new URL('tree.json', dir), JSON.stringify(tree.tree, null, 2), 'utf8');
  for (const f of [...files].sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 70)) {
    console.log(`  ${String(f.size).padStart(8)}  ${f.path}`);
  }
}

const r = await fetch(`https://raw.githubusercontent.com/jacklee12312/SWB-RL/${branch}/README.md`, {
  headers: { 'user-agent': UA },
});
if (r.ok) {
  const text = await r.text();
  fs.writeFileSync(new URL('README.md', dir), text, 'utf8');
  console.log(`\nREADME ${text.length} 字符，已存 data/cards/raw/swb-rl/README.md`);
} else {
  console.log(`\nREADME HTTP ${r.status}`);
}
