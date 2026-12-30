#!/usr/bin/env node
'use strict';
/*
 * T3 Code (Nightly) 思考翻译注入工具：纯 Node.js（22 及以上），没有第三方依赖
 *
 *   node patch-t3-nightly.cjs install [T3 Code 安装目录]   注入，或更新已注入的脚本与本机代理
 *   node patch-t3-nightly.cjs restore [T3 Code 安装目录]   还原
 *   node patch-t3-nightly.cjs status  [T3 Code 安装目录]   只读，查看状态
 *
 * 只改 resources\server.asar 里的四个条目：
 *   1. apps/server/dist/client/index.html（加一行 script）
 *   2. apps/server/dist/client/t3-thought-cn.js（前端脚本）
 *   3. apps/server/dist/bin.mjs（首行加一行 import，启用本机同源代理绕开 CORS）
 *   4. apps/server/dist/t3-thought-cn-proxy.mjs（本机同源代理模块）
 * 原来的数据区逐字节照抄，新内容追加在末尾；先写临时文件，读回校验通过后才替换正式文件。
 */
process.noAsar = true; // 万一由 Electron 充当 Node 运行，也要把 .asar 当普通文件读

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const SCRIPT = 't3-thought-cn.js';
const PROXY_SCRIPT = 't3-thought-cn-proxy.mjs';
const TAG = `<script defer src="/${SCRIPT}"></script>`;
const TAG_RE = /<script\b[^>]*\bsrc=["'][^"']*t3-thought-cn\.js[^"']*["'][^>]*>\s*<\/script>\r?\n?/gi;
const PROXY_IMPORT = `try { await import("./${PROXY_SCRIPT}"); } catch {}`;
const PROXY_IMPORT_RE = /^.*t3-thought-cn-proxy\.mjs.*\r?\n/gm;
const CLIENT = 'apps/server/dist/client';
const SERVER_DIST = 'apps/server/dist';
const BACKUP = '.thought-cn.bak';
const TEMP = '.thought-cn.tmp';
const EXE = 'T3 Code (Nightly).exe';
const CHUNK = 8 * 1024 * 1024;

class Stop extends Error {} // 预料之中的失败：只显示说明，不打印调用栈
const say = (s = '') => console.log(s);
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/* ==================== asar 读写 ==================== */
/*
 * 文件布局（全部小端）：
 *   u32 = 4 | u32 头部长度 | u32 头部载荷长度 | i32 JSON 长度 | JSON | 补零到 4 字节对齐 | 数据区
 * 文件条目的 offset 是相对数据区起点的十进制字符串。
 */

function readAt(fd, pos, len) {
  const buf = Buffer.alloc(len);
  for (let got = 0; got < len;) {
    const n = fs.readSync(fd, buf, got, len - got, pos + got);
    if (!n) throw new Stop('文件不完整，读到一半就结束了');
    got += n;
  }
  return buf;
}

function writeAll(fd, buf) {
  for (let done = 0; done < buf.length;) done += fs.writeSync(fd, buf, done, buf.length - done);
}

function eachChunk(fd, pos, len, fn) {
  for (let done = 0; done < len;) {
    const n = Math.min(CHUNK, len - done);
    fn(readAt(fd, pos + done, n));
    done += n;
  }
}

function hashRange(fd, pos, len) {
  const h = crypto.createHash('sha256');
  eachChunk(fd, pos, len, (b) => h.update(b));
  return h.digest('hex');
}

function walk(node, fn, at = '') {
  for (const [name, child] of Object.entries(node.files)) {
    const p = at ? `${at}/${name}` : name;
    if (child.files) walk(child, fn, p); else fn(child, p);
  }
}

function openAsar(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, bad = (why) => new Stop(`${path.basename(file)} 不是有效的 asar 文件（${why}）`);
    if (size < 16) throw bad('太小');
    const pre = readAt(fd, 0, 16);
    const four = pre.readUInt32LE(0), headSize = pre.readUInt32LE(4), payload = pre.readUInt32LE(8), jsonLen = pre.readInt32LE(12);
    const aligned = jsonLen + ((4 - (jsonLen % 4)) % 4);
    if (four !== 4 || jsonLen <= 0 || payload !== 4 + aligned || headSize !== 4 + payload || 8 + headSize > size) throw bad('头部长度对不上');
    let header;
    try { header = JSON.parse(readAt(fd, 16, jsonLen).toString('utf8')); } catch { throw bad('头部 JSON 无法解析'); }
    if (!header || typeof header.files !== 'object') throw bad('头部缺少文件表');
    const start = 8 + headSize, data = size - start;
    walk(header, (e, p) => {
      if (e.unpacked || e.link !== undefined) return;
      const off = Number(e.offset);
      if (typeof e.offset !== 'string' || !Number.isSafeInteger(off) || !Number.isSafeInteger(e.size) || off < 0 || e.size < 0 || off + e.size > data) throw bad(`条目 ${p} 越界`);
    });
    let open = true;
    return { fd, file, size, header, start, data, close() { if (open) { open = false; fs.closeSync(fd); } } };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

function lookup(header, p) {
  let node = header;
  for (const name of p.split('/')) {
    if (!node?.files || !Object.hasOwn(node.files, name)) return null;
    node = node.files[name];
  }
  return node;
}

function readEntry(asar, p) {
  const e = lookup(asar.header, p);
  if (!e || e.files || e.link !== undefined) return null;
  if (!e.unpacked) return readAt(asar.fd, asar.start + Number(e.offset), e.size);
  // 解包条目：内容在 server.asar.unpacked 里（备份和正式文件共用同一个目录）
  const base = asar.file.endsWith(BACKUP) ? asar.file.slice(0, -BACKUP.length) : asar.file;
  return fs.readFileSync(path.join(base + '.unpacked', ...p.split('/')));
}

// 客户端目录：首选已核实的位置，将来挪动了就找唯一的 dist/client/index.html
function clientDir(header) {
  if (lookup(header, `${CLIENT}/index.html`)) return CLIENT;
  const hits = [];
  walk(header, (_, p) => { if (/(^|\/)dist\/client\/index\.html$/.test(p) && !p.includes('node_modules/')) hits.push(path.posix.dirname(p)); });
  if (hits.length !== 1) throw new Stop(`在 server.asar 里没有找到 ${CLIENT}/index.html，这个版本的结构可能变了`);
  return hits[0];
}

function serverDistDir(header, cDir) {
  const parent = path.posix.dirname(cDir);
  if (lookup(header, `${parent}/bin.mjs`)) return parent;
  if (lookup(header, `${SERVER_DIST}/bin.mjs`)) return SERVER_DIST;
  return null;
}

function integrity(buf, like) { // 按原条目的算法和分块大小重算；原来没有就不加
  if (!like) return {};
  if (String(like.algorithm).toUpperCase() !== 'SHA256') throw new Stop(`不认识的校验算法：${like.algorithm}`);
  const blockSize = like.blockSize || 4 * 1024 * 1024, blocks = [];
  for (let i = 0; i < buf.length || !blocks.length; i += blockSize) blocks.push(sha256(buf.subarray(i, i + blockSize)));
  return { integrity: { algorithm: 'SHA256', hash: sha256(buf), blockSize, blocks } };
}

function checkEsmSyntax(buf, filename) {
  if (typeof vm.SourceTextModule === 'function') {
    new vm.SourceTextModule(buf.toString('utf8'), { identifier: filename });
    return;
  }
  // 无 --experimental-vm-modules 时用 node --input-type=module --check 校验 ESM 语法
  const res = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: buf,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  if (res.status !== 0) {
    throw new Stop(`${filename} 有语法错误：${(res.stderr || res.stdout || '').trim()}`);
  }
}

// 用 src 的数据区 + 改动条目的新内容，写出一个新的 asar。script/proxy 为 null 表示去掉注入
function writeAsar(src, target, dirs, payload) {
  const { cDir, sDir } = dirs;
  const { html, script, bin, proxy } = payload;
  const header = structuredClone(src.header);
  const cFiles = lookup(header, cDir).files;
  const appends = [];
  let cursor = src.data;

  const putEntry = (filesObj, name, buf, oldEntry) => {
    const { unpacked, ...keep } = oldEntry || {};
    const mark = keep.integrity;
    filesObj[name] = { ...keep, size: buf.length, offset: String(cursor), ...integrity(buf, mark) };
    appends.push(buf);
    cursor += buf.length;
  };

  const oldHtml = cFiles['index.html'];
  putEntry(cFiles, 'index.html', html, oldHtml);
  delete cFiles[SCRIPT];
  if (script) putEntry(cFiles, SCRIPT, script, { integrity: oldHtml.integrity });

  if (sDir && bin) {
    const sFiles = lookup(header, sDir).files;
    const oldBin = sFiles['bin.mjs'];
    putEntry(sFiles, 'bin.mjs', bin, oldBin);
    delete sFiles[PROXY_SCRIPT];
    if (proxy) putEntry(sFiles, PROXY_SCRIPT, proxy, { integrity: oldBin.integrity });
  }

  const json = Buffer.from(JSON.stringify(header), 'utf8'), aligned = json.length + ((4 - (json.length % 4)) % 4);
  const head = Buffer.alloc(16 + aligned);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(8 + aligned, 4);
  head.writeUInt32LE(4 + aligned, 8);
  head.writeInt32LE(json.length, 12);
  json.copy(head, 16);

  const out = fs.openSync(target, 'wx');
  try {
    writeAll(out, head);
    eachChunk(src.fd, src.start, src.data, (b) => writeAll(out, b));
    for (const buf of appends) writeAll(out, buf);
    fs.fsyncSync(out);
  } finally {
    fs.closeSync(out);
  }
}

// 去掉我们会动的条目后剩下的头部，用来判断“其余部分是否完全一样”
function rest(asar, cDir, sDir) {
  const header = structuredClone(asar.header);
  const cFiles = lookup(header, cDir)?.files;
  if (cFiles) { delete cFiles['index.html']; delete cFiles[SCRIPT]; }
  const sFiles = sDir && lookup(header, sDir)?.files;
  if (sFiles) { delete sFiles['bin.mjs']; delete sFiles[PROXY_SCRIPT]; }
  return header;
}

function verify(file, src, dirs, payload) { // 读回校验：任何一项不对都不会替换正式文件
  const { cDir, sDir } = dirs;
  const { html, script, bin, proxy } = payload;
  const must = (ok, what) => { if (!ok) throw new Stop(`写入后的校验没有通过（${what}），原文件没有改动`); };
  const a = openAsar(file);
  try {
    const extraBytes = html.length + (script ? script.length : 0) + (sDir && bin ? bin.length + (proxy ? proxy.length : 0) : 0);
    must(isDeepStrictEqual(rest(a, cDir, sDir), rest(src, cDir, sDir)), '其他文件的目录信息');
    must(a.data === src.data + extraBytes, '文件大小');
    must(hashRange(a.fd, a.start, src.data) === hashRange(src.fd, src.start, src.data), '其他文件的内容');
    must(readEntry(a, `${cDir}/index.html`).equals(html), 'index.html');
    const js = readEntry(a, `${cDir}/${SCRIPT}`);
    must(script ? js?.equals(script) : js === null, SCRIPT);
    if (script) {
      must(html.toString('utf8').split(TAG).length === 2, '注入标签');
      new vm.Script(js.toString('utf8'), { filename: SCRIPT });
    }
    if (sDir && bin) {
      must(readEntry(a, `${sDir}/bin.mjs`).equals(bin), 'bin.mjs');
      const pjs = readEntry(a, `${sDir}/${PROXY_SCRIPT}`);
      must(proxy ? pjs?.equals(proxy) : pjs === null, PROXY_SCRIPT);
      if (proxy) {
        must(bin.toString('utf8').split(PROXY_IMPORT).length === 2, '代理引入语句');
        checkEsmSyntax(pjs, PROXY_SCRIPT);
      }
    }
  } finally {
    a.close();
  }
}

/* ==================== 安装目录、进程、版本 ==================== */

function locate(arg) {
  const at = (p) => [p, path.join(p, 'resources'), path.dirname(p)].map((d) => path.join(d, 'server.asar')).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  let asar = null;
  if (arg) {
    asar = at(path.resolve(arg.replace(/^"|"$/g, '')));
    if (!asar) throw new Stop(`这个目录里没有 resources\\server.asar：${arg}`);
  } else {
    const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles].filter(Boolean);
    const dirs = roots.flatMap((r) => {
      const all = fs.existsSync(r) ? fs.readdirSync(r).filter((n) => /t3/i.test(n)) : [];
      return all.sort((a, b) => (b.toLowerCase() === 't3code') - (a.toLowerCase() === 't3code')).map((n) => path.join(r, n));
    });
    for (const d of dirs) if ((asar = at(d))) break;
    if (!asar) throw new Stop('没有找到 T3 Code。请把安装目录写在命令后面，例如：\n  node patch-t3-nightly.cjs install "D:\\Apps\\t3code"');
  }
  const resources = path.dirname(asar), root = path.basename(resources).toLowerCase() === 'resources' ? path.dirname(resources) : resources;
  const exes = fs.readdirSync(root).filter((n) => /\.exe$/i.test(n));
  const exe = exes.find((n) => n === EXE) || exes.find((n) => /^t3 ?code/i.test(n)) || null;
  return { root, asar, exe: exe && path.join(root, exe) };
}

function queryProcessesWin32(root, exeName) {
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const env = { ...process.env, T3CN_ROOT: rootPrefix, T3CN_EXE: exeName };

  // 1. 首选 cscript + WMI 条件查询（约 1 秒，不启动沉重的 PowerShell 5.1，同时覆盖安装目录下子进程）
  const vbs = path.join(os.tmpdir(), `t3cn-proc-${process.pid}-${Date.now()}.vbs`);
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
      '  If LCase(nm) = el Or (Len(ep) >= Len(dl) And Left(LCase(ep), Len(dl)) = dl) Then WScript.Echo p.ProcessId & "|" & nm',
      'Next',
      'WScript.Echo "T3CN-OK"',
    ].join('\r\n'), 'ascii');
    const r = spawnSync('cscript.exe', ['//Nologo', vbs], { encoding: 'utf8', windowsHide: true, timeout: 15000, env });
    const lines = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (r.status === 0 && lines.at(-1) === 'T3CN-OK') {
      return lines.slice(0, -1).map((l) => {
        const i = l.indexOf('|');
        return { pid: Number(l.slice(0, i)), name: l.slice(i + 1) };
      }).filter((x) => x.pid > 0 && x.name);
    }
  } catch { /* 退回下一种方式 */ } finally {
    try { fs.rmSync(vbs, { force: true }); } catch { /* ignore */ }
  }

  // 2. 次选 tasklist 按镜像名精确过滤（约 0.5 秒，避免全量列举超时）
  const tl = spawnSync('tasklist.exe', ['/FI', `IMAGENAME eq ${exeName}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (tl.status === 0 && !tl.error) {
    const out = [];
    const want = exeName.toLowerCase();
    for (const line of String(tl.stdout || '').split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)","(\d+)"/);
      if (m && m[1].toLowerCase() === want) out.push({ pid: Number(m[2]), name: m[1] });
    }
    return out;
  }

  // 3. 兜底 pwsh / powershell 条件过滤查询
  const psScript = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    "$d=$env:T3CN_ROOT; $e=$env:T3CN_EXE; " +
    "$ew=$e.Replace('\\','\\\\').Replace(\"'\",\"\\'\"); " +
    "$dw=$d.Replace('\\','\\\\').Replace(\"'\",\"\\'\").Replace('[','[[]').Replace('%','[%]').Replace('_','[_]'); " +
    'Get-CimInstance Win32_Process -Filter "Name=\'$ew\' OR ExecutablePath LIKE \'$dw%\'" | ' +
    'Where-Object { $_.Name -eq $e -or ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($d,[StringComparison]::OrdinalIgnoreCase)) } | ' +
    'ForEach-Object { "$($_.ProcessId)|$($_.Name)" }; \'T3CN-OK\'';
  for (const [bin, timeout] of [['pwsh.exe', 15000], ['powershell.exe', 30000]]) {
    const ps = spawnSync(bin, ['-NoProfile', '-NonInteractive', '-Command', psScript], { encoding: 'utf8', windowsHide: true, timeout, env });
    const lines = String(ps.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (ps.status === 0 && lines.at(-1) === 'T3CN-OK') {
      return lines.slice(0, -1).map((l) => {
        const i = l.indexOf('|');
        return { pid: Number(l.slice(0, i)), name: l.slice(i + 1) };
      }).filter((x) => x.pid > 0 && x.name);
    }
  }
  return null;
}

function running(app) { // 安装目录下正在运行的进程名；以管理员身份运行时查不到路径，所以也按程序名匹配
  if (process.platform !== 'win32') return [];
  const name = app.exe ? path.basename(app.exe) : EXE;
  const rows = queryProcessesWin32(app.root, name);
  if (rows === null) throw new Stop('无法确认 T3 Code 是否正在运行（WMI、tasklist 和 PowerShell 均调用失败），为安全起见没有改动');
  return [...new Set(rows.map((r) => r.name))];
}

function mustBeClosed(app) {
  const list = running(app);
  if (list.length) throw new Stop(`T3 Code 正在运行（${list.join('、')}），没有做任何改动。\n请先完全退出 T3 Code（右下角托盘图标也要退出），再运行一次。`);
  try {
    fs.closeSync(fs.openSync(app.asar, 'r+'));
  } catch (e) {
    if (e.code === 'EBUSY') throw new Stop('server.asar 正被别的程序占用，没有做任何改动。请退出 T3 Code 后重试。');
    if (e.code === 'EPERM' || e.code === 'EACCES') throw new Stop('没有 server.asar 的写入权限，或它正被占用。请先退出 T3 Code；仍不行就用管理员身份运行。');
    throw e;
  }
}

// Electron 的“asar 完整性校验”开关写在 exe 里；打开时改过的 asar 会让程序直接退出
function integrityFuse(exe) {
  if (!exe) return 'unknown';
  const buf = fs.readFileSync(exe), at = buf.indexOf('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 0, 'latin1');
  if (at < 0 || buf[at + 33] <= 4) return 'unknown';
  return buf[at + 34 + 4] === 0x31 ? 'on' : 'off'; // 第 5 项：EnableEmbeddedAsarIntegrityValidation
}

function versionOf(app) {
  for (const name of ['app.asar', 'server.asar']) {
    const file = path.join(path.dirname(app.asar), name);
    if (!fs.existsSync(file)) continue;
    let a;
    try {
      a = openAsar(file);
      for (const p of ['package.json', 'apps/desktop/package.json', 'apps/server/package.json']) {
        const v = JSON.parse(readEntry(a, p)?.toString('utf8') || '{}').version;
        if (v && v !== '0.0.0') return v;
      }
    } catch { /* 换下一个来源 */ } finally { a?.close(); }
  }
  return '未知';
}

/* ==================== 状态判断 ==================== */

function inspect(asar) {
  const cDir = clientDir(asar.header);
  const raw = readEntry(asar, `${cDir}/index.html`);
  const html = raw.toString('utf8');
  const clean = Buffer.from(html.replace(TAG_RE, ''), 'utf8');
  if (!Buffer.from(html, 'utf8').equals(raw)) throw new Stop('index.html 不是 UTF-8 编码，没有继续');
  const js = readEntry(asar, `${cDir}/${SCRIPT}`);
  const tagged = clean.length !== raw.length;

  const sDir = serverDistDir(asar.header, cDir);
  let binRaw = null, binClean = null, proxyJs = null, binTagged = false;
  if (sDir) {
    binRaw = readEntry(asar, `${sDir}/bin.mjs`);
    const binText = binRaw.toString('utf8');
    binClean = Buffer.from(binText.replace(PROXY_IMPORT_RE, ''), 'utf8');
    proxyJs = readEntry(asar, `${sDir}/${PROXY_SCRIPT}`);
    binTagged = binClean.length !== binRaw.length;
  }

  return {
    cDir, sDir,
    raw, clean, js, tagged,
    binRaw, binClean, proxyJs, binTagged,
    patched: tagged || js !== null || binTagged || proxyJs !== null,
  };
}

function openBackup(app) {
  const file = app.asar + BACKUP;
  if (!fs.existsSync(file)) return null;
  try { return openAsar(file); } catch { return { broken: true, close() {} }; }
}

// 备份是不是“当前这个版本”的原始文件：除我们改动的条目外，目录和数据都必须一致
function sameBuild(bak, cur, info) {
  if (!bak || bak.broken) return false;
  const b = inspect(bak);
  const binOk = (!b.sDir && !info.sDir) || (b.sDir === info.sDir && b.binRaw.equals(info.binClean));
  return !b.patched && b.cDir === info.cDir && b.raw.equals(info.clean) && binOk && cur.data >= bak.data &&
    isDeepStrictEqual(rest(bak, b.cDir, b.sDir), rest(cur, info.cDir, info.sDir)) &&
    hashRange(bak.fd, bak.start, bak.data) === hashRange(cur.fd, cur.start, bak.data);
}

function injectProxyImport(cleanBinText) {
  if (cleanBinText.startsWith('#!')) {
    const nl = cleanBinText.indexOf('\n');
    if (nl >= 0) return cleanBinText.slice(0, nl + 1) + PROXY_IMPORT + '\n' + cleanBinText.slice(nl + 1);
  }
  return PROXY_IMPORT + '\n' + cleanBinText;
}

/* ==================== 安全替换 ==================== */

const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function replace(tmp, target) { // 同目录改名是原子操作；杀毒软件可能短暂占用，多试几次
  for (let i = 0; ; i++) {
    try { return fs.renameSync(tmp, target); } catch (e) {
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw new Stop(`无法替换 ${path.basename(target)}（${e.code}），原文件没有改动。请确认 T3 Code 已完全退出。`);
      wait(300);
    }
  }
}

function withTemp(target, mode, make) {
  const dir = path.dirname(target), tmp = path.join(dir, path.basename(target) + TEMP + process.pid);
  for (const n of fs.readdirSync(dir)) if (n.includes(TEMP)) fs.rmSync(path.join(dir, n), { force: true }); // 上次中断留下的临时文件
  try {
    make(tmp);
    fs.chmodSync(tmp, mode);
    replace(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function copyTo(src, target) { // 原样复制并核对
  withTemp(target, fs.fstatSync(src.fd).mode, (tmp) => {
    const out = fs.openSync(tmp, 'wx');
    try {
      eachChunk(src.fd, 0, src.size, (b) => writeAll(out, b));
      fs.fsyncSync(out);
    } finally { fs.closeSync(out); }
    const a = openAsar(tmp);
    try {
      if (a.size !== src.size || hashRange(a.fd, 0, a.size) !== hashRange(src.fd, 0, src.size)) throw new Stop('复制后的内容核对不一致，已放弃');
    } finally { a.close(); }
  });
}

/* ==================== 三个命令 ==================== */

function install(app) {
  const file = path.join(__dirname, SCRIPT);
  if (!fs.existsSync(file)) throw new Stop(`没有找到 ${SCRIPT}，它必须和本脚本放在同一个文件夹里`);
  const script = fs.readFileSync(file);
  try { new vm.Script(script.toString('utf8'), { filename: SCRIPT }); } catch (e) { throw new Stop(`${SCRIPT} 有语法错误，文件可能没保存完整：${e.message}`); }

  const proxyFile = path.join(__dirname, PROXY_SCRIPT);
  const proxy = fs.existsSync(proxyFile) ? fs.readFileSync(proxyFile) : null;
  if (proxy) checkEsmSyntax(proxy, PROXY_SCRIPT);

  if (integrityFuse(app.exe) === 'on') throw new Stop('这个版本的 T3 Code 打开了 asar 完整性校验，改动后程序会打不开，所以没有注入。\n可以改用浏览器打开 T3 Code，并把 t3-thought-cn.js 装进 Tampermonkey。');
  mustBeClosed(app);

  const cur = openAsar(app.asar);
  let bak = openBackup(app);
  try {
    const stamp = fs.statSync(app.asar), info = inspect(cur);
    let good = sameBuild(bak, cur, info);
    if (!info.patched && !good) { // 当前就是原始文件：首次备份，或者 T3 Code 更新过、旧备份已经不适用
      const old = bak;
      bak?.close(); bak = null;
      copyTo(cur, app.asar + BACKUP);
      bak = openBackup(app); good = true;
      say(old ? `✓ T3 Code 更新过，备份已换成当前版本的原始文件（${mb(cur.size)}）` : `✓ 已备份原始文件：${path.basename(app.asar)}${BACKUP}（${mb(cur.size)}）`);
    } else if (good) say('✓ 原始备份已存在，保持不变');
    else say('! 没有可用的原始备份，将直接在当前文件上更新；以后还原时会改为移除注入内容');

    const src = good ? bak : cur, html = info.clean.toString('utf8'), at = html.toLowerCase().lastIndexOf('</body>');
    if (at < 0) throw new Stop('index.html 里没有 </body>，这个版本的结构可能变了，没有改动');
    const page = Buffer.from(html.slice(0, at) + TAG + '\n' + html.slice(at), 'utf8');

    const withProxy = Boolean(info.sDir && proxy);
    const bin = withProxy ? Buffer.from(injectProxyImport(info.binClean.toString('utf8')), 'utf8') : null;
    const dirs = { cDir: info.cDir, sDir: withProxy ? info.sDir : null };
    const payload = { html: page, script, bin, proxy: withProxy ? proxy : null };

    withTemp(app.asar, stamp.mode, (tmp) => {
      writeAsar(src, tmp, dirs, payload);
      verify(tmp, src, dirs, payload);
      say(`✓ 新文件已写好，读回校验通过${withProxy ? '（含本机无 CORS 转发代理）' : ''}`);
      const now = fs.statSync(app.asar);
      if (now.size !== stamp.size || now.mtimeMs !== stamp.mtimeMs) throw new Stop('处理期间 server.asar 被别的程序改过（可能正在自动更新），没有替换。请稍后重试。');
      cur.close(); // Windows 上要先松开句柄再替换
      mustBeClosed(app);
    });
  } finally {
    cur.close(); bak?.close();
  }
  say('✓ 注入完成。现在可以启动 T3 Code，按 Alt+Shift+T 打开设置，点「测试连接」验证。');
  say('  提示：T3 Code 自动更新后会换掉 server.asar，届时重新运行一次安装即可。');
}

function restore(app) {
  mustBeClosed(app);
  const cur = openAsar(app.asar), bak = openBackup(app);
  try {
    const info = inspect(cur);
    if (!info.patched) return say('✓ 当前就是未注入的状态，不需要还原');
    if (sameBuild(bak, cur, info)) {
      cur.close();
      copyTo(bak, app.asar);
      return say('✓ 已从备份还原，与原始文件完全一致');
    }
    say(bak ? '! 备份来自别的版本，不能直接用；改为移除注入内容' : '! 没有找到备份；改为移除注入内容');
    const dirs = { cDir: info.cDir, sDir: info.binTagged || info.proxyJs ? info.sDir : null };
    const payload = { html: info.clean, script: null, bin: dirs.sDir ? info.binClean : null, proxy: null };
    withTemp(app.asar, fs.fstatSync(cur.fd).mode, (tmp) => {
      writeAsar(cur, tmp, dirs, payload);
      verify(tmp, cur, dirs, payload);
      cur.close();
    });
    say('✓ 注入内容已移除，其他文件没有变化');
  } finally {
    cur.close(); bak?.close();
  }
}

function status(app) {
  const cur = openAsar(app.asar), bak = openBackup(app);
  try {
    const info = inspect(cur);
    const file = path.join(__dirname, SCRIPT);
    const mine = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const pFile = path.join(__dirname, PROXY_SCRIPT);
    const mineProxy = fs.existsSync(pFile) ? fs.readFileSync(pFile) : null;
    let live;
    try { const list = running(app); live = list.length ? '正在运行' : process.platform === 'win32' ? '未运行' : '未检测进程'; } catch { live = '无法确认是否在运行'; }
    const state = !info.patched ? '未注入'
      : !info.tagged || !info.js ? '注入不完整，请重新运行 install'
        : !mine ? '已注入' : info.js.equals(mine) ? '已注入，与本文件夹里的脚本一致' : '已注入，但和本文件夹里的脚本不同（运行 install 可更新）';
    const proxyState = !info.sDir ? '不支持（未找到 bin.mjs）'
      : !info.binTagged && !info.proxyJs ? (info.patched ? '未注入（旧版仅前端直连；运行 install 可升级）' : '未注入')
        : !info.binTagged || !info.proxyJs ? '注入不完整，请重新运行 install'
          : !mineProxy ? '已注入' : info.proxyJs.equals(mineProxy) ? '已注入，与本文件夹一致（无 CORS 限制）' : '已注入，但和本文件夹里的版本不同（运行 install 可更新）';
    const backup = !bak ? '没有' : bak.broken ? '已损坏' : sameBuild(bak, cur, info) ? `有，与当前版本匹配（${mb(bak.size)}）` : '有，但来自别的版本（下次 install 会处理）';
    const fuse = { on: '已启用，不能注入', off: '未启用，可以注入', unknown: '没有检测到，通常可以注入' }[integrityFuse(app.exe)];
    say(`安装目录      ${app.root}`);
    say(`T3 Code 版本  ${versionOf(app)}（${live}）`);
    say(`前端脚本      ${state}`);
    say(`本机代理      ${proxyState}`);
    say(`备份          ${backup}`);
    say(`asar 校验     ${fuse}`);
  } finally {
    cur.close(); bak?.close();
  }
}

function main() {
  const [cmd = '', dir] = process.argv.slice(2), run = { install, restore, status }[cmd.toLowerCase()];
  if (!run) { say('用法：node patch-t3-nightly.cjs install | restore | status [T3 Code 安装目录]'); process.exitCode = 2; return; }
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Stop(`需要 Node.js 22 或更高版本，当前是 ${process.version}`);
  run(locate(dir));
}

try {
  main();
} catch (e) {
  console.error('✗ ' + (e instanceof Stop ? e.message : e.code === 'ENOSPC' ? '磁盘空间不足，没有完成；server.asar 没有改动' : `意外错误，没有完成：${e.stack}`));
  process.exitCode = 1;
}
