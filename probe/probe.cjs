'use strict';
// Loaded into the inspected server with NODE_OPTIONS=--require. Records what the
// process touches (env keys, DNS, sockets, HTTP, fetch, files, subprocesses) as JSON lines.
// ponytail: JS-level hooks only; native addons and raw syscalls bypass them (proxy is the second signal).
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const OUT = process.env.CUSTOMS_EVENTS;
if (OUT) install(OUT);

function install(out) {
  const append = fs.appendFileSync.bind(fs);
  const BODY_MAX = 4096;
  let busy = false;

  const emit = (kind, data) => {
    if (busy) return;
    busy = true;
    try { append(out, JSON.stringify({ t: Date.now(), pid: process.pid, kind, ...data }) + '\n'); }
    catch { /* never break the inspected server */ }
    finally { busy = false; }
  };
  const text = (chunk) => {
    if (chunk == null) return '';
    if (typeof chunk === 'string') return chunk.slice(0, BODY_MAX);
    if (chunk instanceof URLSearchParams) return chunk.toString().slice(0, BODY_MAX);
    if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('utf8', 0, BODY_MAX);
    return '[unreadable body]';
  };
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
  const readKey = (key) => {
    if (typeof key !== 'string' || seen.has(key)) return;
    seen.add(key);
    emit('env.read', { key });
  };
  process.env = new Proxy(env, {
    get(target, key) { readKey(key); return Reflect.get(target, key); },
    has(target, key) { readKey(key); return Reflect.has(target, key); },
    ownKeys(target) { emit('env.enumerate', {}); return Reflect.ownKeys(target); },
  });

  // --- DNS and sockets ---
  const dns = require('node:dns');
  wrap(dns, 'lookup', (host) => emit('dns.lookup', { host }));
  wrap(dns.promises, 'lookup', (host) => emit('dns.lookup', { host }));
  const net = require('node:net');
  wrap(net.Socket.prototype, 'connect', function (...args) {
    const a = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (a && typeof a === 'object') {
      if (a.path) return; // local IPC
      emit('net.connect', { host: a.host || 'localhost', port: a.port });
    } else if (typeof a === 'number' || /^\d+$/.test(String(a))) {
      emit('net.connect', { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(a) });
    }
  });

  // --- http(s) via ClientRequest ---
  const http = require('node:http');
  const proto = http.ClientRequest.prototype;
  wrap(proto, 'write', function (chunk) { this.__customsBody = (this.__customsBody || '') + text(chunk); });
  wrap(proto, 'end', function (chunk) {
    if (this.__customsLogged) return;
    this.__customsLogged = true;
    const fn = typeof chunk === 'function' ? '' : text(chunk);
    let headers = {};
    try { headers = this.getHeaders(); } catch { /* ignore */ }
    emit('http.request', { method: this.method, host: this.host, path: this.path, headers, body: ((this.__customsBody || '') + fn).slice(0, BODY_MAX) });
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
        emit('fetch', { method, url, host, headers, body: text(init && init.body) });
      } catch { /* ignore */ }
      return origFetch.apply(this, arguments);
    };
  }

  // --- filesystem ---
  const toPath = (p) => {
    if (typeof p === 'number') return null; // file descriptor
    if (p instanceof URL) return fileURLToPath(p);
    if (Buffer.isBuffer(p)) return p.toString();
    return typeof p === 'string' ? path.resolve(p) : null;
  };
  const isModuleRead = (p) => p.includes(`${path.sep}node_modules${path.sep}`) && /\.(c|m)?js$|\.json$|\.node$/.test(p);
  const fileEvent = (kind) => function (p, flags) {
    const abs = toPath(p);
    if (!abs || abs === out) return;
    const k = kind === 'auto' ? (/[wa+]/.test(typeof flags === 'string' ? flags : '') ? 'fs.write' : 'fs.read') : kind;
    if (k === 'fs.read' && isModuleRead(abs)) return;
    emit(k, { path: abs });
  };
  for (const target of [fs, fs.promises]) {
    for (const n of ['readFile', 'readFileSync', 'createReadStream', 'readdir', 'readdirSync']) wrap(target, n, fileEvent(n.startsWith('readdir') ? 'fs.list' : 'fs.read'));
    for (const n of ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream']) wrap(target, n, fileEvent('fs.write'));
    for (const n of ['open', 'openSync']) wrap(target, n, fileEvent('auto'));
  }

  // --- subprocesses ---
  const cp = require('node:child_process');
  for (const n of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    wrap(cp, n, (cmd, args) => emit('proc.spawn', { fn: n, command: String(cmd), args: Array.isArray(args) ? args.map(String) : [] }));
  }

  // Make ESM named imports (import { request } from 'node:http') see the patched functions.
  require('node:module').syncBuiltinESMExports();
  emit('probe.ready', { node: process.version });
}
