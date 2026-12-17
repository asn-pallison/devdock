#!/usr/bin/env node
'use strict';

// DevDock — keeps a set of dev scripts (npm run …) running, restarts them on
// demand, and restores them on the next launch.
//
// Runs inside WSL (or any Linux/macOS box). The UI is served on 127.0.0.1 and
// opened from Windows as an Edge "app" window by bin/devdock.sh.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile, execFileSync } = require('node:child_process');

const HOME = process.env.DEVDOCK_HOME || path.join(os.homedir(), '.devdock');
const STATE_FILE = path.join(HOME, 'state.json');
const LOG_DIR = path.join(HOME, 'logs');
const PORT = Number(process.env.DEVDOCK_PORT || 4280);
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const BUFFER_MAX = 512 * 1024;        // in-memory scrollback per terminal
const LOG_MAX = 5 * 1024 * 1024;      // log file is rotated past this size
const STOP_TIMEOUT_MS = 5000;         // SIGTERM grace before SIGKILL
const WINDOW_CLOSE_GRACE_MS = 15000;  // survive a page reload without stopping
const WATCH_DEBOUNCE_MS = 400;
const READY_TIMEOUT_MS = 60000;       // Restart all: longest wait for a dependency's URL
const WATCH_IGNORE = /(^|[\\/])(node_modules|\.git|dist|build|coverage|\.next|\.turbo|\.cache)([\\/]|$)/;

const IS_WIN = process.platform === 'win32';
const WSL_DISTRO = process.env.WSL_DISTRO_NAME || null;

fs.mkdirSync(LOG_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Persistent state
// ---------------------------------------------------------------------------

let state = { settings: { stopOnWindowClose: true }, terminals: [] };
try {
  const loaded = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  state = { ...state, ...loaded, settings: { ...state.settings, ...loaded.settings } };
} catch (err) {
  if (err.code !== 'ENOENT') console.error(`Could not read ${STATE_FILE}: ${err.message}`);
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 100);
}
function saveNow() {
  clearTimeout(saveTimer);
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

const findTerminal = (id) => state.terminals.find((t) => t.id === id);

// ---------------------------------------------------------------------------
// Runtime (per-terminal process state, not persisted)
// ---------------------------------------------------------------------------

const runtime = new Map();
function rt(id) {
  let r = runtime.get(id);
  if (!r) {
    r = {
      child: null, pid: null, status: 'stopped', startedAt: null,
      exitCode: null, signal: null, url: null, restarts: 0,
      buffer: '', log: null, stopping: false, stopPromise: null,
      watchers: [], watchKey: null, watchTimer: null, pendingOut: '',
    };
    runtime.set(id, r);
  }
  return r;
}

function view(t) {
  const r = rt(t.id);
  return {
    ...t,
    status: r.status, pid: r.pid, startedAt: r.startedAt, exitCode: r.exitCode,
    signal: r.signal, url: r.url, restarts: r.restarts, watching: r.watchers.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Output handling
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const stripAnsi = (s) => s.replace(ANSI_RE, '');
const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?[^\s'"`)]*/;

function appendOutput(id, text) {
  const r = rt(id);
  r.buffer += text;
  if (r.buffer.length > BUFFER_MAX) {
    const cut = r.buffer.length - Math.floor(BUFFER_MAX * 0.75);
    const nl = r.buffer.indexOf('\n', cut);
    r.buffer = r.buffer.slice(nl === -1 ? cut : nl + 1);
  }
  if (r.log) r.log.write(text);

  if (!r.url) {
    const m = stripAnsi(text).match(URL_RE);
    if (m) {
      r.url = m[0].replace('0.0.0.0', 'localhost').replace(/[.,;:]+$/, '');
      broadcastStatus(id);
    }
  }

  // Batch output events so a chatty script doesn't flood the UI.
  if (!r.pendingOut) setTimeout(() => flushOutput(id), 30);
  r.pendingOut += text;
}

function flushOutput(id) {
  const r = rt(id);
  if (!r.pendingOut) return;
  broadcast('output', { id, data: r.pendingOut });
  r.pendingOut = '';
}

const stamp = () => new Date().toLocaleTimeString();
function sysLine(id, text, color = 36) {
  appendOutput(id, `\x1b[${color}m${text}\x1b[0m\n`);
}

function openLog(id) {
  const r = rt(id);
  if (r.log) return;
  const file = path.join(LOG_DIR, `${id}.log`);
  try {
    if (fs.statSync(file).size > LOG_MAX) fs.renameSync(file, `${file}.1`);
  } catch { /* no log yet */ }
  r.log = fs.createWriteStream(file, { flags: 'a' });
}

function closeLog(id) {
  const r = rt(id);
  if (r.log) { r.log.end(); r.log = null; }
}

// ---------------------------------------------------------------------------
// Process control
// ---------------------------------------------------------------------------

function procStat(pid) {
  // Returns { ppid, pgid, state } from /proc, or null if the process is gone.
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return { state: f[0], ppid: Number(f[1]), pgid: Number(f[2]) };
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (IS_WIN || !fs.existsSync('/proc')) {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  const st = procStat(pid);
  return !!st && st.state !== 'Z';
}

// Every process descended from `root`, plus anything still in its process group
// (catches children that were already re-parented to init).
function treePids(root) {
  if (IS_WIN || !fs.existsSync('/proc')) return [root];
  const children = new Map();
  const group = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const st = procStat(name);
    if (!st) continue;
    const pid = Number(name);
    if (!children.has(st.ppid)) children.set(st.ppid, []);
    children.get(st.ppid).push(pid);
    if (st.pgid === root) group.push(pid);
  }
  const out = new Set([root, ...group]);
  const queue = [root, ...group];
  while (queue.length) {
    for (const c of children.get(queue.pop()) || []) {
      if (!out.has(c)) { out.add(c); queue.push(c); }
    }
  }
  return [...out];
}

function signalTree(root, pids, sig) {
  if (IS_WIN) {
    execFile('taskkill', ['/pid', String(root), '/T', '/F'], () => {});
    return;
  }
  try { process.kill(-root, sig); } catch { /* group gone */ }
  for (const p of pids) {
    try { process.kill(p, sig); } catch { /* already gone */ }
  }
}

function start(id) {
  const t = findTerminal(id);
  const r = rt(id);
  if (!t || r.child || r.stopping) return;

  openLog(id);
  if (!fs.existsSync(t.cwd)) {
    sysLine(id, `✖ Folder not found: ${t.cwd}`, 31);
    r.status = 'crashed';
    broadcastStatus(id);
    return;
  }

  sysLine(id, `\n▶ ${t.command}    \x1b[2m${t.cwd} · ${stamp()}`);
  const env = { ...process.env, FORCE_COLOR: '1', CLICOLOR_FORCE: '1' };
  const child = IS_WIN
    ? spawn(t.command, { cwd: t.cwd, env, shell: true, windowsHide: true })
    : spawn('bash', ['-lc', t.command], { cwd: t.cwd, env, detached: true });

  Object.assign(r, {
    child, pid: child.pid, status: 'running', startedAt: Date.now(),
    exitCode: null, signal: null, url: null,
  });

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => appendOutput(id, d));
  child.stderr.on('data', (d) => appendOutput(id, d));
  child.stdin.on('error', () => {});
  child.on('error', (err) => {
    sysLine(id, `✖ ${err.message}`, 31);
    if (r.child === child) {
      Object.assign(r, { child: null, pid: null, status: 'crashed' });
      broadcastStatus(id);
    }
  });
  child.on('exit', (code, signal) => {
    if (r.child !== child) return;
    const intentional = r.stopping;
    Object.assign(r, {
      child: null, pid: null, exitCode: code, signal,
      status: intentional ? 'stopped' : code === 0 ? 'exited' : 'crashed',
    });
    if (intentional) sysLine(id, `■ Stopped · ${stamp()}`, 33);
    else if (code === 0) sysLine(id, `■ Exited normally · ${stamp()}`, 34);
    else sysLine(id, `✖ Exited with ${code ?? signal} · ${stamp()}`, 31);
    broadcastStatus(id);
  });

  broadcastStatus(id);
}

function stop(id) {
  const r = rt(id);
  if (!r.child) return Promise.resolve();
  if (r.stopPromise) return r.stopPromise;

  r.stopping = true;
  r.status = 'stopping';
  broadcastStatus(id);

  const root = r.child.pid;
  const pids = treePids(root);
  signalTree(root, pids, 'SIGTERM');

  r.stopPromise = new Promise((resolve) => {
    const began = Date.now();
    let killed = false;
    const poll = setInterval(() => {
      const alive = pids.filter(isAlive);
      if (alive.length === 0 && !r.child) {
        clearInterval(poll);
        return resolve();
      }
      const waited = Date.now() - began;
      if (!killed && waited > STOP_TIMEOUT_MS) {
        killed = true;
        sysLine(id, `… still running after ${STOP_TIMEOUT_MS / 1000}s, sending SIGKILL`, 33);
        signalTree(root, alive, 'SIGKILL');
      }
      if (waited > STOP_TIMEOUT_MS + 3000) {
        clearInterval(poll);
        resolve();
      }
    }, 100);
  }).finally(() => {
    r.stopPromise = null;
    r.stopping = false;
    if (r.status === 'stopping') r.status = 'stopped';
    broadcastStatus(id);
  });
  return r.stopPromise;
}

async function restart(id, reason) {
  const r = rt(id);
  if (reason) sysLine(id, `\n↻ ${reason}`, 35);
  if (r.child) await stop(id);
  r.restarts += 1;
  start(id);
}

// Resolves when the run prints its URL, stops running, or the timeout ends.
function whenReady(id, timeoutMs = READY_TIMEOUT_MS) {
  const r = rt(id);
  const began = Date.now();
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      const result = r.url ? 'ready' : !r.child ? 'stopped' : Date.now() - began > timeoutMs ? 'timeout' : null;
      if (result) { clearInterval(poll); resolve(result); }
    }, 200);
  });
}

// Restart all: stop everything, then start each terminal after the terminals it
// depends on print their URL. Terminals without dependencies start together.
async function restartInOrder(ids) {
  await Promise.all(ids.map((id) => stop(id)));
  const inSet = new Set(ids);
  const done = new Map();   // id -> promise that resolves once the terminal is started
  const ready = new Map();  // id -> promise of its whenReady result, shared by dependents
  const readyAfterStart = (id) => {
    if (!ready.has(id)) ready.set(id, launch(id).then(() => whenReady(id)));
    return ready.get(id);
  };
  const launch = (id) => {
    if (done.has(id)) return done.get(id);
    const p = (async () => {
      const t = findTerminal(id);
      const deps = (t?.dependsOn || []).filter((d) => inSet.has(d) && d !== id);
      if (deps.length) {
        const names = deps.map((d) => findTerminal(d)?.name || d).join(', ');
        sysLine(id, `\n⏳ Waiting for ${names}`, 35);
        const results = await Promise.all(deps.map(readyAfterStart));
        deps.forEach((d, i) => {
          if (results[i] !== 'ready') {
            const why = results[i] === 'timeout' ? `showed no URL after ${READY_TIMEOUT_MS / 1000}s` : 'is not running';
            sysLine(id, `⚠ ${findTerminal(d)?.name || d} ${why}. Starting anyway.`, 33);
          }
        });
      }
      sysLine(id, `\n↻ Restart all`, 35);
      rt(id).restarts += 1;
      start(id);
    })();
    done.set(id, p);
    return p;
  };
  await Promise.all(ids.map(launch));
}

// True if `deps` lead back to `id` through other terminals' dependsOn.
function makesCycle(id, deps) {
  const seen = new Set();
  const queue = [...deps];
  while (queue.length) {
    const d = queue.pop();
    if (d === id) return true;
    if (seen.has(d)) continue;
    seen.add(d);
    queue.push(...(findTerminal(d)?.dependsOn || []));
  }
  return false;
}

function setWanted(id, wanted) {
  const t = findTerminal(id);
  if (t && t.wantRunning !== wanted) {
    t.wantRunning = wanted;
    save();
  }
  syncWatch(id);
}

// ---------------------------------------------------------------------------
// Optional file watching: restart when files under the watched paths change.
// Active whenever the terminal is meant to be running, so fixing a crash by
// saving a file brings it back up.
// ---------------------------------------------------------------------------

function syncWatch(id) {
  const t = findTerminal(id);
  const r = rt(id);
  const watch = t && t.wantRunning && t.watch ? t.watch.trim() : '';
  const key = watch ? `${t.cwd}|${watch}` : null;
  if (key === r.watchKey) return;

  for (const w of r.watchers) w.close();
  r.watchers = [];
  r.watchKey = key;
  if (!key) { broadcastStatus(id); return; }

  for (const rel of watch.split(',').map((s) => s.trim()).filter(Boolean)) {
    const abs = path.resolve(t.cwd, rel);
    try {
      const w = fs.watch(abs, { recursive: true }, (_event, file) => {
        if (file && WATCH_IGNORE.test(file)) return;
        clearTimeout(r.watchTimer);
        r.watchTimer = setTimeout(() => {
          restart(id, `Change detected: ${path.join(rel, file || '')}`);
        }, WATCH_DEBOUNCE_MS);
      });
      w.on('error', () => {});
      r.watchers.push(w);
    } catch (err) {
      sysLine(id, `⚠ Can't watch ${abs}: ${err.message}`, 33);
    }
  }
  broadcastStatus(id);
}

// ---------------------------------------------------------------------------
// Helpers for the edit dialog
// ---------------------------------------------------------------------------

function normalizeCwd(input) {
  let p = String(input || '').trim().replace(/^["']|["']$/g, '');
  if (!p) return p;
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  if (!IS_WIN) {
    // \\wsl.localhost\Ubuntu\home\me  or  \\wsl$\Ubuntu\home\me  ->  /home/me
    const unc = p.match(/^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)?$/i);
    if (unc) p = (unc[1] || '\\').replace(/\\/g, '/');
    // C:\code\app -> /mnt/c/code/app
    else if (/^[A-Za-z]:[\\/]/.test(p)) {
      try { p = execFileSync('wslpath', ['-u', p]).toString().trim(); }
      catch { p = `/mnt/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, '/')}`; }
    }
  }
  return path.resolve(p);
}

function inspectDir(input) {
  const cwd = normalizeCwd(input);
  const out = { cwd, exists: false, scripts: null, packageName: null, hasNvmrc: false };
  try { out.exists = fs.statSync(cwd).isDirectory(); } catch { /* missing */ }
  if (!out.exists) return out;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    out.scripts = pkg.scripts || {};
    out.packageName = pkg.name || null;
  } catch { /* not a node project */ }
  out.hasNvmrc = fs.existsSync(path.join(cwd, '.nvmrc'));
  return out;
}

function completeDirs(input) {
  const raw = String(input || '');
  if (!raw) return [];
  const full = raw.endsWith('/') ? normalizeCwd(raw) + '/' : normalizeCwd(raw);
  const dir = full.endsWith('/') ? full : path.dirname(full);
  const prefix = full.endsWith('/') ? '' : path.basename(full);
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix) && (prefix.startsWith('.') || !e.name.startsWith('.')))
      .slice(0, 50)
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

function openShell(t) {
  return new Promise((resolve, reject) => {
    if (!WSL_DISTRO) return reject(new Error('Opening a shell is only supported when DevDock runs in WSL.'));
    const args = ['--title', t.name, 'wsl.exe', '-d', WSL_DISTRO, '--cd', t.cwd];
    execFile('wt.exe', args, { cwd: '/mnt/c' }, (err) => (err ? reject(err) : resolve()));
  });
}

function openInEditor(t) {
  return new Promise((resolve, reject) => {
    execFile('bash', ['-lc', 'code "$1"', 'bash', t.cwd], (err) => (err ? reject(new Error('Could not run `code` — is VS Code on your PATH?')) : resolve()));
  });
}

// ---------------------------------------------------------------------------
// Server-sent events
// ---------------------------------------------------------------------------

const clients = new Set();
let closeTimer = null;

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const res of clients) send(res, event, data);
}
function broadcastStatus(id) {
  const t = findTerminal(id);
  if (t) broadcast('status', { terminal: view(t) });
}
function snapshot() {
  for (const id of runtime.keys()) flushOutput(id);
  return {
    settings: state.settings,
    host: { wsl: WSL_DISTRO, platform: process.platform, home: os.homedir() },
    terminals: state.terminals.map(view),
    buffers: Object.fromEntries(state.terminals.map((t) => [t.id, rt(t.id).buffer])),
  };
}

function handleEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  clients.add(res);
  clearTimeout(closeTimer);
  send(res, 'snapshot', snapshot());
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => {
    clearInterval(ping);
    clients.delete(res);
    if (clients.size === 0 && state.settings.stopOnWindowClose) {
      closeTimer = setTimeout(() => shutdown('window closed'), WINDOW_CLOSE_GRACE_MS);
    }
  });
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

// This server runs arbitrary commands, so refuse anything that isn't plainly
// coming from the local UI (guards against DNS rebinding and cross-site POSTs).
function isTrusted(req) {
  if (!LOCAL_HOST_RE.test(req.headers.host || '')) return false;
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN_RE.test(origin)) return false;
  if (req.method !== 'GET' && !(req.headers['content-type'] || '').startsWith('application/json')) return false;
  return true;
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const STATIC = {
  '/vendor/xterm.js': path.join(__dirname, 'node_modules/@xterm/xterm/lib/xterm.js'),
  '/vendor/xterm.css': path.join(__dirname, 'node_modules/@xterm/xterm/css/xterm.css'),
  '/vendor/addon-fit.js': path.join(__dirname, 'node_modules/@xterm/addon-fit/lib/addon-fit.js'),
};

function serveStatic(pathname, res) {
  let file = STATIC[pathname];
  if (!file) {
    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 404, { error: 'Not found' });
  }
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function validateTerminal(body, existing = {}) {
  const t = {
    name: String(body.name ?? existing.name ?? '').trim(),
    cwd: body.cwd !== undefined ? normalizeCwd(body.cwd) : existing.cwd,
    command: String(body.command ?? existing.command ?? '').trim(),
    watch: String(body.watch ?? existing.watch ?? '').trim(),
    dependsOn: [...new Set(Array.isArray(body.dependsOn) ? body.dependsOn.map(String) : existing.dependsOn || [])]
      .filter((d) => d !== existing.id && findTerminal(d)),
  };
  if (existing.id && makesCycle(existing.id, t.dependsOn)) {
    throw new Error('That would make a loop: a terminal it depends on already depends on it.');
  }
  if (!t.cwd) throw new Error('Folder is required.');
  if (!t.command) throw new Error('Command is required.');
  if (!t.name) t.name = `${path.basename(t.cwd)} · ${t.command.replace(/^npm run /, '')}`;
  return t;
}

async function route(req, res, url) {
  const { pathname } = url;
  const m = pathname.match(/^\/api\/terminals\/([\w-]+)(?:\/([\w-]+))?$/);

  if (req.method === 'GET' && pathname === '/api/events') return handleEvents(req, res);
  if (req.method === 'GET' && pathname === '/api/inspect') return json(res, 200, inspectDir(url.searchParams.get('cwd')));
  if (req.method === 'GET' && pathname === '/api/dirs') return json(res, 200, completeDirs(url.searchParams.get('prefix')));

  if (req.method === 'GET' && m && m[2] === 'log') {
    const file = path.join(LOG_DIR, `${m[1]}.log`);
    fs.readFile(file, 'utf8', (err, data) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err ? '(no log yet)' : stripAnsi(data));
    });
    return;
  }

  if (req.method === 'GET') return serveStatic(pathname, res);

  const body = await readBody(req);

  if (req.method === 'POST' && pathname === '/api/terminals') {
    const t = { id: crypto.randomBytes(4).toString('hex'), ...validateTerminal(body), wantRunning: body.start !== false };
    state.terminals.push(t);
    save();
    broadcastStatus(t.id);
    if (t.wantRunning) { start(t.id); syncWatch(t.id); }
    return json(res, 201, view(t));
  }

  if (req.method === 'POST' && pathname === '/api/reorder') {
    const order = new Map((body.ids || []).map((id, i) => [id, i]));
    state.terminals.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    save();
    broadcast('snapshot', snapshot());
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    state.settings = { ...state.settings, ...body };
    save();
    broadcast('settings', state.settings);
    return json(res, 200, state.settings);
  }

  if (req.method === 'POST' && pathname === '/api/restart-all') {
    const ids = state.terminals.filter((t) => t.wantRunning || rt(t.id).child).map((t) => t.id);
    ids.forEach((id) => setWanted(id, true));
    // Waiting for dependencies can take a while; the UI follows it through events.
    restartInOrder(ids).catch((err) => console.error(`Restart all: ${err.message}`));
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/stop-all') {
    state.terminals.forEach((t) => setWanted(t.id, false));
    await Promise.all(state.terminals.map((t) => stop(t.id)));
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/quit') {
    json(res, 200, { ok: true });
    shutdown('quit from UI');
    return;
  }

  if (!m) return json(res, 404, { error: 'Not found' });
  const id = m[1];
  const t = findTerminal(id);
  if (!t) return json(res, 404, { error: 'No such terminal' });

  if (req.method === 'PUT' && !m[2]) {
    const before = { cwd: t.cwd, command: t.command };
    Object.assign(t, validateTerminal(body, t));
    save();
    syncWatch(id);
    broadcastStatus(id);
    if (rt(id).child && (before.cwd !== t.cwd || before.command !== t.command)) {
      restart(id, 'Settings changed');
    }
    return json(res, 200, view(t));
  }

  if (req.method === 'DELETE' && !m[2]) {
    t.wantRunning = false;
    syncWatch(id);
    await stop(id);
    closeLog(id);
    state.terminals = state.terminals.filter((x) => x.id !== id);
    for (const x of state.terminals) {
      if (x.dependsOn?.includes(id)) x.dependsOn = x.dependsOn.filter((d) => d !== id);
    }
    runtime.delete(id);
    save();
    fs.rm(path.join(LOG_DIR, `${id}.log`), { force: true }, () => {});
    broadcast('removed', { id });
    return json(res, 200, { ok: true });
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });

  switch (m[2]) {
    case 'start':
      setWanted(id, true);
      start(id);
      return json(res, 200, view(t));
    case 'stop':
      setWanted(id, false);
      await stop(id);
      return json(res, 200, view(t));
    case 'restart':
      setWanted(id, true);
      await restart(id);
      return json(res, 200, view(t));
    case 'clear':
      rt(id).buffer = '';
      broadcast('clear', { id });
      return json(res, 200, { ok: true });
    case 'clear-log': {
      // The write stream uses append mode, so it keeps writing at the new end.
      const file = path.join(LOG_DIR, `${id}.log`);
      await fs.promises.truncate(file).catch(() => {});
      await fs.promises.rm(`${file}.1`, { force: true });
      rt(id).buffer = '';
      broadcast('clear', { id });
      return json(res, 200, { ok: true });
    }
    case 'input': {
      const r = rt(id);
      if (!r.child) return json(res, 409, { error: 'Not running' });
      r.child.stdin.write(String(body.data ?? ''));
      return json(res, 200, { ok: true });
    }
    case 'open-shell':
      await openShell(t);
      return json(res, 200, { ok: true });
    case 'open-editor':
      await openInEditor(t);
      return json(res, 200, { ok: true });
    default:
      return json(res, 404, { error: 'Unknown action' });
  }
}

const server = http.createServer((req, res) => {
  if (!isTrusted(req)) return json(res, 403, { error: 'Forbidden' });
  const url = new URL(req.url, `http://${req.headers.host}`);
  route(req, res, url).catch((err) => {
    if (!res.headersSent) json(res, 400, { error: err.message });
  });
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down (${reason})…`);
  broadcast('shutdown', { reason });
  // Stop processes but keep `wantRunning`, so the next launch restores them.
  for (const t of state.terminals) for (const w of rt(t.id).watchers) w.close();
  await Promise.all(state.terminals.map((t) => stop(t.id)));
  for (const t of state.terminals) closeLog(t.id);
  saveNow();
  for (const res of clients) res.end();
  server.close();
  setTimeout(() => process.exit(0), 200);
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => shutdown(sig));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`DevDock is already running on http://localhost:${PORT}`);
    process.exit(0);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  console.log(`DevDock running on http://localhost:${PORT}  (state: ${STATE_FILE})`);
  for (const t of state.terminals) {
    if (t.wantRunning) {
      start(t.id);
      syncWatch(t.id);
    }
  }
});
