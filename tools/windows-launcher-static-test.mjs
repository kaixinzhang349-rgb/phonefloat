#!/usr/bin/env node
/**
 * windows-launcher-static-test.mjs — Windows 一键启动 / 开机自启 / 整合包静态契约测试
 * 纳入 npm run test:all；只读源码与文档，不启动服务、不写系统目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const checks = [];
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

const ps1 = read('tools/start-tailscale-windows.ps1');
check('启动脚本支持 -Stop 开关', ps1.includes('[switch]$Stop') && ps1.includes('if ($Stop)'));
check('启动脚本支持 -Status 开关', ps1.includes('[switch]$Status') && ps1.includes('if ($Status)'));
check('启动脚本支持 -InstallAutostart / -RemoveAutostart', ps1.includes('[switch]$InstallAutostart') && ps1.includes('[switch]$RemoveAutostart') && ps1.includes('if ($InstallAutostart)') && ps1.includes('if ($RemoveAutostart)'));
check('启动脚本优先使用整合包内置 node.exe', ps1.includes("$bundledNode = Join-Path $repo 'node.exe'") && ps1.includes('if (Test-Path -LiteralPath $bundledNode)'));
check('开机自启写入启动文件夹的隐藏 VBS 脚本', ps1.includes('PhoneFloat-Tailscale.vbs') && ps1.includes('-WindowStyle Hidden -File ""') && ps1.includes("GetFolderPath('Startup')"));
check('启动脚本仍以 WMI 独立进程方式拉起服务（不继承终端管道）', ps1.includes('Win32_Process') && ps1.includes('Invoke-CimMethod') && ps1.includes('$created.ReturnValue'));
check('启动脚本仍保留 8 项 Tailscale 验收（tailscale-verify.mjs --set-public-url）', ps1.includes('tailscale-verify.mjs') && ps1.includes('--set-public-url'));

const launchers = {
  'Start-PhoneFloat.cmd': null,
  'Stop-PhoneFloat.cmd': '-Stop',
  'Status-PhoneFloat.cmd': '-Status',
  'Install-Startup.cmd': '-InstallAutostart',
  'Remove-Startup.cmd': '-RemoveAutostart',
};
for (const [file, flag] of Object.entries(launchers)) {
  const ok = exists(file) && (() => {
    const text = read(file);
    const ascii = /^[\x00-\x7F]*$/.test(text);
    const callsScript = text.includes('tools\\start-tailscale-windows.ps1');
    const hasFlag = flag ? text.includes(flag + ' ') : !text.includes('-Stop ') && !text.includes('-Status ');
    return ascii && callsScript && hasFlag && text.includes('\r\n') && text.includes('pause');
  })();
  check(`双击入口 ${file} 调用正确脚本/开关且为纯 ASCII CRLF`, ok);
}

const pkg = JSON.parse(read('package.json'));
for (const name of ['stop:tailscale', 'status:tailscale', 'autostart:install', 'autostart:uninstall', 'package:win']) {
  check(`package.json 暴露 npm 脚本 ${name}`, Boolean(pkg.scripts && pkg.scripts[name]));
}

const packer = read('tools/package-windows.mjs');
check('整合包脚本内置 node.exe 并拷贝运行时与 5 个双击入口', packer.includes("'node.exe'") && packer.includes('fs.copyFileSync(nodeExe') && packer.includes("copyDir('src')") && packer.includes("copyDir('web')") && packer.includes('LAUNCHERS') && packer.includes('Start-PhoneFloat.cmd'));
check('整合包脚本包含验收所需脚本（tailscale-verify + test-helpers）', packer.includes('tools/tailscale-verify.mjs') && packer.includes('tools/test-helpers.mjs'));
check('整合包脚本拒绝把 data/ 运行时目录打进包', packer.includes("fail('整合包不应包含 data/ 运行时目录（含 token）')"));
check('整合包脚本生成 zip 与 SHA-256 校验文件', packer.includes('tar.exe') && packer.includes('.sha256') && packer.includes("'-a'"));

check('docs/快速上手.md 存在并覆盖四步上手与常见问题', exists('docs/快速上手.md') && read('docs/快速上手.md').includes('Start-PhoneFloat.cmd') && read('docs/快速上手.md').includes('Install-Startup.cmd') && read('docs/快速上手.md').includes('常见问题'));
check('README 顶部链接 5 分钟上手指南', read('README.md').slice(0, 3000).includes('docs/快速上手.md'));
check('.gitignore 忽略 dist/ 打包产物', read('.gitignore').split(/\r?\n/).includes('dist/'));

console.log(`\n${checks.filter(Boolean).length}/${checks.length} 项通过`);
process.exit(failed ? 1 : 0);