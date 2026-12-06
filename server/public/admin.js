// Admin page: every school on the hub, as numbers only. Plain JavaScript,
// like the dashboard. Never shows pupils' names or what tablets are doing.

const $ = (id) => document.getElementById(id);
let schools = [];
let editing = null; // school being edited, or null when adding
let timer = null;

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.endsWith('/login')) {
    show('signInView');
    throw new Error('Please sign in');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

function when(ts) {
  if (!ts) return 'never';
  const days = Math.floor((Date.now() - ts) / 86400000);
  if (days < 1) return `today ${new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  return new Date(ts).toLocaleDateString('en-GB');
}

function show(view) {
  for (const v of ['offView', 'signInView', 'schoolsView']) $(v).hidden = v !== view;
  $('adminControls').hidden = view !== 'schoolsView';
  if (timer) clearInterval(timer);
  timer = null;
  if (view === 'schoolsView') {
    load();
    timer = setInterval(load, 30_000);
  }
  if (view === 'signInView') $('adminPassword').focus();
}

async function load() {
  try {
    const data = await api('GET', '/api/admin/schools');
    schools = data.schools;
    renderSchools();
    const { entries } = await api('GET', '/api/admin/audit');
    renderLog(entries);
  } catch (err) {
    $('schoolsError').textContent = err.message;
  }
}

function versions(s) {
  const list = Object.entries(s.appVersions).sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} (${n})`);
  return list.length ? list.join(', ') : '–';
}

function renderSchools() {
  $('schoolsError').textContent = '';
  const rows = schools.map((s) => el('tr', { class: s.active ? '' : 'paused' },
    el('td', {}, el('strong', {}, s.name), el('div', { class: 'hint' }, [s.council, s.town].filter(Boolean).join(' · ') || '–')),
    el('td', { class: 'code-text' }, s.id),
    el('td', {}, s.active ? el('span', { class: 'ok-text' }, 'Active') : el('span', { class: 'problems' }, 'Paused')),
    el('td', {}, `${s.tablets} set up`, el('div', { class: 'hint' }, `${s.seenThisWeek} seen this week · ${s.onlineNow} on now`)),
    el('td', {}, versions(s), s.outdated ? el('div', { class: 'problems' }, `⚠ ${s.outdated} need${s.outdated === 1 ? 's' : ''} updating`) : null),
    el('td', {}, s.lessonsNow ? `${s.lessonsNow} (${s.pupilsNow} pupil${s.pupilsNow === 1 ? '' : 's'})` : '–'),
    el('td', {}, when(s.lastLoginAt)),
    el('td', { class: 'actions' },
      el('button', { type: 'button', class: 'small', onclick: () => openEdit(s) }, 'Edit'),
      el('button', { type: 'button', class: 'small', onclick: () => newPassword(s) }, 'New password'),
      el('button', { type: 'button', class: 'small', onclick: () => setActive(s, !s.active) }, s.active ? 'Pause' : 'Resume'),
      el('button', { type: 'button', class: 'small danger', onclick: () => removeSchool(s) }, 'Delete'))));
  $('schoolRows').replaceChildren(...(rows.length ? rows
    : [el('tr', {}, el('td', { colspan: '8', class: 'hint' }, 'No schools yet.'))]));
}

const LOG_LABELS = {
  'admin.login': 'Admin signed in',
  'admin.login.failed': 'Wrong admin password or code',
  'admin.school.create': 'School added',
  'admin.school.update': 'School changed',
  'admin.school.password': 'New teacher password made',
  'admin.school.delete': 'School deleted',
};

function renderLog(entries) {
  $('logRows').replaceChildren(...(entries.length ? entries.slice(0, 100).map((e) => el('tr', {},
    el('td', {}, new Date(e.at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })),
    el('td', {}, LOG_LABELS[e.action] || e.action),
    el('td', {}, [e.name, e.schoolId, e.active === false ? 'paused' : null, e.tablets != null ? `${e.tablets} tablets removed` : null]
      .filter(Boolean).join(' · ')))) : [el('tr', {}, el('td', { colspan: '3', class: 'hint' }, 'Nothing yet.'))]));
}

function showSecret(title, school, password) {
  $('secretTitle').textContent = title;
  $('secretSchool').textContent = school.name;
  $('secretCode').textContent = school.id;
  $('secretPassword').textContent = password;
  $('secretLink').textContent = `${location.origin}/s/${school.id}`;
  $('secretDialog').showModal();
}

function openAdd() {
  editing = null;
  $('schoolDialogTitle').textContent = 'Add a school';
  $('schoolDialogHint').hidden = false;
  for (const id of ['fName', 'fCouncil', 'fTown']) $(id).value = '';
  $('schoolFormError').textContent = '';
  $('schoolDialog').showModal();
}

function openEdit(s) {
  editing = s;
  $('schoolDialogTitle').textContent = `Edit ${s.name}`;
  $('schoolDialogHint').hidden = true;
  $('fName').value = s.name;
  $('fCouncil').value = s.council;
  $('fTown').value = s.town;
  $('schoolFormError').textContent = '';
  $('schoolDialog').showModal();
}

async function saveSchool(e) {
  e.preventDefault();
  const body = { name: $('fName').value, council: $('fCouncil').value, town: $('fTown').value };
  try {
    if (editing) {
      await api('PUT', `/api/admin/schools/${editing.id}`, body);
      $('schoolDialog').close();
    } else {
      const { school, password } = await api('POST', '/api/admin/schools', body);
      $('schoolDialog').close();
      showSecret('School added', school, password);
    }
    load();
  } catch (err) {
    $('schoolFormError').textContent = err.message;
  }
}

async function newPassword(s) {
  if (!confirm(`Make a new teacher password for ${s.name}?\n\nThe old password stops working and everyone at the school is signed out. Their tablets aren't affected.`)) return;
  try {
    const { password } = await api('POST', `/api/admin/schools/${s.id}/password`, {});
    showSecret('New teacher password', s, password);
    load();
  } catch (err) {
    $('schoolsError').textContent = err.message;
  }
}

async function setActive(s, active) {
  if (!active && !confirm(`Pause ${s.name}?\n\nTeachers can't sign in, and any lessons running now end. Tablets stay set up. You can resume it at any time.`)) return;
  try {
    await api('PUT', `/api/admin/schools/${s.id}`, { active });
    load();
  } catch (err) {
    $('schoolsError').textContent = err.message;
  }
}

async function removeSchool(s) {
  const typed = prompt(`Delete ${s.name} for good?\n\nIts ${s.tablets} tablet(s) will need setting up again, and its saved setups are deleted. Type the school code (${s.id}) to confirm.`);
  if (typed === null) return;
  try {
    await api('DELETE', `/api/admin/schools/${s.id}`, { confirm: typed });
    load();
  } catch (err) {
    $('schoolsError').textContent = err.message;
  }
}

$('signInForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('signInError').textContent = '';
  try {
    await api('POST', '/api/admin/login', { password: $('adminPassword').value, code: $('adminCode').value });
    $('adminPassword').value = '';
    $('adminCode').value = '';
    show('schoolsView');
  } catch (err) {
    $('signInError').textContent = err.message;
  }
});
$('logoutBtn').addEventListener('click', async () => {
  await api('POST', '/api/admin/logout');
  show('signInView');
});
$('addSchoolBtn').addEventListener('click', openAdd);
$('schoolForm').addEventListener('submit', saveSchool);
$('schoolCancel').addEventListener('click', () => $('schoolDialog').close());

fetch('/api/admin/me')
  .then((r) => r.json())
  .then(({ enabled, admin }) => show(!enabled ? 'offView' : admin ? 'schoolsView' : 'signInView'))
  .catch(() => show('signInView'));
