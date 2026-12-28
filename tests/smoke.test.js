// اختبار دخان: يشغّل السيرفر على منفذ مؤقت ويمر على دورة الربط والأوامر كاملة
process.env.ADMIN_PASSWORD = 'test-pass';
process.env.DATA_FILE = require('path').join(require('os').tmpdir(), 'remote-agent-test-' + Date.now() + '.json');
const { server } = require('../server/server.js');

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) failures++; };

server.listen(0, async () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  const admin = { 'Content-Type': 'application/json', 'x-admin-password': 'test-pass' };
  const post = async (path, body, headers = { 'Content-Type': 'application/json' }) => {
    const r = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  try {
    const health = await (await fetch(base + '/api/health')).json();
    check('health', health.ok === true);

    const dash = await (await fetch(base + '/')).text();
    check('arabic dashboard served', dash.includes('إدارة الأجهزة عن بُعد') && dash.includes('dir="rtl"'));

    const bad = await fetch(base + '/api/admin/devices', { headers: { 'x-admin-password': 'wrong' } });
    check('wrong admin password rejected', bad.status === 401);

    const pair = await post('/api/admin/pairing', { name: 'جهاز اختبار' }, admin);
    check('pairing code created', /^\d{6}$/.test(pair.data.code));

    const noConsent = await post('/api/agent/register', { code: pair.data.code, consent: false });
    check('register without consent rejected', noConsent.status === 400);

    const reg = await post('/api/agent/register', { code: pair.data.code, consent: true, model: 'TestPhone', android: '14' });
    check('register with consent', reg.status === 200 && !!reg.data.deviceToken);
    const devHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + reg.data.deviceToken };

    const reuse = await post('/api/agent/register', { code: pair.data.code, consent: true });
    check('pairing code single-use', reuse.status === 400);

    const cmd = await post('/api/admin/command', { deviceId: reg.data.deviceId, type: 'message', payload: { text: 'سلام' } }, admin);
    check('command queued', cmd.data.command.status === 'queued');

    const badCmd = await post('/api/admin/command', { deviceId: reg.data.deviceId, type: 'wipe_silent' }, admin);
    check('unsupported command rejected', badCmd.status === 400);

    const hb = await post('/api/agent/heartbeat', { battery: 80, storageFreeGb: 12.5 }, devHeaders);
    check('heartbeat delivers command', hb.data.commands.length === 1 && hb.data.commands[0].type === 'message');

    const result = await post('/api/agent/result', { commandId: cmd.data.command.id, ok: true, result: {} }, devHeaders);
    check('result recorded', result.status === 200);

    const list = await (await fetch(base + '/api/admin/devices', { headers: admin })).json();
    check('device listed online with battery', list.devices.length === 1 && list.devices[0].online && list.devices[0].battery === 80);
    check('device token not exposed to dashboard', !('token' in list.devices[0]));

    const revoke = await post('/api/agent/revoke', {}, devHeaders);
    check('owner can revoke consent', revoke.status === 200);
    const after = await (await fetch(base + '/api/admin/devices', { headers: admin })).json();
    check('device removed after revoke', after.devices.length === 0);
  } catch (e) {
    console.error(e); failures++;
  }
  server.close();
  console.log(failures === 0 ? 'ALL TESTS PASSED' : failures + ' FAILURES');
  process.exit(failures === 0 ? 0 : 1);
});
