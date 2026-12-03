'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const {
  VESKTOP_FLATPAK_ID,
  VESKTOP_APPIMAGE_ARGS,
  getVesktopBinary,
  getVesktopVersionPath,
  buildVesktopFlatpakArgs,
  normalizeTagVersion,
  readLocalVesktopVersion,
  pickVesktopAppImageAsset,
  resolveVesktopLaunch,
  inspectVesktopStatus,
} = require('../vesktop_backend');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeAppImageBuffer(version, extraFiles = {}) {
  const extraLines = Object.entries(extraFiles)
    .map(([relPath, content]) => {
      const safeContent = String(content).replace(/'/g, "'\\''");
      return `mkdir -p "$(dirname "squashfs-root/${relPath}")"\nprintf '%s' '${safeContent}' > "squashfs-root/${relPath}"`;
    })
    .join('\n');

  const script = `#!/bin/sh
set -e
if [ "$1" = "--appimage-extract" ]; then
  mkdir -p squashfs-root
  cat <<'EOF' > squashfs-root/vesktop
#!/bin/sh
echo "vesktop ${version}"
EOF
  chmod +x squashfs-root/vesktop
  ${extraLines}
  exit 0
fi
exit 1
`;
  return Buffer.from(script, 'utf8');
}

function writeInstalledVesktop(rootDir, tagName, extraFiles = {}) {
  const sq = path.join(rootDir, 'squashfs-root');
  fs.mkdirSync(sq, { recursive: true });
  fs.writeFileSync(path.join(sq, 'vesktop'), `#!/bin/sh\necho "${tagName}"\n`, { mode: 0o755 });
  fs.writeFileSync(getVesktopVersionPath(rootDir), `${tagName}\n`, 'utf8');
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const full = path.join(sq, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function mockExecFile({ flatpakOk }) {
  return (cmd, args, options, cb) => {
    if (typeof options === 'function') {
      cb = options;
      options = {};
    }
    if (cmd === 'flatpak' && args[0] === 'info' && args[1] === VESKTOP_FLATPAK_ID) {
      if (flatpakOk) {
        cb(null, 'Vesktop - dev.vencord.Vesktop\n', '');
      } else {
        const err = new Error('not installed');
        err.code = 1;
        cb(err, '', 'error: app/dev.vencord.Vesktop not installed');
      }
      return;
    }
    execFile(cmd, args, options, cb);
  };
}

function createMockFetch({ releaseJson, releaseError, releaseStatus = 200, appImageBuffer, downloadError }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).includes('/releases/latest')) {
      if (releaseError) throw releaseError;
      return {
        ok: releaseStatus >= 200 && releaseStatus < 300,
        status: releaseStatus,
        async json() {
          return releaseJson;
        },
      };
    }
    if (downloadError) throw downloadError;
    const buf = appImageBuffer || Buffer.alloc(0);
    const mid = Math.max(1, Math.floor(buf.length / 2));
    const chunks = buf.length > 1 ? [buf.subarray(0, mid), buf.subarray(mid)] : [buf];
    let idx = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (idx < chunks.length) controller.enqueue(chunks[idx++]);
        else controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(buf.length) }),
      body,
    };
  };
  return { fetchImpl, calls };
}

test('pickVesktopAppImageAsset selects matching architecture AppImage', () => {
  const assets = [
    { name: 'Vesktop-1.6.8.AppImage', browser_download_url: 'https://example.invalid/Vesktop-1.6.8.AppImage' },
    { name: 'Vesktop-1.6.8-arm64.AppImage', browser_download_url: 'https://example.invalid/Vesktop-1.6.8-arm64.AppImage' },
    { name: 'vesktop-1.6.8.tar.gz', browser_download_url: 'https://example.invalid/vesktop-1.6.8.tar.gz' },
  ];
  assert.equal(pickVesktopAppImageAsset(assets, 'x64').name, 'Vesktop-1.6.8.AppImage');
  assert.equal(pickVesktopAppImageAsset(assets, 'arm64').name, 'Vesktop-1.6.8-arm64.AppImage');
  assert.equal(normalizeTagVersion('v1.6.8'), '1.6.8');
});

test('Step A: Vesktop Flatpak present launches dev.vencord.Vesktop with Wayland overrides and skips GitHub API', async (t) => {
  const rootDir = makeTempDir('atrium-vesktop-fp-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const { fetchImpl, calls } = createMockFetch({
    releaseError: new Error('network should not be called'),
  });

  const launch = await resolveVesktopLaunch({
    rootDir,
    tz: 'America/Chicago',
    execFileImpl: mockExecFile({ flatpakOk: true }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'flatpak');
  assert.equal(launch.command, 'flatpak');
  assert.deepEqual(launch.args, [
    'run',
    '--env=ELECTRON_OZONE_PLATFORM_HINT=wayland',
    '--talk-name=org.freedesktop.Notifications',
    '--talk-name=org.freedesktop.portal.Desktop',
    '--env=TZ=America/Chicago',
    'dev.vencord.Vesktop',
    '--no-sandbox',
    '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
    '--ozone-platform=wayland',
  ]);
  assert.deepEqual(buildVesktopFlatpakArgs('America/Chicago'), launch.args);
  assert.equal(calls.length, 0);
});

test('Step B: Empty vesktop dir downloads AppImage to /tmp, runs --appimage-extract, installs squashfs-root, and saves version.txt', async (t) => {
  const rootDir = makeTempDir('atrium-vesktop-root-');
  const tmpDir = makeTempDir('atrium-vesktop-tmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const appImageBuf = createFakeAppImageBuffer('v1.6.8', { 'resources/app.asar': 'fake' });
  const { fetchImpl, calls } = createMockFetch({
    releaseJson: {
      tag_name: 'v1.6.8',
      assets: [
        {
          name: 'Vesktop-1.6.8.AppImage',
          browser_download_url: 'https://github.com/Vencord/Vesktop/releases/download/v1.6.8/Vesktop-1.6.8.AppImage',
        },
      ],
    },
    appImageBuffer: appImageBuf,
  });

  const phases = [];
  const launch = await resolveVesktopLaunch({
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
    onProgress: (ev) => phases.push(ev.phase),
  });

  assert.equal(launch.mode, 'appimage');
  assert.equal(launch.command, getVesktopBinary(rootDir));
  assert.deepEqual(launch.args, VESKTOP_APPIMAGE_ARGS);
  assert.equal(launch.version, 'v1.6.8');
  assert.equal(launch.updated, true);
  assert.equal(readLocalVesktopVersion(rootDir), 'v1.6.8');
  assert.equal(fs.existsSync(getVesktopBinary(rootDir)), true);
  assert.equal(fs.existsSync(path.join(rootDir, 'squashfs-root', 'resources', 'app.asar')), true);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
  assert.equal(calls.length, 2);
  assert.ok(phases.includes('download'));
  assert.ok(phases.includes('extract'));
});

test('Vesktop Auto-Updater: older local version is replaced cleanly with newer release', async (t) => {
  const rootDir = makeTempDir('atrium-vesktop-upd-');
  const tmpDir = makeTempDir('atrium-vesktop-updtmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  writeInstalledVesktop(rootDir, 'v1.6.5', { 'stale.txt': 'old' });
  const appImageBuf = createFakeAppImageBuffer('v1.6.8', { 'fresh.txt': 'new' });
  const { fetchImpl } = createMockFetch({
    releaseJson: {
      tag_name: 'v1.6.8',
      assets: [
        {
          name: 'Vesktop-1.6.8.AppImage',
          browser_download_url: 'https://github.com/Vencord/Vesktop/releases/download/v1.6.8/Vesktop-1.6.8.AppImage',
        },
      ],
    },
    appImageBuffer: appImageBuf,
  });

  const launch = await resolveVesktopLaunch({
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'appimage');
  assert.equal(launch.version, 'v1.6.8');
  assert.equal(launch.updated, true);
  assert.equal(readLocalVesktopVersion(rootDir), 'v1.6.8');
  assert.equal(fs.existsSync(path.join(rootDir, 'squashfs-root', 'stale.txt')), false);
  assert.equal(fs.existsSync(path.join(rootDir, 'squashfs-root', 'fresh.txt')), true);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
});

test('Vesktop Auto-Updater: matching version skips download and offline falls back to local', async (t) => {
  const rootDir = makeTempDir('atrium-vesktop-match-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  writeInstalledVesktop(rootDir, 'v1.6.8', { 'keep.txt': 'ok' });

  const matchMock = createMockFetch({
    releaseJson: {
      tag_name: 'v1.6.8',
      assets: [
        {
          name: 'Vesktop-1.6.8.AppImage',
          browser_download_url: 'https://github.com/Vencord/Vesktop/releases/download/v1.6.8/Vesktop-1.6.8.AppImage',
        },
      ],
    },
  });

  const matchLaunch = await resolveVesktopLaunch({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl: matchMock.fetchImpl,
  });
  assert.equal(matchLaunch.updated, false);
  assert.equal(matchLaunch.version, 'v1.6.8');
  assert.equal(matchMock.calls.length, 1);

  const offlineMock = createMockFetch({
    releaseError: new Error('ENOTFOUND api.github.com'),
  });
  const offlineLaunch = await resolveVesktopLaunch({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl: offlineMock.fetchImpl,
  });
  assert.equal(offlineLaunch.updated, false);
  assert.equal(offlineLaunch.command, getVesktopBinary(rootDir));
  assert.equal(fs.existsSync(path.join(rootDir, 'squashfs-root', 'keep.txt')), true);
});

test('Vesktop Auto-Updater: download failure keeps existing squashfs-root intact', async (t) => {
  const rootDir = makeTempDir('atrium-vesktop-dlfail-');
  const tmpDir = makeTempDir('atrium-vesktop-dlfailtmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  writeInstalledVesktop(rootDir, 'v1.6.5', { 'keep.txt': 'ok' });
  const { fetchImpl } = createMockFetch({
    releaseJson: {
      tag_name: 'v1.6.8',
      assets: [
        {
          name: 'Vesktop-1.6.8.AppImage',
          browser_download_url: 'https://github.com/Vencord/Vesktop/releases/download/v1.6.8/Vesktop-1.6.8.AppImage',
        },
      ],
    },
    downloadError: new Error('connection reset'),
  });

  const launch = await resolveVesktopLaunch({
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
  });

  assert.equal(launch.updated, false);
  assert.equal(launch.version, 'v1.6.5');
  assert.match(launch.updateError, /connection reset/);
  assert.equal(fs.existsSync(path.join(rootDir, 'squashfs-root', 'keep.txt')), true);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
});

test('inspectVesktopStatus reports Flatpak vs AppImage state without network', async (t) => {
  const rootDir = makeTempDir('atrium-vesktop-inspect-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  writeInstalledVesktop(rootDir, 'v1.6.8');

  const appImgStatus = await inspectVesktopStatus({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
  });
  assert.equal(appImgStatus.mode, 'appimage');
  assert.equal(appImgStatus.flatpakInstalled, false);
  assert.equal(appImgStatus.appImageInstalled, true);
  assert.equal(appImgStatus.version, 'v1.6.8');

  const fpStatus = await inspectVesktopStatus({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: true }),
  });
  assert.equal(fpStatus.mode, 'flatpak');
  assert.equal(fpStatus.flatpakInstalled, true);
});

test('mount: native forces Vesktop AppImage even when Flatpak is installed', async (t) => {
  const rootDir = makeTempDir('atrium-vesktop-forcenative-');
  const tmpDir = makeTempDir('atrium-vesktop-forcenative-tmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const appImageBuf = createFakeAppImageBuffer('v1.6.8');
  const { fetchImpl } = createMockFetch({
    releaseJson: {
      tag_name: 'v1.6.8',
      assets: [
        {
          name: 'Vesktop-1.6.8.AppImage',
          browser_download_url: 'https://github.com/Vencord/Vesktop/releases/download/v1.6.8/Vesktop-1.6.8.AppImage',
        },
      ],
    },
    appImageBuffer: appImageBuf,
  });

  const launch = await resolveVesktopLaunch({
    mount: 'native',
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: true }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'appimage');
  assert.equal(launch.command, getVesktopBinary(rootDir));
  assert.deepEqual(launch.args, VESKTOP_APPIMAGE_ARGS);
});
