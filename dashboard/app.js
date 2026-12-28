const $ = (id) => document.getElementById(id);
let password = sessionStorage.getItem('adminPassword') || '';
const headers = () => ({ 'Content-Type': 'application/json', 'x-admin-password': password });

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: headers() });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'خطأ في الاتصال');
  return data;
}

async function refresh() {
  const { devices, alerts } = await api('/api/admin/devices');
  $('devices').innerHTML = devices.length ? devices.map((d) => `
    <div class="device">
      <b>${d.name}</b> — ${d.model || ''} أندرويد ${d.android || ''}
      <span class="${d.online ? 'online' : 'offline'}">${d.online ? '● متصل' : '● غير متصل'}</span><br>
      البطارية: ${d.battery ?? '—'}% | مساحة فاضية: ${d.storageFreeGb ?? '—'} جيجا |
      آخر ظهور: ${new Date(d.lastSeen).toLocaleString('ar-EG')}<br>
      ${d.location ? `الموقع: <a target="_blank" href="https://maps.google.com/?q=${d.location.lat},${d.location.lng}">فتح الخريطة</a><br>` : ''}
      <button onclick="sendCmd('${d.id}','message')">✉️ رسالة</button>
      <button onclick="sendCmd('${d.id}','ring')">🔔 رنين</button>
      <button onclick="sendCmd('${d.id}','location')">📍 موقع</button>
      <button onclick="sendCmd('${d.id}','device_info')">ℹ️ معلومات</button>
      <button onclick="sendCmd('${d.id}','open_url')">🌐 فتح رابط</button>
      <button onclick="sendCmd('${d.id}','lock')">🔒 قفل الشاشة</button>
      <button onclick="sendCmd('${d.id}','screenshot_request')">🖼️ طلب لقطة شاشة</button>
      <button onclick="removeDevice('${d.id}')">🗑️ فك الربط</button>
    </div>`).join('') : 'لا توجد أجهزة مرتبطة بعد.';
  $('alerts').innerHTML = alerts.map((a) => `<div>${new Date(a.at).toLocaleString('ar-EG')} — ${a.text}</div>`).join('') || 'لا تنبيهات.';
  const { commands } = await api('/api/admin/commands');
  $('commands').innerHTML = commands.length ? `<table><tr><th>الأمر</th><th>الحالة</th><th>النتيجة</th><th>الوقت</th></tr>${
    commands.map((c) => `<tr><td>${c.type}</td><td>${c.status}</td><td>${c.result ? JSON.stringify(c.result) : '—'}</td><td>${new Date(c.createdAt).toLocaleString('ar-EG')}</td></tr>`).join('')}</table>` : 'لا أوامر بعد.';
}

window.sendCmd = async (deviceId, type) => {
  let payload = {};
  if (type === 'message') { const t = prompt('نص الرسالة:'); if (!t) return; payload = { text: t }; }
  if (type === 'open_url') { const u = prompt('الرابط:'); if (!u) return; payload = { url: u }; }
  if (type === 'lock' && !confirm('قفل شاشة الجهاز الآن؟')) return;
  await api('/api/admin/command', { method: 'POST', body: JSON.stringify({ deviceId, type, payload }) });
  refresh();
};
window.removeDevice = async (id) => {
  if (!confirm('فك ربط الجهاز نهائيًا؟')) return;
  await api('/api/admin/devices/' + id, { method: 'DELETE' });
  refresh();
};

$('loginBtn').onclick = async () => {
  password = $('password').value;
  try {
    await api('/api/admin/devices');
    sessionStorage.setItem('adminPassword', password);
    $('loginCard').hidden = true; $('app').hidden = false;
    refresh(); setInterval(refresh, 10000);
  } catch (e) { $('loginErr').textContent = e.message; }
};
$('pairBtn').onclick = async () => {
  const r = await api('/api/admin/pairing', { method: 'POST', body: JSON.stringify({ name: $('deviceName').value }) });
  $('pairResult').innerHTML = `كود الربط: <span class="code">${r.code}</span> (صالح ${r.expiresInMinutes} دقيقة)`;
};
if (password) { $('password').value = password; $('loginBtn').click(); }
