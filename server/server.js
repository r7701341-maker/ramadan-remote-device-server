// سيرفر ربط إدارة الأجهزة عن بُعد — Node.js بدون أي مكتبات خارجية
// التشغيل: ADMIN_PASSWORD=كلمة_سر_قوية node server/server.js
//
// أداء (إصلاح التقل):
// - التحقق من كلمة سر الأدمن (scrypt) كان بيحصل في كل طلب وبيوقف السيرفر كله
//   وراه؛ دلوقتي نتيجة التحقق الناجح بتتخزن في الذاكرة.
// - أوامر ونتائج وإطارات وصوت بتوصل بانتظار لحظي (long-poll) بدل ما التطبيق
//   يستطلع كل نص ثانية وينزّل نفس البيانات.
// - حفظ البيانات مؤجل ومضغوط الحجم، مش كتابة متزامنة للملف كله مع كل نبضة.
// - الردود الكبيرة بتتضغط gzip.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 8787;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-now';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const DASH_DIR = path.join(__dirname, '..', 'dashboard');
const VERSION = 2;

let db = { devices: {}, pairings: {}, commands: [], alerts: [], notifications: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
db.alerts = (db.alerts || []).slice(-100);
db.commands = (db.commands || []).slice(-120);

// --- حفظ مؤجل وخفيف: النتائج الكبيرة (جهات اتصال/ملفات) ما تتخزنش في الملف ---
function trimmedResult(r) {
  if (!r) return r;
  try {
    if (JSON.stringify(r).length <= 4000) return r;
  } catch (e) { return { message: r.message, error: r.error }; }
  return { message: r.message, error: r.error, fileId: r.fileId, name: r.name, path: r.path };
}
function persistData() {
  return JSON.stringify({
    ...db,
    alerts: db.alerts.slice(-100),
    commands: db.commands.slice(-120).map((c) => ({ ...c, result: trimmedResult(c.result) })),
  });
}
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, persistData(), (err) => {
      if (!err) fs.rename(tmp, DATA_FILE, () => {});
    });
  }, 1500);
  if (saveTimer.unref) saveTimer.unref();
}
process.on('SIGTERM', () => {
  try { fs.writeFileSync(DATA_FILE, persistData()); } catch (e) {}
  process.exit(0);
});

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

// --- انتظار لحظي: الطلب بيستنى على السيرفر لحد ما الحدث يحصل أو المهلة تخلص ---
const waiters = new Map(); // key -> Set<finish>
function notify(key) {
  const s = waiters.get(key);
  if (s) [...s].forEach((f) => f());
}
function waitFor(req, key, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const s = waiters.get(key);
      if (s) { s.delete(finish); if (!s.size) waiters.delete(key); }
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (timer.unref) timer.unref();
    if (!waiters.has(key)) waiters.set(key, new Set());
    waiters.get(key).add(finish);
    req.on('close', finish);
  });
}
const clampWait = (v, max = 25) => Math.max(0, Math.min(max, Number(v) || 0)) * 1000;

function send(req, res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    const gz = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(status, headers);
    return res.end(gz);
  }
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(body);
}
function body(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 16e6) { req.destroy(); resolve({}); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}
// كلمة سر الأدمن: لو اتغيّرت من التطبيق بتتحفظ مشفّرة (scrypt) في بيانات السيرفر
// وبتبقى هي المعتمدة؛ لو مفيش تغيير، كلمة سر البيئة هي اللي شغالة.
// التحقق الناجح بيتخزن (بصمة الكلمة + بصمة التخزين) عشان scrypt ما يشتغلش
// في كل طلب ويوقف السيرفر كله وراه — دي كانت أكبر سبب للتقل.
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
let authCacheKey = null;
const isAdmin = (req) => {
  const given = req.headers['x-admin-password'] || '';
  if (!db.adminPasswordHash) return given === ADMIN_PASSWORD;
  const key = crypto.createHash('sha256').update(given).digest('hex') + '|' + db.adminPasswordHash;
  if (authCacheKey === key) return true;
  const ok = verifyPassword(given, db.adminPasswordHash);
  if (ok) authCacheKey = key;
  return ok;
};
function deviceByToken(req) {
  const t = (req.headers['authorization'] || '').replace('Bearer ', '');
  return Object.values(db.devices).find((d) => d.token === t) || null;
}
function publicDevice(d) {
  const { token: _t, lastBatteryAlertAt: _b, ...rest } = d;
  rest.online = Date.now() - new Date(d.lastSeen || 0).getTime() < 90000;
  return rest;
}
function pushAlert(text) {
  db.alerts.push({ at: now(), text });
  db.alerts = db.alerts.slice(-100);
}
function queueCommand(deviceId, type, payload) {
  const cmd = { id: token().slice(0, 12), deviceId, type, payload: payload || {}, status: 'queued', createdAt: now(), result: null };
  db.commands.push(cmd);
  db.commands = db.commands.slice(-120);
  save();
  notify('cmd:' + deviceId); // الجهاز المستني في نبضة لحظية يستلم فورًا
  return cmd;
}
function capFiles() {
  const ids = Object.keys(files);
  if (ids.length <= 30) return;
  ids.sort((a, b) => String(files[a].at).localeCompare(String(files[b].at)));
  ids.slice(0, ids.length - 30).forEach((id) => delete files[id]);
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
    } catch (e) { return send(req, res, 404, { error: 'غير موجود' }); }
  }
  if (p === '/api/health') return send(req, res, 200, { ok: true, time: now(), version: VERSION });

  // --- تعيين كلمة سر الإدارة أول مرة (من صاحب البرنامج نفسه) ---
  // الباب ده مفتوح بس لو لسه ما اتعينتش كلمة سر من صاحب البرنامج.
  // أول تعيين بيقفله نهائيًا، وبعدها التغيير بكلمة السر الحالية بس.
  // لحد ما يتعيّن، الدخول الحالي يفضل شغال زي ما هو.
  if (req.method === 'GET' && p === '/api/setup/status')
    return send(req, res, 200, { needsSetup: !db.passwordSetByOwner });
  if (req.method === 'POST' && p === '/api/setup/password') {
    if (db.passwordSetByOwner)
      return send(req, res, 403, { error: 'كلمة السر اتعيّنت قبل كده، التغيير من الإعدادات بكلمة السر الحالية' });
    const b = await body(req);
    const np = String(b.newPassword || '');
    if (np.length < 6) return send(req, res, 400, { error: 'كلمة السر لازم تكون 6 حروف أو أرقام على الأقل' });
    db.adminPasswordHash = hashPassword(np);
    db.passwordSetByOwner = true;
    authCacheKey = null;
    save();
    return send(req, res, 200, { ok: true, message: 'اتعيّنت كلمة سرك، هي دي المعتمدة من دلوقتي' });
  }

  // --- واجهات المدير (لوحة التحكم) ---
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return send(req, res, 401, { error: 'كلمة سر المدير غلط' });
    if (req.method === 'POST' && p === '/api/admin/change-password') {
      const b = await body(req);
      const np = String(b.newPassword || '');
      if (np.length < 6) return send(req, res, 400, { error: 'كلمة السر الجديدة لازم تكون 6 حروف أو أرقام على الأقل' });
      db.adminPasswordHash = hashPassword(np);
      db.passwordSetByOwner = true;
      authCacheKey = null;
      save();
      return send(req, res, 200, { ok: true, message: 'اتغيّرت كلمة السر، الجديدة هي اللي شغالة من دلوقتي' });
    }
    if (req.method === 'GET' && p === '/api/admin/devices')
      return send(req, res, 200, { devices: Object.values(db.devices).map(publicDevice), alerts: db.alerts.slice(-50).reverse() });
    if (req.method === 'POST' && p === '/api/admin/pairing') {
      const b = await body(req);
      const c = code();
      db.pairings[c] = { name: b.name || 'جهاز جديد', createdAt: now(), expiresAt: Date.now() + 15 * 60 * 1000, used: false };
      save();
      return send(req, res, 200, { code: c, expiresInMinutes: 15 });
    }
    if (req.method === 'POST' && p === '/api/admin/command') {
      const b = await body(req);
      const dev = db.devices[b.deviceId];
      if (!dev) return send(req, res, 404, { error: 'الجهاز غير موجود' });
      if (!COMMANDS.includes(b.type)) return send(req, res, 400, { error: 'أمر غير مدعوم', supported: COMMANDS });
      return send(req, res, 200, { command: queueCommand(b.deviceId, b.type, b.payload) });
    }
    // أمر واحد بنتيجته كاملة، مع انتظار لحظي لحد ما يخلص (?wait=25)
    if (req.method === 'GET' && p.startsWith('/api/admin/command/')) {
      const id = p.split('/').pop();
      const deadline = Date.now() + clampWait(url.searchParams.get('wait'));
      for (;;) {
        const cmd = db.commands.find((c) => c.id === id);
        if (!cmd) return send(req, res, 404, { error: 'الأمر غير موجود' });
        if (cmd.status === 'done' || cmd.status === 'failed' || Date.now() >= deadline)
          return send(req, res, 200, { command: cmd });
        await waitFor(req, 'result:' + id, deadline - Date.now());
        if (res.destroyed) return;
      }
    }
    // سجل الأوامر من غير النتائج الكبيرة (القوائم) عشان الرد يفضل خفيف
    if (req.method === 'GET' && p === '/api/admin/commands')
      return send(req, res, 200, {
        commands: db.commands.slice(-100).reverse().map((c) => ({
          ...c,
          result: c.result ? { message: c.result.message, error: c.result.error } : null,
        })),
      });
    // إطار شاشة/كاميرا: لو معاك نفس الإطار (?after=) استنى الجديد لحظيًا
    if (req.method === 'GET' && p === '/api/admin/frame') {
      const kind = url.searchParams.get('kind') || 'screen';
      const key = url.searchParams.get('deviceId') + ':' + kind;
      const after = url.searchParams.get('after') || '';
      const deadline = Date.now() + clampWait(url.searchParams.get('wait'), 10);
      for (;;) {
        const f = frames[key];
        if (f && f.at !== after) return send(req, res, 200, f);
        if (Date.now() >= deadline) {
          if (f) return send(req, res, 200, { unchanged: true, at: f.at, kind });
          return send(req, res, 404, { error: 'لا توجد لقطة بعد — فعّل رؤية الشاشة على الجهاز واطلب لقطة أو بثًا' });
        }
        await waitFor(req, 'frame:' + key, deadline - Date.now());
        if (res.destroyed) return;
      }
    }
    if (req.method === 'GET' && p === '/api/admin/audio') {
      const deviceId = url.searchParams.get('deviceId');
      const after = Number(url.searchParams.get('after') || 0);
      const deadline = Date.now() + clampWait(url.searchParams.get('wait'), 10);
      for (;;) {
        const list = (audioChunks[deviceId] || []).filter((c) => c.seq > after);
        if (list.length || Date.now() >= deadline)
          return send(req, res, 200, { chunks: list.slice(-40), sampleRate: 16000 });
        await waitFor(req, 'audio:' + deviceId, deadline - Date.now());
        if (res.destroyed) return;
      }
    }
    if (req.method === 'GET' && p === '/api/admin/files')
      return send(req, res, 200, { files: Object.values(files).map(({ dataBase64, ...r }) => r).reverse() });
    if (req.method === 'GET' && p.startsWith('/api/admin/file/')) {
      const f = files[p.split('/').pop()];
      if (!f) return send(req, res, 404, { error: 'الملف غير موجود أو انتهت جلسته' });
      const buf = Buffer.from(f.dataBase64, 'base64');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(f.name)}"` });
      return res.end(buf);
    }
    if (req.method === 'POST' && p === '/api/admin/file-upload') {
      const b = await body(req);
      const dev = db.devices[b.deviceId];
      if (!dev) return send(req, res, 404, { error: 'الجهاز غير موجود' });
      if (!b.name || !b.dataBase64) return send(req, res, 400, { error: 'اسم الملف ومحتواه مطلوبان' });
      if (b.dataBase64.length > MAX_FILE_B64) return send(req, res, 413, { error: 'الملف أكبر من الحد المسموح (حوالي 9 ميجا)' });
      const id = token().slice(0, 12);
      files[id] = { id, name: String(b.name).slice(0, 200), dataBase64: b.dataBase64,
        from: 'admin', to: b.deviceId, at: now(), size: Math.floor(b.dataBase64.length * 3 / 4) };
      capFiles();
      const cmd = queueCommand(b.deviceId, 'file_receive', { fileId: id, name: files[id].name });
      return send(req, res, 200, { ok: true, fileId: id, command: cmd });
    }
    if (req.method === 'GET' && p === '/api/admin/notifications') {
      const list = db.notifications[url.searchParams.get('deviceId')] || [];
      return send(req, res, 200, { notifications: list.slice(-100).reverse() });
    }
    if (req.method === 'DELETE' && p.startsWith('/api/admin/devices/')) {
      delete db.devices[p.split('/').pop()]; save();
      return send(req, res, 200, { ok: true });
    }
    return send(req, res, 404, { error: 'مسار غير معروف' });
  }

  // --- واجهات تطبيق الجهاز (agent) ---
  if (req.method === 'POST' && p === '/api/agent/register') {
    const b = await body(req);
    const pair = db.pairings[b.code];
    if (!pair || pair.used || pair.expiresAt < Date.now())
      return send(req, res, 400, { error: 'كود الربط غلط أو منتهي' });
    if (b.consent !== true)
      return send(req, res, 400, { error: 'لازم موافقة صاحب الجهاز الصريحة' });
    pair.used = true;
    const id = token().slice(0, 12);
    db.devices[id] = {
      id, token: token(), name: pair.name, model: b.model || '', android: b.android || '',
      battery: null, storageFreeGb: null, location: null, consent: true,
      registeredAt: now(), lastSeen: now(),
    };
    pushAlert(`تم ربط جهاز جديد: ${pair.name}`);
    save();
    return send(req, res, 200, { deviceId: id, deviceToken: db.devices[id].token });
  }
  if (p.startsWith('/api/agent/')) {
    const dev = deviceByToken(req);
    if (!dev) return send(req, res, 401, { error: 'توكن الجهاز غير صالح' });
    if (req.method === 'POST' && p === '/api/agent/heartbeat') {
      const b = await body(req);
      dev.lastSeen = now();
      if (b.battery != null) dev.battery = b.battery;
      if (b.storageFreeGb != null) dev.storageFreeGb = b.storageFreeGb;
      if (b.location) dev.location = b.location;
      if (dev.battery != null && dev.battery <= 15 &&
          Date.now() - (dev.lastBatteryAlertAt || 0) > 3600000) {
        dev.lastBatteryAlertAt = Date.now();
        pushAlert(`بطارية ${dev.name} منخفضة: ${dev.battery}%`);
      }
      // انتظار لحظي: النبضة بتفضل مفتوحة لحد ما ييجي أمر أو المهلة تخلص،
      // فالأمر يوصل للجهاز في ساعتها بدل ما يستنى النبضة الجاية.
      const deadline = Date.now() + clampWait(b.wait);
      for (;;) {
        if (!db.devices[dev.id]) return send(req, res, 401, { error: 'توكن الجهاز غير صالح' });
        const pending = db.commands.filter((c) => c.deviceId === dev.id && c.status === 'queued');
        if (pending.length || Date.now() >= deadline) {
          pending.forEach((c) => { c.status = 'sent'; c.sentAt = now(); });
          dev.lastSeen = now();
          save();
          return send(req, res, 200, { commands: pending.map(({ id, type, payload }) => ({ id, type, payload })) });
        }
        await waitFor(req, 'cmd:' + dev.id, deadline - Date.now());
        if (res.destroyed) return;
      }
    }
    if (req.method === 'POST' && p === '/api/agent/result') {
      const b = await body(req);
      const cmd = db.commands.find((c) => c.id === b.commandId && c.deviceId === dev.id);
      if (!cmd) return send(req, res, 404, { error: 'الأمر غير موجود' });
      cmd.status = b.ok ? 'done' : 'failed';
      cmd.result = b.result || null;
      cmd.finishedAt = now();
      dev.lastSeen = now();
      if (cmd.type === 'stop_agent' && b.ok) {
        pushAlert(`تم إيقاف الإدارة على ${dev.name} وفك ارتباطه`);
        delete db.devices[dev.id];
      }
      save();
      notify('result:' + cmd.id);
      return send(req, res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/frame') {
      const b = await body(req);
      if (!b.dataBase64) return send(req, res, 400, { error: 'لا يوجد فريم' });
      const kind = b.kind === 'camera' ? 'camera' : 'screen';
      frames[dev.id + ':' + kind] = { dataBase64: b.dataBase64, width: b.width || 0, height: b.height || 0,
        screenWidth: b.screenWidth || b.width || 0, screenHeight: b.screenHeight || b.height || 0, kind, at: now() };
      dev.lastSeen = now();
      notify('frame:' + dev.id + ':' + kind);
      return send(req, res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/audio') {
      const b = await body(req);
      if (!b.dataBase64) return send(req, res, 400, { error: 'لا يوجد صوت' });
      if (!audioChunks[dev.id]) audioChunks[dev.id] = [];
      audioChunks[dev.id].push({ seq: Number(b.seq || Date.now()), dataBase64: b.dataBase64, at: now() });
      audioChunks[dev.id] = audioChunks[dev.id].slice(-60);
      dev.lastSeen = now();
      notify('audio:' + dev.id);
      return send(req, res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/file') {
      const b = await body(req);
      if (!b.name || !b.dataBase64) return send(req, res, 400, { error: 'اسم الملف ومحتواه مطلوبان' });
      if (b.dataBase64.length > MAX_FILE_B64) return send(req, res, 413, { error: 'الملف أكبر من الحد المسموح (حوالي 9 ميجا)' });
      const id = token().slice(0, 12);
      files[id] = { id, name: String(b.name).slice(0, 200), dataBase64: b.dataBase64,
        from: dev.id, to: 'admin', at: now(), size: Math.floor(b.dataBase64.length * 3 / 4) };
      capFiles();
      dev.lastSeen = now();
      return send(req, res, 200, { ok: true, fileId: id });
    }
    if (req.method === 'GET' && p.startsWith('/api/agent/file/')) {
      const f = files[p.split('/').pop()];
      if (!f || f.to !== dev.id) return send(req, res, 404, { error: 'الملف غير موجود لهذا الجهاز' });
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
      return send(req, res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/agent/revoke') {
      // صاحب الجهاز سحب الموافقة من التطبيق نفسه
      pushAlert(`سحب صاحب ${dev.name} الموافقة وتم فك الربط`);
      delete db.devices[dev.id]; save();
      return send(req, res, 200, { ok: true });
    }
  }
  return send(req, res, 404, { error: 'غير موجود' });
});
// اتصالات ثابتة أطول: التطبيق يعيد استخدام نفس الاتصال بدل مصافحة TLS كل مرة
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

if (require.main === module) {
  server.listen(PORT, () => console.log(`السيرفر شغال: http://localhost:${PORT}`));
}
module.exports = { server, COMMANDS };
