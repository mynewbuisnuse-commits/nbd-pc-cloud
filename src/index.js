// NBD cloud PC companion.
//
// Portable replacement for the Windows-only C# companion. It speaks the exact
// same Worker API (/internal/pc/*) with the same x-pc-secret header:
//
//   register -> heartbeat loop -> poll jobs -> run Python in an isolated
//   per-job workspace -> upload output files -> complete job
//
// Designed to run anywhere Node + Python 3 are available: Render (free web
// service), Fly.io, Oracle Cloud Always Free, any $5 VPS, or a Docker host.
// No dependencies — only Node built-ins + the system Python 3.
//
// Environment:
//   NBD_API_URL            Worker base URL (default: production workers.dev)
//   NBD_PC_SECRET          must match the Worker PC_SECRET secret (required)
//   NBD_NODE_NAME          display name in the admin panel
//   NBD_NODE_ID            stable node id (default: cloud-<hostname>)
//   NBD_PYTHON             python executable (default: auto-detect)
//   PORT                   HTTP port for /health (default 8080; hosts set this)
//   NBD_POLL_SECONDS       job poll interval (default 5, clamp 1..30)
//   NBD_HEARTBEAT_SECONDS  heartbeat interval (default 30, clamp 10..300)
//   NBD_JOB_TIMEOUT_SECONDS job timeout (default 120, clamp 10..900)
//   NBD_WORKSPACE_ROOT     job workspace root (default: os.tmpdir()/nbd-jobs)

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 'cloud-1.0.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const clip = (s, max) => {
  const text = String(s || '');
  return text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text;
};

const config = {
  apiBaseUrl: (process.env.NBD_API_URL || 'https://nabd-api.mynewbuisnuse.workers.dev').replace(/\/$/, ''),
  secret: process.env.NBD_PC_SECRET || '',
  nodeName: process.env.NBD_NODE_NAME || 'NBD Cloud Companion',
  nodeId: process.env.NBD_NODE_ID || `cloud-${(os.hostname() || 'node').toLowerCase().replace(/[^a-z0-9-_]+/g, '-')}`,
  pythonBin: process.env.NBD_PYTHON || '',
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || '0.0.0.0',
  pollSeconds: clamp(Number(process.env.NBD_POLL_SECONDS || 5), 1, 30),
  heartbeatSeconds: clamp(Number(process.env.NBD_HEARTBEAT_SECONDS || 30), 10, 300),
  jobTimeoutSeconds: clamp(Number(process.env.NBD_JOB_TIMEOUT_SECONDS || 120), 10, 900),
  workspaceRoot: process.env.NBD_WORKSPACE_ROOT || path.join(os.tmpdir(), 'nbd-jobs'),
};

let python = null; // { exe, prefixArgs, version }
let registeredNodeId = null;
let stopping = false;
let currentChild = null;
const state = {
  startedAt: new Date().toISOString(),
  registered: false,
  jobsRun: 0,
  lastJobAt: null,
  lastError: null,
};

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
};

function mimeFor(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function headerSafeFilename(name) {
  const safe = String(name || 'nbd-output')
    .replace(/[^\x20-\x7e"]/g, '_')
    .replace(/"/g, '_')
    .trim();
  return (safe || 'nbd-output').slice(0, 120);
}

/* ───────────────────────── Worker API client ───────────────────────── */

async function api(pathname, { method = 'GET', body = null, headers = {}, timeoutMs = 60_000 } = {}) {
  const url = `${config.apiBaseUrl}${pathname}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'x-pc-secret': config.secret,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (res.status === 204) return { status: 204, data: null };
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const err = new Error(`${method} ${pathname} failed (${res.status}): ${String(text).slice(0, 400)}`);
      err.status = res.status;
      throw err;
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function health() {
  const { status } = await api('/internal/pc/health', { timeoutMs: 15_000 });
  return status >= 200 && status < 300;
}

async function register(pythonOk) {
  const { data } = await api('/internal/pc/register', {
    method: 'POST',
    body: {
      nodeId: config.nodeId,
      name: config.nodeName,
      version: VERSION,
      pythonOk,
      info: {
        os: `${os.platform()} ${os.release()}`,
        machine: os.hostname(),
        python: python?.version || 'not found',
        runtime: `node ${process.version}`,
        cloud: true,
      },
    },
  });
  registeredNodeId = data?.nodeId || config.nodeId;
  state.registered = true;
  return registeredNodeId;
}

async function heartbeat(pythonOk) {
  await api('/internal/pc/heartbeat', {
    method: 'POST',
    body: {
      nodeId: registeredNodeId || config.nodeId,
      name: config.nodeName,
      version: VERSION,
      pythonOk,
      info: {
        machine: os.hostname(),
        python: python?.version || 'not found',
        uptimeSeconds: Math.floor(process.uptime()),
        cloud: true,
      },
    },
  });
}

async function nextJob() {
  const { status, data } = await api(`/internal/pc/jobs?nodeId=${encodeURIComponent(registeredNodeId)}`, { timeoutMs: 30_000 });
  return status === 204 ? null : data;
}

async function uploadFile(jobId, filePath) {
  const bytes = await fs.readFile(filePath);
  const url = `${config.apiBaseUrl}/internal/pc/jobs/${encodeURIComponent(jobId)}/files`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'x-pc-secret': config.secret,
      'x-filename': headerSafeFilename(path.basename(filePath)),
      'x-mimetype': mimeFor(filePath),
      'content-type': mimeFor(filePath),
    },
    body: bytes,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Upload failed (${res.status}): ${text.slice(0, 300)}`);
  let data = null;
  try { data = JSON.parse(text); } catch { /* keep null */ }
  if (!data?.key) throw new Error('Upload returned no media record.');
  return { key: data.key, filename: path.basename(filePath), mimetype: data.mimetype || mimeFor(filePath), size: bytes.length };
}

async function completeJob(jobId, status, result, error, files) {
  await api(`/internal/pc/jobs/${encodeURIComponent(jobId)}/complete`, {
    method: 'POST',
    body: {
      status,
      result: clip(result || '', 7000),
      error: clip(error || '', 1800),
      files,
    },
  });
}

/* ───────────────────────── Python detection + runner ───────────────────────── */

function pythonCandidates() {
  const out = [];
  const add = (exe, prefixArgs = []) => {
    if (exe && !out.some((c) => c.exe === exe && c.prefixArgs.join(' ') === prefixArgs.join(' '))) {
      out.push({ exe, prefixArgs });
    }
  };
  if (config.pythonBin) {
    const base = path.basename(config.pythonBin).toLowerCase();
    add(config.pythonBin, base.startsWith('py') ? ['-3'] : []);
  }
  add('python3');
  add('python');
  add('py', ['-3']);
  add('/usr/bin/python3');
  add('/usr/local/bin/python3');
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    if (localAppData) {
      add(path.join(localAppData, 'Programs', 'Python', 'Launcher', 'py.exe'), ['-3']);
      for (const v of ['Python313', 'Python312', 'Python311', 'Python310']) {
        add(path.join(localAppData, 'Programs', 'Python', v, 'python.exe'));
      }
    }
    add('C:\\Python312\\python.exe');
    add('C:\\Python311\\python.exe');
    add('C:\\Program Files\\Python312\\python.exe');
  }
  return out;
}

async function tryPython(candidate) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    let child;
    try {
      child = spawn(candidate.exe, [...candidate.prefixArgs, '--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { return finish(null); }
    let out = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } finish(null); }, 8000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = out.trim();
      if (code === 0 && /Python 3/i.test(text)) {
        finish({ ...candidate, version: text.split(/\r?\n/)[0].trim() });
      } else {
        finish(null);
      }
    });
  });
}

async function detectPython() {
  for (const candidate of pythonCandidates()) {
    const found = await tryPython(candidate);
    if (found) return found;
  }
  return null;
}

const SANDBOX_BOOTSTRAP = `# NBD sandbox bootstrap. Loaded before the task script.
import sys

_BLOCKED = {
    "subprocess", "ctypes", "multiprocessing", "socket", "ssl", "ftplib", "smtplib",
    "paramiko", "winreg", "_winreg", "msvcrt", "requests", "httpx", "aiohttp",
    "urllib.request", "urllib.error", "http.client", "webbrowser", "selenium",
    "playwright", "pyautogui", "keyring", "browser_cookie3", "psutil",
}


class _NbdImportBlocker:
    def find_spec(self, fullname, path=None, target=None):
        root = fullname.split(".")[0]
        if root in _BLOCKED:
            raise ImportError(f"{fullname} is disabled in the NBD sandbox.")
        return None


sys.meta_path.insert(0, _NbdImportBlocker())
`;

const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;

async function collectFiles(workspace) {
  const files = [];
  let total = 0;
  async function walk(dir) {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name === '.tmp') continue;
        await walk(full);
      } else if (entry.isFile()) {
        if (entry.name === 'task.py' || entry.name === 'sitecustomize.py' || entry.name.endsWith('.pyc')) continue;
        let size = 0;
        try { size = (await fs.stat(full)).size; } catch { continue; }
        if (!size || size > MAX_FILE_BYTES) continue;
        total += size;
        if (total > MAX_TOTAL_BYTES) return;
        files.push({ path: full, size });
        if (files.length >= MAX_FILES) return;
      }
      if (files.length >= MAX_FILES || total > MAX_TOTAL_BYTES) return;
    }
  }
  await walk(workspace);
  return files;
}

function killChildTree(child, signal = 'SIGKILL') {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

async function runPythonJob(job) {
  if (!python) throw new Error('Python is not available on this companion.');
  await fs.mkdir(config.workspaceRoot, { recursive: true });
  const safeId = String(job.id || 'job').replace(/[^a-zA-Z0-9-_]+/g, '').slice(0, 80) || `job-${Date.now()}`;
  const workspace = path.join(config.workspaceRoot, safeId);
  const tempDir = path.join(workspace, '.tmp');
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(path.join(workspace, 'task.py'), String(job.code || ''), 'utf8');
  await fs.writeFile(path.join(workspace, 'sitecustomize.py'), SANDBOX_BOOTSTRAP, 'utf8');

  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workspace,
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    USERPROFILE: workspace,
    PYTHONPATH: workspace,
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONUTF8: '1',
    NBD_SANDBOX: '1',
    NO_PROXY: '*',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
  };

  return new Promise((resolve) => {
    const child = spawn(python.exe, [...python.prefixArgs, '-B', path.join(workspace, 'task.py')], {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    currentChild = child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, config.jobTimeoutSeconds * 1000);
    child.stdout.on('data', (d) => { stdout += d; if (stdout.length > 200_000) stdout = stdout.slice(-200_000); });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 200_000) stderr = stderr.slice(-200_000); });
    child.on('error', async (error) => {
      clearTimeout(timer);
      if (currentChild === child) currentChild = null;
      resolve({ ok: false, timedOut, stdout, stderr: String(error?.message || error), files: [], workspace });
    });
    child.on('close', async (code) => {
      clearTimeout(timer);
      if (currentChild === child) currentChild = null;
      let files = [];
      if (!timedOut && code === 0) {
        try { files = await collectFiles(workspace); } catch { files = []; }
      }
      resolve({
        ok: !timedOut && code === 0,
        timedOut,
        exitCode: code,
        stdout: clip(stdout, 8000),
        stderr: clip(stderr, 4000),
        files,
        workspace,
      });
    });
  });
}

/* ───────────────────────── job loop ───────────────────────── */

async function runJob(job) {
  const started = Date.now();
  state.lastJobAt = new Date().toISOString();
  console.log(`[job ${job.id}] ${job.description || 'Python task'}`);
  if (!python) {
    await completeJob(job.id, 'failed', null, 'Python is not installed on the cloud companion, so the file could not be created.', []);
    return;
  }
  let result;
  try {
    result = await runPythonJob(job);
  } catch (error) {
    console.log(`[job ${job.id}] runner error: ${error.message}`);
    await completeJob(job.id, 'failed', null, `The companion could not run the script: ${error.message}`, []);
    return;
  }
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  try {
    if (!result.ok) {
      const error = result.timedOut
        ? 'The script exceeded the time limit and was stopped.'
        : (String(result.stderr || '').trim() || `The script failed with exit code ${result.exitCode ?? 'unknown'}.`);
      console.log(`[job ${job.id}] failed in ${elapsed}s`);
      await completeJob(job.id, 'failed', result.stdout, error, []);
      return;
    }
    if (!result.files.length) {
      console.log(`[job ${job.id}] finished in ${elapsed}s but produced no file`);
      await completeJob(job.id, 'done', result.stdout, null, []);
      return;
    }
    const uploaded = [];
    for (const file of result.files) {
      try {
        const media = await uploadFile(job.id, file.path);
        uploaded.push(media);
        console.log(`[job ${job.id}] uploaded ${media.filename} (${Math.round(media.size / 1024)} KB)`);
      } catch (error) {
        console.log(`[job ${job.id}] upload failed for ${path.basename(file.path)}: ${error.message}`);
      }
    }
    if (!uploaded.length) {
      await completeJob(job.id, 'failed', result.stdout, 'The script finished, but its output could not be uploaded.', []);
      return;
    }
    await completeJob(job.id, 'done', result.stdout, null, uploaded);
    state.jobsRun += 1;
    console.log(`[job ${job.id}] done in ${elapsed}s — ${uploaded.length} file(s) delivered`);
  } finally {
    await fs.rm(result.workspace, { recursive: true, force: true }).catch(() => {});
  }
}

async function heartbeatLoop(pythonOk) {
  while (!stopping) {
    try { await heartbeat(pythonOk); } catch { /* next poll surfaces problems */ }
    await sleep(config.heartbeatSeconds * 1000);
  }
}

async function pollLoop() {
  while (!stopping) {
    try {
      const job = await nextJob();
      if (!job) {
        await sleep(config.pollSeconds * 1000);
        continue;
      }
      await runJob(job);
    } catch (error) {
      state.lastError = String(error?.message || error).slice(0, 500);
      if (error.status === 401) {
        console.log('[companion] PC secret was rejected. Check PC_SECRET on both sides.');
        await sleep(20_000);
      } else {
        console.log(`[companion] loop error: ${state.lastError}`);
        await sleep(5_000);
      }
    }
  }
}

/* ───────────────────────── HTTP health server ───────────────────────── */

function startHttpServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/health' || url.pathname === '/') {
      const body = JSON.stringify({
        ok: true,
        service: 'nbd-pc-cloud',
        version: VERSION,
        nodeId: registeredNodeId || config.nodeId,
        registered: state.registered,
        python: python?.version || null,
        jobsRun: state.jobsRun,
        lastJobAt: state.lastJobAt,
        lastError: state.lastError,
        uptimeSeconds: Math.floor(process.uptime()),
      });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  server.listen(config.port, config.host, () => {
    console.log(`[http] listening on ${config.host}:${config.port}`);
  });
  return server;
}

/* ───────────────────────── main ───────────────────────── */

async function main() {
  const args = process.argv.slice(2);
  console.log('\n  NBD · cloud PC companion');
  console.log('  Polls the Worker for Python jobs and runs them in isolated workspaces.\n');

  if (!config.secret) {
    console.error('[error] NBD_PC_SECRET is not set. It must match the Worker PC_SECRET secret.');
    process.exit(1);
  }

  python = await detectPython();
  console.log(python ? `[python] ${python.version} (${python.exe})` : '[python] not found — jobs will fail until Python 3 is available.');
  console.log(`[api]    ${config.apiBaseUrl}`);
  console.log(`[node]   ${config.nodeId}`);
  console.log(`[ws]     ${config.workspaceRoot}\n`);

  if (args.includes('--check')) {
    const ok = await health().catch(() => false);
    console.log(ok ? '[api] reachable' : '[api] unreachable or secret rejected');
    process.exit(ok && python ? 0 : 2);
  }

  const server = startHttpServer();
  const shutdown = () => {
    stopping = true;
    if (currentChild) killChildTree(currentChild);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  let nodeId = null;
  while (!stopping) {
    try {
      nodeId = await register(Boolean(python));
      console.log(`[companion] registered as ${nodeId}`);
      break;
    } catch (error) {
      console.log(`[companion] registration failed: ${error.message}`);
      console.log('[companion] retrying in 10 seconds…');
      await sleep(10_000);
    }
  }
  if (!nodeId) return;

  const hb = heartbeatLoop(Boolean(python));
  const poll = pollLoop();
  await Promise.allSettled([hb, poll]);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(`[fatal] ${error?.stack || error}`);
    process.exit(1);
  });
}

export { collectFiles, headerSafeFilename, mimeFor, SANDBOX_BOOTSTRAP };
