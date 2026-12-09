import { createServer } from 'node:http';

const host = process.env.CATALOG_BIND ?? '127.0.0.1';
const port = Number(process.env.CATALOG_PORT ?? 8307);

createServer((request, response) => {
  if (request.url === '/readyz') {
    response.writeHead(204).end();
  } else if (request.url === '/products/7') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"id":7}');
  } else {
    response.writeHead(404).end();
  }
}).listen(port, host);
