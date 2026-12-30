/*
 * T3 Code 思考翻译 · 本机转发 1.2.0
 *
 * T3 Code 桌面端会删掉窗口请求里的 Origin 头，而 OpenAI 看不到 Origin 就不给跨域许可，所以从窗口直连一定被拦，
 * 连成功的响应也读不到。这里改由 T3 Code 的后端进程代发，把真实的状态码和内容原样交给页面。
 * 由 bin.mjs 在最前面 import，必须早于后端创建 HTTP 服务器。
 *
 * 只接管 /__t3cn/chat 的 OPTIONS 和 POST，其余请求原样交还给 T3 Code。
 *   请求：POST {url, key, body}，带请求头 x-t3cn-proxy: 1
 *   响应：x-t3cn-proxy-handled 一定有，写明走了哪个代理；
 *         x-t3cn-proxy-error 只在没能连到接口时才有，接口自己返回的报错会原样透传
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream';

const VERSION = '1.2.0';
const ROUTE = /^\/__t3cn\/chat(?:\?|$)/;
const ORIGIN = /^(?:t3code(?:-dev)?:\/\/app|https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?)$/i;
const LOOPBACK = /^(?:localhost|(?:::ffff:)?127(?:\.\d{1,3}){3}|::1)$/i;
const MAX_BODY = 2 * 1024 * 1024;
const PROXY_MS = 8_000; // 和代理软件握手的时限
const CONNECT_MS = 15_000; // 从开始连接到请求发完的总时限
const IDLE_MS = 90_000; // 接口多久没有动静就放弃；页面自己 60 秒就会取消
const REUSE_MS = 30_000; // 空闲连接保留多久，下一段译文可以省掉握手

class Fault extends Error { // next：请求还没有送到接口，可以换下一条线路
  constructor(code, message, next = false) { super(message); this.code = code; this.next = next; }
}

const bare = (host) => host.replace(/^\[|\]$/g, ''); // [::1] → ::1
const env = (name) => (process.env[name] || process.env[name.toLowerCase()] || '').trim();

/* ==================== 该走哪个代理 ==================== */

// 本机、内网和 Tailscale 地址不走代理，例如 Ollama
const isNear = (host) => (net.isIP(host)
  ? /^(?:(?:::ffff:)?127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd]|fe80:)/i
  : /^[^.]+$|\.(?:localhost|local|lan|internal)$/i).test(host);

// 同时认 NO_PROXY（.example.com、example.com:443）和 Windows 的例外列表（*.example.com、<local>）
const isExempt = (host, port, list) => list.toLowerCase().split(/[\s,;]+/).some((item) => {
  const [, name, only] = /^(.*?)(?::(\d+))?$/.exec(item);
  if (!name || (only && only !== port)) return false;
  if (name === '<local>') return !host.includes('.');
  const re = name.replace(/^\*?\./, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^(?:.*\\.)?${re}$`).test(host.toLowerCase());
});

function asProxy(text, from) {
  const t = text.trim();
  try { return t && { url: new URL(/^[a-z][\w+.-]*:\/\//i.test(t) ? t : 'http://' + t), from }; } catch { return null; }
}

let system = null, systemAt = 0;
function windowsProxy() { // 读注册表里的系统代理；异步执行，不能卡住 T3 Code 的后端
  if (process.platform !== 'win32') return null;
  if (system && Date.now() - systemAt < 5000) return system;
  systemAt = Date.now();
  system = new Promise((done) => {
    const reg = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\reg.exe`;
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const parse = (err, out) => {
      const read = (name) => (err ? '' : new RegExp(`^[ \\t]+${name}[ \\t]+REG_\\w+[ \\t]+(.*)$`, 'mi').exec(out)?.[1].trim() || '');
      done({ on: Number(read('ProxyEnable')) === 1, server: read('ProxyServer').toLowerCase(), skip: read('ProxyOverride'), pac: read('AutoConfigURL') });
    };
    try { execFile(reg, ['query', key], { windowsHide: true, timeout: 4000, encoding: 'latin1' }, parse); } catch (e) { parse(e); }
  });
  return system;
}

function serverFor(text, secure) { // "host:port" 或 "http=…;https=…;socks=…"
  if (!text.includes('=')) return text;
  const map = Object.fromEntries(text.split(/[;\s]+/).filter(Boolean).map((x) => x.split(/=(.*)/s, 2)));
  return map[secure ? 'https' : 'http'] || (map.socks ? 'socks5://' + map.socks.replace(/^.*:\/\//, '') : '');
}

async function routesTo(target) { // 依次尝试的代理；[null] 表示不走代理
  const secure = target.protocol === 'https:', host = bare(target.hostname), port = target.port || (secure ? '443' : '80');
  if (isNear(host) || isExempt(host, port, env('NO_PROXY'))) return { list: [null] };
  const name = (secure ? ['HTTPS_PROXY', 'ALL_PROXY', 'HTTP_PROXY'] : ['HTTP_PROXY', 'ALL_PROXY']).find(env);
  const list = [name && asProxy(env(name), name)], sys = await windowsProxy();
  if (sys?.on && !isExempt(host, port, sys.skip)) list.push(asProxy(serverFor(sys.server, secure), 'windows'));
  const found = list.filter((p, i) => p && list.findIndex((q) => q?.url.host === p.url.host) === i);
  return found.length ? { list: found } : { list: [null], pac: !!sys?.pac && !sys.on };
}

/* ==================== 建立连接 ==================== */

const nameOf = (proxy) => `代理 ${proxy.url.host}（${proxy.from === 'windows' ? 'Windows 系统代理' : '环境变量 ' + proxy.from}）`;
const portOf = (url) => Number(url.port) || { 'https:': 443, 'http:': 80 }[url.protocol] || 1080;
const timedOut = () => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
const auth = ({ username: u, password: p }) => (u ? { 'proxy-authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(u)}:${decodeURIComponent(p)}`).toString('base64') } : {});

function viaHttp({ url }, host, port) { // HTTP 代理：用 CONNECT 建隧道
  return new Promise((ok, no) => {
    const to = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`, at = bare(url.hostname);
    const req = (url.protocol === 'https:' ? https : http).request({
      agent: false, method: 'CONNECT', host: at, port: portOf(url), servername: net.isIP(at) ? '' : at, path: to, headers: { host: to, ...auth(url) },
    });
    const timer = setTimeout(() => req.destroy(timedOut()), PROXY_MS);
    req.on('close', () => clearTimeout(timer));
    req.on('error', no);
    req.on('connect', (res, socket, head) => {
      clearTimeout(timer);
      if (res.statusCode === 200) { if (head.length) socket.unshift(head); ok(socket); return; }
      socket.destroy();
      no(Object.assign(new Error('refused'), { status: res.statusCode }));
    });
    req.end();
  });
}

async function viaSocks({ url }, host, port) { // SOCKS5 代理：域名交给代理去解析
  const s = net.connect({ host: bare(url.hostname), port: portOf(url) });
  const take = (n) => new Promise((ok, no) => {
    const off = () => { s.off('readable', go); s.off('error', bad); s.off('close', bad); };
    const go = () => { const b = s.read(n); if (b) { off(); ok(b); } };
    const bad = (e) => { off(); no(e instanceof Error ? e : Object.assign(new Error('closed'), { code: 'ECONNRESET' })); };
    s.on('readable', go); s.on('error', bad); s.on('close', bad); go();
  });
  const refused = (status) => Object.assign(new Error('refused'), { status });
  const timer = setTimeout(() => s.destroy(timedOut()), PROXY_MS);
  s.on('error', () => {}); // 握手期间的错误由 take 抛出，之后的由外层的 TLS 或 HTTP 处理
  try {
    const user = Buffer.from(decodeURIComponent(url.username)), pass = Buffer.from(decodeURIComponent(url.password)), name = Buffer.from(host);
    s.write(Buffer.from([5, 1, user.length ? 2 : 0]));
    const [, method] = await take(2);
    if (method === 2) {
      s.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      if ((await take(2))[1]) throw refused(407);
    } else if (method) throw refused(407);
    s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
    const [, status, , kind] = await take(4);
    if (status) throw refused('SOCKS ' + status);
    await take((kind === 1 ? 4 : kind === 4 ? 16 : (await take(1))[0]) + 2);
    return s;
  } catch (e) { s.destroy(); throw e; } finally { clearTimeout(timer); }
}

async function dial(proxy, host, port) {
  const { protocol } = proxy.url;
  if (!/^(?:https?|socks5?h?):$/.test(protocol)) throw new Fault('proxy-unsupported', `${nameOf(proxy)}的类型 ${protocol.slice(0, -1)} 不支持，请改成 http 或 socks5`, true);
  try {
    return await (protocol.startsWith('http') ? viaHttp : viaSocks)(proxy, host, port);
  } catch (e) {
    if (e.status === 407) throw new Fault('proxy-auth', `${nameOf(proxy)}需要账号密码`, true);
    if (e.status) throw new Fault('proxy-refused', `${nameOf(proxy)}没能连到 ${host}（${e.status}）`, true);
    throw new Fault('proxy-down', `${nameOf(proxy)}连不上，代理软件可能没开（${e.code || e.message}）`, true);
  }
}

const agents = new Map(); // 每个代理一个连接池
function agentFor(proxy, lib) {
  const id = `${lib === https} ${proxy?.url.href || ''}`;
  if (!agents.has(id)) {
    const agent = new lib.Agent({ keepAlive: true, maxFreeSockets: 4, timeout: REUSE_MS });
    if (proxy) agent.createConnection = ({ host, port, servername }, done) => {
      dial(proxy, host, port).then((socket) => done(null, lib === https ? tls.connect({ socket, host, servername, ALPNProtocols: ['http/1.1'] }) : socket)).catch(done);
    };
    agents.set(id, agent);
  }
  return agents.get(id);
}

/* ==================== 转发 ==================== */

function explain(e, target, proxy) {
  if (e instanceof Fault) return e;
  const code = e.code || e.message, at = target.host, by = proxy ? `经${nameOf(proxy)}连接 ${at} ` : `本机直接连接 ${at} `;
  if (/^(?:ENOTFOUND|EAI_AGAIN)$/.test(code)) return new Fault('dns', `找不到 ${at}，请检查 Base URL 和网络（${code}）`);
  if (/^(?:CERT_|ERR_TLS_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_)/.test(code)) return new Fault('tls', `${at} 的证书不受信任（${code}）`);
  if (code === 'ECONNREFUSED') return new Fault('refused', `${at} 没有服务在运行（${code}）`);
  if (code === 'ETIMEDOUT') return new Fault('timeout', by + '超时');
  return new Fault('network', `${by}时中断${proxy ? '，代理的节点可能不通' : ''}（${code}）`);
}

function send(target, proxy, headers, payload, signal, again = false) { // 收到响应头就返回
  return new Promise((ok, no) => {
    // 明文接口走 HTTP 代理时不建隧道，按惯例把完整地址交给代理
    const whole = proxy && target.protocol === 'http:' && proxy.url.protocol.startsWith('http') ? proxy.url : null;
    const lib = (whole || target).protocol === 'https:' ? https : http;
    const req = lib.request({
      method: 'POST', signal, agent: agentFor(whole ? null : proxy, lib), host: bare((whole || target).hostname), port: portOf(whole || target),
      path: whole ? target.href : target.pathname + target.search, headers: whole ? { host: target.host, ...headers, ...auth(whole) } : headers,
    });
    const expire = () => req.destroy(timedOut());
    const timer = setTimeout(expire, CONNECT_MS);
    let answered = false;
    req.setTimeout(IDLE_MS, expire);
    req.on('finish', () => clearTimeout(timer));
    req.on('close', () => clearTimeout(timer));
    req.on('response', (up) => { answered = true; clearTimeout(timer); ok(up); });
    req.on('error', (e) => {
      // 复用的连接恰好被对方关掉：换一条新的重发一次
      if (!answered && !again && req.reusedSocket && !signal.aborted && /^(?:ECONNRESET|EPIPE)$/.test(e.code)) ok(send(target, proxy, headers, payload, signal, true));
      else no(whole && e.code === 'ECONNREFUSED' ? new Fault('proxy-down', `${nameOf(proxy)}连不上，代理软件可能没开（${e.code}）`, true) : explain(e, target, proxy));
    });
    req.end(payload);
  });
}

async function handle(req, res) {
  const { origin } = req.headers, known = !origin || ORIGIN.test(origin);
  const head = { 'x-t3cn-proxy-handled': `1; v=${VERSION}`, 'cache-control': 'no-store', vary: 'Origin' };
  if (known) { // 没有 Origin 的就是桌面端窗口（或本机程序）；别的网站发来的跨域请求一定带着 Origin，过不了上面的名单
    head['access-control-allow-origin'] = origin || '*';
    head['access-control-expose-headers'] = 'x-t3cn-proxy-handled, x-t3cn-proxy-error, retry-after';
  }
  const fail = (status, code, message) => {
    res.writeHead(status, { ...head, 'x-t3cn-proxy-error': code, 'content-type': 'application/json; charset=utf-8' }); // 响应头里不能有中文
    res.end(JSON.stringify({ error: { code, message } }));
  };

  // 只接受本机页面：来源、对端地址、Host 都必须是本机，挡住别的网站、DNS 重绑定和反向代理
  const host = bare(String(req.headers.host || '').replace(/:\d+$/, ''));
  if (!known || !LOOPBACK.test(host) || !LOOPBACK.test(req.socket.remoteAddress || '')) return fail(403, 'forbidden', '本机转发只接受本机 T3 Code 页面的请求');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...head, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-t3cn-proxy', 'access-control-max-age': '86400',
      ...(req.headers['access-control-request-private-network'] ? { 'access-control-allow-private-network': 'true' } : {}),
    });
    return res.end();
  }
  if (req.headers['x-t3cn-proxy'] !== '1') return fail(403, 'forbidden', '缺少请求头 x-t3cn-proxy');
  if (Number(req.headers['content-length']) > MAX_BODY) return fail(413, 'too-large', '内容太长，本机转发最多接受 2 MB');

  const parts = [];
  let size = 0, job = null, target = null;
  for await (const part of req) { size += part.length; if (size > MAX_BODY) return res.destroy(); parts.push(part); }
  try { job = JSON.parse(Buffer.concat(parts).toString('utf8')); target = new URL(job.url); } catch { /* 下面统一报错 */ }
  if (!target || !/^https?:$/.test(target.protocol) || !/\/chat\/completions$/.test(target.pathname) || !job.body || typeof job.body !== 'object') return fail(400, 'bad-request', 'Base URL 格式不对');
  if (typeof job.key !== 'string' || /[^\x21-\x7e]/.test(job.key)) return fail(400, 'bad-request', 'API Key 里混进了空格或中文字符');

  const payload = Buffer.from(JSON.stringify(job.body)), gone = new AbortController();
  const headers = {
    'content-type': 'application/json', 'content-length': payload.length, accept: 'text/event-stream, application/json', 'accept-encoding': 'identity',
    'user-agent': req.headers['user-agent'] || `t3-thought-cn/${VERSION}`, ...(job.key ? { authorization: `Bearer ${job.key}` } : {}),
  };
  res.once('close', () => gone.abort()); // 页面取消或断开：立刻断开上游

  const { list, pac } = await routesTo(target);
  let up = null, fault = null;
  for (const proxy of list) {
    if (gone.signal.aborted) return;
    head['x-t3cn-proxy-handled'] = `1; v=${VERSION}; via=${proxy ? proxy.url.host : 'direct'}${proxy ? '; from=' + proxy.from : ''}`;
    try { up = await send(target, proxy, headers, payload, gone.signal); break; } catch (e) { fault = e; if (!e.next) break; }
  }
  if (gone.signal.aborted) return void up?.destroy();
  if (!up) return fail(502, fault.code, fault.message + (pac ? '；系统代理用的是 PAC 脚本，本机转发读不了' : ''));

  for (const name of ['content-type', 'content-encoding', 'retry-after', 'x-request-id']) if (up.headers[name]) head[name] = up.headers[name];
  res.writeHead(up.statusCode, head);
  res.flushHeaders();
  pipeline(up, res, () => {}); // 逐块透传；上游中断时连同页面的连接一起断开，不会把半截译文当成完整的
}

/* ==================== 挂到后端的 HTTP 服务器上 ==================== */
/*
 * T3 Code 创建服务器后会给实例单独绑定一个 emit，绑的是创建那一刻的原型方法，所以这里必须先装好。
 */
const proto = http.Server.prototype, mark = Symbol.for('t3cn.proxy');
if (!proto[mark]) {
  const { emit } = proto;
  Object.defineProperty(proto, mark, { value: VERSION });
  proto.emit = function (type, req, res) {
    if (type !== 'request' || !ROUTE.test(req?.url) || !/^(?:POST|OPTIONS)$/i.test(req.method)) return emit.apply(this, arguments);
    req.on('error', () => {});
    res.on('error', () => {});
    handle(req, res).catch(() => res.destroy());
    return true;
  };
}
