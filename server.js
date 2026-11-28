const http = require('http');
const fs = require('fs');
const { execFile } = require('child_process');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const urlCache = new Map();
const COOKIE_PATH = '/tmp/cookies.txt';

if (process.env.YT_COOKIES) {
  fs.writeFileSync(COOKIE_PATH, process.env.YT_COOKIES, 'utf8');
}

// YouTube ses akışı için yedekli köprüler (Render IP engelini aşar)
const PIPED_APIS = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.leptons.xyz'
];

const INVIDIOUS_APIS = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yt.artemislena.eu',
  'https://invidious.jing.rocks'
];

function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}

// 1) Hızlı YouTube Araması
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

// 2) Piped / Invidious üzerinden iOS uyumlu (m4a) ses linki çek
async function getFromPiped(videoId) {
  for (const base of PIPED_APIS) {
    try {
      const r = await fetch(`${base}/streams/${videoId}`, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (!r.ok) continue;
      const d = await r.json();
      const streams = d.audioStreams || [];
      const m4a = streams
        .filter(s => (s.mimeType || '').includes('mp4') || (s.format || '').toLowerCase() === 'm4a')
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
      const pick = m4a || streams[0];
      if (pick && pick.url) return { url: pick.url, type: pick.mimeType || 'audio/mp4' };
    } catch (e) {}
  }
  return null;
}

async function getFromInvidious(videoId) {
  for (const base of INVIDIOUS_APIS) {
    try {
      const r = await fetch(`${base}/api/v1/videos/${videoId}`, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (!r.ok) continue;
      const d = await r.json();
      const fmts = (d.adaptiveFormats || []).filter(f => (f.type || '').startsWith('audio/'));
      const m4a = fmts
        .filter(f => f.type.includes('mp4'))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];
      const pick = m4a || fmts[0];
      if (pick && pick.url) return { url: pick.url, type: pick.type.split(';')[0] || 'audio/mp4' };
    } catch (e) {}
  }
  return null;
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    execFile('yt-dlp', args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

async function getAudioInfo(videoId) {
  const cached = urlCache.get(videoId);
  if (cached && cached.exp > Date.now()) return cached;

  // Önce Piped, sonra Invidious dene
  let info = await getFromPiped(videoId);
  if (!info) info = await getFromInvidious(videoId);

  // Yedek olarak yt-dlp dene
  if (!info) {
    const args = [
      '--js-runtimes', 'node',
      '-f', 'bestaudio[ext=m4a]/bestaudio/best',
      '-g',
      '--no-playlist',
      '--no-warnings'
    ];
    if (fs.existsSync(COOKIE_PATH)) args.push('--cookies', COOKIE_PATH);
    args.push(`https://www.youtube.com/watch?v=${videoId}`);
    const out = await runYtDlp(args);
    const directUrl = out.trim().split('\n')[0];
    if (!directUrl || !directUrl.startsWith('http')) throw new Error('Ses adresi alinamadi');
    info = { url: directUrl, type: 'audio/mp4' };
  }

  const entry = { url: info.url, type: info.type, exp: Date.now() + 1000 * 60 * 30 };
  urlCache.set(videoId, entry);
  return entry;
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
      const info = await getAudioInfo(id);
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (req.headers.range) headers.Range = req.headers.range;

      const upstream = await fetch(info.url, { headers });
      const resHeaders = {
        'Content-Type': upstream.headers.get('content-type') || info.type || 'audio/mp4',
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
  res.end('KD Player YouTube Proxy Aktif');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`KD Player YouTube Proxy calisiyor: http://localhost:${PORT}`);
});
