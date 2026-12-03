'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { createWriteStream } = fs;

const DISCORD_DOWNLOAD_URL = 'https://discord.com/api/download?platform=linux&format=tar.gz';
const FLATPAK_APP_ID = 'com.discordapp.Discord';
const FLATPAK_ARGS = [
  'run',
  '--env=ELECTRON_OZONE_PLATFORM_HINT=wayland',
  '--talk-name=org.freedesktop.Notifications',
  '--talk-name=org.freedesktop.portal.Desktop',
  FLATPAK_APP_ID,
  '--multi-instance',
  '--no-sandbox',
  '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
  '--ozone-platform=wayland',
];
const TARBALL_ARGS = [
  '--multi-instance',
  '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
  '--ozone-platform=wayland',
  '--no-sandbox',
];
const HEAD_TIMEOUT_MS = 4000;

const inflightResolutions = new Map();

function isValidTz(tz) {
  return typeof tz === 'string' && tz.trim().length > 0 && !/[\s\0]/.test(tz.trim());
}

/**
 * Detect the host's IANA timezone (e.g. "America/Chicago") so Flatpak's
 * isolated runtime doesn't fall back to UTC when XDG_RUNTIME_DIR is overridden.
 */
function detectHostTimezone(opts = {}) {
  if (isValidTz(opts.tz)) return opts.tz.trim();
  if (isValidTz(process.env.TZ)) return process.env.TZ.trim();

  for (const linkPath of ['/etc/localtime', '/run/host/etc/localtime']) {
    try {
      const target = fs.readlinkSync(linkPath);
      const idx = target.indexOf('zoneinfo/');
      if (idx >= 0) {
        const zone = target.slice(idx + 'zoneinfo/'.length).trim();
        if (isValidTz(zone)) return zone;
      }
    } catch (_) {}
  }

  for (const tzFile of ['/etc/timezone', '/run/host/etc/timezone']) {
    try {
      const raw = fs.readFileSync(tzFile, 'utf8').trim();
      if (isValidTz(raw)) return raw;
    } catch (_) {}
  }

  try {
    const intlTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTz(intlTz)) return intlTz.trim();
  } catch (_) {}

  return null;
}

function buildFlatpakArgs(tz) {
  const args = [
    'run',
    '--env=ELECTRON_OZONE_PLATFORM_HINT=wayland',
    '--talk-name=org.freedesktop.Notifications',
    '--talk-name=org.freedesktop.portal.Desktop',
  ];
  if (isValidTz(tz)) {
    args.push(`--env=TZ=${tz.trim()}`);
  }
  args.push(
    FLATPAK_APP_ID,
    '--multi-instance',
    '--no-sandbox',
    '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
    '--ozone-platform=wayland'
  );
  return args;
}

function getTarballRoot(opts = {}) {
  return opts.rootDir || path.join(os.homedir(), '.local', 'share', 'atrium', 'apps', 'discord');
}

function getTarballAppDir(rootDir) {
  return path.join(rootDir, 'Discord');
}

function getTarballBinary(rootDir) {
  return path.join(rootDir, 'Discord', 'Discord');
}

function getTarballAppInstallDir(rootDir) {
  return path.join(rootDir, 'app');
}

function getTarballBootstrapBinary(rootDir) {
  return path.join(rootDir, 'Discord', 'updater_bootstrap');
}

function getTarballVersionPath(rootDir) {
  return path.join(rootDir, 'version.txt');
}

function getBuildInfoPath(rootDir) {
  return path.join(rootDir, 'Discord', 'resources', 'build_info.json');
}

function listBootstrappedAppDirs(rootDir) {
  const appInstallDir = getTarballAppInstallDir(rootDir);
  try {
    if (!fs.existsSync(appInstallDir)) return [];
    const entries = fs.readdirSync(appInstallDir, { withFileTypes: true });
    const appDirs = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !/^app-/i.test(ent.name)) continue;
      const ver = ent.name.replace(/^app-/i, '').trim();
      appDirs.push({
        name: ent.name,
        version: ver,
        fullPath: path.join(appInstallDir, ent.name),
      });
    }
    appDirs.sort((a, b) => {
      const cmp = compareVersions(b.version, a.version);
      if (cmp !== null && cmp !== 0) return cmp;
      return b.name.localeCompare(a.name);
    });
    return appDirs;
  } catch (_) {
    return [];
  }
}

/**
 * Locate an installed Discord desktop executable inside `rootDir`.
 * Supports both legacy monolith tarballs (`Discord/Discord`) and the newer
 * `updater_bootstrap` layout (`app/app-1.0.x/Discord` or `app/Discord`).
 */
function findInstalledDiscordBinary(rootDir) {
  const legacy = getTarballBinary(rootDir);
  if (isFile(legacy)) return legacy;

  const flat = path.join(getTarballAppInstallDir(rootDir), 'Discord');
  if (isFile(flat)) return flat;

  for (const dir of listBootstrappedAppDirs(rootDir)) {
    const candidate = path.join(dir.fullPath, 'Discord');
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function persistTarballVersion(rootDir, version) {
  if (typeof version !== 'string' || !version.trim()) return;
  try {
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(getTarballVersionPath(rootDir), `${version.trim()}\n`, 'utf8');
  } catch (_) {}
}

function isFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function execFilePromise(execFileImpl, cmd, args, options) {
  return new Promise((resolve, reject) => {
    execFileImpl(cmd, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

/**
 * Step A: Check whether Discord is installed as a Flatpak (`com.discordapp.Discord`).
 * Never throws if `flatpak` is missing or returns non-zero.
 */
async function checkFlatpakInstalled(opts = {}) {
  const execImpl = opts.execFileImpl || execFile;
  try {
    await execFilePromise(execImpl, 'flatpak', ['info', FLATPAK_APP_ID], {
      timeout: 5000,
      encoding: 'utf8',
    });
    return { installed: true };
  } catch (_) {
    return { installed: false };
  }
}

/**
 * Extract the dotted numeric version (e.g. "0.0.75" or "1.0.170") from Discord's CDN redirect URL.
 */
function extractVersionFromUrl(locationUrl) {
  if (typeof locationUrl !== 'string' || !locationUrl.trim()) return null;
  const patterns = [
    /discord-(\d+(?:\.\d+)+)\.tar\.gz/i,
    /\/apps\/linux\/(\d+(?:\.\d+)+)\//i,
    /\/linux\/(?:x64|arm64)\/(\d+(?:\.\d+)+)\//i,
    /\/(\d+\.\d+\.\d+(?:\.\d+)*)\//,
  ];
  for (const re of patterns) {
    const m = re.exec(locationUrl);
    if (m && m[1]) return m[1];
  }
  return null;
}

/**
 * Compare two dotted numeric version strings.
 * Returns -1 if localVer < remoteVer, 0 if equal, 1 if localVer > remoteVer,
 * or null if either string is missing/invalid.
 */
function compareVersions(localVer, remoteVer) {
  if (typeof localVer !== 'string' || typeof remoteVer !== 'string') return null;
  const aStr = localVer.trim();
  const bStr = remoteVer.trim();
  if (!/^\d+(?:\.\d+)*$/.test(aStr) || !/^\d+(?:\.\d+)*$/.test(bStr)) return null;

  const aParts = aStr.split('.').map((n) => parseInt(n, 10));
  const bParts = bStr.split('.').map((n) => parseInt(n, 10));
  const len = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < len; i++) {
    const a = i < aParts.length ? aParts[i] : 0;
    const b = i < bParts.length ? bParts[i] : 0;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

/**
 * Read the local Discord `"version"` string from `build_info.json` (legacy or bootstrapped)
 * or `version.txt`.
 */
function readLocalBuildVersion(rootDir) {
  const candidates = [getBuildInfoPath(rootDir)];
  for (const dir of listBootstrappedAppDirs(rootDir)) {
    candidates.push(path.join(dir.fullPath, 'resources', 'build_info.json'));
  }
  candidates.push(path.join(getTarballAppInstallDir(rootDir), 'resources', 'build_info.json'));

  for (const buildInfoPath of candidates) {
    try {
      if (!fs.existsSync(buildInfoPath)) continue;
      const raw = fs.readFileSync(buildInfoPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch (_) {}
  }

  try {
    const verPath = getTarballVersionPath(rootDir);
    if (fs.existsSync(verPath)) {
      const raw = fs.readFileSync(verPath, 'utf8').trim();
      if (raw) return raw;
    }
  } catch (_) {}

  for (const dir of listBootstrappedAppDirs(rootDir)) {
    if (dir.version) return dir.version;
  }

  return null;
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

/**
 * Perform a fast HTTP HEAD request chain (following up to 5 3xx hops) to Discord's download
 * endpoint without downloading the archive body, read `Location`, and extract the version string.
 */
async function fetchRemoteTarballInfo(opts = {}) {
  const downloadUrl = opts.downloadUrl || DISCORD_DOWNLOAD_URL;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, offline: true, error: 'fetch unavailable' };
  }
  const timeoutMs = Number(opts.headTimeoutMs) > 0 ? Number(opts.headTimeoutMs) : HEAD_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    let currentUrl = downloadUrl;
    for (let hop = 0; hop < 5; hop++) {
      let res = await fetchImpl(currentUrl, {
        method: 'HEAD',
        redirect: 'manual',
        headers: { 'User-Agent': 'atrium-discord' },
        signal: ac.signal,
      });
      if (res && res.status === 405) {
        if (res.body && typeof res.body.cancel === 'function') {
          res.body.cancel().catch(() => {});
        }
        res = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { 'User-Agent': 'atrium-discord' },
          signal: ac.signal,
        });
        if (res && res.body && typeof res.body.cancel === 'function') {
          res.body.cancel().catch(() => {});
        }
      }

      if (!res) {
        return { ok: false, offline: true, error: 'empty response' };
      }

      const location = getHeaderCaseInsensitive(res.headers, 'location');
      if (res.status >= 300 && res.status < 400 && location) {
        const resolvedUrl = new URL(String(location), currentUrl).toString();
        const version = extractVersionFromUrl(resolvedUrl);
        if (version) {
          return { ok: true, locationUrl: resolvedUrl, version };
        }
        currentUrl = resolvedUrl;
        continue;
      }

      return {
        ok: false,
        offline: false,
        locationUrl: currentUrl,
        status: res.status,
        error:
          hop > 0
            ? 'Could not extract version from redirect URL'
            : `Expected redirect from HEAD, got HTTP ${res.status}`,
      };
    }

    return {
      ok: false,
      offline: false,
      locationUrl: currentUrl,
      error: 'Too many redirects checking Discord version',
    };
  } catch (err) {
    return {
      ok: false,
      offline: true,
      error: err && err.message ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function downloadFileWithProgress(url, destPath, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch unavailable');
  }

  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'follow',
    headers: { 'User-Agent': opts.userAgent || 'atrium-discord' },
    signal: opts.signal,
  });

  if (!res || !res.ok || !res.body) {
    throw new Error(`Download failed: HTTP ${res ? res.status : 'unknown'}`);
  }

  const total = Number(getHeaderCaseInsensitive(res.headers, 'content-length')) || 0;
  let got = 0;
  let lastPct = -1;
  const baseLabel = opts.progressMessage || 'Downloading…';

  const notifyPct = (pct) => {
    if (typeof opts.onProgress !== 'function') return;
    try {
      opts.onProgress({
        phase: 'download',
        message: pct != null ? `${baseLabel} ${pct}%` : baseLabel,
        percent: pct,
      });
    } catch (_) {}
  };

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try { fs.unlinkSync(destPath); } catch (_) {}
  const out = createWriteStream(destPath, { mode: opts.mode || 0o600 });

  const writeChunk = (chunk) =>
    new Promise((resolve, reject) => {
      out.write(Buffer.from(chunk), (err) => (err ? reject(err) : resolve()));
    });

  const trackProgress = (byteLength) => {
    got += byteLength;
    if (total > 0) {
      const pct = Math.min(99, Math.floor((got / total) * 100));
      if (pct !== lastPct && (pct === 0 || pct === 99 || pct - lastPct >= 5)) {
        lastPct = pct;
        notifyPct(pct);
      }
    }
  };

  try {
    if (typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        await writeChunk(value);
        trackProgress(value.byteLength);
      }
    } else if (typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        if (!chunk || !chunk.length) continue;
        await writeChunk(chunk);
        trackProgress(chunk.length);
      }
    } else {
      throw new Error('Unsupported response body stream');
    }

    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));

    if (got <= 0) {
      throw new Error('Downloaded file was empty');
    }
    notifyPct(100);
    return { destPath, bytesWritten: got };
  } catch (err) {
    try { out.destroy(); } catch (_) {}
    try { fs.unlinkSync(destPath); } catch (_) {}
    throw err;
  }
}

/**
 * Download the Discord Linux tarball to `/tmp` (or `opts.tmpDir`) with progress updates.
 */
async function downloadTarballToTmp(url, opts = {}) {
  const tmpDir = opts.tmpDir || '/tmp';
  const safeVer = String(opts.version || 'latest').replace(/[^a-zA-Z0-9._-]/g, '_');
  const tmpPath = path.join(tmpDir, `atrium-discord-${safeVer}-${process.pid}-${Date.now()}.tar.gz`);
  const res = await downloadFileWithProgress(url, tmpPath, {
    ...opts,
    progressMessage: opts.progressMessage || 'Downloading Discord…',
    mode: 0o600,
  });
  return { tmpPath: res.destPath, bytesWritten: res.bytesWritten };
}

/**
 * Run Discord's `updater_bootstrap` headless (`--no-gui`) to populate `rootDir/app/app-<ver>/Discord`.
 */
async function runDiscordBootstrap(rootDir, opts = {}) {
  const execImpl = opts.execFileImpl || execFile;
  const bootstrapBin = getTarballBootstrapBinary(rootDir);
  const appInstallDir = getTarballAppInstallDir(rootDir);
  if (!isFile(bootstrapBin)) {
    throw new Error(`Discord bootstrap binary missing at ${bootstrapBin}`);
  }
  try {
    fs.chmodSync(bootstrapBin, 0o755);
  } catch (_) {}
  fs.mkdirSync(appInstallDir, { recursive: true, mode: 0o755 });

  notifyProgress(opts, {
    phase: 'extract',
    message: 'Installing Discord runtime…',
    percent: null,
  });

  const { stdout } = await execFilePromise(
    execImpl,
    bootstrapBin,
    ['--no-gui', appInstallDir, 'stable', 'https://updates.discord.com/'],
    {
      timeout: 180000,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }
  );

  let binaryPath = null;
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines.length ? lines[lines.length - 1] : '';
  if (lastLine) {
    const candidate = path.isAbsolute(lastLine)
      ? path.join(lastLine, 'Discord')
      : path.join(appInstallDir, lastLine, 'Discord');
    if (isFile(candidate)) {
      binaryPath = candidate;
    }
  }
  if (!binaryPath) {
    binaryPath = findInstalledDiscordBinary(rootDir);
  }
  if (!binaryPath || !isFile(binaryPath)) {
    throw new Error(`Discord bootstrap completed, but executable missing under ${appInstallDir}`);
  }
  try {
    fs.chmodSync(binaryPath, 0o755);
  } catch (_) {}
  if (opts.version) {
    persistTarballVersion(rootDir, opts.version);
  }

  return {
    binaryPath,
    version: readLocalBuildVersion(rootDir) || opts.version || null,
  };
}

/**
 * Wipe any old `Discord` bootstrap/stage directory under `rootDir` and extract `tmpPath` in its place.
 * Supports both legacy monolith tarballs (`Discord/Discord`) and bootstrapper tarballs (`Discord/updater_bootstrap`).
 */
async function installTarballFromTmp(tmpPath, rootDir, opts = {}) {
  const execImpl = opts.execFileImpl || execFile;
  const appDir = getTarballAppDir(rootDir);
  const legacyBinaryPath = getTarballBinary(rootDir);
  const bootstrapBinaryPath = getTarballBootstrapBinary(rootDir);

  fs.mkdirSync(rootDir, { recursive: true, mode: 0o755 });
  fs.rmSync(appDir, { recursive: true, force: true });

  await execFilePromise(execImpl, 'tar', ['-xzf', tmpPath, '-C', rootDir], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });

  if (isFile(legacyBinaryPath)) {
    try {
      fs.chmodSync(legacyBinaryPath, 0o755);
    } catch (_) {}
    if (opts.version) {
      persistTarballVersion(rootDir, opts.version);
    }
    return {
      binaryPath: legacyBinaryPath,
      version: readLocalBuildVersion(rootDir) || opts.version || null,
    };
  }

  if (isFile(bootstrapBinaryPath)) {
    return runDiscordBootstrap(rootDir, opts);
  }

  throw new Error(
    `Discord tarball extracted, but neither ${legacyBinaryPath} nor ${bootstrapBinaryPath} was found`
  );
}

function notifyProgress(opts, ev) {
  if (typeof opts.onProgress !== 'function') return;
  try {
    opts.onProgress(ev);
  } catch (_) {}
}

function logMsg(opts, ...args) {
  if (typeof opts.log === 'function') {
    opts.log(...args);
  }
}

function getRuntimeDir(opts = {}) {
  return (
    opts.runtimeDir ||
    process.env.XDG_RUNTIME_DIR ||
    path.join('/run/user', String(os.userInfo().uid))
  );
}

/**
 * Bridge a Flatpak sandbox's isolated Discord RPC socket into `$XDG_RUNTIME_DIR/discord-ipc-0`
 * (`ln -sf $XDG_RUNTIME_DIR/app/<appId>/discord-ipc-0 $XDG_RUNTIME_DIR/discord-ipc-0`).
 * Broken symlinks created before the Flatpak boots resolve automatically once Discord creates
 * its socket inside `/app/<appId>/discord-ipc-0`.
 */
async function bridgeFlatpakRpcSocket(appId, opts = {}) {
  if (!appId) return { ok: false, error: 'missing appId' };
  const runtimeDir = getRuntimeDir(opts);
  if (!runtimeDir || !fs.existsSync(runtimeDir)) {
    return { ok: false, error: `runtime dir missing: ${runtimeDir}` };
  }
  const target = path.join(runtimeDir, 'app', appId, 'discord-ipc-0');
  const linkPath = path.join(runtimeDir, 'discord-ipc-0');
  const execImpl = opts.execFileImpl || execFile;
  try {
    await execFilePromise(execImpl, 'ln', ['-sf', target, linkPath], {
      timeout: 3000,
      encoding: 'utf8',
    });
    logMsg(opts, `rpc bridge: ln -sf ${target} ${linkPath}`);
    return { ok: true, target, linkPath };
  } catch (err) {
    try {
      try { fs.unlinkSync(linkPath); } catch (_) {}
      fs.symlinkSync(target, linkPath);
      logMsg(opts, `rpc bridge (symlink): ${linkPath} -> ${target}`);
      return { ok: true, target, linkPath };
    } catch (e2) {
      logMsg(opts, `rpc bridge failed: ${e2 && e2.message ? e2.message : err}`);
      return { ok: false, error: e2 && e2.message ? e2.message : String(err) };
    }
  }
}

/**
 * Remove a previous Flatpak RPC symlink before starting a native Tarball/AppImage client,
 * without touching real sockets or regular files.
 */
function clearStaleRpcSymlink(opts = {}) {
  const runtimeDir = getRuntimeDir(opts);
  if (!runtimeDir) return false;
  const linkPath = path.join(runtimeDir, 'discord-ipc-0');
  try {
    const st = fs.lstatSync(linkPath);
    if (!st.isSymbolicLink()) return false;
    const target = fs.readlinkSync(linkPath);
    if (/(?:\/app\/[^/]+|\/lotus-nest-[^/]+)\/discord-ipc-0$/.test(target)) {
      fs.unlinkSync(linkPath);
      logMsg(opts, `rpc bridge: cleared stale Flatpak symlink ${linkPath}`);
      return true;
    }
  } catch (_) {}
  return false;
}

async function resolveElectronLaunchUncached(opts = {}) {
  const downloadUrl = opts.downloadUrl || DISCORD_DOWNLOAD_URL;
  const mount = opts.mount === 'native' ? 'native' : opts.mount === 'flatpak' ? 'flatpak' : 'auto';

  // Step A: Flatpak check (skipped when user explicitly selects Native Tarball)
  if (mount !== 'native') {
    const flatpak = await checkFlatpakInstalled(opts);
    if (flatpak.installed) {
      const tz = detectHostTimezone(opts);
      logMsg(opts, `electron backend: using Flatpak (${FLATPAK_APP_ID}${tz ? `, TZ=${tz}` : ''})`);
      return {
        mode: 'flatpak',
        command: 'flatpak',
        args: buildFlatpakArgs(tz),
        version: null,
        updated: false,
      };
    }
    if (mount === 'flatpak') {
      logMsg(opts, `electron backend: Flatpak ${FLATPAK_APP_ID} not found, falling back to tarball`);
    }
  }

  // Step B: Tarball fallback / install + Silent Auto-Updater
  const rootDir = getTarballRoot(opts);
  let binaryPath = findInstalledDiscordBinary(rootDir);

  if (!binaryPath && isFile(getTarballBootstrapBinary(rootDir))) {
    try {
      logMsg(opts, `electron backend: completing existing Discord bootstrap at ${rootDir}…`);
      const remoteInfo = await fetchRemoteTarballInfo(opts);
      const bootRes = await runDiscordBootstrap(rootDir, {
        ...opts,
        version: remoteInfo.version || null,
      });
      binaryPath = bootRes.binaryPath;
      return {
        mode: 'tarball',
        command: binaryPath,
        args: [...TARBALL_ARGS],
        version: bootRes.version,
        updated: true,
      };
    } catch (bootErr) {
      logMsg(
        opts,
        `electron backend: existing bootstrap failed (${bootErr && bootErr.message ? bootErr.message : bootErr}); re-downloading…`
      );
      binaryPath = null;
    }
  }

  if (!binaryPath) {
    logMsg(opts, `electron backend: Discord tarball missing at ${rootDir}, installing…`);
    const remote = await fetchRemoteTarballInfo(opts);
    const dlUrl = (remote.ok && remote.locationUrl) || downloadUrl;
    const targetVer = remote.version || null;
    const dlLabel = targetVer ? `Downloading Discord ${targetVer}…` : 'Downloading Discord…';
    notifyProgress(opts, { phase: 'download', message: dlLabel, percent: 0 });

    let tmpPath = null;
    try {
      const dl = await downloadTarballToTmp(dlUrl, {
        ...opts,
        version: targetVer || 'latest',
        progressMessage: targetVer ? `Downloading Discord ${targetVer}…` : 'Downloading Discord…',
      });
      tmpPath = dl.tmpPath;
      notifyProgress(opts, { phase: 'extract', message: 'Extracting Discord…', percent: null });
      const result = await installTarballFromTmp(tmpPath, rootDir, {
        ...opts,
        version: targetVer,
      });
      logMsg(opts, `electron backend: installed Discord ${result.version || targetVer || 'unknown'}`);
      return {
        mode: 'tarball',
        command: result.binaryPath,
        args: [...TARBALL_ARGS],
        version: result.version || targetVer,
        updated: true,
      };
    } finally {
      if (tmpPath) {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
      }
    }
  }

  // Tarball already present — run silent auto-updater pre-flight check
  const localVersion = readLocalBuildVersion(rootDir);
  const remote = await fetchRemoteTarballInfo(opts);
  if (!remote.ok || !remote.version) {
    logMsg(
      opts,
      `electron backend: update check skipped (${remote.error || 'offline'}); launching local ${localVersion || 'unknown'}`
    );
    return {
      mode: 'tarball',
      command: binaryPath,
      args: [...TARBALL_ARGS],
      version: localVersion,
      updated: false,
    };
  }

  const cmp = localVersion ? compareVersions(localVersion, remote.version) : -1;
  if (cmp !== null && cmp < 0) {
    logMsg(
      opts,
      `electron backend: updating Discord ${localVersion || 'unknown'} → ${remote.version}`
    );
    notifyProgress(opts, {
      phase: 'download',
      message: `Updating Discord to ${remote.version}…`,
      percent: 0,
    });

    let tmpPath = null;
    try {
      const dl = await downloadTarballToTmp(remote.locationUrl || downloadUrl, {
        ...opts,
        version: remote.version,
        progressMessage: `Updating Discord to ${remote.version}…`,
      });
      tmpPath = dl.tmpPath;
      notifyProgress(opts, {
        phase: 'extract',
        message: `Installing Discord ${remote.version}…`,
        percent: null,
      });
      const result = await installTarballFromTmp(tmpPath, rootDir, {
        ...opts,
        version: remote.version,
      });
      const finalVersion = result.version || remote.version;
      logMsg(opts, `electron backend: updated Discord to ${finalVersion}`);
      return {
        mode: 'tarball',
        command: result.binaryPath,
        args: [...TARBALL_ARGS],
        version: finalVersion,
        updated: true,
      };
    } catch (err) {
      logMsg(
        opts,
        `electron backend: update to ${remote.version} failed (${err && err.message ? err.message : err}); launching existing ${localVersion || 'unknown'}`
      );
      return {
        mode: 'tarball',
        command: binaryPath,
        args: [...TARBALL_ARGS],
        version: localVersion,
        updated: false,
        updateError: err && err.message ? err.message : String(err),
      };
    } finally {
      if (tmpPath) {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
      }
    }
  }

  logMsg(opts, `electron backend: Discord ${localVersion || remote.version} is up to date`);
  return {
    mode: 'tarball',
    command: binaryPath,
    args: [...TARBALL_ARGS],
    version: localVersion || remote.version,
    updated: false,
  };
}

/**
 * Resolve the launch command & args for the official Electron Discord backend.
 * Deduplicates concurrent calls for the same tarball root directory.
 */
function resolveElectronLaunch(opts = {}) {
  const mount = opts.mount === 'native' ? 'native' : opts.mount === 'flatpak' ? 'flatpak' : 'auto';
  const key = `${getTarballRoot(opts)}::${mount}`;
  if (inflightResolutions.has(key)) {
    return inflightResolutions.get(key);
  }
  const job = resolveElectronLaunchUncached(opts).finally(() => {
    inflightResolutions.delete(key);
  });
  inflightResolutions.set(key, job);
  return job;
}

/**
 * Read-only inspection of the Electron backend state for the Settings UI.
 */
async function inspectElectronStatus(opts = {}) {
  const rootDir = getTarballRoot(opts);
  const installedBinary = findInstalledDiscordBinary(rootDir);
  const flatpak = await checkFlatpakInstalled(opts);
  const tarballInstalled = isFile(installedBinary);
  const tarballVersion = tarballInstalled ? readLocalBuildVersion(rootDir) : null;
  return {
    mode: flatpak.installed ? 'flatpak' : 'tarball',
    flatpakInstalled: flatpak.installed,
    tarballInstalled,
    tarballVersion,
    tarballPath: rootDir,
  };
}

module.exports = {
  DISCORD_DOWNLOAD_URL,
  FLATPAK_APP_ID,
  FLATPAK_ARGS,
  TARBALL_ARGS,
  HEAD_TIMEOUT_MS,
  isValidTz,
  isFile,
  execFilePromise,
  detectHostTimezone,
  buildFlatpakArgs,
  downloadFileWithProgress,
  getRuntimeDir,
  bridgeFlatpakRpcSocket,
  clearStaleRpcSymlink,
  getTarballRoot,
  getTarballAppDir,
  getTarballBinary,
  getTarballAppInstallDir,
  getTarballBootstrapBinary,
  getTarballVersionPath,
  findInstalledDiscordBinary,
  getBuildInfoPath,
  checkFlatpakInstalled,
  extractVersionFromUrl,
  compareVersions,
  readLocalBuildVersion,
  fetchRemoteTarballInfo,
  downloadTarballToTmp,
  runDiscordBootstrap,
  installTarballFromTmp,
  resolveElectronLaunch,
  inspectElectronStatus,
};
