'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const {
  isValidTz,
  isFile,
  execFilePromise,
  detectHostTimezone,
  compareVersions,
  downloadFileWithProgress,
} = require('./electron_backend');

const VESKTOP_RELEASES_URL = 'https://api.github.com/repos/Vencord/Vesktop/releases/latest';
const VESKTOP_FLATPAK_ID = 'dev.vencord.Vesktop';
const VESKTOP_FLATPAK_ARGS = [
  'run',
  '--env=ELECTRON_OZONE_PLATFORM_HINT=wayland',
  '--talk-name=org.freedesktop.Notifications',
  '--talk-name=org.freedesktop.portal.Desktop',
  VESKTOP_FLATPAK_ID,
  '--no-sandbox',
  '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
  '--ozone-platform=wayland',
];
const VESKTOP_APPIMAGE_ARGS = [
  '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
  '--ozone-platform=wayland',
  '--no-sandbox',
];
const RELEASE_TIMEOUT_MS = 6000;

const inflightResolutions = new Map();

function getVesktopRoot(opts = {}) {
  return opts.rootDir || path.join(os.homedir(), '.local', 'share', 'atrium', 'apps', 'vesktop');
}

function getVesktopExtractDir(rootDir) {
  return path.join(rootDir, 'squashfs-root');
}

function getVesktopBinary(rootDir) {
  return path.join(rootDir, 'squashfs-root', 'vesktop');
}

function getVesktopVersionPath(rootDir) {
  return path.join(rootDir, 'version.txt');
}

function buildVesktopFlatpakArgs(tz) {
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
    VESKTOP_FLATPAK_ID,
    '--no-sandbox',
    '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
    '--ozone-platform=wayland'
  );
  return args;
}

/**
 * Step A: Check whether Vesktop is installed as a Flatpak (`dev.vencord.Vesktop`).
 */
async function checkVesktopFlatpakInstalled(opts = {}) {
  const execImpl = opts.execFileImpl || execFile;
  try {
    await execFilePromise(execImpl, 'flatpak', ['info', VESKTOP_FLATPAK_ID], {
      timeout: 5000,
      encoding: 'utf8',
    });
    return { installed: true };
  } catch (_) {
    return { installed: false };
  }
}

function normalizeTagVersion(tag) {
  if (typeof tag !== 'string') return '';
  return tag.trim().replace(/^v/i, '');
}

function readLocalVesktopVersion(rootDir) {
  const verPath = getVesktopVersionPath(rootDir);
  try {
    if (!fs.existsSync(verPath)) return null;
    const raw = fs.readFileSync(verPath, 'utf8').trim();
    return raw || null;
  } catch (_) {
    return null;
  }
}

/**
 * Select the matching `.AppImage` asset from a GitHub release's `assets` list.
 */
function pickVesktopAppImageAsset(assets, arch = process.arch) {
  if (!Array.isArray(assets)) return null;
  const appImages = assets.filter(
    (a) =>
      a &&
      typeof a.browser_download_url === 'string' &&
      /\.appimage$/i.test(String(a.name || a.browser_download_url))
  );
  if (!appImages.length) return null;

  const isArm = arch === 'arm64' || arch === 'aarch64';
  if (isArm) {
    return (
      appImages.find((a) => /arm64|aarch64/i.test(a.name || a.browser_download_url)) ||
      null
    );
  }
  const nonArm = appImages.filter(
    (a) => !/arm64|aarch64/i.test(a.name || a.browser_download_url)
  );
  return (
    nonArm.find((a) => /x86_64|amd64|x64/i.test(a.name || a.browser_download_url)) ||
    nonArm[0] ||
    null
  );
}

/**
 * Fetch the latest Vesktop GitHub release metadata (`tag_name` and `.AppImage` URL).
 */
async function fetchLatestVesktopRelease(opts = {}) {
  const releasesUrl = opts.releasesUrl || VESKTOP_RELEASES_URL;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, offline: true, error: 'fetch unavailable' };
  }
  const timeoutMs =
    Number(opts.releaseTimeoutMs) > 0 ? Number(opts.releaseTimeoutMs) : RELEASE_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const res = await fetchImpl(releasesUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'atrium-discord',
      },
      signal: ac.signal,
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        offline: false,
        status: res ? res.status : 0,
        error: `GitHub API HTTP ${res ? res.status : 'unknown'}`,
      };
    }
    const data = await res.json();
    const tagName = data && typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
    const asset = pickVesktopAppImageAsset(data && data.assets, opts.arch);
    if (!tagName || !asset) {
      return {
        ok: false,
        offline: false,
        error: 'Vesktop release missing tag_name or .AppImage asset',
      };
    }
    return {
      ok: true,
      tagName,
      version: normalizeTagVersion(tagName),
      downloadUrl: asset.browser_download_url,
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

async function downloadVesktopAppImageToTmp(url, workDir, opts = {}) {
  const appImagePath = path.join(workDir, 'Vesktop.AppImage');
  await downloadFileWithProgress(url, appImagePath, {
    ...opts,
    progressMessage: opts.progressMessage || 'Downloading Vesktop…',
    mode: 0o755,
  });
  try {
    fs.chmodSync(appImagePath, 0o755);
  } catch (_) {}
  return appImagePath;
}

function moveDirSync(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

/**
 * Extract `Vesktop.AppImage --appimage-extract` in `workDir`, move `squashfs-root`
 * into `rootDir`, and persist `tagName` to `version.txt`.
 */
async function extractAndInstallVesktopAppImage(appImagePath, workDir, rootDir, tagName, opts = {}) {
  const execImpl = opts.execFileImpl || execFile;
  const stagedExtract = path.join(workDir, 'squashfs-root');
  fs.rmSync(stagedExtract, { recursive: true, force: true });

  await execFilePromise(execImpl, appImagePath, ['--appimage-extract'], {
    cwd: workDir,
    env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' },
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });

  if (!fs.existsSync(stagedExtract)) {
    throw new Error('Vesktop extract failed: squashfs-root missing');
  }

  const stagedVesktop = path.join(stagedExtract, 'vesktop');
  const stagedAppRun = path.join(stagedExtract, 'AppRun');
  const stagedBinName = isFile(stagedVesktop) ? 'vesktop' : isFile(stagedAppRun) ? 'AppRun' : null;
  if (!stagedBinName) {
    throw new Error('Vesktop extract missing vesktop executable');
  }

  fs.mkdirSync(rootDir, { recursive: true, mode: 0o755 });
  const finalExtract = getVesktopExtractDir(rootDir);
  moveDirSync(stagedExtract, finalExtract);

  const binaryPath = path.join(finalExtract, stagedBinName);
  try {
    fs.chmodSync(binaryPath, 0o755);
  } catch (_) {}

  if (tagName) {
    fs.writeFileSync(getVesktopVersionPath(rootDir), `${tagName}\n`, { mode: 0o644 });
  }
  return { binaryPath, version: tagName || readLocalVesktopVersion(rootDir) };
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

function isVesktopUpdateNeeded(localTag, remoteTag, remoteVersion) {
  if (!localTag) return true;
  const localNorm = normalizeTagVersion(localTag);
  const remoteNorm = remoteVersion || normalizeTagVersion(remoteTag);
  const cmp = compareVersions(localNorm, remoteNorm);
  if (cmp !== null) return cmp < 0;
  return localTag.trim() !== String(remoteTag || '').trim();
}

async function resolveVesktopLaunchUncached(opts = {}) {
  const mount = opts.mount === 'native' ? 'native' : opts.mount === 'flatpak' ? 'flatpak' : 'auto';

  // Step A: Flatpak check (skipped when user explicitly selects Native AppImage)
  if (mount !== 'native') {
    const flatpak = await checkVesktopFlatpakInstalled(opts);
    if (flatpak.installed) {
      const tz = detectHostTimezone(opts);
      logMsg(opts, `vesktop backend: using Flatpak (${VESKTOP_FLATPAK_ID}${tz ? `, TZ=${tz}` : ''})`);
      return {
        mode: 'flatpak',
        command: 'flatpak',
        args: buildVesktopFlatpakArgs(tz),
        version: null,
        updated: false,
      };
    }
    if (mount === 'flatpak') {
      logMsg(opts, `vesktop backend: Flatpak ${VESKTOP_FLATPAK_ID} not found, falling back to AppImage`);
    }
  }

  // Step B: AppImage Auto-Updater
  const rootDir = getVesktopRoot(opts);
  const binaryPath = getVesktopBinary(rootDir);
  const installed = isFile(binaryPath);

  if (!installed) {
    logMsg(opts, `vesktop backend: AppImage extract missing at ${rootDir}, installing…`);
    const remote = await fetchLatestVesktopRelease(opts);
    if (!remote.ok) {
      throw new Error(`Vesktop release lookup failed: ${remote.error || 'unknown'}`);
    }

    const tmpParent = opts.tmpDir || '/tmp';
    fs.mkdirSync(tmpParent, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(tmpParent, 'atrium-vesktop-'));
    try {
      notifyProgress(opts, {
        phase: 'download',
        message: `Downloading Vesktop ${remote.tagName}…`,
        percent: 0,
      });
      const appImagePath = await downloadVesktopAppImageToTmp(remote.downloadUrl, workDir, {
        ...opts,
        progressMessage: `Downloading Vesktop ${remote.tagName}…`,
      });
      notifyProgress(opts, {
        phase: 'extract',
        message: `Extracting Vesktop ${remote.tagName}…`,
        percent: null,
      });
      const result = await extractAndInstallVesktopAppImage(
        appImagePath,
        workDir,
        rootDir,
        remote.tagName,
        opts
      );
      logMsg(opts, `vesktop backend: installed Vesktop ${result.version}`);
      return {
        mode: 'appimage',
        command: result.binaryPath,
        args: [...VESKTOP_APPIMAGE_ARGS],
        version: result.version,
        updated: true,
      };
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  // Already installed — check for newer GitHub release
  const localTag = readLocalVesktopVersion(rootDir);
  const remote = await fetchLatestVesktopRelease(opts);
  if (!remote.ok) {
    logMsg(
      opts,
      `vesktop backend: update check skipped (${remote.error || 'offline'}); launching local ${localTag || 'unknown'}`
    );
    return {
      mode: 'appimage',
      command: binaryPath,
      args: [...VESKTOP_APPIMAGE_ARGS],
      version: localTag,
      updated: false,
    };
  }

  if (isVesktopUpdateNeeded(localTag, remote.tagName, remote.version)) {
    logMsg(opts, `vesktop backend: updating Vesktop ${localTag || 'unknown'} → ${remote.tagName}`);
    const tmpParent = opts.tmpDir || '/tmp';
    fs.mkdirSync(tmpParent, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(tmpParent, 'atrium-vesktop-'));
    try {
      notifyProgress(opts, {
        phase: 'download',
        message: `Updating Vesktop to ${remote.tagName}…`,
        percent: 0,
      });
      const appImagePath = await downloadVesktopAppImageToTmp(remote.downloadUrl, workDir, {
        ...opts,
        progressMessage: `Updating Vesktop to ${remote.tagName}…`,
      });
      notifyProgress(opts, {
        phase: 'extract',
        message: `Extracting Vesktop ${remote.tagName}…`,
        percent: null,
      });
      const result = await extractAndInstallVesktopAppImage(
        appImagePath,
        workDir,
        rootDir,
        remote.tagName,
        opts
      );
      logMsg(opts, `vesktop backend: updated Vesktop to ${result.version}`);
      return {
        mode: 'appimage',
        command: result.binaryPath,
        args: [...VESKTOP_APPIMAGE_ARGS],
        version: result.version,
        updated: true,
      };
    } catch (err) {
      logMsg(
        opts,
        `vesktop backend: update to ${remote.tagName} failed (${err && err.message ? err.message : err}); launching existing ${localTag || 'unknown'}`
      );
      return {
        mode: 'appimage',
        command: binaryPath,
        args: [...VESKTOP_APPIMAGE_ARGS],
        version: localTag,
        updated: false,
        updateError: err && err.message ? err.message : String(err),
      };
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  logMsg(opts, `vesktop backend: Vesktop ${localTag || remote.tagName} is up to date`);
  return {
    mode: 'appimage',
    command: binaryPath,
    args: [...VESKTOP_APPIMAGE_ARGS],
    version: localTag || remote.tagName,
    updated: false,
  };
}

function resolveVesktopLaunch(opts = {}) {
  const mount = opts.mount === 'native' ? 'native' : opts.mount === 'flatpak' ? 'flatpak' : 'auto';
  const key = `${getVesktopRoot(opts)}::${mount}`;
  if (inflightResolutions.has(key)) {
    return inflightResolutions.get(key);
  }
  const job = resolveVesktopLaunchUncached(opts).finally(() => {
    inflightResolutions.delete(key);
  });
  inflightResolutions.set(key, job);
  return job;
}

async function inspectVesktopStatus(opts = {}) {
  const rootDir = getVesktopRoot(opts);
  const binaryPath = getVesktopBinary(rootDir);
  const flatpak = await checkVesktopFlatpakInstalled(opts);
  const appImageInstalled = isFile(binaryPath);
  const version = appImageInstalled ? readLocalVesktopVersion(rootDir) : null;
  return {
    mode: flatpak.installed ? 'flatpak' : 'appimage',
    flatpakInstalled: flatpak.installed,
    appImageInstalled,
    version,
    installPath: rootDir,
  };
}

module.exports = {
  VESKTOP_RELEASES_URL,
  VESKTOP_FLATPAK_ID,
  VESKTOP_FLATPAK_ARGS,
  VESKTOP_APPIMAGE_ARGS,
  getVesktopRoot,
  getVesktopExtractDir,
  getVesktopBinary,
  getVesktopVersionPath,
  buildVesktopFlatpakArgs,
  checkVesktopFlatpakInstalled,
  normalizeTagVersion,
  readLocalVesktopVersion,
  pickVesktopAppImageAsset,
  fetchLatestVesktopRelease,
  downloadVesktopAppImageToTmp,
  extractAndInstallVesktopAppImage,
  resolveVesktopLaunch,
  inspectVesktopStatus,
};
