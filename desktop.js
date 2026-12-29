'use strict';

// 独立窗口启动器：本进程内启动本地服务，并用 Edge / Chrome 的「应用窗口模式」打开
// —— 没有标签栏、没有地址栏、没有浏览器工具栏，任务栏独立图标，感觉就是一个桌面应用。
// 关闭窗口后本进程自动退出，本地服务随之停止。

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const PORT = Number(process.env.PORT || 5178);
const HOST = process.env.HOST || '127.0.0.1';
const URL = `http://${HOST}:${PORT}`;

const APP_DIR = path.join(process.env.LOCALAPPDATA || os.homedir(), 'ChachengfenApp');
const PROFILE_DIR = path.join(APP_DIR, 'profile');
const LOG_FILE = path.join(APP_DIR, 'desktop.log');
const PROFILE_MARKER = 'ChachengfenApp';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  try {
    fs.mkdirSync(APP_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
  } catch { /* ignore */ }
}

function showError(msg) {
  log('ERROR: ' + msg);
  const safe = String(msg).replace(/'/g, "''").replace(/\r?\n/g, '\\n');
  try {
    spawnSync('powershell', [
      '-NoProfile', '-Command',
      `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('${safe}','查成分工具','OK','Error') | Out-Null`,
    ], { windowsHide: true, timeout: 15000 });
  } catch { /* ignore */ }
}

function portOpen() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: HOST, port: PORT });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(500, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

function findBrowser() {
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.CHACF_BROWSER || '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    local ? path.join(local, 'Microsoft\\Edge\\Application\\msedge.exe') : '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    local ? path.join(local, 'Google\\Chrome\\Application\\chrome.exe') : '',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// 是否仍有使用本应用专属配置目录的浏览器进程（用于判断独立窗口是否还开着）
function windowStillOpen() {
  try {
    const ps = `@(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -like '*${PROFILE_MARKER}*' }).Count`;
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    return parseInt((r.stdout || '').trim(), 10) > 0;
  } catch {
    return false;
  }
}

// 结束占用端口且命令行属于本应用的旧后台进程（升级后旧版服务缺少新接口时用）
function killStalePortOwner() {
  try {
    const ps = [
      `$c = Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
      'if ($c) {',
      '  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"',
      '  if ($p -and ($p.CommandLine -match \'server\\.js|desktop\\.js\')) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output ("killed " + $p.ProcessId) }',
      '}',
    ].join('\n');
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    log('killStalePortOwner: ' + (r.stdout || '').trim());
  } catch { /* ignore */ }
}

async function main() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  log(`launcher start port=${PORT}`);

  // 1) 启动本地服务（若端口已被旧实例占用：确认版本匹配才复用，否则重启旧后台）
  if (await portOpen()) {
    let hasNewLoginApi = false;
    try {
      const res = await fetch(`${URL}/api/login/web/available`, { signal: AbortSignal.timeout(1500) });
      hasNewLoginApi = res.ok;
    } catch { /* ignore */ }
    if (hasNewLoginApi) {
      log('port already open, reuse existing server');
    } else {
      log('old server detected (missing new login api), restarting');
      killStalePortOwner();
      for (let i = 0; i < 20; i++) {
        if (!(await portOpen())) break;
        await sleep(150);
      }
    }
  }
  if (!(await portOpen())) {
    try {
      require('./server.js');
    } catch (e) {
      showError('本地服务启动失败：' + (e.message || e));
      process.exit(1);
    }
    let ready = false;
    for (let i = 0; i < 60; i++) {
      if (await portOpen()) { ready = true; break; }
      await sleep(100);
    }
    if (!ready) {
      showError('本地服务未能在预期时间内启动。\n日志：' + LOG_FILE);
      process.exit(1);
    }
  }

  // 2) 查找可用浏览器内核（优先 Edge / Chrome 的应用窗口模式）
  const browser = findBrowser();
  if (!browser) {
    showError('未找到 Microsoft Edge 或 Google Chrome，无法打开独立应用窗口。\n请安装 Edge 后重试。');
    process.exit(1);
  }

  // 3) 打开独立应用窗口：独立配置目录 + --app 模式（无标签栏 / 地址栏）
  const args = [
    `--app=${URL}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--window-size=1280,900',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-fre',
    '--hide-crash-restore-bubble',
    '--disable-session-crashed-bubble',
    '--disable-features=msEdgeFirstRunExperience,msEdgeOnRamp,msEdgeWelcomePage,Translate,msEdgeSidebarV2',
    // 仅监听本机 127.0.0.1，用于登录时自动读取应用窗口 Profile 里的 B 站登录态
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=9333',
    '--remote-allow-origins=*',
  ];
  log('spawn browser: ' + browser);
  const child = spawn(browser, args, { stdio: 'ignore', detached: false });

  child.on('error', (e) => {
    showError('打开应用窗口失败：' + (e.message || e));
    process.exit(1);
  });

  child.on('exit', async () => {
    // 正常情况下浏览器主进程退出 = 窗口关闭；稍等确认，防止少数“进程转交”场景误判
    await sleep(1200);
    if (!windowStillOpen()) {
      log('window closed, exit');
      process.exit(0);
      return;
    }
    log('browser process handed off, polling window state');
    const timer = setInterval(() => {
      if (!windowStillOpen()) {
        clearInterval(timer);
        log('window closed (polled), exit');
        process.exit(0);
      }
    }, 3000);
  });
}

process.on('uncaughtException', (e) => {
  showError('程序异常：' + (e && e.message ? e.message : e));
  process.exit(1);
});

main().catch((e) => {
  showError('启动失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});
