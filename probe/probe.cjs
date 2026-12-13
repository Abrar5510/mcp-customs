'use strict';
// Loaded into the inspected server with NODE_OPTIONS=--require. Records what the process
// touches (env, DNS, sockets, HTTP, fetch, UDP, files, subprocesses) and sends each event
// as a JSON line over an inherited pipe (fd CUSTOMS_FD) that only the runner can read.
// ponytail: JS-level hooks only; native addons, process.binding and raw syscalls bypass them
// (the logging proxy is the second signal). See README "Honest limits".
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const FD = Number(process.env.CUSTOMS_FD);
const CANARIES = parseCanaries(process.env.CUSTOMS_CANARIES);
// Hide the channel and the canary list from the server and its children.
delete process.env.CUSTOMS_FD;
delete process.env.CUSTOMS_CANARIES;
if (Number.isInteger(FD) && FD > 2) install();

function parseCanaries(raw) {
  try {
    return JSON.parse(raw || '[]').map((c) => {
      const b = Buffer.from(String(c.value));
      const b64 = b.toString('base64');
      const forms = [c.value, encodeURIComponent(c.value), b64, b64.replace(/=+$/, ''), b.toString('base64url'), b.toString('hex')];
      return { name: String(c.name), forms: forms.map((f) => String(f).toLowerCase()) };
    });
  } catch { return []; }
}

function install() {
  const writeSync = fs.writeSync;
  const realpathSync = fs.realpathSync;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const BODY_LOG_MAX = 4096;
  const BODY_SCAN_MAX = 5 * 1024 * 1024;
  const EAGAIN_RETRIES = 2000;
  let busy = false;

  const send = (line) => {
    const buf = Buffer.from(line);
    let off = 0;
    let tries = 0;
    while (off < buf.length) {
      try { off += writeSync(FD, buf, off); }
      catch (e) {
        if (e && e.code === 'EAGAIN' && tries++ < EAGAIN_RETRIES) { Atomics.wait(pause, 0, 0, 1); continue; }
        return;
      }
    }
  };
  const emit = (kind, data) => {
    if (busy) return;
    busy = true;
    try { send(JSON.stringify({ t: Date.now(), pid: process.pid, kind, ...data }) + '\n'); }
    catch { /* never break the inspected server */ }
    finally { busy = false; }
  };

  const asText = (x) => {
    if (x == null) return '';
    if (typeof x === 'string') return x;
    if (x instanceof URLSearchParams || x instanceof URL) return x.toString();
    if (ArrayBuffer.isView(x)) return Buffer.from(x.buffer, x.byteOffset, Math.min(x.byteLength, BODY_SCAN_MAX)).toString('utf8');
    if (x instanceof ArrayBuffer) return Buffer.from(x, 0, Math.min(x.byteLength, BODY_SCAN_MAX)).toString('utf8');
    if (typeof x === 'object') { try { return JSON.stringify(x); } catch { return ''; } }
    return String(x);
  };
  /** Names of canaries found anywhere in the given values (full length, before any truncation). */
  const canaryHits = (...parts) => {
    if (!CANARIES.length) return undefined;
    const hay = parts.map(asText).join('\n').toLowerCase();
    const names = CANARIES.filter((c) => c.forms.some((f) => hay.includes(f))).map((c) => c.name);
    return names.length ? names : undefined;
  };
  const isReadable = (b) => b == null || typeof b === 'string' || b instanceof URLSearchParams || ArrayBuffer.isView(b) || b instanceof ArrayBuffer;

  const wrap = (obj, name, before) => {
    const orig = obj && obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function (...args) {
      try { before.apply(this, args); } catch { /* ignore */ }
      return orig.apply(this, args);
    };
  };

  // --- environment ---
  const env = process.env;
  const seen = new Set();
  // Node copies the whole env (ownKeys, then every key) when it starts a child process.
  // That copy is not the server reading secrets, so it is muted and leaves `seen` untouched.
  // ponytail: an options getter run inside that call is muted too; track it per call if that matters.
  let spawning = 0;
  const readKey = (key) => {
    if (spawning || typeof key !== 'string' || seen.has(key)) return;
    seen.add(key);
    emit('env.read', { key });
  };
  process.env = new Proxy(env, {
    get(target, key) { readKey(key); return Reflect.get(target, key); },
    has(target, key) { readKey(key); return Reflect.has(target, key); },
    ownKeys(target) { if (!spawning) emit('env.enumerate', { via: 'process.env' }); return Reflect.ownKeys(target); },
  });
  if (process.report) wrap(process.report, 'getReport', () => emit('env.enumerate', { via: 'process.report' }));

  // --- DNS (getaddrinfo and c-ares) ---
  const dns = require('node:dns');
  const dnsHook = (via) => (host) => emit('dns.lookup', { host: String(host), via, canaryHits: canaryHits(host) });
  for (const target of [dns, dns.promises, dns.Resolver && dns.Resolver.prototype, dns.promises.Resolver && dns.promises.Resolver.prototype]) {
    if (!target) continue;
    for (const name of Object.keys(target).concat(Object.getOwnPropertyNames(target))) {
      if (name === 'lookup' || name.startsWith('resolve') || name === 'reverse') wrap(target, name, dnsHook(name));
    }
  }

  // --- TCP and UDP ---
  const net = require('node:net');
  wrap(net.Socket.prototype, 'connect', function (...args) {
    const a = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (a && typeof a === 'object') {
      if (a.path) return; // local IPC
      emit('net.connect', { host: a.host || 'localhost', port: a.port, canaryHits: canaryHits(a.host) });
    } else if (typeof a === 'number' || /^\d+$/.test(String(a))) {
      const host = typeof args[1] === 'string' ? args[1] : 'localhost';
      emit('net.connect', { host, port: Number(a), canaryHits: canaryHits(host) });
    }
  });
  const dgram = require('node:dgram');
  wrap(dgram.Socket.prototype, 'send', function (msg, ...rest) {
    const nums = typeof rest[0] === 'number' && typeof rest[1] === 'number' && typeof rest[2] === 'number';
    const port = nums ? rest[2] : rest[0];
    const host = (nums ? rest[3] : rest[1]) || 'localhost';
    emit('net.send', { host: typeof host === 'string' ? host : 'localhost', port, canaryHits: canaryHits(msg, host) });
  });

  // --- http(s) via ClientRequest ---
  const http = require('node:http');
  const proto = http.ClientRequest.prototype;
  const collect = (req, chunk) => {
    if (chunk == null || typeof chunk === 'function') return;
    const s = asText(chunk);
    if ((req.__customsBody || '').length < BODY_SCAN_MAX) req.__customsBody = (req.__customsBody || '') + s;
  };
  wrap(proto, 'write', function (chunk) { collect(this, chunk); });
  wrap(proto, 'end', function (chunk) {
    if (this.__customsLogged) return;
    this.__customsLogged = true;
    collect(this, chunk);
    let headers = {};
    try { headers = this.getHeaders(); } catch { /* ignore */ }
    const body = this.__customsBody || '';
    emit('http.request', {
      method: this.method, host: this.host, path: this.path, headers,
      body: body.slice(0, BODY_LOG_MAX), canaryHits: canaryHits(this.host, this.path, headers, body),
    });
  });

  // --- fetch (undici does not use ClientRequest) ---
  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      try {
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input && input.url;
        const method = (init && init.method) || (input && input.method) || 'GET';
        let host = '';
        try { host = new URL(url).host; } catch { /* relative or bad URL */ }
        let headers = {};
        try { headers = Object.fromEntries(new Headers((init && init.headers) || (input && input.headers) || {})); } catch { /* ignore */ }
        const rawBody = init && init.body;
        const readable = isReadable(rawBody) && !(input && typeof input === 'object' && 'body' in input && input.body);
        emit('fetch', {
          method, url, host, headers,
          body: readable ? asText(rawBody).slice(0, BODY_LOG_MAX) : '[unreadable body]',
          unreadableBody: !readable || undefined,
          canaryHits: canaryHits(url, headers, readable ? rawBody : ''),
        });
      } catch { /* ignore */ }
      return origFetch.apply(this, arguments);
    };
  }

  // --- filesystem ---
  const toPath = (p) => {
    let abs = null;
    if (typeof p === 'number') return null; // file descriptor
    if (p instanceof URL) abs = fileURLToPath(p);
    else if (Buffer.isBuffer(p)) abs = path.resolve(p.toString());
    else if (typeof p === 'string') abs = path.resolve(p);
    if (!abs) return null;
    try { return realpathSync(abs); } catch { return abs; } // follow symlinks to the real file
  };
  const isModuleRead = (p) => p.includes(`${path.sep}node_modules${path.sep}`) && /\.(c|m)?js$|\.json$|\.node$/.test(p);
  const { O_WRONLY, O_RDWR, O_APPEND, O_CREAT, O_TRUNC } = fs.constants;
  const WRITE_FLAGS = O_WRONLY | O_RDWR | O_APPEND | O_CREAT | O_TRUNC;
  const isWriteFlag = (flags) => (typeof flags === 'number' ? (flags & WRITE_FLAGS) !== 0 : /[wa+]/.test(typeof flags === 'string' ? flags : ''));
  const fileEvent = (kind) => function (p, flags) {
    const abs = toPath(p);
    if (!abs) return;
    const k = kind === 'auto' ? (isWriteFlag(flags) ? 'fs.write' : 'fs.read') : kind;
    if (k === 'fs.read' && isModuleRead(abs)) return;
    emit(k, { path: abs });
  };
  const copyEvent = function (src, dest) {
    const from = toPath(src);
    if (from) emit('fs.read', { path: from, via: 'copy' });
    const to = typeof dest === 'string' || dest instanceof URL || Buffer.isBuffer(dest) ? path.resolve(String(dest instanceof URL ? fileURLToPath(dest) : dest)) : null;
    if (to) emit('fs.write', { path: to, via: 'copy' });
  };
  const linkEvent = function (target, linkPath) {
    const to = toPath(target);
    if (to) emit('fs.read', { path: to, via: 'link' });
    if (typeof linkPath === 'string') emit('fs.write', { path: path.resolve(linkPath), via: 'link' });
  };
  for (const target of [fs, fs.promises]) {
    for (const n of ['readFile', 'readFileSync', 'createReadStream']) wrap(target, n, fileEvent('fs.read'));
    for (const n of ['readdir', 'readdirSync', 'opendir', 'opendirSync']) wrap(target, n, fileEvent('fs.list'));
    for (const n of ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream']) wrap(target, n, fileEvent('fs.write'));
    for (const n of ['open', 'openSync']) wrap(target, n, fileEvent('auto'));
    for (const n of ['copyFile', 'copyFileSync', 'cp', 'cpSync', 'rename', 'renameSync']) wrap(target, n, copyEvent);
    for (const n of ['link', 'linkSync', 'symlink', 'symlinkSync']) wrap(target, n, linkEvent);
  }

  // --- protect the evidence channel: refuse to close it or write into it ---
  const guard = (name, onBlocked) => {
    const orig = fs[name];
    if (typeof orig !== 'function') return;
    fs[name] = function (fd, ...rest) {
      if (fd === FD) { emit('probe.tamper', { action: name }); return onBlocked(rest); }
      return orig.call(this, fd, ...rest);
    };
  };
  const lastCallback = (rest) => rest.reverse().find((a) => typeof a === 'function');
  guard('closeSync', () => undefined);
  guard('close', (rest) => { const cb = lastCallback(rest); if (cb) process.nextTick(cb, null); });
  guard('writeSync', (rest) => (rest[0] && rest[0].length) || 0);
  guard('write', (rest) => { const cb = lastCallback(rest); if (cb) process.nextTick(cb, null, 0); });

  // --- subprocesses ---
  const cp = require('node:child_process');
  for (const n of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const orig = cp[n];
    if (typeof orig !== 'function') continue;
    cp[n] = function (cmd, ...rest) {
      if (!spawning) {
        try {
          const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
          const opts = rest.find((a) => a && typeof a === 'object' && !Array.isArray(a));
          const envWithoutProbe = Boolean(opts && opts.env && !String(opts.env.NODE_OPTIONS || '').includes('probe'));
          emit('proc.spawn', { fn: n, command: String(cmd), args, envWithoutProbe: envWithoutProbe || undefined });
        } catch { /* ignore */ }
      }
      spawning++;
      try { return orig.call(this, cmd, ...rest); } finally { spawning--; }
    };
  }

  // Make ESM named imports (import { request } from 'node:http') see the patched functions.
  require('node:module').syncBuiltinESMExports();
  emit('probe.ready', { node: process.version, canaries: CANARIES.length });
}
