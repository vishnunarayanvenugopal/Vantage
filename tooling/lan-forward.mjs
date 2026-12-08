// Forwards the personal site from this Mac's Wi-Fi address to the loopback server.
// The database stays on 127.0.0.1. This does not listen on every interface.
import { execFileSync } from 'node:child_process';
import { createServer, request as forward } from 'node:http';

const targetPort = Number(process.env.LIFE_OS_LAN_TARGET ?? 4180);
const listenPort = Number(process.env.LIFE_OS_LAN_PORT ?? 4180);
const address = execFileSync('/usr/sbin/ipconfig', ['getifaddr', 'en0'], { encoding: 'utf8' }).trim();
if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)) throw new Error('This Mac has no Wi-Fi address on en0.');

const loopback = `127.0.0.1:${targetPort}`;
const seenAs = `http://${address}:${listenPort}`;

const server = createServer((incoming, outgoing) => {
  const headers = { ...incoming.headers };
  delete headers.connection;
  delete headers['proxy-connection'];
  // The personal server accepts only its own loopback host and origin.
  headers.host = loopback;
  if (headers.origin === seenAs) headers.origin = `http://${loopback}`;
  if (typeof headers.referer === 'string' && headers.referer.startsWith(seenAs)) {
    headers.referer = `http://${loopback}${headers.referer.slice(seenAs.length)}`;
  }
  const upstream = forward({
    hostname: '127.0.0.1',
    port: targetPort,
    method: incoming.method,
    path: incoming.url,
    headers
  }, response => {
    outgoing.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(outgoing);
  });
  upstream.on('error', () => {
    if (outgoing.headersSent) return outgoing.end();
    outgoing.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    outgoing.end('The personal server on this Mac is not running.');
  });
  incoming.pipe(upstream);
});

server.listen(listenPort, address, () => {
  console.log(`phone: http://${address}:${listenPort}/personal-dashboard`);
});
