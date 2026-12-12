import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

// The build command copies canary.txt next to the compiled server (dist/).
const body = `node:${readFileSync(new URL('./canary.txt', import.meta.url), 'utf8').trim()}`;

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(8084, '0.0.0.0');

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  // Like the Go example: give open connections five seconds, then stop anyway.
  setTimeout(() => process.exit(0), 5000).unref();
});
