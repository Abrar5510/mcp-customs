import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

type Log = (kind: string, data: Record<string, unknown>) => void;
type CanaryScan = (text: string) => string[] | undefined;
const BODY_LOG_MAX = 4096;
const BODY_SCAN_MAX = 5 * 1024 * 1024;

/**
 * Logging forward proxy, the second egress signal: it sees traffic even if a probe hook is bypassed.
 * Plain HTTP is logged with its body; HTTPS shows only the CONNECT host.
 */
export async function startProxy(log: Log, scan: CanaryScan = () => undefined): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let host = '';
    try { host = new URL(req.url ?? '').host; } catch { /* not an absolute URL */ }
    let body = '';
    req.on('data', (c: Buffer) => { if (body.length < BODY_SCAN_MAX) body += c.toString('utf8'); });
    req.on('end', () => {
      log('proxy.request', {
        method: req.method, host, url: req.url, headers: req.headers, body: body.slice(0, BODY_LOG_MAX),
        canaryHits: scan(`${req.url}\n${JSON.stringify(req.headers)}\n${body}`),
      });
      const up = http.request(req.url ?? '', { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on('error', (e) => { log('proxy.error', { host, message: e.message }); res.writeHead(502).end(); });
      up.end(body);
    });
  });

  server.on('connect', (req, socket, head) => {
    const [host, port] = (req.url ?? '').split(':');
    log('proxy.connect', { host, port: Number(port) || 443, canaryHits: scan(host ?? '') });
    const up = net.connect(Number(port) || 443, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', (e) => { log('proxy.error', { host, message: e.message }); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
    socket.on('error', () => up.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}
