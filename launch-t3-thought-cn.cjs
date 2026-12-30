#!/usr/bin/env node
'use strict';
/*
 * T3 Code 零后台智能启动器（兼容 Nightly / Beta / 正式版）
 *
 * 行为：
 *   1. 快速只读检查 server.asar（约 5ms，不计算整包哈希）：
 *      - 已注入且与本目录脚本一致 → 立刻直接启动 T3 Code（零感知延迟）。
 *   2. 发现未注入（例如刚更新完）且 T3 Code 未运行：
 *      - 静默自动调用 patch-t3-nightly.cjs install（约 2~3 秒），完成后启动 T3 Code。
 *   3. 发现未注入但 T3 Code 正在运行（例如刚在应用内点过“立即重启更新”）：
 *      - 弹窗询问是否立即关闭 T3 Code → 自动补丁 → 重新打开；点“是”一条龙完成。
 */
process.noAsar = true;

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const DIR = __dirname;
const PATCHER = path.join(DIR, 'patch-t3-nightly.cjs');
const CLIENT_SCRIPT = path.join(DIR, 't3-thought-cn.js');
const PROXY_SCRIPT = path.join(DIR, 't3-thought-cn-proxy.mjs');
const LOG_FILE = path.join(DIR, 'launcher.log');
const LOCK_FILE = path.join(DIR, '.launcher.lock');
const CLIENT_DIR = 'apps/server/dist/client';
const SERVER_DIR = 'apps/server/dist';
const TAG_RE = /<script\b[^>]*\bsrc=["'][^"']*t3-thought-cn\.js[^"']*["'][^>]*>/i;
const PROXY_RE = /t3-thought-cn-proxy\.mjs/;

function log(line) {
  try {
    const stamp = new Date().toISOString();
    let prev = '';
    if (fs.existsSync(LOG_FILE)) {
      prev = fs.readFileSync(LOG_FILE, 'utf8');
      if (prev.length > 16384) prev = prev.slice(-12000);
    }
    fs.writeFileSync(LOG_FILE, prev + `[${stamp}] ${line}\n`, 'utf8');
  } catch { /* 写日志失败不阻塞启动 */ }
}

function locateApp(arg) {
  const findAsar = (p) => [p, path.join(p, 'resources'), path.dirname(p)]
    .map((d) => path.join(d, 'server.asar'))
    .find((f) => fs.existsSync(f) && fs.statSync(f).isFile());

  let asar = null;
  if (arg) {
    asar = findAsar(path.resolve(arg.replace(/^"|"$/g, '')));
  } else {
    const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles].filter(Boolean);
    const dirs = roots.flatMap((r) => {
      const all = fs.existsSync(r) ? fs.readdirSync(r).filter((n) => /t3/i.test(n)) : [];
      return all.sort((a, b) => (b.toLowerCase() === 't3code') - (a.toLowerCase() === 't3code')).map((n) => path.join(r, n));
    });
    for (const d of dirs) if ((asar = findAsar(d))) break;
  }
  if (!asar) throw new Error('没有找到 T3 Code 安装目录（resources\\server.asar）');
  const resources = path.dirname(asar);
  const root = path.basename(resources).toLowerCase() === 'resources' ? path.dirname(resources) : resources;
  const exes = fs.readdirSync(root).filter((n) => /\.exe$/i.test(n) && !/^uninstall/i.test(n));
  const exe = exes.find((n) => /^t3 ?code/i.test(n)) || null;
  if (!exe) throw new Error(`在 ${root} 里没有找到 T3 Code 主程序`);
  return { root, asar, exe: path.join(root, exe), exeName: exe };
}

/* ==================== 5ms 快速只读检查 server.asar 头部与 4 个条目 ==================== */

function readAt(fd, pos, len) {
  const buf = Buffer.alloc(len);
  for (let got = 0; got < len;) {
    const n = fs.readSync(fd, buf, got, len - got, pos + got);
    if (!n) throw new Error('EOF');
    got += n;
  }
  return buf;
}

function lookup(header, p) {
  let node = header;
  for (const name of p.split('/')) {
    if (!node?.files || !Object.hasOwn(node.files, name)) return null;
    node = node.files[name];
  }
  return node;
}

function fastCheckPatched(asarFile) {
  const wantClient = fs.readFileSync(CLIENT_SCRIPT);
  const wantProxy = fs.existsSync(PROXY_SCRIPT) ? fs.readFileSync(PROXY_SCRIPT) : null;
  const fd = fs.openSync(asarFile, 'r');
  try {
    const pre = readAt(fd, 0, 16);
    const headSize = pre.readUInt32LE(4);
    const jsonLen = pre.readInt32LE(12);
    const header = JSON.parse(readAt(fd, 16, jsonLen).toString('utf8'));
    const start = 8 + headSize;
    const readEntry = (p) => {
      const e = lookup(header, p);
      if (!e || e.files || e.unpacked || e.link !== undefined) return null;
      return readAt(fd, start + Number(e.offset), e.size);
    };

    const html = readEntry(`${CLIENT_DIR}/index.html`);
    const js = readEntry(`${CLIENT_DIR}/t3-thought-cn.js`);
    if (!html || !js) return false;
    if (!TAG_RE.test(html.toString('utf8')) || !js.equals(wantClient)) return false;

    if (wantProxy && lookup(header, `${SERVER_DIR}/bin.mjs`)) {
      const bin = readEntry(`${SERVER_DIR}/bin.mjs`);
      const pjs = readEntry(`${SERVER_DIR}/t3-thought-cn-proxy.mjs`);
      if (!bin || !pjs) return false;
      if (!PROXY_RE.test(bin.toString('utf8')) || !pjs.equals(wantProxy)) return false;
    }
    return true;
  } catch (e) {
    log(`fastCheck error: ${e.message}`);
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/* ==================== Windows 进程与弹窗辅助 ==================== */

function runningPids(app) {
  const rootPrefix = app.root.endsWith(path.sep) ? app.root : app.root + path.sep;
  const env = { ...process.env, T3CN_ROOT: rootPrefix, T3CN_EXE: app.exeName };

  // 1. 首选 cscript + WMI 条件查询（约 1 秒，覆盖主程序及安装目录下所有子进程）
  const vbs = path.join(os.tmpdir(), `t3cn-lproc-${process.pid}-${Date.now()}.vbs`);
  try {
    fs.writeFileSync(vbs, [
      'On Error Resume Next',
      'Set sh = CreateObject("WScript.Shell")',
      'Set env = sh.Environment("PROCESS")',
      'd = env("T3CN_ROOT") : e = env("T3CN_EXE")',
      'Function EscWql(s) : EscWql = Replace(Replace(s, "\\", "\\\\"), "\'", "\\\'") : End Function',
      'Function EscLike(s)',
      '  Dim t : t = EscWql(s)',
      '  t = Replace(t, "[", "[[]") : t = Replace(t, "%", "[%]") : t = Replace(t, "_", "[_]")',
      '  EscLike = t',
      'End Function',
      'Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\\\.\\root\\cimv2")',
      'q = "SELECT ProcessId, Name, ExecutablePath FROM Win32_Process WHERE Name = \'" & EscWql(e) & "\' OR ExecutablePath LIKE \'" & EscLike(d) & "%\'"',
      'Set res = wmi.ExecQuery(q)',
      'If Err.Number <> 0 Then WScript.Quit 2',
      'dl = LCase(d) : el = LCase(e)',
      'For Each p In res',
      '  If Err.Number <> 0 Then WScript.Quit 3',
      '  nm = "" & p.Name',
      '  ep = "" : If Not IsNull(p.ExecutablePath) Then ep = "" & p.ExecutablePath',
      '  If LCase(nm) = el Or (Len(ep) >= Len(dl) And Left(LCase(ep), Len(dl)) = dl) Then WScript.Echo p.ProcessId',
      'Next',
      'WScript.Echo "T3CN-OK"',
    ].join('\r\n'), 'ascii');
    const r = spawnSync('cscript.exe', ['//Nologo', vbs], { encoding: 'utf8', windowsHide: true, timeout: 15000, env });
    const list = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (r.status === 0 && list.at(-1) === 'T3CN-OK') {
      return { ok: true, pids: [...new Set(list.slice(0, -1).map(Number).filter(Boolean))] };
    }
  } catch { /* 退回下一种方式 */ } finally {
    try { fs.rmSync(vbs, { force: true }); } catch { /* ignore */ }
  }

  // 2. 次选 tasklist 精确过滤（约 0.5 秒）
  const tl = spawnSync('tasklist.exe', ['/FI', `IMAGENAME eq ${app.exeName}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (tl.status === 0 && !tl.error) {
    const pids = [];
    const want = app.exeName.toLowerCase();
    for (const line of String(tl.stdout || '').split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)","(\d+)"/);
      if (m && m[1].toLowerCase() === want) pids.push(Number(m[2]));
    }
    return { ok: true, pids: [...new Set(pids.filter(Boolean))] };
  }

  // 3. 兜底 pwsh / powershell 条件查询
  const psScript = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    "$d=$env:T3CN_ROOT; $e=$env:T3CN_EXE; " +
    "$ew=$e.Replace('\\','\\\\').Replace(\"'\",\"\\'\"); " +
    "$dw=$d.Replace('\\','\\\\').Replace(\"'\",\"\\'\").Replace('[','[[]').Replace('%','[%]').Replace('_','[_]'); " +
    'Get-CimInstance Win32_Process -Filter "Name=\'$ew\' OR ExecutablePath LIKE \'$dw%\'" | ' +
    'Where-Object { $_.Name -eq $e -or ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($d,[StringComparison]::OrdinalIgnoreCase)) } | ' +
    "ForEach-Object { $_.ProcessId }; 'T3CN-OK'";
  for (const [bin, timeout] of [['pwsh.exe', 15000], ['powershell.exe', 30000]]) {
    const ps = spawnSync(bin, ['-NoProfile', '-NonInteractive', '-Command', psScript], { encoding: 'utf8', windowsHide: true, timeout, env });
    const list = String(ps.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (ps.status === 0 && list.at(-1) === 'T3CN-OK') {
      return { ok: true, pids: [...new Set(list.slice(0, -1).map(Number).filter(Boolean))] };
    }
  }
  return { ok: false, pids: [] };
}

function showMsgBox(title, message, flags) {
  // flags: 0x40024 = YesNo + Question + TopMost; 0x40030 = OK + Warning + TopMost; 0x40010 = OK + Error + TopMost
  const env = {
    ...process.env,
    T3CN_TITLE: title,
    T3CN_MSG: String(message).replace(/\r?\n/g, '\r\n'),
    T3CN_FLAGS: String(flags),
  };
  // 首选 cscript 调用 WScript.Shell.Popup（约 0.25 秒秒弹，完整 Unicode）
  const vbs = path.join(os.tmpdir(), `t3cn-msg-${process.pid}-${Date.now()}.vbs`);
  try {
    fs.writeFileSync(vbs, [
      'Set sh = CreateObject("WScript.Shell")',
      'Set env = sh.Environment("PROCESS")',
      'WScript.StdOut.Write sh.Popup(env("T3CN_MSG"), 0, env("T3CN_TITLE"), CLng(env("T3CN_FLAGS")))',
    ].join('\r\n'), 'ascii');
    const r = spawnSync('cscript.exe', ['//Nologo', vbs], { encoding: 'utf8', windowsHide: true, env });
    if (r.status === 0 && /^\d+$/.test(String(r.stdout || '').trim())) {
      return Number(String(r.stdout).trim());
    }
  } catch { /* 退回 PowerShell */ } finally {
    try { fs.rmSync(vbs, { force: true }); } catch { /* ignore */ }
  }
  for (const bin of ['pwsh.exe', 'powershell.exe']) {
    const ps = spawnSync(bin, ['-NoProfile', '-NonInteractive', '-Command',
      '$ws = New-Object -ComObject WScript.Shell; [Console]::Write($ws.Popup($env:T3CN_MSG, 0, $env:T3CN_TITLE, [int]$env:T3CN_FLAGS))',
    ], { encoding: 'utf8', windowsHide: true, env });
    if (ps.status === 0 && /^\d+$/.test(String(ps.stdout || '').trim())) {
      return Number(String(ps.stdout).trim());
    }
  }
  return 0;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function closeApp(app) {
  // 先温和关闭主程序，等约 5 秒；仍未退出则强制结束目录下残留子进程
  spawnSync('taskkill.exe', ['/IM', app.exeName], { windowsHide: true, timeout: 10000 });
  for (let i = 0; i < 6; i++) {
    sleep(500);
    const cur = runningPids(app);
    if (cur.ok && cur.pids.length === 0) return true;
  }
  const left = runningPids(app);
  if (left.ok) {
    for (const pid of left.pids) {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
    }
  } else {
    spawnSync('taskkill.exe', ['/IM', app.exeName, '/T', '/F'], { windowsHide: true, timeout: 10000 });
  }
  for (let i = 0; i < 6; i++) {
    sleep(500);
    const cur = runningPids(app);
    if (cur.ok && cur.pids.length === 0) return true;
  }
  const finalCheck = runningPids(app);
  return finalCheck.ok && finalCheck.pids.length === 0;
}

function launchExe(app, extraArgs) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ASAR;
  const child = spawn(app.exe, extraArgs, { cwd: app.root, env, detached: true, stdio: 'ignore' });
  child.unref();
}

function runPatcher(app) {
  const res = spawnSync(process.execPath, [PATCHER, 'install', app.root], {
    cwd: DIR,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
  const out = ((res.stdout || '') + '\n' + (res.stderr || '')).trim();
  log(`patcher exit=${res.status}\n${out}`);
  return { ok: res.status === 0, out };
}

function acquireLock() {
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') {
      try {
        const age = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;
        if (age > 90_000) {
          fs.rmSync(LOCK_FILE, { force: true });
          return acquireLock();
        }
      } catch { /* ignore */ }
    }
    return false;
  }
}

function releaseLock() {
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch { /* ignore */ }
}

function main() {
  const extraArgs = process.argv.slice(2);
  let app;
  try {
    app = locateApp();
  } catch (e) {
    log(`locate failed: ${e.message}`);
    showMsgBox('T3 Code 思考翻译启动器', e.message, 0x40010);
    process.exitCode = 1;
    return;
  }

  // 1. 极速路径（<10ms）：已注入且是最新脚本，直接启动
  if (fastCheckPatched(app.asar)) {
    launchExe(app, extraArgs);
    return;
  }

  // 防止双击连点同时跑两次补丁
  if (!acquireLock()) {
    log('another launcher instance is patching; exiting');
    return;
  }

  try {
    // 拿到锁后再检查一次，避免竞争
    if (fastCheckPatched(app.asar)) {
      launchExe(app, extraArgs);
      return;
    }

    const proc = runningPids(app);
    if (!proc.ok) {
      log('failed to query running processes');
      const go = showMsgBox(
        'T3 Code 思考翻译',
        '无法检测 T3 Code 运行状态，暂不自动注入（原版未受影响）。\n\n是否直接打开 T3 Code？',
        0x40024,
      );
      if (go === 6) launchExe(app, extraArgs);
      return;
    }
    if (proc.pids.length > 0) {
      log(`unpatched while running (pids=${proc.pids.join(',')}); prompting user`);
      const choice = showMsgBox(
        'T3 Code 思考翻译',
        '检测到 T3 Code 已更新（或思考翻译插件尚未注入），且程序正在运行。\n\n是否立即关闭 T3 Code、自动注入中文思考翻译并重新打开？',
        0x40024, // YesNo + Question + TopMost
      );
      if (choice !== 6) { // 6 = Yes
        launchExe(app, extraArgs); // 唤起已有窗口
        return;
      }
      log('user confirmed auto-close & patch');
      if (!closeApp(app)) {
        log('failed to close T3 Code cleanly');
        showMsgBox('T3 Code 思考翻译', '未能完全退出 T3 Code（可能有进程仍在占用）。请手动退出托盘中的 T3 Code 后再点一次快捷方式。', 0x40030);
        return;
      }
    }

    log(`patching ${app.root}...`);
    const r = runPatcher(app);
    if (!r.ok) {
      const go = showMsgBox(
        'T3 Code 思考翻译注入失败',
        `自动注入没有成功（原版 T3 Code 未受影响）：\n\n${r.out.slice(-600)}\n\n是否直接打开原版 T3 Code？`,
        0x40024,
      );
      if (go === 6) launchExe(app, extraArgs);
      return;
    }

    log('patch succeeded; launching T3 Code');
    launchExe(app, extraArgs);
  } finally {
    releaseLock();
  }
}

try {
  main();
} catch (e) {
  log(`fatal: ${e.stack || e.message}`);
  showMsgBox('T3 Code 思考翻译启动器异常', String(e.message || e), 0x40010);
  process.exitCode = 1;
}
