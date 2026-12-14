// Local dev server: serves public/, routes /api/* to the same handler Vercel uses,
// and runs the tick every minute (on Vercel, an external pinger calls /api/tick instead).
// npm run dev            -> real data
// npm run mock           -> fake data from ./mock
const http = require('http');
const fs = require('fs');
const path = require('path');
const { handle, tick } = require('./lib/core');

const PORT = +(process.env.PORT || 3000);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const PUB = path.join(__dirname, 'public');

http.createServer((req, res) => {
  if (req.url.startsWith('/api/')) return handle(req, res);
  const file = path.normalize(path.join(PUB, req.url.split('?')[0] === '/' ? 'index.html' : req.url.split('?')[0]));
  if (!file.startsWith(PUB)) { res.statusCode = 403; return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.statusCode = 404; return res.end('Not found'); }
    res.setHeader('content-type', MIME[path.extname(file)] || 'application/octet-stream');
    res.end(buf);
  });
}).listen(PORT, () => {
  console.log(`Edge on http://localhost:${PORT}${process.env.MOCK === '1' ? ' (mock data)' : ''}`);
  const run = () => tick().then(r => console.log('[tick]', JSON.stringify(r))).catch(e => console.error('[tick]', e));
  run(); setInterval(run, 60000);
});
