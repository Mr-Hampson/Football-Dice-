// End-to-end test of the main flow: a tablet is set up with its number, a
// teacher starts a lesson, a pupil joins with the code and their name, the
// teacher sends a link, asks for a retyped name, and ends the lesson.
// Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createApp } from '../src/server.js';
import { normaliseDomain, domainMatches, normaliseLink } from '../src/domains.js';
import { normalisePupilName } from '../src/names.js';
import { normaliseTabletNumber } from '../src/store.js';

// Collects every message so a test can wait for one that already arrived.
function inbox(ws) {
  const messages = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.predicate(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  return {
    next(predicate, timeoutMs = 3000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for: ' + predicate.toString())), timeoutMs);
        waiters.push({ predicate, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
    },
    // Like next(), but also matches the most recent message already received.
    latest(predicate, timeoutMs) {
      const last = [...messages].reverse().find(predicate);
      return last ? Promise.resolve(last) : this.next(predicate, timeoutMs);
    },
  };
}

test('helpers', () => {
  assert.equal(normaliseDomain('https://www.BBC.co.uk/bitesize?x=1'), 'bbc.co.uk');
  assert.equal(domainMatches('notbbc.co.uk', ['bbc.co.uk']), null);
  assert.equal(normaliseLink('javascript:alert(1)'), null);
  assert.equal(normalisePupilName('  amy   k. '), 'Amy K');
  assert.equal(normalisePupilName('Mary-Jane o'), 'Mary-Jane O');
  assert.equal(normalisePupilName('Seán Ó'), 'Seán Ó');
  assert.equal(normalisePupilName('Amy'), null); // no initial
  assert.equal(normalisePupilName('Amy Kerr'), null); // full surname
  assert.equal(normalisePupilName('x1 k'), null);
  assert.equal(normaliseTabletNumber('07'), '7');
  assert.equal(normaliseTabletNumber('a 12'), 'A12');
  assert.equal(normaliseTabletNumber('!!'), null);
});

test('set up tablets, join a lesson, send a link, rename, end', async (t) => {
  const { server } = createApp({ password: 'secret', log: () => {} });
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const wsBase = base.replace('http', 'ws');
  const sockets = [];
  t.after(() => {
    for (const ws of sockets) ws.terminate();
    server.close();
  });

  const call = async (method, path, body, cookie) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json(), res };
  };

  // Teacher API is protected.
  assert.equal((await call('POST', '/api/login', { password: 'nope' })).status, 401);
  assert.equal((await call('GET', '/api/lessons')).status, 401);
  const login = await call('POST', '/api/login', { password: 'secret' });
  const cookie = login.res.headers.get('set-cookie').split(';')[0];

  // Set up two tablets with one setup code.
  assert.equal((await call('POST', '/api/device/enrol', { code: 'WRONG', number: '1' })).status, 400);
  const { code: setupCode } = (await call('POST', '/api/tablets/setup-code', null, cookie)).data;
  const t7 = (await call('POST', '/api/device/enrol', { code: setupCode, number: '07' })).data;
  const t8 = (await call('POST', '/api/device/enrol', { code: setupCode, number: '8' })).data;
  assert.equal(t7.number, '7');

  const connectTablet = async (token) => {
    const ws = new WebSocket(`${wsBase}/ws/device`, { headers: { Authorization: `Bearer ${token}` } });
    sockets.push(ws);
    const box = inbox(ws);
    await new Promise((r) => ws.on('open', r));
    return { ws, box, send: (m) => ws.send(JSON.stringify(m)) };
  };

  // Unknown tablets cannot connect.
  const bad = new WebSocket(`${wsBase}/ws/device`, { headers: { Authorization: 'Bearer wrong' } });
  await new Promise((resolve) => bad.on('error', resolve));

  const teacher = new WebSocket(`${wsBase}/ws/teacher`, { headers: { Cookie: cookie } });
  sockets.push(teacher);
  const tbox = inbox(teacher);
  await new Promise((r) => teacher.on('open', r));

  const tab7 = await connectTablet(t7.token);
  const tab8 = await connectTablet(t8.token);
  assert.equal((await tab7.box.latest((m) => m.type === 'welcome')).tabletNumber, '7');

  // Start a lesson and watch it.
  const { id: lessonId, joinCode } = (await call('POST', '/api/lessons', { title: 'S2 Computing', allowedDomains: ['bbc.co.uk'] }, cookie)).data;
  assert.match(joinCode, /^[A-Z0-9]{4}$/);
  teacher.send(JSON.stringify({ type: 'watch', lessonId }));
  let snap = await tbox.next((m) => m.type === 'lessonState' && m.lesson && m.unjoinedTablets.length === 2);
  assert.deepEqual(snap.unjoinedTablets, ['7', '8']);

  // Wrong code and badly formed names are rejected.
  tab7.send({ type: 'join', code: 'ZZZZ', name: 'Amy K' });
  assert.match((await tab7.box.next((m) => m.type === 'joinError')).error, /not recognised/);
  tab7.send({ type: 'join', code: joinCode, name: 'Amy' });
  assert.match((await tab7.box.next((m) => m.type === 'joinError')).error, /first letter of your surname/);

  // Two pupils join, one with a duplicate name.
  tab7.send({ type: 'join', code: joinCode.toLowerCase(), name: 'amy k' });
  const joined = await tab7.box.next((m) => m.type === 'lesson' && m.active);
  assert.equal(joined.name, 'Amy K');
  assert.deepEqual(joined.allowedDomains, ['bbc.co.uk']);
  tab8.send({ type: 'join', code: joinCode, name: 'Amy K' });
  await tab8.box.next((m) => m.type === 'lesson' && m.active);

  snap = await tbox.next((m) => m.type === 'lessonState' && m.pupils && m.pupils.length === 2 && m.unjoinedTablets.length === 0);
  assert.ok(snap.pupils.every((p) => p.duplicateName));
  const id7 = snap.pupils.find((p) => p.tabletNumber === '7').id;
  const id8 = snap.pupils.find((p) => p.tabletNumber === '8').id;

  // Status from the tablet shows on the dashboard.
  tab7.send({ type: 'status', state: 'off', appLabel: 'Silk', domain: 'www.youtube.com', screenOn: true, perms: { usage: true, website: true } });
  snap = await tbox.next((m) => m.type === 'lessonState' && m.pupils.find((p) => p.id === id7).status === 'off');
  assert.equal(snap.pupils.find((p) => p.id === id7).domain, 'youtube.com');

  // Teacher asks tablet 8 to retype its name.
  const asked = tab8.box.next((m) => m.type === 'lesson' && m.nameRequested === true);
  await call('POST', `/api/lessons/${lessonId}/rename-requests`, { tabletIds: [id8] }, cookie);
  await asked;
  tab8.send({ type: 'rename', name: 'Ben M' });
  await tab8.box.next((m) => m.type === 'lesson' && m.name === 'Ben M' && !m.nameRequested);
  snap = await tbox.next((m) => m.type === 'lessonState' && m.pupils.some((p) => p.name === 'Ben M'));
  assert.ok(snap.pupils.every((p) => !p.duplicateName));

  // A link to one pupil only; its site joins the allowed list.
  const linkMsg = tab7.box.next((m) => m.type === 'link');
  await call('POST', `/api/lessons/${lessonId}/links`, { url: 'https://classroom.google.com/c/abc', tabletIds: [id7] }, cookie);
  const link = await linkMsg;
  tab7.send({ type: 'linkAck', id: link.id, stage: 'delivered' });
  tab7.send({ type: 'linkAck', id: link.id, stage: 'opened' });
  snap = await tbox.next((m) => m.type === 'lessonState' && m.pupils.find((p) => p.id === id7).links[link.id] === 'opened');
  assert.ok(snap.lesson.allowedDomains.includes('classroom.google.com'));
  assert.equal(snap.pupils.find((p) => p.id === id8).links[link.id], undefined);

  // Removing a pupil sends their tablet back to the join screen.
  const removed = tab8.box.next((m) => m.type === 'lesson' && !m.active);
  await call('POST', `/api/lessons/${lessonId}/remove`, { tabletIds: [id8] }, cookie);
  await removed;
  snap = await tbox.next((m) => m.type === 'lessonState' && m.unjoinedTablets.includes('8'));
  assert.equal(snap.pupils.length, 1);

  // Ending the lesson releases every tablet and forgets names.
  const ended = tab7.box.next((m) => m.type === 'lesson' && !m.active);
  await call('POST', `/api/lessons/${lessonId}/end`, null, cookie);
  await ended;
  snap = await tbox.next((m) => m.type === 'lessonState' && !m.lesson);
  assert.equal(snap.ended, true);
  assert.deepEqual(snap.unjoinedTablets, ['7', '8']);
  assert.equal((await call('GET', '/api/lessons', null, cookie)).data.lessons.length, 0);
});

test('lessons end automatically after the time limit', async () => {
  const { hub, server } = createApp({ password: 'x', log: () => {} });
  const lesson = hub.startLesson(hub.store.listSchools()[0].id, { title: 'Test' });
  hub.endExpiredLessons(lesson.endsAt + 1);
  assert.equal(hub.listLessons(lesson.schoolId).length, 0);
  server.close();
});

test('behind a proxy, wrong passwords only lock out the person typing them', async (t) => {
  const { server } = createApp({ password: 'right', trustProxy: true, log: () => {} });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  const login = (password, ip) => fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `1.2.3.4, ${ip}` },
    body: JSON.stringify({ password }),
  }).then((r) => r.status);

  for (let i = 0; i < 10; i++) assert.equal(await login('wrong', '10.0.0.1'), 401);
  assert.equal(await login('right', '10.0.0.1'), 429); // this person is locked out
  assert.equal(await login('right', '10.0.0.2'), 200); // other teachers are not
});

test('/app forwards tablets to the newest app download', async (t) => {
  const { server } = createApp({ password: 'x', log: () => {} });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const res = await fetch(`http://localhost:${server.address().port}/app`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /releases\/latest\/download\/classroom-hub\.apk$/);
});

test('messages pop up on tablets, and screens freeze and thaw', async (t) => {
  const { server, hub, store } = createApp({ password: 'x', releasesApi: null, log: () => {} });
  await new Promise((r) => server.listen(0, r));
  const wsBase = `ws://localhost:${server.address().port}`;
  const sockets = [];
  t.after(() => { for (const ws of sockets) ws.terminate(); server.close(); });

  const { code } = store.createSetupCode(store.listSchools()[0].id);
  const { token, tablet } = store.enrolTablet(code, '3');
  const ws = new WebSocket(`${wsBase}/ws/device`, { headers: { Authorization: `Bearer ${token}` } });
  sockets.push(ws);
  const box = inbox(ws);
  await new Promise((r) => ws.on('open', r));

  const lesson = hub.startLesson(hub.store.listSchools()[0].id, { title: 'Test' });
  ws.send(JSON.stringify({ type: 'join', code: lesson.joinCode, name: 'Amy K' }));
  await box.next((m) => m.type === 'lesson' && m.active);

  // Message: delivered, then seen when the pupil presses OK.
  const got = box.next((m) => m.type === 'message');
  assert.throws(() => hub.sendMessage(lesson.id, { text: '   ' }), /Type a message/);
  const msg = hub.sendMessage(lesson.id, { text: 'Back on task, please' });
  assert.equal((await got).text, 'Back on task, please');
  ws.send(JSON.stringify({ type: 'messageAck', id: msg.id, stage: 'delivered' }));
  ws.send(JSON.stringify({ type: 'messageAck', id: msg.id, stage: 'seen' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hub.lessonState(lesson.id, lesson.schoolId).pupils[0].messages[msg.id], 'seen');

  // Freeze: the tablet is told how long is left; unfreeze clears it.
  const frozen = box.next((m) => m.type === 'lesson' && m.freeze);
  hub.freeze(lesson.id, { text: 'Eyes on me' });
  const f = (await frozen).freeze;
  assert.equal(f.text, 'Eyes on me');
  assert.ok(f.remainingMs > 4.9 * 60_000 && f.remainingMs <= 5 * 60_000);
  assert.ok(hub.lessonState(lesson.id, lesson.schoolId).pupils[0].frozen);
  const thawed = box.next((m) => m.type === 'lesson' && m.active && !m.freeze);
  hub.unfreeze(lesson.id);
  await thawed;

  // A freeze always ends on its own.
  hub.freeze(lesson.id, { minutes: 1 });
  const expired = box.next((m) => m.type === 'lesson' && m.active && !m.freeze);
  hub.endExpiredLessons(Date.now() + 61_000);
  await expired;
  assert.equal(hub.lessonState(lesson.id, lesson.schoolId).pupils[0].frozen, null);
  assert.equal(tablet.number, '3');
});

test('help requests, needs-attention, tablet health and tablet settings', async (t) => {
  const deviceConfig = { urlBarIds: ['com.amazon.cloud9:id/new_bar'], urlHints: ['url'] };
  const { server, hub, store } = createApp({ password: 'x', releasesApi: null, deviceConfig, log: () => {} });
  await new Promise((r) => server.listen(0, r));
  const wsBase = `ws://localhost:${server.address().port}`;
  const sockets = [];
  t.after(() => { for (const ws of sockets) ws.terminate(); server.close(); });

  const { code } = store.createSetupCode(store.listSchools()[0].id);
  const { token, tablet } = store.enrolTablet(code, '5');
  const ws = new WebSocket(`${wsBase}/ws/device`, { headers: { Authorization: `Bearer ${token}` } });
  sockets.push(ws);
  const box = inbox(ws);
  await new Promise((r) => ws.on('open', r));

  // Settings arrive as soon as the tablet connects.
  const cfg = await box.latest((m) => m.type === 'config');
  assert.deepEqual(cfg.urlBarIds, ['com.amazon.cloud9:id/new_bar']);

  // Health is recorded even outside a lesson; problems are flagged.
  ws.send(JSON.stringify({ type: 'status', state: 'paused', perms: { usage: true, website: false }, battery: 12, appVersion: '0.1.9' }));
  await new Promise((r) => setTimeout(r, 100));
  const [row] = hub.tabletsOverview(tablet.schoolId, 13);
  assert.equal(row.number, '5');
  assert.ok(row.problems.includes('Website check is off'));
  assert.ok(row.problems.includes('Battery low (12%)'));
  assert.ok(row.problems.includes('App needs updating'));

  const lesson = hub.startLesson(hub.store.listSchools()[0].id, { title: 'Test', allowedDomains: ['bbc.co.uk'] });
  ws.send(JSON.stringify({ type: 'join', code: lesson.joinCode, name: 'Amy K' }));
  await box.next((m) => m.type === 'lesson' && m.active);

  // "I need help": shows on the card until the teacher clears it.
  const asked = box.next((m) => m.type === 'lesson' && m.helpRequested === true);
  ws.send(JSON.stringify({ type: 'help', on: true }));
  await asked;
  let view = hub.lessonState(lesson.id, lesson.schoolId).pupils[0];
  assert.ok(view.helpRequested && view.needsAttention);
  const cleared = box.next((m) => m.type === 'lesson' && m.helpRequested === false);
  hub.clearHelp(lesson.id);
  await cleared;

  // Off task for over 2 minutes = needs attention.
  ws.send(JSON.stringify({ type: 'status', state: 'off', appLabel: 'Silk', domain: 'youtube.com', screenOn: true, perms: { usage: true, website: true } }));
  await new Promise((r) => setTimeout(r, 100));
  view = hub.lessonState(lesson.id, lesson.schoolId).pupils[0];
  assert.equal(view.needsAttention, false);
  hub.live.get(tablet.id).offSince -= 3 * 60 * 1000; // pretend it has been 3 minutes
  view = hub.lessonState(lesson.id, lesson.schoolId).pupils[0];
  assert.ok(view.offForMs >= 3 * 60 * 1000 && view.needsAttention);
  // Back on task resets the clock.
  ws.send(JSON.stringify({ type: 'status', state: 'on', appLabel: 'Silk', matched: 'bbc.co.uk', screenOn: true, perms: { usage: true, website: true } }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hub.lessonState(lesson.id, lesson.schoolId).pupils[0].needsAttention, false);
});

test('audit log entries are deleted after the retention period', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-audit-'));
  const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'audit.log'), `${JSON.stringify({ at: old, action: 'old' })}\n${JSON.stringify({ at: new Date().toISOString(), action: 'new' })}\n`);
  const { server } = createApp({ password: 'x', dataDir: dir, auditRetentionDays: 120, log: () => {} });
  const lines = fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).action);
  assert.deepEqual(lines, ['new']);
  server.close();
});

test('audit log is encrypted on disk when AUDIT_KEY is set', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-enc-'));
  const { server, hub } = createApp({ password: 'x', dataDir: dir, auditKey: 'test-key', log: () => {} });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const lesson = hub.startLesson(hub.store.listSchools()[0].id, { title: 'Secret lesson title' });
  const raw = fs.readFileSync(path.join(dir, 'audit.log'), 'utf8');
  assert.ok(raw.startsWith('enc1:'));
  assert.ok(!raw.includes('Secret lesson title'));
  // Still readable through the dashboard.
  const base = `http://localhost:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'x' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { entries } = await (await fetch(`${base}/api/audit`, { headers: { Cookie: cookie } })).json();
  assert.ok(entries.some((e) => e.title === 'Secret lesson title' && e.lessonId === lesson.id));
});

test('dashboard can be limited to the school network; tablets are not', async (t) => {
  const { server, store } = createApp({ password: 'x', trustProxy: true, teacherAllowedIps: '203.0.113.7,198.51.100.0/24', cookieSecure: true, log: () => {} });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  const login = (ip) => fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ password: 'x' }),
  });
  assert.equal((await login('8.8.8.8')).status, 403);
  assert.equal((await login('203.0.113.7')).status, 200);
  const inRange = await login('198.51.100.42');
  assert.equal(inRange.status, 200);
  assert.match(inRange.headers.get('strict-transport-security'), /max-age/);
  // Tablets set up from anywhere (e.g. the public Wi-Fi).
  const { code } = store.createSetupCode(store.listSchools()[0].id);
  const enrol = await fetch(`${base}/api/device/enrol`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '8.8.8.8' }, body: JSON.stringify({ code, number: '1' }),
  });
  assert.equal(enrol.status, 200);
});

test('tablet last-seen times survive a hub restart', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-seen-'));
  const first = createApp({ password: 'x', dataDir: dir, log: () => {} });
  const { code } = first.store.createSetupCode(first.store.listSchools()[0].id);
  const a = first.store.enrolTablet(code, '1').tablet;
  const b = first.store.enrolTablet(code, '2').tablet;
  first.hub.markSeen(a.id, true);
  const seenAt = first.hub.lastSeen.get(a.id);
  first.server.close();
  // Tablet 2 was set up but never connected before the restart.
  first.store.getTablet(b.id).enrolledAt = Date.now() - 10 * 24 * 60 * 60 * 1000;
  first.store.save();

  const second = createApp({ password: 'x', dataDir: dir, log: () => {} });
  const rows = Object.fromEntries(second.hub.tabletsOverview().map((t) => [t.number, t]));
  assert.equal(rows['1'].lastSeen, seenAt);
  assert.deepEqual(rows['1'].problems, []);
  // Unknown is shown as unknown, not flagged as "not seen for 3+ days".
  assert.equal(rows['2'].lastSeen, null);
  assert.equal(rows['2'].seenUnknown, true);
  assert.deepEqual(rows['2'].problems, []);
  second.server.close();
});

test('saved lesson setups and tablet notes survive a restart', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-setups-'));
  const first = createApp({ password: 'x', dataDir: dir, log: () => {} });
  await new Promise((r) => first.server.listen(0, r));
  const base = `http://localhost:${first.server.address().port}`;
  const call = async (method, p, body, cookie) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json(), res };
  };

  // Teachers only.
  assert.equal((await call('GET', '/api/lesson-setups')).status, 401);
  const cookie = (await call('POST', '/api/login', { password: 'x' })).res.headers.get('set-cookie').split(';')[0];

  // A setup needs a name and at least one valid site; bad sites are dropped.
  assert.equal((await call('POST', '/api/lesson-setups', { title: ' ', allowedDomains: ['bbc.co.uk'] }, cookie)).status, 400);
  assert.equal((await call('POST', '/api/lesson-setups', { title: 'S3 Science', allowedDomains: ['not a site'] }, cookie)).status, 400);
  const saved = await call('POST', '/api/lesson-setups',
    { title: 'S3  Science', allowedDomains: ['https://teams.microsoft.com/x', 'hashtag-learning.co.uk', 'nope'] }, cookie);
  assert.equal(saved.status, 201);
  assert.equal(saved.data.setup.title, 'S3 Science');
  assert.deepEqual(saved.data.setup.allowedDomains, ['teams.microsoft.com', 'hashtag-learning.co.uk']);
  // Same name (any case) replaces it rather than adding a second.
  await call('POST', '/api/lesson-setups', { title: 's3 science', allowedDomains: ['bbc.co.uk'] }, cookie);
  await call('POST', '/api/lesson-setups', { title: 'Art', allowedDomains: ['tate.org.uk'] }, cookie);
  let list = (await call('GET', '/api/lesson-setups', null, cookie)).data.setups;
  assert.deepEqual(list.map((s) => s.title), ['Art', 's3 science']);
  assert.equal(list[1].id, saved.data.setup.id);

  // Notes on tablets: trimmed, length-limited, and cleared when empty.
  const { code } = first.store.createSetupCode(first.store.listSchools()[0].id);
  const tab = first.store.enrolTablet(code, '17').tablet;
  first.store.getTablet(tab.id).enrolledAt = Date.now() - 10 * 24 * 60 * 60 * 1000;
  first.store.recordSeen(tab.id, Date.now() - 5 * 24 * 60 * 60 * 1000, true);
  first.hub.lastSeen.set(tab.id, Date.now() - 5 * 24 * 60 * 60 * 1000);
  assert.deepEqual(first.hub.tabletsOverview().find((x) => x.number === '17').problems, ['Not seen for 3+ days']);
  assert.equal((await call('PUT', `/api/tablets/${tab.id}/note`, { note: 'x' }, null)).status, 401);
  assert.equal((await call('PUT', '/api/tablets/0000000000000000/note', { note: 'x' }, cookie)).status, 404);
  const noted = await call('PUT', `/api/tablets/${tab.id}/note`, { note: `  Away   for repair ${'!'.repeat(200)}` }, cookie);
  assert.equal(noted.data.note.length, 80);
  assert.match(noted.data.note, /^Away for repair !/);
  // A note explains why it isn't seen, so it's no longer flagged.
  const row = (await call('GET', '/api/tablets', null, cookie)).data.tablets.find((x) => x.number === '17');
  assert.equal(row.note, noted.data.note);
  assert.deepEqual(row.problems, []);

  const audit = (await call('GET', '/api/audit', null, cookie)).data.entries.map((e) => e.action);
  assert.ok(audit.includes('setup.save') && audit.includes('tablet.note'));
  await new Promise((r) => first.server.close(r));

  // Both survive a restart; deleting a setup removes it.
  const second = createApp({ password: 'x', dataDir: dir, log: () => {} });
  t.after(() => second.server.close());
  assert.equal(second.store.getTablet(tab.id).note, noted.data.note);
  const schoolId = second.store.listSchools()[0].id;
  list = second.store.listLessonSetups(schoolId);
  assert.equal(list.length, 2);
  second.store.deleteLessonSetup(schoolId, list[0].id);
  second.store.setTabletNote(tab.id, '   ');
  assert.equal(second.store.getTablet(tab.id).note, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8')).lessonSetups.map((s) => s.title), ['s3 science']);
});

// ---- Several schools ---------------------------------------------------------

async function startApp(options) {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-app-'));
  const app = createApp({ log: () => {}, releasesApi: null, dataDir, ...options });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://localhost:${app.server.address().port}`;
  const call = async (method, p, body, cookie, headers = {}) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})), res };
  };
  const cookieOf = (r) => (r.res.headers.get('set-cookie') || '').split(';')[0];
  return { ...app, base, wsBase: base.replace('http', 'ws'), call, cookieOf };
}

async function openTablet(wsBase, token, sockets) {
  const ws = new WebSocket(`${wsBase}/ws/device`, { headers: { Authorization: `Bearer ${token}` } });
  sockets.push(ws);
  const box = inbox(ws);
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  return { ws, box, send: (m) => ws.send(JSON.stringify(m)) };
}

test('an existing single-school hub moves over with nothing changing on the tablets', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-migrate-'));
  // A store.json exactly as the hub wrote it before schools existed.
  const token = 'existing-tablet-key';
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const seen = Date.now() - 60 * 60 * 1000;
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    tablets: [
      { id: 'aaaaaaaaaaaaaaaa', number: '17', tokenHash: hash, enrolledAt: Date.now() - 30 * 86400000, lastSeen: seen, note: 'Cracked corner' },
      { id: 'bbbbbbbbbbbbbbbb', number: '3', tokenHash: 'x', enrolledAt: Date.now() - 30 * 86400000 },
    ],
    setupCodes: [{ code: 'ABCDEFGH', expiresAt: Date.now() + 3600000 }],
    lessonSetups: [{ id: 'cccccccccccccccc', title: 'S3 Science', allowedDomains: ['bbc.co.uk'], savedAt: Date.now() }],
  }));
  fs.writeFileSync(path.join(dir, 'audit.log'), `${JSON.stringify({ at: new Date().toISOString(), action: 'lesson.start', title: 'Old lesson' })}\n`);

  const app = await startApp({ password: 'same-as-before', firstSchoolName: 'First School', dataDir: dir });
  const sockets = [];
  t.after(() => { for (const ws of sockets) ws.terminate(); app.server.close(); });

  // One school, holding everything; a copy of the old file is kept.
  const [school] = app.store.listSchools();
  assert.equal(app.store.listSchools().length, 1);
  assert.equal(school.name, 'First School');
  assert.match(school.id, /^[A-Z2-9]{6}$/);
  assert.ok(fs.existsSync(path.join(dir, 'store.json.before-schools')));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
  assert.ok(saved.tablets.every((x) => x.schoolId === school.id));
  assert.ok(!JSON.stringify(saved).includes('same-as-before'), 'password is stored hashed');

  // Teachers sign in exactly as before: password only, no school code.
  assert.equal((await app.call('GET', '/api/login-info')).data.needsSchoolCode, false);
  assert.equal((await app.call('POST', '/api/login', { password: 'wrong' })).status, 401);
  const login = await app.call('POST', '/api/login', { password: 'same-as-before' });
  assert.equal(login.status, 200);
  const cookie = app.cookieOf(login);
  assert.equal((await app.call('GET', '/api/me', null, cookie)).data.school.name, 'First School');

  // The tablets, saved setups, notes and old audit entries are all there.
  const { tablets } = (await app.call('GET', '/api/tablets', null, cookie)).data;
  assert.deepEqual(tablets.map((x) => x.number), ['3', '17']);
  assert.equal(tablets.find((x) => x.number === '17').lastSeen, seen);
  assert.equal(tablets.find((x) => x.number === '17').note, 'Cracked corner');
  assert.equal((await app.call('GET', '/api/lesson-setups', null, cookie)).data.setups[0].title, 'S3 Science');
  assert.ok((await app.call('GET', '/api/audit', null, cookie)).data.entries.some((e) => e.title === 'Old lesson'));

  // An existing tablet connects with its existing key and joins a lesson.
  const tab = await openTablet(app.wsBase, token, sockets);
  assert.equal((await tab.box.latest((m) => m.type === 'welcome')).tabletNumber, '17');
  const { joinCode } = (await app.call('POST', '/api/lessons', { title: 'Tomorrow' }, cookie)).data;
  tab.send({ type: 'join', code: joinCode, name: 'Amy K' });
  assert.equal((await tab.box.next((m) => m.type === 'lesson' && m.active)).title, 'Tomorrow');

  // A setup code made before the update still sets up a tablet.
  const enrol = await app.call('POST', '/api/device/enrol', { code: 'ABCD EFGH', number: '21' });
  assert.equal(enrol.status, 200);
  assert.equal(app.store.tabletForToken(enrol.data.token).schoolId, school.id);

  // Restarting doesn't make a second school, even if the password setting changes.
  app.server.close();
  const again = createApp({ password: 'something-else', dataDir: dir, log: () => {}, releasesApi: null });
  assert.equal(again.store.listSchools().length, 1);
  assert.equal(again.store.listSchools()[0].id, school.id);
  again.server.close();
});

test('schools never see or touch each other\'s lessons, tablets, setups or audit log', async (t) => {
  const app = await startApp({ password: 'school-a-pass' });
  const sockets = [];
  t.after(() => { for (const ws of sockets) ws.terminate(); app.server.close(); });
  const a = app.store.listSchools()[0];
  const b = app.store.createSchool({ name: 'Second School', password: 'school-b-pass' }).school;

  // With two schools, the school code is needed.
  assert.equal((await app.call('GET', '/api/login-info')).data.needsSchoolCode, true);
  assert.equal((await app.call('POST', '/api/login', { password: 'school-a-pass' })).data.needsSchoolCode, true);
  assert.equal((await app.call('POST', '/api/login', { school: b.id, password: 'school-a-pass' })).status, 401);
  assert.equal((await app.call('POST', '/api/login', { school: 'NOPE22', password: 'school-a-pass' })).status, 401);
  const ca = app.cookieOf(await app.call('POST', '/api/login', { school: a.id.toLowerCase(), password: 'school-a-pass' }));
  const cb = app.cookieOf(await app.call('POST', '/api/login', { school: b.id, password: 'school-b-pass' }));

  // A tablet at each school, both numbered 1.
  const enrol = async (cookie) => {
    const { code } = (await app.call('POST', '/api/tablets/setup-code', null, cookie)).data;
    return (await app.call('POST', '/api/device/enrol', { code, number: '1' })).data;
  };
  const ta = await enrol(ca);
  const tb = await enrol(cb);
  const tabA = await openTablet(app.wsBase, ta.token, sockets);
  const tabB = await openTablet(app.wsBase, tb.token, sockets);
  const idA = app.store.tabletForToken(ta.token).id;
  const idB = app.store.tabletForToken(tb.token).id;
  assert.equal(app.store.listTablets().length, 2, 'same number at two schools is two tablets');

  // Each school sees only its own tablet.
  assert.deepEqual((await app.call('GET', '/api/tablets', null, ca)).data.tablets.map((x) => x.id), [idA]);
  assert.deepEqual((await app.call('GET', '/api/tablets', null, cb)).data.tablets.map((x) => x.id), [idB]);

  // School A's lesson: invisible to B, and B's tablet can't join it.
  const lessonA = (await app.call('POST', '/api/lessons', { title: 'A lesson' }, ca)).data;
  assert.equal((await app.call('GET', '/api/lessons', null, cb)).data.lessons.length, 0);
  const stateB = (await app.call('GET', `/api/state?lessonId=${lessonA.id}`, null, cb)).data;
  assert.equal(stateB.lesson, null);
  assert.deepEqual(stateB.unjoinedTablets, ['1']);
  tabB.send({ type: 'join', code: lessonA.joinCode, name: 'Ben M' });
  assert.match((await tabB.box.next((m) => m.type === 'joinError')).error, /not recognised/);
  tabA.send({ type: 'join', code: lessonA.joinCode, name: 'Amy K' });
  await tabA.box.next((m) => m.type === 'lesson' && m.active);

  // B can't act on A's lesson or tablet.
  for (const [method, p, body] of [
    ['POST', `/api/lessons/${lessonA.id}/messages`, { text: 'hi' }],
    ['POST', `/api/lessons/${lessonA.id}/freeze`, {}],
    ['POST', `/api/lessons/${lessonA.id}/links`, { url: 'https://example.com' }],
    ['PUT', `/api/lessons/${lessonA.id}/allowed`, { allowedDomains: ['example.com'] }],
    ['POST', `/api/lessons/${lessonA.id}/remove`, { tabletIds: [idA] }],
    ['POST', `/api/lessons/${lessonA.id}/end`, {}],
    ['PUT', `/api/tablets/${idA}/note`, { note: 'mine now' }],
  ]) {
    assert.equal((await app.call(method, p, body, cb)).status, 404, `${method} ${p}`);
  }
  await app.call('DELETE', `/api/tablets/${idA}`, null, cb);
  assert.ok(app.store.getTablet(idA), "B can't remove A's tablet");
  assert.equal(app.hub.lessonState(lessonA.id, a.id).pupils.length, 1);

  // Live updates: B's dashboard never receives A's lesson.
  const dash = new WebSocket(`${app.wsBase}/ws/teacher`, { headers: { Cookie: cb } });
  sockets.push(dash);
  const dbox = inbox(dash);
  await new Promise((r) => dash.on('open', r));
  dash.send(JSON.stringify({ type: 'watch', lessonId: lessonA.id }));
  const snap = await dbox.next((m) => m.type === 'lessonState');
  assert.equal(snap.lesson, null);
  assert.deepEqual(snap.lessons, []);

  // Saved setups and the audit log are per school.
  await app.call('POST', '/api/lesson-setups', { title: 'A only', allowedDomains: ['bbc.co.uk'] }, ca);
  assert.equal((await app.call('GET', '/api/lesson-setups', null, cb)).data.setups.length, 0);
  const setupId = (await app.call('GET', '/api/lesson-setups', null, ca)).data.setups[0].id;
  await app.call('DELETE', `/api/lesson-setups/${setupId}`, null, cb);
  assert.equal(app.store.listLessonSetups(a.id).length, 1);
  const auditB = (await app.call('GET', '/api/audit', null, cb)).data.entries;
  assert.ok(auditB.length > 0 && auditB.every((e) => e.schoolId === b.id));
});

test('admin page: off unless set up, password plus one-time code, numbers only', async (t) => {
  const { totpCode, currentStep, newTotpSecret } = await import('../src/totp.js');
  const off = await startApp({ password: 'x' });
  assert.equal((await off.call('GET', '/api/admin/me')).data.enabled, false);
  assert.equal((await off.call('POST', '/api/admin/login', { password: '', code: '' })).status, 404);
  assert.equal((await off.call('GET', '/api/admin/schools')).status, 401);
  off.server.close();

  const secret = newTotpSecret();
  const app = await startApp({ password: 'teacher-pass', adminPassword: 'admin-pass', adminTotpSecret: secret });
  const sockets = [];
  t.after(() => { for (const ws of sockets) ws.terminate(); app.server.close(); });
  const code = totpCode(secret, currentStep());

  // A teacher's sign-in doesn't open the admin API.
  const teacher = app.cookieOf(await app.call('POST', '/api/login', { password: 'teacher-pass' }));
  assert.equal((await app.call('GET', '/api/admin/schools', null, teacher)).status, 401);
  // Both the password and the code are needed, and a code works once.
  assert.equal((await app.call('POST', '/api/admin/login', { password: 'admin-pass', code: '000000' === code ? '111111' : '000000' })).status, 401);
  assert.equal((await app.call('POST', '/api/admin/login', { password: 'wrong', code })).status, 401);
  const ok = await app.call('POST', '/api/admin/login', { password: 'admin-pass', code });
  assert.equal(ok.status, 200);
  const admin = app.cookieOf(ok);
  assert.equal((await app.call('POST', '/api/admin/login', { password: 'admin-pass', code })).status, 401, 'replayed code');
  assert.equal((await app.call('GET', '/api/admin/me', null, admin)).data.admin, true);

  // Create a school: a password is made up and shown once.
  assert.equal((await app.call('POST', '/api/admin/schools', { name: '' }, admin)).status, 400);
  const created = (await app.call('POST', '/api/admin/schools', { name: 'New School', council: 'Somewhere', town: 'Town' }, admin)).data;
  assert.match(created.password, /^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
  const newCookie = app.cookieOf(await app.call('POST', '/api/login', { school: created.school.id, password: created.password }));
  assert.equal((await app.call('GET', '/api/me', null, newCookie)).data.school.name, 'New School');

  // A pupil in a lesson at the first school: the admin page shows numbers, never names.
  const first = app.store.listSchools().find((s) => s.name !== 'New School');
  const { code: setup } = app.store.createSetupCode(first.id);
  const { token } = app.store.enrolTablet(setup, '9');
  const tab = await openTablet(app.wsBase, token, sockets);
  const lesson = app.hub.startLesson(first.id, { title: 'Private lesson name' });
  tab.send({ type: 'join', code: lesson.joinCode, name: 'Zoe Q' });
  await tab.box.next((m) => m.type === 'lesson' && m.active);
  const res = await app.call('GET', '/api/admin/schools', null, admin);
  const raw = JSON.stringify(res.data);
  assert.ok(!raw.includes('Zoe') && !raw.includes('Private lesson name'));
  const row = res.data.schools.find((s) => s.id === first.id);
  assert.equal(row.tablets, 1);
  assert.equal(row.onlineNow, 1);
  assert.equal(row.lessonsNow, 1);
  assert.equal(row.pupilsNow, 1);

  // Pausing a school ends its lessons and signs its teachers out.
  assert.equal((await app.call('PUT', `/api/admin/schools/${created.school.id}`, { active: false }, admin)).status, 200);
  assert.equal((await app.call('GET', '/api/lessons', null, newCookie)).status, 401);
  assert.equal((await app.call('POST', '/api/login', { school: created.school.id, password: created.password })).status, 403);
  await app.call('PUT', `/api/admin/schools/${created.school.id}`, { active: true }, admin);

  // A new password signs everyone out; the old one stops working.
  const reset = (await app.call('POST', `/api/admin/schools/${created.school.id}/password`, {}, admin)).data;
  assert.ok(reset.password);
  assert.equal((await app.call('POST', '/api/login', { school: created.school.id, password: created.password })).status, 401);

  // Deleting needs the school code typed in.
  assert.equal((await app.call('DELETE', `/api/admin/schools/${first.id}`, { confirm: 'nope' }, admin)).status, 400);
  assert.equal((await app.call('DELETE', `/api/admin/schools/${first.id}`, { confirm: first.id.toLowerCase() }, admin)).status, 200);
  assert.equal(app.store.getSchool(first.id), null);
  assert.equal(app.store.tabletForToken(token), null);
  assert.equal(app.hub.lessons.size, 0);

  // Admin actions are logged where only the admin sees them.
  const log = (await app.call('GET', '/api/admin/audit', null, admin)).data.entries.map((e) => e.action);
  assert.ok(log.includes('admin.school.create') && log.includes('admin.school.delete') && log.includes('admin.login.failed'));
  const teacherLog = (await app.call('GET', '/api/audit', null, app.cookieOf(await app.call('POST', '/api/login', { school: created.school.id, password: reset.password })))).data.entries;
  assert.ok(teacherLog.every((e) => !e.action.startsWith('admin.')));
});
