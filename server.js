// KD Player Hibrit Proxy
// YouTube'da arar, sesi önce doğrudan YouTube'dan, olmazsa SoundCloud'dan bulur.
// Ses dosyasını sunucuda önbelleğe indirir ve Range (ileri/geri sarma) desteğiyle sunar.
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const CACHE_DIR = process.env.CACHE_DIR || path.join(os.tmpdir(), 'kdcache');
const CACHE_MAX = (Number(process.env.CACHE_MB) || 400) * 1048576;
const YT_DIRECT = process.env.YT_DIRECT !== '0'; // 0 yapılırsa sadece SoundCloud kullanılır
fs.mkdirSync(CACHE_DIR, { recursive: true });

// yt-dlp: önce npm install sırasında indirilen ./bin/yt-dlp, yoksa sistemdeki
const localYtdlp = path.join(__dirname, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const YTDLP = fs.existsSync(localYtdlp) ? localYtdlp : 'yt-dlp';

// ffmpeg: ffmpeg-static paketi (HLS parçalarını birleştirmek ve süre ölçmek için)
let FFMPEG = null;
try { FFMPEG = require('ffmpeg-static'); } catch (e) {}
if (FFMPEG && !fs.existsSync(FFMPEG)) FFMPEG = null;

// İsteğe bağlı: Render ortam değişkeni YT_COOKIES (Netscape cookies.txt içeriği)
let COOKIES = null;
if (process.env.YT_COOKIES) {
  COOKIES = path.join(os.tmpdir(), 'yt-cookies.txt');
  fs.writeFileSync(COOKIES, process.env.YT_COOKIES);
}

const metaCache = new Map();   // videoId -> { title, artist, dur }
const fileCache = new Map();   // videoId -> { fp, source }
const inflight = new Map();    // videoId -> Promise
let ytBlockedUntil = 0;

const MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm', opus: 'audio/ogg', ogg: 'audio/ogg' };

function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, X-Audio-Source');
}

function sendJSON(res, code, obj) {
  if (res.headersSent) return res.end();
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function run(bin, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 32 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error((stderr || err.message || '').trim().split('\n').slice(-3).join(' | ') || 'islem hatasi');
        e.stderr = stderr || '';
        e.stdout = stdout || '';
        reject(e);
      } else resolve(stdout);
    });
  });
}

function ytdlp(args, timeout) {
  const base = ['--no-warnings', '--no-progress'];
  if (FFMPEG) base.push('--ffmpeg-location', FFMPEG);
  return run(YTDLP, [...base, ...args], timeout);
}

// ---------- 1) YouTube araması ----------
async function searchInnertube(query) {
  const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
    },
    body: JSON.stringify({
      context: { client: { clientName: 'WEB', clientVersion: '2.20241126.01.00', hl: 'tr', gl: 'TR' } },
      query
    })
  });
  if (!res.ok) throw new Error('YouTube arama HTTP ' + res.status);
  const data = await res.json();
  const items = [];
  const walk = (obj) => {
    if (!obj || typeof obj !== 'object' || items.length >= 15) return;
    if (obj.videoRenderer && obj.videoRenderer.videoId) {
      const v = obj.videoRenderer;
      const durText = v.lengthText?.simpleText || '';
      if (!durText) return; // canlı yayınları atla
      const parts = durText.split(':').map(Number);
      let dur = 0;
      if (parts.length === 2) dur = parts[0] * 60 + parts[1];
      else if (parts.length === 3) dur = parts[0] * 3600 + parts[1] * 60 + parts[2];
      items.push({
        ytId: v.videoId,
        title: v.title?.runs?.map(r => r.text).join('') || 'Bilinmeyen',
        artist: v.ownerText?.runs?.[0]?.text || 'YouTube',
        dur
      });
      return;
    }
    if (Array.isArray(obj)) obj.forEach(walk);
    else Object.values(obj).forEach(walk);
  };
  walk(data);
  return items;
}

async function searchYtdlp(query) {
  const out = await ytdlp([`ytsearch15:${query}`, '--flat-playlist', '-J'], 45000);
  const data = JSON.parse(out);
  return (data.entries || []).filter(e => e.id).map(e => ({
    ytId: e.id,
    title: e.title || 'Bilinmeyen',
    artist: e.channel || e.uploader || 'YouTube',
    dur: Math.round(e.duration || 0)
  }));
}

async function search(query) {
  let list = [];
  try { list = await searchInnertube(query); } catch (e) { console.error('Innertube arama:', e.message); }
  if (!list.length) list = await searchYtdlp(query);
  return list.map(v => {
    metaCache.set(v.ytId, { title: v.title, artist: v.artist, dur: v.dur });
    return { ...v, id: 'yt_' + v.ytId, coverUrl: `https://i.ytimg.com/vi/${v.ytId}/hqdefault.jpg`, isYT: true };
  });
}

// ---------- 2) Ses dosyasını bul + indir ----------
async function getMeta(videoId) {
  let m = metaCache.get(videoId);
  if (m && m.title) return m;
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
    if (r.ok) {
      const d = await r.json();
      m = { title: d.title, artist: d.author_name || '', dur: m?.dur || 0 };
      metaCache.set(videoId, m);
      return m;
    }
  } catch (e) {}
  throw new Error('Sarki bilgisi bulunamadi');
}

function cleanTitle(t) {
  return String(t || '')
    .replace(/[\(\[\{【].*?[\)\]\}】]/g, ' ')
    .replace(/\|.*$/, ' ')
    .replace(/\b(official\s*(music\s*)?(video|audio)|lyric(s)?\s*video|lyrics|video\s*klip|klip|4k|hd)\b/gi, ' ')
    .replace(/\b(ft|feat)\.?\s.*$/i, ' ')
    .replace(/["“”]/g, ' ')
    .replace(/\s+[-–—]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanArtist(a) {
  return String(a || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .replace(/\b(official|resmi)\b/gi, '')
    .trim();
}

function tokens(s) {
  return new Set(String(s).toLocaleLowerCase('tr').split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1));
}

async function findDownloaded(key) {
  const files = await fsp.readdir(CACHE_DIR);
  const f = files.find(n => n.startsWith(key + '.') && !n.endsWith('.part') && !n.endsWith('.ytdl'));
  return f ? path.join(CACHE_DIR, f) : null;
}

async function download(url, key, format, extra = [], timeout = 150000) {
  const old = await findDownloaded(key);
  if (old) return old;
  const out = await ytdlp([
    url,
    '-f', format,
    '-o', path.join(CACHE_DIR, key + '.%(ext)s'),
    '--no-playlist', '--no-simulate',
    '--print', 'after_move:filepath',
    ...extra
  ], timeout);
  const fp = out.trim().split('\n').pop().trim();
  if (fp && fs.existsSync(fp)) return fp;
  const found = await findDownloaded(key);
  if (found) return found;
  throw new Error('Indirilen dosya bulunamadi');
}

async function probeDuration(fp) {
  if (!FFMPEG) return 0;
  let text = '';
  try { await run(FFMPEG, ['-hide_banner', '-i', fp], 15000); } catch (e) { text = e.stderr || ''; }
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
}

async function fromYouTube(videoId) {
  if (!YT_DIRECT) throw new Error('YouTube dogrudan kapali');
  if (Date.now() < ytBlockedUntil) throw new Error('YouTube gecici olarak engelli');
  const extra = ['--js-runtimes', 'node'];
  if (COOKIES) extra.push('--cookies', COOKIES);
  try {
    return await download(
      `https://www.youtube.com/watch?v=${videoId}`,
      videoId + '_yt',
      '140/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=mp3]',
      extra,
      90000
    );
  } catch (e) {
    if (/not a bot|sign in|confirm|429|403|po.?token/i.test(e.message)) {
      ytBlockedUntil = Date.now() + 20 * 60 * 1000; // 20 dk boyunca direkt SoundCloud'a geç
      console.warn('YouTube bu sunucuyu engelliyor, 20 dk SoundCloud kullanilacak.');
    }
    throw e;
  }
}

async function fromSoundCloud(videoId, meta) {
  const title = cleanTitle(meta.title) || meta.title;
  const artist = cleanArtist(meta.artist);
  const q = (/\s[-–—]\s/.test(title) || !artist || artist === 'YouTube') ? title : `${artist} ${title}`;

  const out = await ytdlp([`scsearch8:${q}`, '--flat-playlist', '-J'], 60000);
  const entries = (JSON.parse(out).entries || []).filter(e => e.url);
  if (!entries.length) throw new Error('SoundCloud sonucu yok');

  const want = tokens(q);
  const scored = entries.map(e => {
    const have = tokens(`${e.title || ''} ${e.uploader || ''}`);
    let hit = 0;
    want.forEach(w => { if (have.has(w)) hit++; });
    let score = want.size ? hit / want.size : 0;
    if (meta.dur && e.duration) score -= Math.min(1, Math.abs(e.duration - meta.dur) / 60);
    if (/\b(remix|cover|slowed|sped up|reverb|8d|nightcore|karaoke|instrumental)\b/i.test(e.title || '') &&
        !/\b(remix|cover|slowed|sped up|reverb|8d|nightcore|karaoke|instrumental)\b/i.test(meta.title)) score -= 0.5;
    return { e, score };
  }).sort((a, b) => b.score - a.score);

  let lastErr;
  for (let i = 0; i < Math.min(3, scored.length); i++) {
    const e = scored[i].e;
    const key = `${videoId}_sc${i}`;
    try {
      const fp = await download(e.url, key, 'http_mp3_128/hls_mp3_128/bestaudio[ext=mp3]/bestaudio[ext=m4a]/bestaudio');
      // 30 sn'lik önizleme (Go+) parçalarını ele
      const real = await probeDuration(fp);
      const expected = meta.dur || e.duration || 0;
      if (real && expected > 60 && real < 45 && real < expected * 0.5) {
        await fsp.unlink(fp).catch(() => {});
        lastErr = new Error('Sadece onizleme bulundu');
        continue;
      }
      return fp;
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('SoundCloud indirilemedi');
}

async function cleanupCache() {
  try {
    const files = await fsp.readdir(CACHE_DIR);
    const stats = [];
    for (const n of files) {
      const fp = path.join(CACHE_DIR, n);
      try { const s = await fsp.stat(fp); stats.push({ fp, size: s.size, t: s.atimeMs || s.mtimeMs }); } catch (e) {}
    }
    let total = stats.reduce((a, s) => a + s.size, 0);
    stats.sort((a, b) => a.t - b.t);
    for (const s of stats) {
      if (total <= CACHE_MAX) break;
      await fsp.unlink(s.fp).catch(() => {});
      for (const [k, v] of fileCache) if (v.fp === s.fp) fileCache.delete(k);
      total -= s.size;
    }
  } catch (e) {}
}

async function resolveAudio(videoId) {
  const c = fileCache.get(videoId);
  if (c && fs.existsSync(c.fp)) return c;
  if (inflight.has(videoId)) return inflight.get(videoId);

  const p = (async () => {
    const meta = await getMeta(videoId).catch(() => metaCache.get(videoId) || { title: '', artist: '', dur: 0 });
    let fp, source, ytErr;
    try {
      fp = await fromYouTube(videoId);
      source = 'youtube';
    } catch (e) {
      ytErr = e;
      if (!meta.title) throw new Error('Sarki basligi bulunamadi');
      try {
        fp = await fromSoundCloud(videoId, meta);
        source = 'soundcloud';
      } catch (e2) {
        throw new Error(`Ses bulunamadi (YouTube: ${ytErr.message.slice(0, 120)} / SoundCloud: ${e2.message.slice(0, 120)})`);
      }
    }
    const r = { fp, source };
    fileCache.set(videoId, r);
    cleanupCache();
    return r;
  })();

  inflight.set(videoId, p);
  try { return await p; } finally { inflight.delete(videoId); }
}

// ---------- 3) Range destekli dosya sunumu ----------
async function serveFile(req, res, fp, source) {
  const st = await fsp.stat(fp);
  const size = st.size;
  const ext = path.extname(fp).slice(1).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
    'X-Audio-Source': source || ''
  };
  let start = 0, end = size - 1, code = 200;
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    if (m[1] === '' && m[2] !== '') { start = Math.max(0, size - Number(m[2])); }
    else { start = Number(m[1] || 0); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
    if (start >= size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(fp, { start, end });
  stream.pipe(res);
  res.on('close', () => stream.destroy());
}

function parseId(u) {
  const id = (u.searchParams.get('id') || '').replace(/^yt_/, '');
  if (!/^[\w-]{6,20}$/.test(id)) return null;
  const t = u.searchParams.get('t'), a = u.searchParams.get('a'), d = Number(u.searchParams.get('d')) || 0;
  if (t && !metaCache.has(id)) metaCache.set(id, { title: t, artist: a || '', dur: d });
  return id;
}

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  setCORS(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, `http://localhost:${PORT}`);

  try {
    if (u.pathname === '/health') {
      return sendJSON(res, 200, { ok: true, ytdlp: YTDLP !== 'yt-dlp' || 'system', ffmpeg: !!FFMPEG, ytBlocked: Date.now() < ytBlockedUntil });
    }

    if (u.pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      if (!q) return sendJSON(res, 400, []);
      return sendJSON(res, 200, await search(q));
    }

    if (u.pathname === '/api/prepare') {
      const id = parseId(u);
      if (!id) return sendJSON(res, 400, { ok: false, error: 'gecersiz id' });
      const r = await resolveAudio(id);
      return sendJSON(res, 200, { ok: true, source: r.source });
    }

    if (u.pathname === '/api/stream') {
      const id = parseId(u);
      if (!id) { res.writeHead(400); return res.end('gecersiz id'); }
      const r = await resolveAudio(id);
      return await serveFile(req, res, r.fp, r.source);
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('KD Player Hibrit Proxy Aktif');
  } catch (err) {
    console.error(u.pathname, 'hata:', err.message);
    if (u.pathname === '/api/stream') {
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); }
      return res.end('Akis hatasi: ' + err.message);
    }
    sendJSON(res, u.pathname === '/api/prepare' ? 502 : 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`KD Player Hibrit Proxy calisiyor: http://localhost:${PORT}`);
  console.log(`yt-dlp: ${YTDLP} | ffmpeg: ${FFMPEG || 'yok'} | cache: ${CACHE_DIR}`);
});
