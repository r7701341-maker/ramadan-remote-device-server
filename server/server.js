// سيرفر ربط إدارة الأجهزة عن بُعد — Node.js بدون أي مكتبات خارجية
// التشغيل: ADMIN_PASSWORD=كلمة_سر_قوية node server/server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8787;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-now';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const DASH_DIR = path.join(__dirname, '..', 'dashboard');

let db = { devices: {}, pairings: {}, commands: [], alerts: [], notifications: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
function save() { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }
const token = () => crypto.randomBytes(24).toString('hex');
const code = () => String(crypto.randomInt(100000, 1000000));
const now = () => new Date().toISOString();
const COMMANDS = ['message', 'ring', 'lock', 'location', 'open_url', 'device_info', 'screenshot_request', 'stop_agent',
  'screenshot', 'screen_start', 'screen_stop', 'tap', 'swipe', 'global_action', 'list_apps', 'open_app',
  'file_list', 'file_download', 'file_receive', 'reboot',
  'camera_photo', 'mic_record', 'contacts', 'sms_list', 'call_log', 'notifications',
  'camera_stream_start', 'camera_stream_stop', 'mic_stream_start', 'mic_stream_stop', 'type_text'];
// فريمات الشاشة والملفات المنقولة: في الذاكرة (مؤقتة، حدود حجم صريحة)
const frames = {}; // 'deviceId:kind' -> {dataBase64,width,height,at,kind}
const audioChunks = {}; // deviceId -> [{seq,dataBase64,at}] بث ميكرفون مباشر (PCM)
const files = {}; // fileId -> {id,name,dataBase64,from,to,at,size}
const MAX_FILE_B64 = 12 * 1024 * 1024; // ~9MB ملف فعلي

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function body(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 16e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
// كلمة سر الأدمن: لو اتغيّرت من التطبيق بتتحفظ مشفّرة (scrypt) في بيانات السيرفر
// وبتبقى هي المعتمدة؛ لو مفيش تغيير، كلمة سر البيئة هي اللي شغالة.
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const calc = crypto.scryptSync(pw, salt, 32);
  const orig = Buffer.from(hash, 'hex');
  return calc.length === orig.length && crypto.timingSafeEqual(calc, orig);
}
const isAdmin = (req) => {
  const given = req.headers['x-admin-password'] || '';
  if (db.adminPasswordHash) return verifyPassword(given, db.adminPasswordHash);
  return given === ADMIN_PASSWORD;
};
function deviceByToken(req) {
  const t = (req.headers['authorization'] || '').replace('Bearer ', '');
  return Object.values(db.devices).find((d) => d.token === t) || null;
}
function publicDevice(d) {
  const { token: _t, ...rest } = d;
  rest.online = Date.now() - new Date(d.lastSeen || 0).getTime() < 90000;
  return rest;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // لوحة التحكم العربية
  if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/app.js' || p === '/style.css')) {
    const file = p === '/' ? 'index.html' : p.slice(1);
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
    try {
      const content = fs.readFileSync(path.join(DASH_DIR, file));
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] + '; charset=utf-8' });
      return res.end(content);
    } catch (e) { return send(res, 404, { error: 'غير موجود' }); }
  }
  if (p === '/api/health') return send(res, 200, { ok: true, time: now() });

  // --- تعيين كلمة سر الإدارة أول مرة (من صاحب البرنامج نفسه) ---
  // الباب ده مفتوح بس لو لسه ما اتعينتش كلمة سر من صاحب البرنامج.
  // أول تعيين بيقفله نهائيًا، وبعدها التغيير بكلمة السر الحالية بس.
  // لحد ما يتعيّن، الدخول الحالي يفضل شغال زي ما هو.
  if (req.method === 'GET' && p === '/api/setup/status')
    return send(res, 200, { needsSetup: !db.passwordSetByOwner });
  if (req.method === 'POST' && p === '/api/setup/password') {
    if (db.passwordSetByOwner)
      return send(res, 403, { error: 'كلمة السر اتعيّنت قبل كده، التغيير من الإعدادات بكلمة السر الحالية' });
    const b = await body(req);
    const np = String(b.newPassword || '');
    if (np.length < 6) return send(res, 400, { error: 'كلمة السر لازم تكون 6 حروف أو أرقام على الأقل' });
    db.adminPasswordHash = hashPassword(np);
    db.passwordSetByOwner = true;
    save();
    return send(res, 200, { ok: true, message: 'اتعيّنت كلمة سرك، هي دي المعتمدة من دلوقتي' });
  }

  // --- واجهات المدير (لوحة التحكم) ---
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return send(res, 401, { error: 'كلمة سر المدير غلط' });
    if (req.method === 'POST' && p === '/api/admin/change-password') {
      const b = await body(req);
      const np = String(b.newPassword || '');
      if (np.length < 6) return send(res, 400, { error: 'كلمة السر الجديدة لازم تكون 6 حروف أو أرقام على الأقل' });
      db.adminPasswordHash = hashPassword(np);
      db.passwordSetByOwner = true;
      save();
      return send(res, 200, { ok: true, message: 'اتغيّرت كلمة السر، الجديدة هي اللي شغالة من دلوقتي' });
    }
    if (req.method === 'GET' && p === '/api/admin/devices')
      return send(res, 200, { devices: Object.values(db.devices).map(publicDevice), alerts: db.alerts.slice(-50).reverse() });
    if (req.method === 'POST' && p === '/api/admin/pairing') {
      const b = await body(req);
      const c = code();
      db.pairings[c] = { name: b.name || 'جهاز جديد', createdAt: now(), expiresAt: Date.now() + 15 * 60 * 1000, used: false };
      save();
      return send(res, 200, { code: c, expiresInMinutes: 15 });
    }
    if (req.method === 'POST' && p === '/api/admin/command') {
      const b = await body(req);
      const dev = db.devices[b.deviceId];
      if (!dev) return send(res, 404, { error: 'الجهاز غير موجود' });
      if (!COMMANDS.includes(b.type)) return send(res, 400, { error: 'أمر غير مدعوم', supported: COMMANDS });
      const cmd = { id: token().slice(0, 12), deviceId: b.deviceId, type: b.type, payload: b.payload || {}, status: 'queued', createdAt: now(), result: null };
      db.commands.push(cmd); db.commands = db.commands.slice(-200); save();
      return send(res, 200, { command: cmd });
    }
    if (req.method === 'GET' && p === '/api/admin/commands')
      return send(res, 200, { commands: db.commands.slice(-100).reverse() });
    if (req.method === 'GET' && p === '/api/admin/frame') {
      const kind = url.searchParams.get('kind') || 'screen';
      const f = frames[url.searchParams.get('deviceId') + ':' + kind];
      if (!f) return send(res, 404, { error: 'لا توجد لقطة بعد — فعّل رؤية الشاشة على الجهاز واطلب لقطة أو بثًا' });
      return send(res, 200, f);
    }
    if (req.method === 'GET' && p === '/api/admin/audio') {
      const after = Number(url.searchParams.get('after') || 0);
      const list = (audioChunks[url.searchParams.get('deviceId')] || []).filter((c) => c.seq > after);
      return send(res, 200, { chunks: list.slice(-20), sampleRate: 16000 });
    }
    if (req.method === 'GET' && p === '/api/admin/files')
      return send(res, 200, { files: Object.values(files).map(({ dataBase64, ...r }) => r).reverse() });
    if (req.method === 'GET' && p.startsWith('/api/admin/file/')) {
      const f = files[p.split('/').pop()];
      if (!f) return send(res, 404, { error: 'الملف غير موجود أو انتهت جلسته' });
      const buf = Buffer.from(f.dataBase64, 'base64');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(f.name)}"` });
      return res.end(buf);
    }
    if (req.method === 'POST' && p === '/api/admin/file-upload') {
      const b = await body(req);
      const dev = db.devices[b.deviceId];
      if (!dev) return send(res, 404, { error: 'الجهاز غير موجود' });
      if (!b.name || !b.dataBase64) return send(res, 400, { error: 'اسم الملف ومحتواه مطلوبان' });
      if (b.dataBase64.length > MAX_FILE_B64) return send(res, 413, { error: 'الملف أكبر من الحد المسموح (حوالي 9 ميجا)' });
      const id = token().slice(0, 12);
      files[id] = { id, name: String(b.name).slice(0, 200), dataBase64: b.dataBase64,
        from: 'admin', to: b.deviceId, at: now(), size: Math.floor(b.dataBase64.length * 3 / 4) };
      const cmd = { id: token().slice(0, 12), deviceId: b.deviceId, type: 'file_receive',
        payload: { fileId: id, name: files[id].name }, status: 'queued', createdAt: now(), result: null };
      db.commands.push(cmd); save();
      return send(res, 200, { ok: true, fileId: id, command: cmd });
    }
    if (req.method === 'GET' && p === '/api/admin/notifications') {
      const list = db.notifications[url.searchParams.get('deviceId')] || [];
      return send(res, 200, { notifications: list.slice(-100).reverse() });
    }
    if (req.method === 'DELETE' && p.startsWith('/api/admin/devices/')) {
      delete db.devices[p.split('/').pop()]; save();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'مسار غير معروف' });
  }

  // --- واجهات تطبيق الجهاز (agent) ---
  if (req.method === 'POST' && p === '/api/agent/register') {
    const b = await body(req);
    const pair = db.pairings[b.code];
    if (!pair || pair.used || pair.expiresAt < Date.now())
      return send(res, 400, { error: 'كود الربط غلط أو منتهي' });
    if (b.consent !== true)
      return send(res, 400, { error: 'لازم موافقة صاحب الجهاز الصريحة' });
    pair.used = true;
    const id = token().slice(0, 12);
    db.devices[id] = {
      id, token: token(), name: pair.name, model: b.model || '', android: b.android || '',
      battery: null, storageFreeGb: null, location: null, consent: true,
      registeredAt: now(), lastSeen: now(),
    };
    db.alerts.push({ at: now(), text: `تم ربط جهاز جديد: ${pair.name}` });
    save();
    return send(res, 200, { deviceId: id, deviceToken: db.devices[id].token });
  }
  if (p.startsWith('/api/agent/')) {
    const dev = deviceByToken(req);
    if (!dev) return send(res, 401, { error: 'توكن الجهاز غير صالح' });
    if (req.method === 'POST' && p === '/api/agent/heartbeat') {
      const b = await body(req);
      dev.lastSeen = now();
      if (b.battery != null) dev.battery = b.battery;
      if (b.storageFreeGb != null) dev.storageFreeGb = b.storageFreeGb;
      if (b.location) dev.location = b.location;
      if (dev.battery != null && dev.battery <= 15)
        db.alerts.push({ at: now(), text: `بطارية ${dev.name} منخفضة: ${dev.battery}%` });
      save();
      const pending = db.commands.filter((c) => c.deviceId === dev.id && c.status === 'queued');
      pending.forEach((c) => { c.status = 'sent'; c.sentAt = now(); });
      save();
      return send(res, 200, { commands: pending.map(({ id, type, payload }) => ({ id, type, payload })) });
    }
    if (req.method === 'POST' && p === '/api/agent/result') {
      const b = await body(req);
      const cmd = db.commands.find((c) => c.id === b.commandId && c.deviceId === dev.id);
      if (!cmd) return send(res, 404, { error: 'الأمر غير موجود' });
      cmd.status = b.ok ? 'done' : 'failed';
      cmd.result = b.result || null;
      cmd.finishedAt = now();
      dev.lastSeen = now();
      save();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/frame') {
      const b = await body(req);
      if (!b.dataBase64) return send(res, 400, { error: 'لا يوجد فريم' });
      const kind = b.kind === 'camera' ? 'camera' : 'screen';
      frames[dev.id + ':' + kind] = { dataBase64: b.dataBase64, width: b.width || 0, height: b.height || 0,
        screenWidth: b.screenWidth || b.width || 0, screenHeight: b.screenHeight || b.height || 0, kind, at: now() };
      dev.lastSeen = now();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/audio') {
      const b = await body(req);
      if (!b.dataBase64) return send(res, 400, { error: 'لا يوجد صوت' });
      if (!audioChunks[dev.id]) audioChunks[dev.id] = [];
      audioChunks[dev.id].push({ seq: Number(b.seq || Date.now()), dataBase64: b.dataBase64, at: now() });
      audioChunks[dev.id] = audioChunks[dev.id].slice(-40);
      dev.lastSeen = now();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/file') {
      const b = await body(req);
      if (!b.name || !b.dataBase64) return send(res, 400, { error: 'اسم الملف ومحتواه مطلوبان' });
      if (b.dataBase64.length > MAX_FILE_B64) return send(res, 413, { error: 'الملف أكبر من الحد المسموح (حوالي 9 ميجا)' });
      const id = token().slice(0, 12);
      files[id] = { id, name: String(b.name).slice(0, 200), dataBase64: b.dataBase64,
        from: dev.id, to: 'admin', at: now(), size: Math.floor(b.dataBase64.length * 3 / 4) };
      dev.lastSeen = now();
      return send(res, 200, { ok: true, fileId: id });
    }
    if (req.method === 'GET' && p.startsWith('/api/agent/file/')) {
      const f = files[p.split('/').pop()];
      if (!f || f.to !== dev.id) return send(res, 404, { error: 'الملف غير موجود لهذا الجهاز' });
      const buf = Buffer.from(f.dataBase64, 'base64');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
      return res.end(buf);
    }
    if (req.method === 'POST' && p === '/api/agent/notification') {
      const b = await body(req);
      if (!db.notifications[dev.id]) db.notifications[dev.id] = [];
      db.notifications[dev.id].push({
        app: String(b.app || '').slice(0, 100), title: String(b.title || '').slice(0, 200),
        text: String(b.text || '').slice(0, 500), at: b.at || now(),
      });
      db.notifications[dev.id] = db.notifications[dev.id].slice(-100);
      dev.lastSeen = now(); save();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/revoke') {
      // صاحب الجهاز سحب الموافقة من التطبيق نفسه
      db.alerts.push({ at: now(), text: `سحب صاحب ${dev.name} الموافقة وتم فك الربط` });
      delete db.devices[dev.id]; save();
      return send(res, 200, { ok: true });
    }
  }
  return send(res, 404, { error: 'غير موجود' });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`السيرفر شغال: http://localhost:${PORT}`));
}
module.exports = { server, COMMANDS };
