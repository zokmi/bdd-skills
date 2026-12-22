import { createServer } from 'node:net';
import { boot } from './registry.mjs';

process.umask(0o077);
const handle = boot(process.argv[2]);
const server = createServer({ allowHalfOpen: true }, socket => {
  socket.on('error', () => socket.destroy());
  socket.setTimeout(5000, () => socket.destroy());
  let body = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    body += chunk;
    if (body.length > 131072) socket.destroy();
  });
  socket.on('end', () => {
    if (socket.destroyed) return;
    try {
      socket.end(JSON.stringify({ value: handle(JSON.parse(body)) }));
    } catch {
      socket.end('{"denied":true}');
    }
  });
});
server.maxConnections = 4;
server.listen('/tmp/registry.sock');
