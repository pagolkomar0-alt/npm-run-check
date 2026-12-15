import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';

const {
  BOT_TOKEN, CHAT_ID,
  PORT = 3000,
  CHUNK_MB = '45',
  PART_MB = '4',
  MAX_FILE_MB = '1500',
  DAILY_QUOTA_MB = '15000',
  RATE_PER_MIN = '300',
  ACCESS_KEY = '',
  ALLOWED_ORIGINS = '*',
  SEND_MODE = 'document',
  DATA_DIR = '/tmp/data',
  TRUST_PROXY = '1',
} = process.env;

if (!BOT_TOKEN || !CHAT_ID) {
  console.error('❌ BOT_TOKEN বা CHAT_ID নেই।');
  process.exit(1);
}

const ALLOW       = ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean);
const CHUNK_BYTES = Number(CHUNK_MB) * 1024 * 1024;
const PART_BYTES  = Number(PART_MB) * 1024 * 1024;
const MAX_BYTES   = Number(MAX_FILE_MB) * 1024 * 1024;
const QUOTA_BYTES = Number(DAILY_QUOTA_MB) * 1024 * 1024;
const RATE_MAX    = Number(RATE_PER_MIN) || 300;
const MIN_CHUNK   = 4 * 1024 * 1024;

const ROOT    = path.resolve(DATA_DIR);
const TMP_DIR = path.join(ROOT, 'tmp');
const UP_DIR  = path.join(ROOT, 'uploads');

const VIDEO_EXT = new Set(['.mp4','.mov','.mkv','.avi','.webm','.3gp','.m4v','.ts','.mts','.flv','.wmv']);
const IMG_EXT   = new Set(['.jpg','.jpeg','.png','.heic','.heif','.webp','.gif','.bmp','.tiff']);

await fsp.mkdir(TMP_DIR, { recursive: true });
await fsp.mkdir(UP_DIR, { recursive: true });

const log  = (...a) => console.log(new Date().toISOString(), ...a);
const logE = (...a) => console.error(new Date().toISOString(), ...a);

const have = cmd => new Promise(r => {
  const p = spawn(cmd, ['-version'], { stdio: 'ignore' });
  p.on('close', c => r(c === 0));
  p.on('error', () => r(false));
});
if (!(await have('ffmpeg')) || !(await have('ffprobe'))) {
  logE('❌ ffmpeg/ffprobe নেই');
  process.exit(1);
}

/* ---- বট যাচাই ---- */
const me = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`).then(r => r.json()).catch(() => null);
if (!me?.ok) { logE('❌ BOT_TOKEN ভুল:', me?.description || 'নেট সমস্যা'); process.exit(1); }

const chatInfo = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getChat?chat_id=${CHAT_ID}`)
  .then(r => r.json()).catch(() => null);
if (!chatInfo?.ok) {
  logE('❌ CHAT_ID ভুল বা বটে /start দেওয়া হয়নি:', chatInfo?.description || '');
  process.exit(1);
}
log(`✅ বট @${me.result.username} → ${chatInfo.result.username || chatInfo.result.first_name || CHAT_ID}`);

/* ---- ডেটাবেস ---- */
const db = new Database(path.join(ROOT, 'dedup.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS seen (hash TEXT PRIMARY KEY, ts INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, ip TEXT NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, ip));
`);
const hasSeen   = db.prepare('SELECT 1 FROM seen WHERE hash = ?');
const markSeen  = db.prepare('INSERT OR IGNORE INTO seen (hash, ts) VALUES (?, ?)');
const addUsage  = db.prepare(`INSERT INTO usage (day, ip, bytes) VALUES (?, ?, ?)
                              ON CONFLICT(day, ip) DO UPDATE SET bytes = bytes + excluded.bytes`);
const getUsage  = db.prepare('SELECT bytes FROM usage WHERE day = ? AND ip = ?');
const totalSeen = db.prepare('SELECT COUNT(*) c FROM seen');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc   = s => String(s).replace(/[&<>]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[c]));
const clean = s => String(s || '').replace(/[\r\n\t]+/g, ' ').slice(0, 60).trim();
const today = () => new Date().toISOString().slice(0, 10);
const ipOf  = req => req.get('cf-connecting-ip') || req.ip || 'x';

const capLine = (icon, name, device, part) => {
  const l = [`${icon} ${name}`];
  if (part) l.push(part);
  const d = clean(device);
  if (d) l.push(`📱 ${d}`);
  return l.join('\n');
};

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore','ignore','pipe'] });
    let err = '';
    p.stderr.on('data', d => { if (err.length < 3000) err += d; });
    p.on('close', c => (c === 0 ? resolve() : reject(new Error(`${cmd} ${c}: ${err.slice(-400)}`))));
    p.on('error', reject);
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d))
      .on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function probeDuration(file) {
  return new Promise(resolve => {
    const p = spawn('ffprobe', ['-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1', file]);
    let out = '';
    p.stdout.on('data', d => (out += d));
    p.on('close', () => resolve(parseFloat(out) || 0));
    p.on('error', () => resolve(0));
  });
}

async function splitVideo(file, outDir, target = CHUNK_BYTES) {
  const size = (await fsp.stat(file)).size;
  if (size <= target) return [file];
  const ext = path.extname(file) || '.mp4';
  const dur = await probeDuration(file);

  if (!dur) {
    const dir = path.join(outDir, 're' + target);
    await fsp.mkdir(dir, { recursive: true });
    await run('ffmpeg', ['-hide_banner','-loglevel','error','-i', file,
      '-c:v','libx264','-preset','veryfast','-crf','24','-c:a','aac','-b:a','128k',
      '-fs', String(target), '-f','segment','-reset_timestamps','1',
      path.join(dir, 'chunk_%04d' + ext)]);
    return (await fsp.readdir(dir)).filter(n => n.startsWith('chunk_')).sort().map(n => path.join(dir, n));
  }

  let segTime = Math.max(1, Math.floor(dur * (target / size) * 0.9));
  let last = [];
  for (let pass = 0; pass < 5; pass++) {
    const dir = path.join(outDir, `p${target}_${pass}`);
    await fsp.mkdir(dir, { recursive: true });
    await run('ffmpeg', ['-hide_banner','-loglevel','error','-i', file,
      '-c','copy','-map','0','-f','segment','-segment_time', String(segTime),
      '-reset_timestamps','1','-avoid_negative_ts','make_zero',
      path.join(dir, 'chunk_%04d' + ext)]);
    const names = (await fsp.readdir(dir)).filter(n => n.startsWith('chunk_')).sort();
    last = names.map(n => path.join(dir, n));
    const sizes = await Promise.all(last.map(p => fsp.stat(p).then(s => s.size)));
    if (sizes.every(s => s <= target)) break;
    segTime = Math.max(1, Math.floor(segTime * 0.7));
  }
  return last;
}

async function tgSend(method, buildForm) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
  let lastErr;
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(url, { method: 'POST', body: buildForm() });
      const j = await res.json().catch(() => ({}));
      if (j.ok) return j.result;
      const msg = j.description || 'HTTP ' + res.status;
      lastErr = new Error(msg);
      if (res.status === 413 || /too big/i.test(msg)) { lastErr.code = 'TOO_BIG'; throw lastErr; }
      if (res.status === 429) { await sleep((j.parameters?.retry_after ?? 3) * 1000); continue; }
      if (res.status >= 500) { await sleep(1500 * (i + 1)); continue; }
      throw lastErr;
    } catch (e) {
      if (e.code === 'TOO_BIG') throw e;
      lastErr = e;
      await sleep(1000 * (i + 1));
    }
  }
  throw lastErr;
}

async function sendFile(kind, filePath, caption) {
  const buf = await fsp.readFile(filePath);
  const name = path.basename(filePath);
  const method = kind === 'photo' ? 'sendPhoto' : kind === 'video' ? 'sendVideo' : 'sendDocument';
  const field  = kind === 'photo' ? 'photo'     : kind === 'video' ? 'video'     : 'document';
  return tgSend(method, () => {
    const fd = new FormData();
    fd.append('chat_id', CHAT_ID);
    if (caption) { fd.append('caption', caption.slice(0, 1000)); fd.append('parse_mode', 'HTML'); }
    if (kind === 'video') fd.append('supports_streaming', 'true');
    fd.append(field, new Blob([buf]), name);
    return fd;
  });
}

async function processFile(filePath, originalName, mimetype, device) {
  const hash = await sha256File(filePath);
  if (hasSeen.get(hash)) return { status: 'dup' };

  const ext     = path.extname(originalName).toLowerCase();
  const isVideo = (mimetype || '').startsWith('video/') || VIDEO_EXT.has(ext);
  const isImage = (mimetype || '').startsWith('image/') || IMG_EXT.has(ext);
  const label   = esc(originalName);
  const size    = (await fsp.stat(filePath)).size;
  const outDir  = await fsp.mkdtemp(path.join(TMP_DIR, 'job-'));

  try {
    if (isVideo && size > CHUNK_BYTES) {
      let target = CHUNK_BYTES;
      for (let attempt = 0; attempt < 3; attempt++) {
        const parts = await splitVideo(filePath, outDir, target);
        try {
          for (let i = 0; i < parts.length; i++)
            await sendFile('video', parts[i], capLine('🎬', label, device, `অংশ ${i + 1}/${parts.length}`));
          markSeen.run(hash, Date.now());
          return { status: 'sent', parts: parts.length };
        } catch (e) {
          if (e.code !== 'TOO_BIG' || target <= MIN_CHUNK) throw e;
          target = Math.max(MIN_CHUNK, Math.floor(target / 2));
        }
      }
      throw new Error('ভাগ করা যায়নি');
    }

    if (isImage) {
      const canPhoto = SEND_MODE === 'photo' && size <= 9.5 * 1024 * 1024 && /jpe?g|png/i.test(ext || mimetype || '');
      await sendFile(canPhoto ? 'photo' : 'document', filePath, capLine('🖼', label, device));
      markSeen.run(hash, Date.now());
      return { status: 'sent', parts: 1 };
    }

    await sendFile(isVideo ? 'video' : 'document', filePath, capLine('📎', label, device));
    markSeen.run(hash, Date.now());
    return { status: 'sent', parts: 1 };
  } finally {
    await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
}

const app = express();
app.set('trust proxy', TRUST_PROXY === '1' ? 1 : false);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  const o = req.get('origin');
  if (o && (ALLOW.includes('*') || ALLOW.includes(o))) {
    res.set('Access-Control-Allow-Origin', o);
    res.set('Access-Control-Allow-Headers', 'x-key,content-type,x-name,x-device');
    res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.set('Access-Control-Max-Age', '86400');
    res.set('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '64kb' }));
app.use(express.static('public', {
  etag: true,
  setHeaders(res, p) {
    if (p.endsWith('.html') || p.endsWith('sw.js') || p.endsWith('.webmanifest')) {
      res.set('Cache-Control', 'no-store, must-revalidate');
    } else res.set('Cache-Control', 'public, max-age=604800');
  },
}));

const buckets = new Map();
function rateLimit(req, res, next) {
  const ip = ipOf(req);
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now - b.t > 60_000) { b = { n: 0, t: now }; buckets.set(ip, b); }
  if (++b.n > RATE_MAX) return res.status(429).json({ error: 'একটু পরে চেষ্টা করুন' });
  next();
}
setInterval(() => {
  const cut = Date.now() - 120_000;
  for (const [k, v] of buckets) if (v.t < cut) buckets.delete(k);
}, 60_000).unref();

const auth = (req, res, next) => {
  if (!ACCESS_KEY) return next();
  const k = req.get('x-key') || req.query.k;
  if (k !== ACCESS_KEY) return res.status(401).json({ error: 'unauthorized' });
  next();
};

const quotaOk = (req, add = 0) => {
  if (!QUOTA_BYTES) return true;
  return (getUsage.get(today(), ipOf(req))?.bytes || 0) + add <= QUOTA_BYTES;
};

app.get('/api/ping', (_, res) => res.json({
  ok: true, partBytes: PART_BYTES, chunkMb: Number(CHUNK_MB), maxMb: Number(MAX_FILE_MB),
}));
app.get('/api/health', (_, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));
app.get('/api/stats', auth, (_, res) => res.json({ total: totalSeen.get().c }));

app.get('/api/selfcheck', auth, (_, res) => res.json({
  bot: me.result.username,
  chat: chatInfo.result.username || CHAT_ID,
  seen: totalSeen.get().c,
  chunkMb: Number(CHUNK_MB),
  maxMb: Number(MAX_FILE_MB),
}));

app.post('/api/upload/init', rateLimit, auth, async (req, res) => {
  const { name, size, type, device } = req.body || {};
  if (!name || !Number.isFinite(size)) return res.status(400).json({ error: 'name/size লাগবে' });
  if (size > MAX_BYTES) return res.status(413).json({ error: 'ফাইল অনেক বড়' });
  if (!quotaOk(req, size)) return res.status(429).json({ error: 'আজকের কোটা শেষ' });

  const id = crypto.randomUUID();
  const dir = path.join(UP_DIR, id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify({
    name: String(name).slice(0, 240), size, type: type || '', device: clean(device), ts: Date.now(),
  }));
  res.json({ id, partBytes: PART_BYTES });
});

app.get('/api/upload/status', auth, async (req, res) => {
  const p = path.join(UP_DIR, String(req.query.id || ''), 'data');
  try { res.json({ received: (await fsp.stat(p)).size }); } catch { res.json({ received: 0 }); }
});

app.post('/api/upload/part', rateLimit, auth,
  express.raw({ type: '*/*', limit: PART_BYTES + 2 * 1024 * 1024 }),
  async (req, res) => {
    const { id, index } = req.query;
    const dir = path.join(UP_DIR, String(id || ''));
    const meta = await fsp.readFile(path.join(dir, 'meta.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (!meta) return res.status(404).json({ error: 'আইডি নেই' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'খালি চাঙ্ক' });

    const dataPath = path.join(dir, 'data');
    const cur = (await fsp.stat(dataPath).catch(() => null))?.size ?? 0;
    if (cur !== Number(index) * PART_BYTES) return res.status(409).json({ error: 'offset', received: cur });

    await fsp.appendFile(dataPath, req.body);
    res.json({ received: (await fsp.stat(dataPath)).size });
  });

app.post('/api/upload/complete', rateLimit, auth, async (req, res) => {
  const dir = path.join(UP_DIR, String(req.body?.id || ''));
  const meta = await fsp.readFile(path.join(dir, 'meta.json'), 'utf8').then(JSON.parse).catch(() => null);
  if (!meta) return res.status(404).json({ error: 'আইডি নেই' });

  const dataPath = path.join(dir, 'data');
  const size = (await fsp.stat(dataPath).catch(() => ({ size: 0 }))).size;
  if (!size) return res.status(400).json({ error: 'ফাইল নেই' });

  const finalPath = path.join(TMP_DIR, crypto.randomUUID() + (path.extname(meta.name) || ''));
  await fsp.rename(dataPath, finalPath);
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});

  try {
    const r = await processFile(finalPath, meta.name, meta.type, meta.device);
    addUsage.run(today(), ipOf(req), size);
    log(`✓ ${meta.name} → ${r.status}`);
    res.json(r);
  } catch (e) {
    logE('ব্যর্থ:', meta.name, e.message);
    res.status(500).json({ error: e.message });
  } finally {
    await fsp.unlink(finalPath).catch(() => {});
  }
});

app.use((err, _, res, __) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'অনেক বড়' });
  logE(err);
  res.status(500).json({ error: err?.message || 'ত্রুটি' });
});

async function sweep() {
  const cut = Date.now() - 24 * 3600 * 1000;
  for (const base of [UP_DIR, TMP_DIR]) {
    for (const n of await fsp.readdir(base).catch(() => [])) {
      const p = path.join(base, n);
      const s = await fsp.stat(p).catch(() => null);
      if (s && s.mtimeMs < cut) await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
    }
  }
}
sweep();
setInterval(sweep, 3600_000).unref();

const server = app.listen(PORT, () => log(`🚀 :${PORT}`));
for (const sig of ['SIGINT','SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
