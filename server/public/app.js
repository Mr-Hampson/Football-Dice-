// Teacher dashboard. Plain JavaScript, no framework, so it is easy to read
// and change. The server pushes a full "lesson state" over a WebSocket
// whenever anything changes, and this file simply redraws from it.

const $ = (id) => document.getElementById(id);

// Sites a teacher can tick when starting a lesson. Each preset is a set of
// domains (sites like Google Classroom need several to work).
const PRESETS = [
  // Used across the school: Teams for course materials, Achieve for quizzes
  // and homework, e-Sgoil for online lessons. Sign-in pages are included so
  // logging in doesn't count as off task.
  { label: 'Teams / Microsoft 365', domains: ['teams.microsoft.com', 'cloud.microsoft', 'office.com', 'microsoft365.com', 'sharepoint.com', 'login.microsoftonline.com'] },
  { label: 'Achieve', domains: ['hashtag-learning.co.uk', 'login.microsoftonline.com'] },
  { label: 'e-Sgoil', domains: ['e-sgoil.com'] },
  { label: 'BBC Bitesize', domains: ['bbc.co.uk', 'bbci.co.uk'] },
  { label: 'Google Classroom', domains: ['classroom.google.com', 'docs.google.com', 'drive.google.com', 'accounts.google.com'] },
  { label: 'Google Search', domains: ['google.com', 'google.co.uk'] },
  { label: 'YouTube', domains: ['youtube.com'] },
];

const STATUS_TEXT = {
  on: 'On task',
  off: 'Off task',
  idle: 'Home screen',
  unknown: "Can't tell",
  asleep: 'Screen off',
  offline: 'Not connected',
};
const SUMMARY_ORDER = ['on', 'off', 'idle', 'unknown', 'asleep', 'offline'];

// One-tap messages. Teachers can also type their own.
const QUICK_MESSAGES = ['Back on task, please', 'Eyes on the board', 'Check the board for instructions', '5 minutes left', 'Save your work now', 'Well done!'];

const state = {
  view: 'lesson',
  lessonId: null,
  snap: null, // latest lessonState from the server
  selected: new Set(),
  startDomains: [],
  ws: null,
  wsRetry: 1000,
  clockOffset: 0, // server clock minus this laptop's clock
  live: false, // is the WebSocket open?
  pollTimer: null, // fallback refresh when WebSockets are blocked
  setups: null, // saved lesson setups, loaded when the start panel shows
};

// ---- Small helpers ---------------------------------------------------------

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') {
    showLogin();
    throw new Error('Please log in');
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

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString('en-GB');
}

function clock(ts) {
  return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function normaliseDomain(input) {
  let s = String(input || '').trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/^www\./, '');
  return /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(s) ? s : null;
}

function store(key, value) {
  try {
    if (value == null) localStorage.removeItem(`hub.${key}`);
    else localStorage.setItem(`hub.${key}`, value);
  } catch { /* private mode etc. */ }
}
function recall(key) {
  try { return localStorage.getItem(`hub.${key}`); } catch { return null; }
}

// ---- Landing page picture ---------------------------------------------------
// A pretend class set: screens switch on in trolley order, then one pupil
// puts a hand up. Shown once per page load; no real data.
const TROLLEY = [
  'Teams', 'Teams', 'Achieve', '', 'Teams', 'BBC Bitesize',
  'Achieve', 'Teams', 'Teams', 'Achieve', 'YouTube', 'Teams',
  'Teams', '', 'Achieve', 'Teams', 'Teams', 'Achieve',
  'BBC Bitesize', 'Teams', 'Achieve', 'Teams', '', 'Teams',
  'Achieve', 'Teams', 'Teams', 'Games', 'Achieve', 'Teams',
];
const HAND_UP = 16; // Tablet 17
let trolleyBuilt = false;

function buildTrolley() {
  if (trolleyBuilt) return;
  trolleyBuilt = true;
  const tiles = TROLLEY.map((app, i) => {
    const kind = !app ? 'asleep' : (app === 'YouTube' || app === 'Games') ? 'off' : 'on';
    return el('div', { class: `tab ${kind}` },
      el('div', { class: 'screen' },
        el('span', { class: 'num' }, String(i + 1)),
        el('span', { class: 'app' }, app || ' ')));
  });
  $('trolleyGrid').replaceChildren(...tiles);
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wake = (t) => { if (!t.classList.contains('asleep')) t.classList.add('awake'); };
  const raise = () => {
    const t = tiles[HAND_UP];
    t.classList.add('hand');
    t.querySelector('.app').textContent = 'Hand up';
  };
  if (reduce) { tiles.forEach(wake); raise(); return; }
  tiles.forEach((t, i) => setTimeout(() => wake(t), 300 + i * 45));
  setTimeout(raise, 300 + tiles.length * 45 + 900);
}

// ---- Views -----------------------------------------------------------------

function showOnly(id) {
  for (const v of ['loginView', 'lessonView', 'tabletsView', 'auditView']) $(v).hidden = v !== id;
  document.body.classList.toggle('on-login', id === 'loginView');
  if (id === 'loginView') buildTrolley();
}

// The school code is only asked for when the hub has more than one school.
// It's remembered on this computer, and a school link (/s/CODE) fills it in.
async function prepareSchoolField() {
  const fromLink = new URLSearchParams(location.search).get('school');
  if (fromLink) {
    store('school', fromLink.toUpperCase());
    history.replaceState(null, '', '/');
  }
  $('schoolCode').value = recall('school') || '';
  let needed = !!fromLink;
  try {
    needed = (await (await fetch('/api/login-info')).json()).needsSchoolCode || needed;
  } catch { /* keep the field as it is */ }
  showSchoolField(needed);
}

function showSchoolField(show) {
  $('schoolField').hidden = !show;
  $('schoolCode').required = show;
  if (show && !$('schoolCode').value) $('schoolCode').focus();
  else $('password').focus();
}

function showLogin() {
  $('topbarControls').hidden = true;
  $('schoolName').textContent = '';
  showOnly('loginView');
  $('password').focus();
  prepareSchoolField();
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
    state.ws = null;
  }
  state.live = false;
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

function setView(view) {
  state.view = view;
  $('navLesson').classList.toggle('active', view === 'lesson');
  $('navTablets').classList.toggle('active', view === 'tablets');
  $('navAudit').classList.toggle('active', view === 'audit');
  showOnly({ lesson: 'lessonView', tablets: 'tabletsView', audit: 'auditView' }[view]);
  if (view === 'tablets') loadTablets();
  if (view === 'audit') loadAudit();
  render();
}

// ---- Live connection -------------------------------------------------------

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws/teacher`);
  state.ws = ws;
  ws.onopen = () => {
    state.wsRetry = 1000;
    state.live = true;
    stopPolling();
    watch(state.lessonId);
  };
  ws.onmessage = (event) => handleState(JSON.parse(event.data));
  ws.onclose = () => {
    state.live = false;
    startPolling();
    // Reconnect automatically, waiting a little longer each time.
    setTimeout(async () => {
      const { teacher } = await fetch('/api/me').then((r) => r.json()).catch(() => ({ teacher: true }));
      if (teacher) connect();
      else showLogin();
    }, state.wsRetry);
    state.wsRetry = Math.min(state.wsRetry * 2, 15000);
  };
  // Some school networks hold WebSocket connections open without ever
  // connecting. Don't wait forever: fall back to polling after 5 seconds.
  setTimeout(() => { if (state.ws === ws && !state.live) startPolling(); }, 5000);
}

// Fallback: ask the hub for the latest state every few seconds over
// ordinary web requests, which web filters allow.
function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(poll, 3000);
  poll();
  render();
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  render();
}

async function poll() {
  try {
    const query = state.lessonId ? `?lessonId=${encodeURIComponent(state.lessonId)}` : '';
    handleState(await api('GET', `/api/state${query}`));
  } catch {
    /* offline or logged out: try again next time */
  }
}

function handleState(msg) {
  if (msg.type !== 'lessonState' || msg.lessonId !== state.lessonId) return;
  if (msg.ended) {
    // Our lesson finished (ended elsewhere or hit the time limit).
    state.lessonId = null;
    store('lessonId', null);
    msg.lessonId = null;
    state.setups = null; // reload, in case someone else saved one
  }
  state.snap = msg;
  if (msg.serverTime) state.clockOffset = msg.serverTime - Date.now();
  // Forget selections of pupils who have left.
  const ids = new Set((msg.pupils || []).map((p) => p.id));
  for (const id of state.selected) if (!ids.has(id)) state.selected.delete(id);
  render();
}

function watch(lessonId) {
  if (lessonId !== state.lessonId) {
    state.selected.clear();
    state.snap = null;
  }
  state.lessonId = lessonId;
  store('lessonId', lessonId);
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'watch', lessonId }));
  } else if (state.pollTimer) {
    poll();
  }
  render();
}

// ---- Lesson view rendering -------------------------------------------------

function render() {
  if (state.view !== 'lesson') return;
  const snap = state.snap;
  // Say what's happening instead of showing a blank page.
  $('connMsg').hidden = !!snap && !state.pollTimer;
  $('connMsg').textContent = !snap
    ? 'Connecting to the hub…'
    : 'Live updates are blocked on this network, so the dashboard refreshes every few seconds instead.';
  const lesson = snap && snap.lesson;
  $('startPanel').hidden = !snap || !!lesson;
  $('runningPanel').hidden = !lesson;
  $('selectionHint').hidden = !lesson || !snap.pupils.length;
  if (snap && !lesson) renderStartPanel(snap);
  if (lesson) renderRunning(snap);
  renderGrid(snap);
  renderUnjoined(snap);
}

function renderStartPanel(snap) {
  const list = $('presetList');
  if (!list.childElementCount) {
    for (const preset of PRESETS) {
      const box = el('input', { type: 'checkbox', onchange: () => togglePreset(preset, box.checked) });
      box.dataset.preset = preset.label;
      list.append(el('label', { class: 'preset' }, box, preset.label));
    }
  }
  // A preset is ticked when all its sites are chosen, e.g. after using a setup.
  for (const box of list.querySelectorAll('input[data-preset]')) {
    const preset = PRESETS.find((p) => p.label === box.dataset.preset);
    box.checked = preset.domains.every((d) => state.startDomains.includes(d));
  }
  if (state.setups === null) loadSetups();
  renderSetups();
  $('startChips').replaceChildren(...state.startDomains.map((d) => chip(d, () => {
    state.startDomains = state.startDomains.filter((x) => x !== d);
    render();
  })));
  $('runningList').hidden = !snap.lessons.length;
  $('runningButtons').replaceChildren(...snap.lessons.map((l) =>
    el('button', { type: 'button', onclick: () => watch(l.id) }, `${l.title} · ${l.joinCode} · ${l.pupilCount} pupils`)));
}

// ---- Saved lesson setups ----------------------------------------------------

async function loadSetups() {
  state.setups = [];
  try {
    state.setups = (await api('GET', '/api/lesson-setups')).setups;
  } catch { /* shown as no setups */ }
  renderSetups();
}

function presetLabelsFor(domains) {
  const labels = PRESETS.filter((p) => p.domains.every((d) => domains.includes(d))).map((p) => p.label);
  const covered = new Set(PRESETS.filter((p) => labels.includes(p.label)).flatMap((p) => p.domains));
  return [...labels, ...domains.filter((d) => !covered.has(d))];
}

function renderSetups() {
  const setups = state.setups || [];
  $('setupsBlock').hidden = !setups.length;
  $('setupList').replaceChildren(...setups.map((s) => el('span', { class: 'setup' },
    el('button', {
      type: 'button', class: 'use', title: presetLabelsFor(s.allowedDomains).join(', '),
      onclick: () => useSetup(s),
    }, s.title, el('small', {}, presetLabelsFor(s.allowedDomains).join(' + '))),
    el('button', { type: 'button', class: 'del', 'aria-label': `Delete saved setup ${s.title}`, onclick: () => deleteSetup(s) }, '×'))));
}

function useSetup(setup) {
  $('lessonTitle').value = setup.title;
  state.startDomains = [...setup.allowedDomains];
  $('setupError').textContent = '';
  render();
}

async function saveSetup() {
  $('setupError').textContent = '';
  const title = $('lessonTitle').value.trim();
  const existing = (state.setups || []).find((s) => s.title.toLowerCase() === title.toLowerCase());
  if (existing && !confirm(`Replace the saved setup “${existing.title}”?`)) return;
  try {
    await api('POST', '/api/lesson-setups', { title, allowedDomains: state.startDomains });
    await loadSetups();
  } catch (err) {
    $('setupError').textContent = err.message;
  }
}

async function deleteSetup(setup) {
  if (!confirm(`Delete the saved setup “${setup.title}”? This is for everyone who uses the hub.`)) return;
  try {
    await api('DELETE', `/api/lesson-setups/${setup.id}`);
    await loadSetups();
  } catch (err) {
    $('setupError').textContent = err.message;
  }
}

function chip(text, onRemove) {
  return el('span', { class: 'chip' }, text,
    el('button', { type: 'button', 'aria-label': `Remove ${text}`, onclick: onRemove }, '×'));
}

function togglePreset(preset, on) {
  if (on) {
    for (const d of preset.domains) if (!state.startDomains.includes(d)) state.startDomains.push(d);
  } else {
    // Keep sites that another ticked preset still needs (e.g. Teams and
    // Achieve share the Microsoft sign-in page).
    const stillNeeded = new Set(PRESETS
      .filter((p) => p !== preset && p.domains.every((d) => state.startDomains.includes(d)))
      .flatMap((p) => p.domains));
    state.startDomains = state.startDomains.filter((d) => !preset.domains.includes(d) || stillNeeded.has(d));
  }
  render();
}

function renderRunning(snap) {
  const { lesson, pupils } = snap;
  $('joinCode').textContent = lesson.joinCode;
  $('lessonTitleShown').textContent = lesson.title;
  $('lessonTimes').textContent = `Started ${clock(lesson.startedAt)} · ends automatically at ${clock(lesson.endsAt)}`;

  const counts = {};
  for (const p of pupils) counts[p.status] = (counts[p.status] || 0) + 1;
  const attention = pupils.filter((p) => p.needsAttention).length;
  const help = pupils.filter((p) => p.helpRequested).length;
  $('summary').replaceChildren(...[
    el('span', { class: 'count s-connected' }, `${pupils.length} joined`),
    help ? el('span', { class: 'count s-attention' }, `✋ ${help} need${help === 1 ? 's' : ''} help`) : null,
    attention - help > 0 ? el('span', { class: 'count s-attention' }, `${attention - help} need${attention - help === 1 ? 's' : ''} attention`) : null,
    ...SUMMARY_ORDER.filter((s) => counts[s]).map((s) =>
      el('span', { class: `count s-${s}` }, `${counts[s]} ${STATUS_TEXT[s].toLowerCase()}`)),
  ].filter(Boolean));

  $('allowedChips').replaceChildren(
    ...lesson.allowedDomains.map((d) => chip(d, () => updateAllowed(lesson.allowedDomains.filter((x) => x !== d)))),
    ...lesson.allowedApps.map((pkg) => chip(`app: ${pkg}`, () => updateAllowed(undefined, lesson.allowedApps.filter((x) => x !== pkg)))),
    ...(lesson.allowedDomains.length || lesson.allowedApps.length ? [] : [el('span', { class: 'hint' }, 'none yet')]),
  );

  const n = state.selected.size;
  $('sendSelectedBtn').disabled = n === 0;
  $('sendSelectedBtn').textContent = `Send to selected (${n})`;
  $('msgSelectedBtn').disabled = n === 0;
  $('msgSelectedBtn').textContent = `Send to selected (${n})`;
  if (!$('quickMessages').childElementCount) {
    $('quickMessages').append(...QUICK_MESSAGES.map((text) => el('button', {
      type: 'button', class: 'quick',
      onclick: () => sendMessage(text, state.selected.size ? [...state.selected] : null),
      title: 'Sends to selected pupils, or everyone if none are selected',
    }, text)));
  }
  const frozen = pupils.filter((p) => p.frozen).length;
  $('unfreezeAllBtn').hidden = frozen === 0;
  $('unfreezeAllBtn').textContent = `Unfreeze all (${frozen})`;
  $('actionBar').hidden = n === 0;
  $('selectedCount').textContent = `${n} selected:`;
}

function cardDetail(p) {
  switch (p.status) {
    case 'on': return p.matched ? `${p.appLabel || 'Browser'} · ${p.matched}` : p.appLabel || '';
    case 'off': {
      const what = p.domain ? `${p.appLabel || 'Browser'} · ${p.domain}` : p.appLabel || 'Another app';
      const mins = Math.floor((p.offForMs || 0) / 60000);
      return mins >= 1 ? `${what} · ${mins} min` : what;
    }
    case 'unknown': return p.detail || 'Waiting for the tablet to report';
    case 'offline': return `Last seen ${ago(p.lastSeen)}`;
    case 'asleep': return 'Tablet asleep or locked';
    case 'idle': return 'Not using an app';
    default: return '';
  }
}

function messageSummary(lesson, p) {
  for (let i = lesson.messages.length - 1; i >= 0; i--) {
    const stage = p.messages[lesson.messages[i].id];
    if (stage) return `Message: ${{ sent: '⏳ waiting', delivered: '✓ received', seen: '✓✓ seen' }[stage]}`;
  }
  return null;
}

function freezeLeft(p) {
  if (!p.frozen) return null;
  const ms = p.frozen.until - (Date.now() + state.clockOffset);
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function linkSummary(lesson, p) {
  // Show the most recent link sent to this pupil.
  for (let i = lesson.links.length - 1; i >= 0; i--) {
    const stage = p.links[lesson.links[i].id];
    if (stage) {
      const host = new URL(lesson.links[i].url).hostname.replace(/^www\./, '');
      const text = { sent: '⏳ waiting', delivered: '✓ received', opened: '✓✓ opened' }[stage];
      return `Link (${host}): ${text}`;
    }
  }
  return null;
}

function renderGrid(snap) {
  const grid = $('pupilGrid');
  if (!snap || !snap.lesson) {
    grid.replaceChildren();
    return;
  }
  $('gridTools').hidden = !snap.pupils.length;
  if (!snap.pupils.length) {
    grid.replaceChildren(el('p', { class: 'panel empty' },
      `No one has joined yet. Ask pupils to open Classroom Hub and type the code ${snap.lesson.joinCode}.`));
    return;
  }
  // Optionally put pupils who need attention first (help, then longest off task).
  const pupils = [...snap.pupils];
  if (state.attentionFirst) {
    const rank = (p) => (p.helpRequested ? 2 : p.needsAttention ? 1 : 0);
    pupils.sort((a, b) => rank(b) - rank(a) || b.offForMs - a.offForMs);
  }
  grid.replaceChildren(...pupils.map((p) => {
    const selected = state.selected.has(p.id);
    const quick = [];
    if (p.status === 'off' && p.domain) {
      quick.push(el('button', { type: 'button', class: 'small quick', onclick: (e) => { e.stopPropagation(); allowDomain(p.domain); } }, `Allow ${p.domain}`));
    }
    if (p.status === 'off' && !p.domain && p.appPackage) {
      quick.push(el('button', { type: 'button', class: 'small quick', onclick: (e) => { e.stopPropagation(); allowApp(p.appPackage); } }, `Allow ${p.appLabel || 'this app'}`));
    }
    const badges = [];
    if (p.duplicateName) badges.push(el('div', { class: 'badge' }, '⚠ Same name as another tablet'));
    if (p.nameRequested) badges.push(el('div', { class: 'badge info' }, '✎ Asked to retype name'));
    if (p.frozen) badges.push(el('div', { class: 'badge frozen' }, `❄ Frozen · ${freezeLeft(p)} left`));
    if (p.helpRequested) {
      badges.push(el('div', { class: 'badge help' }, '✋ Needs help'));
      quick.push(el('button', { type: 'button', class: 'small quick', onclick: (e) => { e.stopPropagation(); clearHelp([p.id]); } }, 'Done'));
    }
    if (p.connected && p.perms && (!p.perms.usage || !p.perms.website)) {
      badges.push(el('div', { class: 'detail' }, !p.perms.usage ? '⚠ App tracking permission off' : '⚠ Website check off'));
    }
    return el('div', {
      class: `card s-${p.status}${selected ? ' selected' : ''}${p.frozen ? ' is-frozen' : ''}${p.helpRequested ? ' help' : p.needsAttention ? ' attention' : ''}`,
      role: 'button',
      tabindex: '0',
      'aria-pressed': selected ? 'true' : 'false',
      onclick: () => toggleSelect(p.id),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleSelect(p.id); } },
    },
    el('span', { class: 'tick', 'aria-hidden': 'true' }),
    el('div', { class: 'name' }, p.name),
    el('div', { class: 'tablet' }, `Tablet ${p.tabletNumber}`),
    el('div', { class: 'status' }, STATUS_TEXT[p.status] || p.status),
    el('div', { class: 'detail' }, cardDetail(p)),
    badges,
    quick,
    el('div', { class: 'linkstate' }, messageSummary(snap.lesson, p)),
    el('div', { class: 'linkstate' }, linkSummary(snap.lesson, p)));
  }));
}

function renderUnjoined(snap) {
  const list = snap ? snap.unjoinedTablets : [];
  $('unjoinedPanel').hidden = !list.length;
  $('unjoinedChips').replaceChildren(...list.map((n) => el('span', { class: 'chip' }, `Tablet ${n}`)));
}

function toggleSelect(id) {
  if (state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  render();
}

// ---- Lesson actions --------------------------------------------------------

function lessonUrl(suffix) {
  return `/api/lessons/${state.lessonId}${suffix}`;
}

async function guarded(fn) {
  $('linkError').textContent = '';
  try {
    await fn();
  } catch (err) {
    $('linkError').textContent = err.message;
  }
}

function updateAllowed(allowedDomains, allowedApps) {
  return guarded(() => api('PUT', lessonUrl('/allowed'), { allowedDomains, allowedApps }));
}

function allowDomain(domain) {
  const current = state.snap.lesson.allowedDomains;
  if (!current.includes(domain)) updateAllowed([...current, domain]);
}

function allowApp(pkg) {
  const current = state.snap.lesson.allowedApps;
  if (!current.includes(pkg)) updateAllowed(undefined, [...current, pkg]);
}

function sendLink(tabletIds) {
  const url = $('linkInput').value.trim();
  if (!url) {
    $('linkError').textContent = 'Paste a link first.';
    return;
  }
  guarded(async () => {
    await api('POST', lessonUrl('/links'), { url, tabletIds });
    $('linkInput').value = '';
    state.selected.clear();
    render();
  });
}

async function sendMessage(text, tabletIds) {
  $('messageError').textContent = '';
  try {
    await api('POST', lessonUrl('/messages'), { text, tabletIds });
    $('messageInput').value = '';
    state.selected.clear();
    render();
  } catch (err) {
    $('messageError').textContent = err.message;
  }
}

function clearHelp(tabletIds) {
  return guarded(() => api('POST', lessonUrl('/help/clear'), { tabletIds }));
}

function freeze(tabletIds) {
  return guarded(() => api('POST', lessonUrl('/freeze'), { tabletIds }));
}

function unfreeze(tabletIds) {
  return guarded(() => api('POST', lessonUrl('/unfreeze'), { tabletIds }));
}

// ---- Tablets view ----------------------------------------------------------

// Sorting: click a column heading; click again to reverse. The choice is
// remembered on this computer. Default: tablets with problems first.
const TABLET_SORTS = {
  number: (t) => [Number(t.number) || 0, String(t.number)],
  // In a lesson, then on, then off.
  status: (t) => [t.connected ? (t.lessonTitle ? 0 : 1) : 2, t.lessonTitle || ''],
  // Connected now counts as most recent; never seen goes last.
  lastSeen: (t) => [t.connected ? -Infinity : -(t.lastSeen || -Infinity)],
  app: (t) => [t.appVersion == null ? 1 : 0, t.appVersion || ''],
  // Lowest battery first; unknown battery last.
  battery: (t) => [t.battery == null ? 1 : 0, t.battery ?? 0],
  // Most problems first.
  problems: (t) => [-t.problems.length],
  // Tablets with notes first, in alphabetical order.
  note: (t) => [t.note ? 0 : 1, t.note || ''],
};
const tabletSort = (() => {
  const [key, dir] = (recall('tabletSort') || '').split(':');
  return TABLET_SORTS[key] ? { key, dir: dir === 'desc' ? 'desc' : 'asc' } : { key: 'problems', dir: 'asc' };
})();
let tabletList = [];

function compareKeys(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (typeof a[i] === 'number' && typeof b[i] === 'number') return a[i] - b[i];
    return String(a[i]).localeCompare(String(b[i]), 'en-GB', { numeric: true });
  }
  return 0;
}

function sortTablets(tablets) {
  const keyOf = TABLET_SORTS[tabletSort.key];
  const sign = tabletSort.dir === 'desc' ? -1 : 1;
  return [...tablets].sort((a, b) => sign * compareKeys(keyOf(a), keyOf(b))
    // Ties always fall back to tablet number, lowest first.
    || compareKeys(TABLET_SORTS.number(a), TABLET_SORTS.number(b)));
}

function setTabletSort(key) {
  if (tabletSort.key === key) tabletSort.dir = tabletSort.dir === 'asc' ? 'desc' : 'asc';
  else Object.assign(tabletSort, { key, dir: 'asc' });
  store('tabletSort', `${tabletSort.key}:${tabletSort.dir}`);
  renderTablets();
}

async function loadTablets() {
  const { tablets } = await api('GET', '/api/tablets');
  tabletList = tablets;
  renderTablets();
}

function renderTablets() {
  for (const btn of document.querySelectorAll('#tabletHead button.sort')) {
    const active = btn.dataset.sort === tabletSort.key;
    btn.classList.toggle('active', active);
    btn.closest('th').setAttribute('aria-sort', active ? (tabletSort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  }
  const rows = sortTablets(tabletList).map((t) => el('tr', {},
    el('td', {}, `Tablet ${t.number}`),
    el('td', {}, t.connected ? (t.lessonTitle ? `In lesson: ${t.lessonTitle}` : 'On, not in a lesson') : 'Off / not connected'),
    el('td', {}, t.connected ? 'now' : t.seenUnknown ? 'not since hub update' : ago(t.lastSeen)),
    el('td', {}, t.appVersion || '–'),
    el('td', {}, t.battery == null ? '–' : `${t.battery}%`),
    el('td', {}, t.problems.length
      ? el('span', { class: 'problems' }, `⚠ ${t.problems.join(' · ')}`)
      : el('span', { class: 'ok-text' }, '✓ All good')),
    el('td', { class: 'note-cell' },
      t.note ? el('span', { class: 'note-text' }, t.note) : el('span', { class: 'note-empty' }, '–'),
      el('button', { type: 'button', class: 'small', 'aria-label': `${t.note ? 'Edit' : 'Add'} note for Tablet ${t.number}`, onclick: () => editNote(t) }, t.note ? 'Edit' : 'Add')),
    el('td', {}, el('button', { type: 'button', class: 'small danger', onclick: () => removeTablet(t) }, 'Remove'))));
  $('tabletRows').replaceChildren(...(rows.length ? rows
    : [el('tr', {}, el('td', { colspan: '8', class: 'hint' }, 'No tablets set up yet.'))]));
}

// ---- Audit log view ---------------------------------------------------------

const AUDIT_LABELS = {
  'teacher.login': 'Teacher logged in',
  'teacher.login.failed': 'Wrong password entered',
  'lesson.start': 'Lesson started',
  'lesson.end': 'Lesson ended',
  'lesson.allowed': 'On-task sites changed',
  'lesson.remove': 'Pupil removed from lesson',
  'link.send': 'Link sent',
  'message.send': 'Message sent',
  'screens.freeze': 'Screens frozen',
  'screens.unfreeze': 'Screens unfrozen',
  'tablet.setupCode': 'Tablet setup code created',
  'tablet.enrol': 'Tablet set up',
  'tablet.remove': 'Tablet removed',
  'tablet.note': 'Tablet note changed',
  'setup.save': 'Lesson setup saved',
  'setup.delete': 'Lesson setup deleted',
};

function auditDetails(e) {
  const bits = [];
  if (e.title) bits.push(e.title);
  if (e.text) bits.push(`“${e.text}”`);
  if (e.url) bits.push(e.url);
  if (e.pupilCount != null) bits.push(`${e.pupilCount} pupil${e.pupilCount === 1 ? '' : 's'}`);
  if (e.minutes) bits.push(`${e.minutes} min`);
  if (e.number) bits.push(`Tablet ${e.number}`);
  if (e.action === 'tablet.note') bits.push(e.note ? `“${e.note}”` : 'cleared');
  if (e.replaced) bits.push('(replaced)');
  if (e.reason && e.reason !== 'teacher') bits.push(`(${e.reason})`);
  if (e.allowedDomains) bits.push(e.allowedDomains.join(', '));
  return bits.join(' · ');
}

async function loadAudit() {
  const { entries, retentionDays } = await api('GET', '/api/audit');
  $('auditNote').textContent = `What teachers have done in the hub, newest first (last 500). Entries are deleted after ${retentionDays} days. Pupils' activity is never recorded here.`;
  $('auditRows').replaceChildren(...(entries.length ? entries.map((e) => el('tr', {},
    el('td', {}, new Date(e.at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })),
    el('td', {}, AUDIT_LABELS[e.action] || e.action),
    el('td', {}, auditDetails(e)))) : [el('tr', {}, el('td', { colspan: '3', class: 'hint' }, 'Nothing recorded yet.'))]));
}

async function editNote(t) {
  const note = prompt(`Note for Tablet ${t.number}, e.g. “Away for repair”. Leave it empty to clear it.\nPlease don't write pupils' names.`, t.note || '');
  if (note === null) return;
  await api('PUT', `/api/tablets/${t.id}/note`, { note });
  loadTablets();
}

async function removeTablet(t) {
  if (!confirm(`Remove Tablet ${t.number}? It will need setting up again.`)) return;
  await api('DELETE', `/api/tablets/${t.id}`);
  loadTablets();
}

// ---- Wiring ----------------------------------------------------------------

function wire() {
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginError').textContent = '';
    try {
      const school = $('schoolField').hidden ? '' : $('schoolCode').value.trim();
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: $('password').value, school }),
        credentials: 'same-origin',
      });
      const data = await res.json().catch(() => ({}));
      if (data.needsSchoolCode) {
        showSchoolField(true);
        throw new Error('Enter your school code too. Ask your hub administrator if you don\'t know it.');
      }
      if (!res.ok) throw new Error(data.error || 'Sign-in failed');
      if (school) store('school', school.toUpperCase());
      $('password').value = '';
      $('password').type = 'password';
      $('showPassword').textContent = 'Show';
      start(data.school);
    } catch (err) {
      $('loginError').textContent = err.message;
    }
  });
  $('showPassword').addEventListener('click', () => {
    const shown = $('password').type === 'text';
    $('password').type = shown ? 'password' : 'text';
    $('showPassword').textContent = shown ? 'Show' : 'Hide';
    $('showPassword').setAttribute('aria-pressed', String(!shown));
    $('password').focus();
  });
  $('logoutBtn').addEventListener('click', async () => {
    await api('POST', '/api/logout');
    showLogin();
  });
  $('navLesson').addEventListener('click', () => setView('lesson'));
  $('navTablets').addEventListener('click', () => setView('tablets'));
  for (const btn of document.querySelectorAll('#tabletHead button.sort')) {
    btn.addEventListener('click', () => setTabletSort(btn.dataset.sort));
  }
  $('navAudit').addEventListener('click', () => setView('audit'));
  $('boardBtn').addEventListener('click', () => {
    window.open(`/board.html#${state.lessonId}`, 'classroomHubBoard');
  });
  state.attentionFirst = recall('attentionFirst') === '1';
  $('attentionFirst').checked = state.attentionFirst;
  $('attentionFirst').addEventListener('change', (e) => {
    state.attentionFirst = e.target.checked;
    store('attentionFirst', state.attentionFirst ? '1' : null);
    render();
  });

  $('startAddCustom').addEventListener('click', () => {
    const d = normaliseDomain($('startCustom').value);
    if (d && !state.startDomains.includes(d)) state.startDomains.push(d);
    $('startCustom').value = '';
    render();
  });
  $('saveSetupBtn').addEventListener('click', saveSetup);
  $('startLessonBtn').addEventListener('click', async () => {
    const { id } = await api('POST', '/api/lessons', { title: $('lessonTitle').value, allowedDomains: state.startDomains });
    $('lessonTitle').value = '';
    watch(id);
  });
  $('endLessonBtn').addEventListener('click', async () => {
    if (!confirm('End the lesson? All tablets leave and names and activity are cleared.')) return;
    await api('POST', lessonUrl('/end'));
  });
  $('linkForm').addEventListener('submit', (e) => {
    e.preventDefault();
    sendLink(null);
  });
  $('sendSelectedBtn').addEventListener('click', () => sendLink([...state.selected]));
  $('allowedForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const d = normaliseDomain($('allowedInput').value);
    if (d) allowDomain(d);
    $('allowedInput').value = '';
  });
  $('renameBtn').addEventListener('click', () => guarded(async () => {
    await api('POST', lessonUrl('/rename-requests'), { tabletIds: [...state.selected] });
    state.selected.clear();
    render();
  }));
  $('removeBtn').addEventListener('click', () => guarded(async () => {
    if (!confirm(`Remove ${state.selected.size} pupil(s) from the lesson? Their tablets go back to the join screen.`)) return;
    await api('POST', lessonUrl('/remove'), { tabletIds: [...state.selected] });
    state.selected.clear();
    render();
  }));
  $('messageForm').addEventListener('submit', (e) => {
    e.preventDefault();
    sendMessage($('messageInput').value, null);
  });
  $('msgSelectedBtn').addEventListener('click', () => sendMessage($('messageInput').value, [...state.selected]));
  $('freezeAllBtn').addEventListener('click', () => freeze(null));
  $('unfreezeAllBtn').addEventListener('click', () => unfreeze(null));
  $('freezeSelBtn').addEventListener('click', async () => { await freeze([...state.selected]); state.selected.clear(); render(); });
  $('unfreezeSelBtn').addEventListener('click', async () => { await unfreeze([...state.selected]); state.selected.clear(); render(); });
  $('clearSelBtn').addEventListener('click', () => {
    state.selected.clear();
    render();
  });

  $('setupCodeBtn').addEventListener('click', async () => {
    const { code } = await api('POST', '/api/tablets/setup-code');
    $('codeValue').textContent = `${code.slice(0, 4)} ${code.slice(4)}`;
    $('codeServer').textContent = location.origin;
    $('codeDialog').showModal();
  });

  // Count down frozen screens every second.
  setInterval(() => {
    if (state.view === 'lesson' && state.snap && state.snap.pupils && state.snap.pupils.some((p) => p.frozen)) render();
  }, 1000);

  // Keep "last seen" text fresh, and the tablets list when it is open.
  setInterval(() => {
    render();
    if (state.view === 'tablets') loadTablets().catch(() => {});
  }, 15_000);
}

function start(school) {
  $('topbarControls').hidden = false;
  if (school) {
    $('schoolName').textContent = school.name;
    $('codeSchool').textContent = school.name;
  }
  state.lessonId = recall('lessonId');
  setView('lesson');
  if (!state.ws) connect();
  else watch(state.lessonId);
}

wire();
fetch('/api/me')
  .then((r) => r.json())
  .then(({ teacher, school }) => (teacher ? start(school) : showLogin()))
  .catch(showLogin);
