// 下载 SWB-RL 官方 release 快照（~3.3 GB），绕开 Python：Node 原生 fetch + Windows 自带 tar.exe。
//
// 为什么不用 scripts/bootstrap.py：那个脚本要求一个能跑 pip 的 Python 环境，
// 而本机唯一的 Python 是 embed 版（无 pip、无 ensurepip）。下载+校验+解压这三步
// 跟 Python 无关，所以直接在这儿做掉。
//
// 用法：
//   node tools/swbrl/fetch-release.mjs --manifest     # 只拉 latest.json
//   node tools/swbrl/fetch-release.mjs --list         # 打印资产清单
//   node tools/swbrl/fetch-release.mjs --download     # 下载+校验+解压全部
//   node tools/swbrl/fetch-release.mjs --download --only league-g001-resume-state.tar

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '..', '..');
const SWB_SRC = path.join(PROJECT, 'data', 'cards', 'raw', 'swb-rl', 'src');
const RELEASES = path.join(SWB_SRC, 'releases');
const MANIFEST = path.join(RELEASES, 'latest.json');
const MANIFEST_URL =
  'https://raw.githubusercontent.com/jacklee12312/SWB-RL/main/releases/latest.json';
const REPO = 'jacklee12312/SWB-RL';

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

function log(...args) {
  console.log(...args);
}

function mb(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

async function fetchManifest() {
  mkdirSync(RELEASES, { recursive: true });
  log(`拉清单 ${MANIFEST_URL}`);
  const res = await fetch(MANIFEST_URL, { redirect: 'follow' });
  if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
  const text = await res.text();
  const manifest = JSON.parse(text);
  if (!manifest.tag || !Array.isArray(manifest.assets) || !manifest.assets.length) {
    throw new Error('manifest 缺少 tag/assets');
  }
  for (const [i, asset] of manifest.assets.entries()) {
    for (const key of ['name', 'sha256', 'size_bytes']) {
      if (!(key in asset)) throw new Error(`asset ${i} 缺 ${key}`);
    }
  }
  writeFileSync(MANIFEST, text, 'utf8');
  log(`已保存 ${MANIFEST}（tag=${manifest.tag}，${manifest.assets.length} 个资产）`);
  return manifest;
}

function loadManifest() {
  if (!existsSync(MANIFEST)) throw new Error(`缺清单 ${MANIFEST}，先跑 --manifest`);
  return JSON.parse(readFileSync(MANIFEST, 'utf8'));
}

function printAssets(manifest) {
  const total = manifest.assets.reduce((sum, a) => sum + a.size_bytes, 0);
  log(`tag: ${manifest.tag}`);
  for (const asset of manifest.assets) {
    log(
      `  ${asset.name.padEnd(40)} ${mb(asset.size_bytes).padStart(9)} MB  sha=${asset.sha256.slice(0, 12)}`,
    );
  }
  log(`合计 ${mb(total)} MB`);
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(await import('node:fs').then((m) => m.createReadStream(file)), hash);
  return hash.digest('hex');
}

async function downloadAsset(asset, manifest) {
  const target = path.join(RELEASES, asset.name);
  if (existsSync(target) && statSync(target).size === asset.size_bytes) {
    const digest = await sha256File(target);
    if (digest === asset.sha256) {
      log(`  [跳过] ${asset.name} 已存在且校验通过`);
      return target;
    }
    log(`  [重下] ${asset.name} 已存在但 sha256 不符`);
    rmSync(target, { force: true });
  }

  const name = encodeURIComponent(asset.name);
  const url = `https://github.com/${REPO}/releases/download/${manifest.tag}/${name}`;
  const partial = `${target}.part`;
  log(`  [下载] ${url}`);

  const started = Date.now();
  let downloaded = 0;
  let lastTick = 0;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${asset.name} HTTP ${res.status}`);
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => {
    downloaded += chunk.length;
    const now = Date.now();
    if (now - lastTick > 4000) {
      lastTick = now;
      const rate = downloaded / 1024 / 1024 / ((now - started) / 1000);
      const pct = ((downloaded / asset.size_bytes) * 100).toFixed(1);
      log(`    ${mb(downloaded)}/${mb(asset.size_bytes)} MB (${pct}%)  ${rate.toFixed(1)} MB/s`);
    }
  });
  await pipeline(body, createWriteStream(partial));

  const size = statSync(partial).size;
  if (size !== asset.size_bytes) {
    throw new Error(`${asset.name} 大小不符：期望 ${asset.size_bytes}，实得 ${size}`);
  }
  const digest = await sha256File(partial);
  if (digest !== asset.sha256) {
    throw new Error(`${asset.name} sha256 不符：期望 ${asset.sha256}，实得 ${digest}`);
  }
  renameSync(partial, target);
  const secs = (Date.now() - started) / 1000;
  log(`  [完成] ${asset.name} ${mb(size)} MB，用时 ${secs.toFixed(1)}s，sha256 通过`);
  return target;
}

function runTar(archive) {
  return new Promise((resolve, reject) => {
    // stdio 必须用 inherit：sandbox 下 piped stdio 抓不到子进程输出（EPERM）。
    const child = spawn('tar', ['-xf', archive, '-C', SWB_SRC], {
      stdio: 'inherit',
      cwd: SWB_SRC,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar 解压失败 ${path.basename(archive)}，exit ${code}`));
    });
  });
}

async function main() {
  if (has('--manifest')) {
    const manifest = await fetchManifest();
    printAssets(manifest);
    return;
  }
  const manifest = loadManifest();
  if (has('--list')) {
    printAssets(manifest);
    return;
  }
  if (!has('--download')) {
    log('用法：--manifest | --list | --download [--only <asset>]');
    return;
  }

  const only = valueOf('--only');
  const assets = only
    ? manifest.assets.filter((a) => a.name === only)
    : manifest.assets;
  if (!assets.length) throw new Error(`没有匹配的资产：${only}`);

  printAssets({ ...manifest, assets });
  for (const [i, asset] of assets.entries()) {
    log(`\n=== [${i + 1}/${assets.length}] ${asset.name} ===`);
    const archive = await downloadAsset(asset, manifest);
    const isArchive = /\.(tar|zip)$/i.test(asset.name);
    if (isArchive) {
      log(`  [解压] ${asset.name} -> ${SWB_SRC}`);
      await runTar(archive);
    }
  }

  const marker = path.join(SWB_SRC, 'data', 'checkpoints', 'RELEASE_INSTALLED.json');
  log(`\nRELEASE_INSTALLED.json: ${existsSync(marker) ? '已生成 ✓' : '缺失 ✗'}`);
}

main().catch((error) => {
  console.error(`\n失败：${error.message}`);
  process.exitCode = 1;
});
