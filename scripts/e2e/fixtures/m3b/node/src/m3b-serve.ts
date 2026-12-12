// Answers GET / on 127.0.0.1:8769 with the marker constant (M5-A hot reload, queue-node.json).
// The m3b-watch task runs it under `node --watch`, which restarts it when this file or the marker file changes.
import { createServer } from 'node:http';
import { MARKER } from './m3b-marker.ts';

createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`${MARKER}\n`);
}).listen(8769, '127.0.0.1');
