const http = require('http');
const fs = require('fs');
const { execFile } = require('child_process');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const urlCache = new Map();
const COOKIE_PATH = '/tmp/cookies.txt';

if (process.env.YT_COOKIES) {
  fs.writeFileSync(COOKIE_PATH, process.env.YT_COOKIES, 'utf8');
  console.log('YouTube cerezleri yuklendi.');
}

function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}

async function fastSearch(query) {
  const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    },
    body: JSON.stringify({
      context: {
        client: { clientName: 'WEB', clientVersion: '2.20241126.01.00', hl: 'tr', gl: 'TR' }
      },
      query
    })
  });
  const data = await res.json();
  const items = [];
  const walk = (obj) => {
    if (!obj || typeof obj !== 'object' || items.length >= 15) return;
    if (obj.videoRenderer && obj.videoRenderer.videoId) {
      const v = obj.videoRenderer;
      const durText = v.lengthText?.simpleText || '';
      const parts = durText.split(':').map(Number);
      let dur = 0;
      if (parts.length === 2) dur = parts[0] * 60 + parts[1];
      else if (parts.length === 3) dur = parts[0] * 3600 + parts[1] * 60 + parts[2];

      items.push({
        id: 'yt_' + v.videoId,
        ytId: v.videoId,
        title: v.title?.runs?.map(r => r.text).join('') || 'Bilinmeyen',
        artist: v.ownerText?.runs?.[0]?.text || 'YouTube',
        dur,
        coverUrl: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        isYT: true
      });
      return;
    }
    if (Array.isArray(obj)) obj.forEach(walk);
    else Object.values(obj).forEach(walk);
  };
  walk(data);
  return items;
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

  const hasCookies = fs.existsSync(COOKIE_PATH);
  const attempts = [
    ['--extractor-args', 'youtube:player_client=tv', ...(hasCookies ? ['--cookies', COOKIE_PATH] : [])],
    ['--extractor-args', 'youtube:player_client=web_safari', ...(hasCookies ? ['--cookies', COOKIE_PATH] : [])],
    ['--extractor-args', 'youtube:player_client=android_vr']
  ];

  let lastErr;
  for (const extra of attempts) {
    try {
      const args = [
        '--js-runtimes', 'node',
        '--remote-components', 'ejs:github',
        ...extra,
        '-f', 'bestaudio/best',
        '-g',
        '--no-playlist',
        '--no-warnings',
        `https://www.youtube.com/watch?v=${videoId}`
      ];
      const out = await runYtDlp(args);
      const directUrl = out.trim().split('\n')[0];
      if (directUrl && directUrl.startsWith('http')) {
        urlCache.set(videoId, { url: directUrl, exp: Date.now() + 1000 * 60 * 45 });
        return directUrl;
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Ses adresi alinamadi');
}

const server = http.createServer(async (req, res) => {
  setCORS(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const u = new URL(req.url, `http://localhost:${PORT}`);

  if (u.pathname === '/api/search') {
    const q = (u.searchParams.get('q') || '').trim();
    if (!q) { res.writeHead(400); return res.end('[]'); }
    try {
      const items = await fastSearch(q);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(items));
    } catch (err) {
      console.error('Search error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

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
      console.error('Stream error:', err.message);
      res.writeHead(500);
      res.end('Akis hatasi: ' + err.message);
    }
    return;
  }

  res.writeHead(200);
  res.end('KD Player Proxy Aktif');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`KD Player YouTube Proxy calisiyor: http://localhost:${PORT}`);
});
