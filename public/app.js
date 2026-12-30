'use strict';

const $ = (sel) => document.querySelector(sel);

const ui = {
  terminals: [],
  settings: {},
  host: {},
  selected: null,
  xterms: new Map(), // id -> { term, fit, el, opened }
  editingId: null,
};

try { ui.selected = localStorage.getItem('devdock.selected'); } catch { /* storage blocked */ }

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function act(id, action, body) {
  return api('POST', `/api/terminals/${id}/${action}`, body).catch(showError);
}

let bannerTimer;
function banner(text, isError = false) {
  const b = $('#banner');
  b.textContent = text;
  b.classList.toggle('error', isError);
  b.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { b.hidden = true; }, isError ? 6000 : 2500);
}
const showError = (err) => banner(err.message || String(err), true);

// ---------------------------------------------------------------------------
// Terminals (xterm.js views)
// ---------------------------------------------------------------------------

const XTERM_THEME = {
  background: '#0d1117', foreground: '#e6edf3', cursor: '#0d1117',
  selectionBackground: '#264f78',
  black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922',
  blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
  brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341',
  brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#f0f6fc',
};

function xtermFor(id) {
  let x = ui.xterms.get(id);
  if (!x) {
    const term = new Terminal({
      convertEol: true,
      disableStdin: true,
      scrollback: 20000,
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
      fontSize: 13,
      theme: XTERM_THEME,
      cursorInactiveStyle: 'none',
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    const el = document.createElement('div');
    el.className = 'xterm-host';
    el.hidden = true;
    $('#terms').appendChild(el);
    x = { term, fit, el, opened: false };
    ui.xterms.set(id, x);
  }
  return x;
}

function showXterm(id) {
  for (const [xid, x] of ui.xterms) x.el.hidden = xid !== id;
  const x = xtermFor(id);
  x.el.hidden = false;
  if (!x.opened) { x.term.open(x.el); x.opened = true; }
  requestAnimationFrame(() => { try { x.fit.fit(); } catch { /* not laid out yet */ } });
}

function dropXterm(id) {
  const x = ui.xterms.get(id);
  if (!x) return;
  x.term.dispose();
  x.el.remove();
  ui.xterms.delete(id);
}

window.addEventListener('resize', () => {
  const x = ui.selected && ui.xterms.get(ui.selected);
  if (x && x.opened) try { x.fit.fit(); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const STATUS_LABEL = { running: 'Running', stopped: 'Stopped', stopping: 'Stopping…', crashed: 'Crashed', exited: 'Exited' };

function select(id) {
  ui.selected = id;
  try { localStorage.setItem('devdock.selected', id || ''); } catch { /* ignore */ }
  render();
  if (id) showXterm(id);
}

function current() {
  return ui.terminals.find((t) => t.id === ui.selected);
}

function render() {
  if (!current() && ui.terminals.length) ui.selected = ui.terminals[0].id;
  renderList();
  renderDetail();
}

function renderList() {
  const list = $('#list');
  list.replaceChildren(...ui.terminals.map((t, i) => {
    const li = document.createElement('li');
    li.className = 'item' + (t.id === ui.selected ? ' selected' : '');
    li.draggable = true;
    li.dataset.id = t.id;
    li.title = `${t.cwd}\nAlt+${i + 1}`;

    const dot = document.createElement('span');
    dot.className = `dot ${t.status}`;
    dot.title = STATUS_LABEL[t.status];

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = t.name;

    const live = t.status === 'running' || t.status === 'stopping';
    const quick = document.createElement('span');
    quick.className = 'quick';

    const restartBtn = document.createElement('button');
    restartBtn.className = 'icon-btn';
    restartBtn.textContent = '↻';
    restartBtn.title = 'Restart';
    restartBtn.disabled = t.status === 'stopping';
    restartBtn.addEventListener('click', (e) => { e.stopPropagation(); act(t.id, 'restart'); });

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'icon-btn';
    toggleBtn.textContent = live ? '■' : '▶';
    toggleBtn.title = live ? 'Stop' : 'Start';
    toggleBtn.disabled = t.status === 'stopping';
    toggleBtn.addEventListener('click', (e) => { e.stopPropagation(); act(t.id, live ? 'stop' : 'start'); });

    quick.append(restartBtn, toggleBtn);

    const cmd = document.createElement('span');
    cmd.className = 'cmd';
    cmd.textContent = t.command;

    li.append(dot, name, quick, cmd);
    li.addEventListener('click', () => select(t.id));
    return li;
  }));

  $('#empty').hidden = ui.terminals.length > 0;
  $('#detail').hidden = ui.terminals.length === 0;
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function renderMeta(t) {
  const parts = [];
  if (t.status === 'running') {
    parts.push(`up ${fmtDuration(Date.now() - t.startedAt)}`);
    if (t.pid) parts.push(`pid ${t.pid}`);
  } else if (t.status === 'crashed' || t.status === 'exited') {
    parts.push(t.exitCode != null ? `exit code ${t.exitCode}` : t.signal || '');
  }
  if (t.restarts) parts.push(`${t.restarts} restart${t.restarts === 1 ? '' : 's'}`);
  if (t.watching) parts.push(`watching ${t.watch}`);
  $('#d-meta').textContent = parts.filter(Boolean).join(' · ');
}

function renderDetail() {
  const t = current();
  if (!t) return;
  $('#d-name').textContent = t.name;
  const pill = $('#d-status');
  pill.className = `pill ${t.status}`;
  pill.textContent = STATUS_LABEL[t.status];
  renderMeta(t);
  $('#d-command').textContent = t.command;
  $('#d-cwd').textContent = t.cwd;

  const url = $('#d-url');
  url.hidden = !t.url || t.status !== 'running';
  url.href = t.url || '#';
  url.textContent = t.url || '';

  const live = t.status === 'running' || t.status === 'stopping';
  const toggle = $('#btn-toggle');
  toggle.textContent = live ? '■ Stop' : '▶ Start';
  toggle.disabled = t.status === 'stopping';
  $('#btn-restart').disabled = t.status === 'stopping';
  $('#stdin-input').disabled = t.status !== 'running';

  if (!ui.host.wsl) $('[data-act="shell"]').hidden = true;
}

setInterval(() => {
  const t = current();
  if (t && t.status === 'running') renderMeta(t);
}, 1000);

// ---------------------------------------------------------------------------
// Live events
// ---------------------------------------------------------------------------

function upsert(t) {
  const i = ui.terminals.findIndex((x) => x.id === t.id);
  if (i === -1) ui.terminals.push(t);
  else ui.terminals[i] = t;
}

function connect() {
  const es = new EventSource('/api/events');

  es.addEventListener('snapshot', (e) => {
    const snap = JSON.parse(e.data);
    ui.terminals = snap.terminals;
    ui.settings = snap.settings;
    ui.host = snap.host;
    $('#opt-stop-on-close').checked = !!ui.settings.stopOnWindowClose;

    const ids = new Set(ui.terminals.map((t) => t.id));
    for (const id of [...ui.xterms.keys()]) if (!ids.has(id)) dropXterm(id);
    for (const t of ui.terminals) {
      const x = xtermFor(t.id);
      x.term.reset();
      x.term.write(snap.buffers[t.id] || '');
    }
    $('#banner').hidden = true;
    render();
    if (ui.selected) showXterm(ui.selected);
  });

  es.addEventListener('status', (e) => {
    const { terminal } = JSON.parse(e.data);
    upsert(terminal);
    render();
  });

  es.addEventListener('output', (e) => {
    const { id, data } = JSON.parse(e.data);
    xtermFor(id).term.write(data);
  });

  es.addEventListener('clear', (e) => {
    const { id } = JSON.parse(e.data);
    xtermFor(id).term.reset();
  });

  es.addEventListener('removed', (e) => {
    const { id } = JSON.parse(e.data);
    ui.terminals = ui.terminals.filter((t) => t.id !== id);
    dropXterm(id);
    if (ui.selected === id) ui.selected = null;
    render();
    if (ui.selected) showXterm(ui.selected);
  });

  es.addEventListener('settings', (e) => {
    ui.settings = JSON.parse(e.data);
    $('#opt-stop-on-close').checked = !!ui.settings.stopOnWindowClose;
  });

  es.addEventListener('shutdown', () => {
    es.close();
    $('#overlay').hidden = false;
    setTimeout(() => window.close(), 400);
  });

  es.onerror = () => {
    if ($('#overlay').hidden) banner('Lost connection to DevDock — retrying…', true);
  };
}

// ---------------------------------------------------------------------------
// Add / edit dialog
// ---------------------------------------------------------------------------

const dlg = $('#dlg');
const form = $('#dlg-form');

function openDialog(t) {
  ui.editingId = t ? t.id : null;
  $('#dlg-title').textContent = t ? 'Edit terminal' : 'New terminal';
  $('#dlg-save').textContent = t ? 'Save' : 'Add';
  $('#start-row').hidden = !!t;
  form.cwd.value = t ? t.cwd : (current()?.cwd ? current().cwd.replace(/[^/]+$/, '') : `${ui.host.home || '~'}/code/`);
  form.command.value = t ? t.command : '';
  form.name.value = t ? t.name : '';
  form.watch.value = t ? t.watch || '' : '';
  form.start.checked = true;
  const others = ui.terminals.filter((x) => !t || x.id !== t.id);
  const deps = new Set(t?.dependsOn || []);
  $('#deps-row').hidden = others.length === 0;
  $('#deps').replaceChildren(...others.map((x) => {
    const row = document.createElement('label');
    row.className = 'check';
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: x.id, checked: deps.has(x.id) });
    const name = Object.assign(document.createElement('span'), { textContent: x.name });
    row.append(box, name);
    return row;
  }));
  $('#dlg-error').hidden = true;
  $('#scripts').replaceChildren();
  $('#cwd-hint').textContent = '';
  dlg.showModal();
  form.cwd.focus();
  form.cwd.setSelectionRange(form.cwd.value.length, form.cwd.value.length);
  inspectCwd();
}

let inspectTimer;
function inspectCwd() {
  clearTimeout(inspectTimer);
  inspectTimer = setTimeout(async () => {
    const value = form.cwd.value;
    const [info, dirs] = await Promise.all([
      api('GET', `/api/inspect?cwd=${encodeURIComponent(value)}`),
      api('GET', `/api/dirs?prefix=${encodeURIComponent(value)}`),
    ]).catch(() => [null, []]);
    if (!info || form.cwd.value !== value) return;

    $('#dirs').replaceChildren(...dirs.map((d) => Object.assign(document.createElement('option'), { value: d })));

    const hint = $('#cwd-hint');
    if (!info.exists) {
      hint.className = 'hint bad';
      hint.textContent = value.trim() ? `Not found: ${info.cwd}` : '';
    } else if (info.scripts) {
      hint.className = 'hint ok';
      hint.textContent = `✓ ${info.packageName || 'package.json'} — pick a script below${info.hasNvmrc ? ' · has .nvmrc' : ''}`;
    } else {
      hint.className = 'hint';
      hint.textContent = `✓ ${info.cwd} (no package.json)`;
    }

    const scripts = Object.keys(info.scripts || {});
    $('#scripts').replaceChildren(...scripts.map((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = s;
      b.title = info.scripts[s];
      b.classList.toggle('on', form.command.value === `npm run ${s}`);
      b.addEventListener('click', () => {
        form.command.value = `npm run ${s}`;
        for (const c of $('#scripts').children) c.classList.toggle('on', c === b);
      });
      return b;
    }));
  }, 150);
}

form.cwd.addEventListener('input', inspectCwd);
$('#dlg-cancel').addEventListener('click', () => dlg.close());

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    cwd: form.cwd.value,
    command: form.command.value,
    name: form.name.value,
    watch: form.watch.value,
    dependsOn: [...$('#deps').querySelectorAll('input:checked')].map((b) => b.value),
  };
  try {
    if (ui.editingId) {
      await api('PUT', `/api/terminals/${ui.editingId}`, body);
    } else {
      const t = await api('POST', '/api/terminals', { ...body, start: form.start.checked });
      upsert(t);
      select(t.id);
    }
    dlg.close();
  } catch (err) {
    $('#dlg-error').textContent = err.message;
    $('#dlg-error').hidden = false;
  }
});

function confirmDialog(text, yesLabel = 'Remove') {
  return new Promise((resolve) => {
    const d = $('#confirm');
    $('#confirm-text').textContent = text;
    $('#confirm-yes').textContent = yesLabel;
    d.addEventListener('close', () => resolve(d.returnValue === 'yes'), { once: true });
    d.returnValue = '';
    d.showModal();
  });
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

$('#btn-new').addEventListener('click', () => openDialog());
$('#btn-new-empty').addEventListener('click', () => openDialog());

$('#btn-restart').addEventListener('click', () => current() && act(current().id, 'restart'));
$('#btn-toggle').addEventListener('click', () => {
  const t = current();
  if (!t) return;
  act(t.id, t.status === 'running' ? 'stop' : 'start');
});

$('#btn-restart-all').addEventListener('click', () => api('POST', '/api/restart-all').catch(showError));
$('#btn-stop-all').addEventListener('click', () => api('POST', '/api/stop-all').catch(showError));
$('#btn-quit').addEventListener('click', () => api('POST', '/api/quit').catch(showError));
$('#opt-stop-on-close').addEventListener('change', (e) =>
  api('POST', '/api/settings', { stopOnWindowClose: e.target.checked }).catch(showError));

const more = $('#more');
const appMenu = $('#app-menu');
$('#btn-more').addEventListener('click', (e) => { e.stopPropagation(); appMenu.hidden = true; more.hidden = !more.hidden; });
$('#btn-app-menu').addEventListener('click', (e) => { e.stopPropagation(); more.hidden = true; appMenu.hidden = !appMenu.hidden; });
// Keep the menu open when the checkbox is clicked, so the person sees it change.
appMenu.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => { more.hidden = true; appMenu.hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { more.hidden = true; appMenu.hidden = true; } });
more.addEventListener('click', async (e) => {
  const action = e.target.dataset.act;
  const t = current();
  if (!action || !t) return;
  more.hidden = true;
  switch (action) {
    case 'edit': return openDialog(t);
    case 'shell': return act(t.id, 'open-shell');
    case 'editor': return act(t.id, 'open-editor');
    case 'log': return window.open(`/api/terminals/${t.id}/log`, '_blank');
    case 'clear': return act(t.id, 'clear');
    case 'clear-log':
      if (await confirmDialog(`Clear the output and delete the saved log for “${t.name}”?`, 'Clear')) {
        act(t.id, 'clear-log');
      }
      return;
    case 'delete':
      if (await confirmDialog(`Remove “${t.name}”? Its script will be stopped and its log deleted.`)) {
        api('DELETE', `/api/terminals/${t.id}`).catch(showError);
      }
  }
});

$('#stdin').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#stdin-input');
  const t = current();
  if (!t) return;
  act(t.id, 'input', { data: `${input.value}\n` });
  input.value = '';
});

// Drag to reorder the sidebar.
let dragId = null;
$('#list').addEventListener('dragstart', (e) => { dragId = e.target.closest('.item')?.dataset.id; });
$('#list').addEventListener('dragover', (e) => {
  const li = e.target.closest('.item');
  if (!li || !dragId) return;
  e.preventDefault();
  for (const el of $('#list').children) el.classList.toggle('drag-over', el === li);
});
$('#list').addEventListener('drop', (e) => {
  const li = e.target.closest('.item');
  if (!li || !dragId) return;
  e.preventDefault();
  const ids = ui.terminals.map((t) => t.id).filter((id) => id !== dragId);
  ids.splice(ids.indexOf(li.dataset.id), 0, dragId);
  dragId = null;
  api('POST', '/api/reorder', { ids }).catch(showError);
});
$('#list').addEventListener('dragend', () => {
  dragId = null;
  for (const el of $('#list').children) el.classList.remove('drag-over');
});

document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || dlg.open) return;
  const t = current();
  const key = e.key.toLowerCase();
  if (key === 'r' && t) { e.preventDefault(); act(t.id, 'restart'); }
  else if (key === 's' && t) { e.preventDefault(); $('#btn-toggle').click(); }
  else if (key === 'n') { e.preventDefault(); openDialog(); }
  else if (/^[1-9]$/.test(key) && ui.terminals[Number(key) - 1]) { e.preventDefault(); select(ui.terminals[Number(key) - 1].id); }
});

connect();
