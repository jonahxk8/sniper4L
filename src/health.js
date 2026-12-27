import http from 'node:http';

export function startHealthServer(isReady) {
  const port = Number(process.env.PORT ?? process.env.HEALTH_PORT ?? 8080);
  if (!Number.isFinite(port) || port <= 0) return null;

  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      const ready = isReady();
      res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ready, uptime: Math.round(process.uptime()) }));
      return;
    }
    res.writeHead(404).end();
  });

  server.on('error', (e) => console.error('[health]', e.message));
  server.listen(port, '0.0.0.0', () => console.log(`[health] listening on :${port}`));
  return server;
}
