'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { getRuntimeDir } = require('./electron_backend');

const DETECTABLE_URL = 'https://discord.com/api/v9/applications/detectable';
const DETECTABLE_TTL_MS = 24 * 60 * 60 * 1000;
const SCAN_INTERVAL_MS = 5000;
const IPC_RETRY_MS = 2000;
const DB_FETCH_TIMEOUT_MS = 6000;
const MAX_IPC_FRAME_BYTES = 4 * 1024 * 1024;

const IPC_OP = Object.freeze({
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4,
});

const WRAPPER_BASENAMES = new Set([
  'wine',
  'wine64',
  'wine-preloader',
  'wine64-preloader',
  'proton',
  'reaper',
  'steam-launch-wrapper',
  '_v2-entry-point',
  'umu-run',
  'pressure-vessel-wrap',
]);

const IGNORED_WINE_EXES = new Set([
  'conhost.exe',
  'services.exe',
  'winedevice.exe',
  'plugplay.exe',
  'svchost.exe',
  'rpcss.exe',
  'explorer.exe',
  'tabtip.exe',
  'start.exe',
  'wineboot.exe',
  'winemenubuilder.exe',
]);

const memoryIndexCache = new Map();

function logMsg(opts, ...args) {
  if (opts && typeof opts.log === 'function') {
    try {
      opts.log(...args);
    } catch (_) {}
  }
}

/**
 * Encode a Discord local IPC packet (8-byte LE opcode + payload length header + UTF-8 JSON).
 */
function encodeIpcFrame(opcode, obj) {
  const json = obj === undefined ? 'null' : JSON.stringify(obj);
  const payload = Buffer.from(json, 'utf8');
  const frame = Buffer.allocUnsafe(8 + payload.length);
  frame.writeUInt32LE(opcode >>> 0, 0);
  frame.writeUInt32LE(payload.length >>> 0, 4);
  payload.copy(frame, 8);
  return frame;
}

/**
 * Create a streaming decoder for Discord IPC frames (handles partial and coalesced packets).
 */
function createIpcFrameDecoder(onFrame) {
  let buf = Buffer.alloc(0);
  return function pushChunk(chunk) {
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    while (buf.length >= 8) {
      const opcode = buf.readUInt32LE(0);
      const len = buf.readUInt32LE(4);
      if (len > MAX_IPC_FRAME_BYTES) {
        buf = Buffer.alloc(0);
        throw new Error(`Discord IPC frame too large: ${len} bytes`);
      }
      if (buf.length < 8 + len) break;
      const body = buf.subarray(8, 8 + len);
      buf = buf.subarray(8 + len);
      let data = null;
      if (len > 0) {
        const text = body.toString('utf8');
        try {
          data = JSON.parse(text);
        } catch (_) {
          data = text;
        }
      }
      if (typeof onFrame === 'function') {
        onFrame({ opcode, data });
      }
    }
  };
}

function getDetectableCachePath(opts = {}) {
  if (opts.cachePath) return path.resolve(opts.cachePath);
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(dataHome, 'atrium', 'apps', 'discord', 'detectable.json');
}

function baseSegmentOf(exePath) {
  const idx = exePath.lastIndexOf('/');
  return idx >= 0 ? exePath.slice(idx + 1) : exePath;
}

/**
 * Build a compact lookup index from Discord's `/applications/detectable` payload.
 */
function buildDetectableIndex(apps) {
  const bySteamAppId = new Map();
  const executables = [];
  const executablesByBase = new Map();
  const executablesByAppId = new Map();

  if (!Array.isArray(apps)) {
    return { bySteamAppId, executables, executablesByBase, executablesByAppId };
  }

  for (const app of apps) {
    if (!app || app.id == null || typeof app.name !== 'string' || !app.name.trim()) continue;
    const id = String(app.id).trim();
    const name = app.name.trim();
    if (!id) continue;

    if (Array.isArray(app.third_party_skus)) {
      for (const sku of app.third_party_skus) {
        if (!sku || String(sku.distributor || '').toLowerCase() !== 'steam' || sku.id == null) {
          continue;
        }
        const steamId = String(sku.id).trim();
        if (steamId && !bySteamAppId.has(steamId)) {
          bySteamAppId.set(steamId, { id, name });
        }
      }
    }

    if (!Array.isArray(app.executables)) continue;
    for (const exe of app.executables) {
      if (!exe || exe.is_launcher === true || typeof exe.name !== 'string') continue;
      const rawName = exe.name.trim();
      if (!rawName) continue;
      const exactOnly = rawName.startsWith('>');
      const exeName = (exactOnly ? rawName.slice(1) : rawName).replace(/\\/g, '/').toLowerCase();
      if (!exeName) continue;
      const argsFilter =
        typeof exe.arguments === 'string' && exe.arguments.trim() ? exe.arguments.trim() : null;

      const entry = { id, name, exeName, exactOnly, argsFilter };
      executables.push(entry);

      const base = baseSegmentOf(exeName);
      if (base) {
        let bucket = executablesByBase.get(base);
        if (!bucket) {
          bucket = [];
          executablesByBase.set(base, bucket);
        }
        bucket.push(entry);
      }

      let appBucket = executablesByAppId.get(id);
      if (!appBucket) {
        appBucket = [];
        executablesByAppId.set(id, appBucket);
      }
      appBucket.push(entry);
    }
  }

  return { bySteamAppId, executables, executablesByBase, executablesByAppId };
}

function readCacheFileIfValid(cachePath) {
  try {
    const stat = fs.statSync(cachePath);
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return { apps: parsed, mtimeMs: stat.mtimeMs };
  } catch (_) {
    return null;
  }
}

/**
 * Load Discord's detectable games database with 24h on-disk + in-memory caching.
 * Gracefully falls back to stale cache or empty index if offline/aborted.
 */
async function loadDetectableIndex(opts = {}) {
  const cachePath = getDetectableCachePath(opts);
  const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DETECTABLE_TTL_MS;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const useMemCache = opts.useMemoryCache !== false;

  const cached = readCacheFileIfValid(cachePath);
  if (cached && nowMs - cached.mtimeMs < ttlMs) {
    if (useMemCache) {
      const mem = memoryIndexCache.get(cachePath);
      if (mem && mem.mtimeMs === cached.mtimeMs) {
        return mem.index;
      }
    }
    const index = buildDetectableIndex(cached.apps);
    if (useMemCache) {
      memoryIndexCache.set(cachePath, { mtimeMs: cached.mtimeMs, index });
    }
    return index;
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl === 'function') {
    const ac = new AbortController();
    const timeoutMs =
      Number(opts.fetchTimeoutMs) > 0 ? Number(opts.fetchTimeoutMs) : DB_FETCH_TIMEOUT_MS;
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const onExternalAbort = () => ac.abort();
    if (opts.signal) {
      if (opts.signal.aborted) ac.abort();
      else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const res = await fetchImpl(opts.detectableUrl || DETECTABLE_URL, {
        method: 'GET',
        headers: { 'User-Agent': 'atrium-discord' },
        signal: ac.signal,
      });
      if (res && res.ok) {
        const apps = await res.json();
        if (Array.isArray(apps)) {
          try {
            fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o755 });
            const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(apps), { mode: 0o644 });
            fs.renameSync(tmp, cachePath);
          } catch (_) {}
          const index = buildDetectableIndex(apps);
          if (useMemCache) {
            let mtimeMs = Date.now();
            try {
              mtimeMs = fs.statSync(cachePath).mtimeMs;
            } catch (_) {}
            memoryIndexCache.set(cachePath, { mtimeMs, index });
          }
          return index;
        }
      }
    } catch (_) {
      // Fall through to stale cache or empty index.
    } finally {
      clearTimeout(timer);
      if (opts.signal) {
        try {
          opts.signal.removeEventListener('abort', onExternalAbort);
        } catch (_) {}
      }
    }
  }

  if (cached) {
    if (useMemCache) {
      const mem = memoryIndexCache.get(cachePath);
      if (mem && mem.mtimeMs === cached.mtimeMs) {
        return mem.index;
      }
    }
    const index = buildDetectableIndex(cached.apps);
    if (useMemCache) {
      memoryIndexCache.set(cachePath, { mtimeMs: cached.mtimeMs, index });
    }
    return index;
  }

  return buildDetectableIndex([]);
}

function addSuffixesWithArchVariants(rawExePath, targetSet, exactSet) {
  if (typeof rawExePath !== 'string') return;
  const norm = rawExePath.trim().replace(/\\/g, '/').toLowerCase();
  if (!norm) return;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return;

  exactSet.add(parts[parts.length - 1]);

  const rawSuffixes = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    rawSuffixes.push(parts.slice(i).join('/'));
  }

  for (const s of rawSuffixes) {
    targetSet.add(s);
    targetSet.add(s.replace('_x64', ''));
    targetSet.add(s.replace('.x64', ''));
    targetSet.add(s.replace('x64', ''));
    targetSet.add(s.replace('_64', ''));
    targetSet.add(s.replace('64', ''));
  }
}

/**
 * Extract normalized lowercase forward-slash executable suffixes and architecture
 * variants from `/proc/<pid>/cmdline` tokens.
 */
function extractCandidateExeNames(cmdlineParts) {
  const candidates = new Set();
  const exactBases = new Set();
  if (!Array.isArray(cmdlineParts) || cmdlineParts.length === 0) {
    return { candidates: [], exactBases };
  }

  const argv0 = typeof cmdlineParts[0] === 'string' ? cmdlineParts[0].trim() : '';
  if (argv0) {
    addSuffixesWithArchVariants(argv0, candidates, exactBases);
    const argv0Base = baseSegmentOf(argv0.replace(/\\/g, '/').toLowerCase());
    if (WRAPPER_BASENAMES.has(argv0Base)) {
      for (let i = 1; i < cmdlineParts.length; i++) {
        const arg = typeof cmdlineParts[i] === 'string' ? cmdlineParts[i].trim() : '';
        if (!arg || arg.startsWith('-')) continue;
        const normArg = arg.replace(/\\/g, '/').toLowerCase();
        if (!normArg.endsWith('.exe')) continue;
        const base = baseSegmentOf(normArg);
        if (IGNORED_WINE_EXES.has(base)) continue;
        addSuffixesWithArchVariants(arg, candidates, exactBases);
        break;
      }
    }
  }

  return { candidates: Array.from(candidates), exactBases };
}

async function readProcProcesses() {
  let entries;
  try {
    entries = await fs.promises.readdir('/proc');
  } catch (_) {
    return [];
  }

  const results = await Promise.all(
    entries.map(async (name) => {
      if (!/^\d+$/.test(name)) return null;
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      try {
        const raw = await fs.promises.readFile(`/proc/${name}/cmdline`, 'utf8');
        if (!raw) return null;
        const parts = raw.split('\0');
        while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
        if (parts.length === 0) return null;
        return { pid, argv: parts };
      } catch (_) {
        return null;
      }
    })
  );

  return results.filter(Boolean);
}

function matchEntryAgainstProcess(entry, candidates, exactBases, argsJoined) {
  if (entry.exactOnly) {
    if (!exactBases.has(entry.exeName)) return false;
  } else if (!candidates.includes(entry.exeName)) {
    return false;
  }
  if (entry.argsFilter && !argsJoined.includes(entry.argsFilter)) {
    return false;
  }
  return true;
}

/**
 * Scan host `/proc` processes against the detectable games index.
 */
async function scanHostProcesses(index, opts = {}) {
  if (!index || !Array.isArray(index.executables) || index.executables.length === 0) {
    return null;
  }

  const procs =
    typeof opts.listProcesses === 'function' ? await opts.listProcesses() : await readProcProcesses();
  const targetAppId = opts.onlyAppId ? String(opts.onlyAppId) : null;

  for (const proc of procs) {
    if (!proc || !Array.isArray(proc.argv) || proc.argv.length === 0) continue;
    const { candidates, exactBases } = extractCandidateExeNames(proc.argv);
    if (candidates.length === 0) continue;

    const argsJoined = proc.argv.slice(1).join(' ');

    if (index.executablesByBase instanceof Map) {
      const checkedEntries = new Set();
      for (const cand of candidates) {
        const bucket = index.executablesByBase.get(baseSegmentOf(cand));
        if (!bucket) continue;
        for (const entry of bucket) {
          if (checkedEntries.has(entry)) continue;
          checkedEntries.add(entry);
          if (targetAppId && entry.id !== targetAppId) continue;
          if (matchEntryAgainstProcess(entry, candidates, exactBases, argsJoined)) {
            return { id: entry.id, name: entry.name, pid: proc.pid };
          }
        }
      }
    } else {
      for (const entry of index.executables) {
        if (targetAppId && entry.id !== targetAppId) continue;
        if (matchEntryAgainstProcess(entry, candidates, exactBases, argsJoined)) {
          return { id: entry.id, name: entry.name, pid: proc.pid };
        }
      }
    }
  }

  return null;
}

/**
 * Detect the active host game from Steam launch env (`SteamAppId`/`STEAM_GAME`/`SteamGameId`)
 * or by scanning host `/proc` processes.
 */
async function detectCurrentGame(index, opts = {}) {
  if (!index) return null;
  const env = opts.env || process.env;
  const rawSteamId = env.SteamAppId || env.STEAM_GAME || env.SteamGameId || '';
  const steamAppId = String(rawSteamId).trim();

  if (/^\d+$/.test(steamAppId) && steamAppId !== '0' && index.bySteamAppId instanceof Map) {
    const match = index.bySteamAppId.get(steamAppId);
    if (match) {
      let pid = Number.isInteger(opts.fallbackPid) ? opts.fallbackPid : process.pid;
      if (!opts.skipProcPidLookup) {
        const procMatch = await scanHostProcesses(index, {
          ...opts,
          onlyAppId: match.id,
        }).catch(() => null);
        if (procMatch && procMatch.pid) {
          pid = procMatch.pid;
        }
      }
      return { id: match.id, name: match.name, pid };
    }
  }

  return scanHostProcesses(index, opts);
}

/**
 * Controller that keeps the Flatpak Discord/Vesktop client's Rich Presence activity
 * synchronized with host games over `$XDG_RUNTIME_DIR/discord-ipc-0`.
 */
function createFlatpakPresenceBridge(opts = {}) {
  const scanIntervalMs =
    Number(opts.scanIntervalMs) > 0 ? Number(opts.scanIntervalMs) : SCAN_INTERVAL_MS;
  const ipcRetryMs = Number(opts.ipcRetryMs) > 0 ? Number(opts.ipcRetryMs) : IPC_RETRY_MS;

  let running = false;
  let dbAbort = null;
  let index = null;
  let scanTimer = null;
  let retryTimer = null;
  let socket = null;
  let ready = false;
  let activeGame = null;
  let startedAtMs = 0;
  let nonceSeq = 0;
  let loggedActivityKey = null;
  let refreshing = false;

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearScanTimer() {
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
  }

  function socketPath() {
    if (opts.socketPath) return opts.socketPath;
    return path.join(getRuntimeDir(opts), 'discord-ipc-0');
  }

  function nextNonce() {
    nonceSeq += 1;
    return `atrium-fp-${process.pid}-${nonceSeq}`;
  }

  function closeSocket({ sendClear = true, destroyImmediately = false } = {}) {
    clearRetryTimer();
    const sock = socket;
    const wasReady = ready;
    const pid = activeGame ? activeGame.pid : process.pid;
    socket = null;
    ready = false;
    if (!sock) return;

    sock.removeAllListeners();
    if (sendClear && wasReady && !sock.destroyed && sock.writable) {
      try {
        const clearBuf = encodeIpcFrame(IPC_OP.FRAME, {
          cmd: 'SET_ACTIVITY',
          args: { pid, activity: null },
          nonce: nextNonce(),
        });
        if (destroyImmediately) {
          sock.write(clearBuf);
          sock.destroy();
          return;
        }
        sock.end(clearBuf);
        const killTimer = setTimeout(() => {
          try {
            sock.destroy();
          } catch (_) {}
        }, 50);
        if (typeof killTimer.unref === 'function') killTimer.unref();
        return;
      } catch (_) {}
    }
    try {
      sock.destroy();
    } catch (_) {}
  }

  function scheduleReconnect() {
    if (!running || !activeGame || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      ensureConnected();
    }, ipcRetryMs);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  function sendSetActivity() {
    if (!running || !ready || !socket || !activeGame) return;
    const frame = encodeIpcFrame(IPC_OP.FRAME, {
      cmd: 'SET_ACTIVITY',
      args: {
        pid: activeGame.pid,
        activity: {
          timestamps: {
            start: Math.floor(startedAtMs / 1000),
          },
        },
      },
      nonce: nextNonce(),
    });
    try {
      socket.write(frame);
      const logKey = `${activeGame.id}:${activeGame.pid}`;
      if (loggedActivityKey !== logKey) {
        loggedActivityKey = logKey;
        logMsg(
          opts,
          `flatpak presence: reporting "${activeGame.name}" (${activeGame.id}) pid=${activeGame.pid}`
        );
      }
    } catch (_) {
      closeSocket({ sendClear: false, destroyImmediately: true });
      scheduleReconnect();
    }
  }

  function ensureConnected() {
    if (!running || !activeGame || socket) return;
    clearRetryTimer();

    const targetPath = socketPath();
    const gameSnapshot = activeGame;
    const sock = net.createConnection(targetPath);
    socket = sock;
    ready = false;

    const decoder = createIpcFrameDecoder(({ opcode, data }) => {
      if (socket !== sock || !running) return;
      if (opcode === IPC_OP.PING) {
        try {
          sock.write(encodeIpcFrame(IPC_OP.PONG, data));
        } catch (_) {}
        return;
      }
      if (opcode === IPC_OP.CLOSE) {
        closeSocket({ sendClear: false, destroyImmediately: true });
        scheduleReconnect();
        return;
      }
      if (opcode === IPC_OP.FRAME && data && typeof data === 'object') {
        if (data.cmd === 'DISPATCH' && data.evt === 'READY') {
          ready = true;
          sendSetActivity();
        }
      }
    });

    sock.on('connect', () => {
      if (socket !== sock || !running) return;
      try {
        sock.write(
          encodeIpcFrame(IPC_OP.HANDSHAKE, {
            v: 1,
            client_id: gameSnapshot.id,
          })
        );
      } catch (_) {
        closeSocket({ sendClear: false, destroyImmediately: true });
        scheduleReconnect();
      }
    });

    sock.on('data', (chunk) => {
      try {
        decoder(chunk);
      } catch (err) {
        logMsg(
          opts,
          `flatpak presence: invalid IPC frame (${err && err.message ? err.message : err})`
        );
        closeSocket({ sendClear: false, destroyImmediately: true });
        scheduleReconnect();
      }
    });

    sock.on('error', (err) => {
      if (socket !== sock) return;
      const code = err && err.code;
      if (code && code !== 'ENOENT' && code !== 'ECONNREFUSED' && code !== 'EPIPE') {
        logMsg(opts, `flatpak presence: socket error (${code})`);
      }
      closeSocket({ sendClear: false, destroyImmediately: true });
      scheduleReconnect();
    });

    sock.on('close', () => {
      if (socket !== sock) return;
      socket = null;
      ready = false;
      scheduleReconnect();
    });
  }

  async function refresh() {
    if (!running || !index || refreshing) return;
    refreshing = true;
    try {
      const nextGame = await detectCurrentGame(index, opts);
      if (!running) return;

      const prevId = activeGame ? activeGame.id : null;
      const nextId = nextGame ? nextGame.id : null;

      if (prevId !== nextId) {
        closeSocket({ sendClear: true });
        loggedActivityKey = null;
        if (nextGame) {
          activeGame = { ...nextGame };
          startedAtMs = Date.now();
          ensureConnected();
        } else {
          if (prevId) {
            logMsg(opts, 'flatpak presence: game exited, cleared activity');
          }
          activeGame = null;
          startedAtMs = 0;
        }
      } else if (nextGame && activeGame) {
        activeGame.pid = nextGame.pid;
        if (!socket) {
          ensureConnected();
        }
      }
    } catch (_) {
    } finally {
      refreshing = false;
    }
  }

  function start() {
    if (running) return;
    running = true;
    dbAbort = new AbortController();

    loadDetectableIndex({ ...opts, signal: dbAbort.signal })
      .then((loaded) => {
        if (!running) return;
        index = loaded;
        return refresh();
      })
      .catch(() => {});

    scanTimer = setInterval(() => {
      void refresh();
    }, scanIntervalMs);
    if (typeof scanTimer.unref === 'function') scanTimer.unref();
  }

  function stop() {
    if (!running && !socket && !scanTimer && !retryTimer) return;
    running = false;
    if (dbAbort) {
      try {
        dbAbort.abort();
      } catch (_) {}
      dbAbort = null;
    }
    clearScanTimer();
    closeSocket({ sendClear: true });
    activeGame = null;
    startedAtMs = 0;
    loggedActivityKey = null;
  }

  function getState() {
    return {
      running,
      ready,
      connected: Boolean(socket),
      activeGame: activeGame ? { ...activeGame } : null,
      startedAtMs,
    };
  }

  return {
    start,
    stop,
    refresh,
    getState,
  };
}

module.exports = {
  DETECTABLE_URL,
  DETECTABLE_TTL_MS,
  SCAN_INTERVAL_MS,
  IPC_RETRY_MS,
  IPC_OP,
  encodeIpcFrame,
  createIpcFrameDecoder,
  getDetectableCachePath,
  buildDetectableIndex,
  loadDetectableIndex,
  extractCandidateExeNames,
  scanHostProcesses,
  detectCurrentGame,
  createFlatpakPresenceBridge,
};
