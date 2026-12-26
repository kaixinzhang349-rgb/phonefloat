#!/usr/bin/env node
/**
 * 构建 Windows 免 Node 整合包：
 *   dist/PhoneFloat-win-x64/      解压即用的目录（含 node.exe + 双击 .cmd）
 *   dist/PhoneFloat-win-x64.zip   可发给别人下载的压缩包
 *
 * 用法：npm run package:win  （只能在 Windows 上执行，需要本机 Node 22+ 的 node.exe）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const NAME = 'PhoneFloat-win-x64';
const STAGE = path.join(DIST, NAME);
const ZIP = path.join(DIST, `${NAME}.zip`);
const NO_ZIP = process.argv.includes('--no-zip');

function fail(message) {
  console.error('ERROR ' + message);
  process.exit(1);
}

if (process.platform !== 'win32') fail('整合包只能在 Windows 上构建（需要本机 Node 22+ 的 node.exe）。');
const nodeExe = process.execPath;
if (path.basename(nodeExe).toLowerCase() !== 'node.exe' || !fs.existsSync(nodeExe)) fail('找不到当前 Node 的 node.exe：' + nodeExe);
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) fail('打包需要 Node 22 或更高版本（当前 ' + process.versions.node + '）。');

function copyFile(relSource) {
  const from = path.join(ROOT, relSource);
  if (!fs.existsSync(from)) fail('缺少打包文件：' + relSource);
  const to = path.join(STAGE, relSource);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function copyDir(rel) {
  const from = path.join(ROOT, rel);
  if (!fs.existsSync(from)) fail('缺少打包目录：' + rel);
  fs.cpSync(from, path.join(STAGE, rel), { recursive: true });
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });

// 服务端运行时（无第三方依赖，无需 npm install）
for (const file of ['server.mjs', 'package.json', 'LICENSE']) copyFile(file);
copyDir('src');
copyDir('web');

// 启动 / 验收 / 自检所需脚本
for (const file of ['tools/start-tailscale-windows.ps1', 'tools/tailscale-verify.mjs', 'tools/test-helpers.mjs']) copyFile(file);

// 面向普通用户的双击入口
const LAUNCHERS = [
  'Start-PhoneFloat.cmd',
  'Stop-PhoneFloat.cmd',
  'Status-PhoneFloat.cmd',
  'Install-Startup.cmd',
  'Remove-Startup.cmd',
];
for (const cmd of LAUNCHERS) copyFile(cmd);

// 使用说明（复制自 docs/快速上手.md）
const quickStart = path.join(ROOT, 'docs', '快速上手.md');
if (fs.existsSync(quickStart)) fs.copyFileSync(quickStart, path.join(STAGE, '使用说明.md'));
else fail('缺少 docs/快速上手.md');

// 内置 Node 运行时（Windows 免安装 Node）
fs.copyFileSync(nodeExe, path.join(STAGE, 'node.exe'));

// 基本自检：必需文件齐全，且没有任何 data/ 里的敏感运行时文件
const required = [
  'node.exe', 'server.mjs', 'package.json', '使用说明.md',
  'src/shared-controller.mjs', 'web/index.html',
  'tools/start-tailscale-windows.ps1', 'tools/tailscale-verify.mjs',
  ...LAUNCHERS,
];
for (const rel of required) {
  if (!fs.existsSync(path.join(STAGE, rel))) fail('整合包缺少必需文件：' + rel);
}
if (fs.existsSync(path.join(STAGE, 'data'))) fail('整合包不应包含 data/ 运行时目录（含 token）');

function listFiles(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push({ rel, size: fs.statSync(path.join(dir, entry.name)).size });
  }
  return out;
}

const files = listFiles(STAGE);
const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
console.log(`已生成 ${path.relative(ROOT, STAGE)}（${files.length} 个文件，${(totalBytes / 1024 / 1024).toFixed(1)} MB）`);

if (!NO_ZIP) {
  const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  try {
    if (fs.existsSync(tarExe)) {
      execFileSync(tarExe, ['-a', '-c', '-f', ZIP, '-C', DIST, NAME], { stdio: 'inherit' });
    } else {
      const ps = `Compress-Archive -Path '${STAGE}' -DestinationPath '${ZIP}' -Force`;
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'inherit' });
    }
  } catch (error) {
    fail('压缩整合包失败：' + (error && error.message ? error.message : error));
  }
  if (!fs.existsSync(ZIP)) fail('未生成压缩包：' + ZIP);
  const hash = createHash('sha256').update(fs.readFileSync(ZIP)).digest('hex');
  fs.writeFileSync(`${ZIP}.sha256`, `${hash}  ${path.basename(ZIP)}\n`);
  console.log(`已生成 ${path.relative(ROOT, ZIP)}（${(fs.statSync(ZIP).size / 1024 / 1024).toFixed(1)} MB）`);
  console.log(`SHA-256: ${hash}`);
}
console.log('完成。解压后双击 Start-PhoneFloat.cmd 即可启动；详见 使用说明.md。');