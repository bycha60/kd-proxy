const http = require('http');
const { execFile } = require('child_process');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const urlCache = new Map(); // Hızlı sarma (seek) için ses linki önbelleği

function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    execFile('yt-dlp', args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

async function getAudioUrl(videoId) {
  const cached = urlCache.get(videoId);
  if (cached && cached.exp > Date.now()) return cached.url;

  const out = await runYtDlp([
    '-f', 'bestaudio[ext=m4a]/bestaudio',
    '-g',
    '--no-playlist',
    `https://www.youtube.com/watch?v=${videoId}`
  ]);
  const directUrl = out.trim().split('\n')[0];
  urlCache.set(videoId, { url: directUrl, exp: Date.now() + 1000 * 60 * 45 });
  return directUrl;
}

const server = http.createServer(async (req, res) => {
  setCORS(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const u = new URL(req.url, `http://localhost:${PORT}`);

  // 1) YouTube Arama: /api/search?q=sarki+adi
  if (u.pathname === '/api/search') {
    const q = (u.searchParams.get('q') || '').trim();
    if (!q) { res.writeHead(400); return res.end('[]'); }
    try {
      const out = await runYtDlp([
        `ytsearch12:${q}`,
        '--flat-playlist',
        '--dump-single-json',
        '--no-warnings'
      ]);
      const data = JSON.parse(out);
      const items = (data.entries || []).map(e => ({
        id: 'yt_' + e.id,
        ytId: e.id,
        title: e.title || 'Bilinmeyen',
        artist: e.uploader || e.channel || 'YouTube',
        dur: e.duration || 0,
        coverUrl: e.thumbnails?.[e.thumbnails.length - 1]?.url || `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
        isYT: true
      }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(items));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // 2) Ham Ses Akışı (CORS + Seek/Range destekli): /api/stream?id=VIDEO_ID
  if (u.pathname === '/api/stream') {
    const id = u.searchParams.get('id');
    if (!id) { res.writeHead(400); return res.end('id gerekli'); }
    try {
      const audioUrl = await getAudioUrl(id);
      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;

      const upstream = await fetch(audioUrl, { headers });
      const resHeaders = {
        'Content-Type': upstream.headers.get('content-type') || 'audio/mp4',
        'Accept-Ranges': 'bytes'
      };
      if (upstream.headers.get('content-length')) resHeaders['Content-Length'] = upstream.headers.get('content-length');
      if (upstream.headers.get('content-range')) resHeaders['Content-Range'] = upstream.headers.get('content-range');

      res.writeHead(upstream.status, resHeaders);
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(value)) await new Promise(r => res.once('drain', r));
      }
      res.end();
    } catch (err) {
      res.writeHead(500);
      res.end('Akis hatasi: ' + err.message);
    }
    return;
  }

  res.writeHead(404);
  res.end('KD Player Proxy Aktif');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`KD Player YouTube Proxy calisiyor: http://localhost:${PORT}`);
});