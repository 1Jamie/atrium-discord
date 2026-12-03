'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');

const {
  FLATPAK_ARGS,
  TARBALL_ARGS,
  detectHostTimezone,
  buildFlatpakArgs,
  bridgeFlatpakRpcSocket,
  clearStaleRpcSymlink,
  getTarballBinary,
  extractVersionFromUrl,
  compareVersions,
  readLocalBuildVersion,
  fetchRemoteTarballInfo,
  resolveElectronLaunch,
  inspectElectronStatus,
} = require('../electron_backend');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTarGzFixture(version, extraFiles = {}) {
  const stage = makeTempDir('atrium-discord-fixture-');
  try {
    const discordDir = path.join(stage, 'Discord');
    const resourcesDir = path.join(discordDir, 'resources');
    fs.mkdirSync(resourcesDir, { recursive: true });
    const binPath = path.join(discordDir, 'Discord');
    fs.writeFileSync(binPath, `#!/bin/sh\necho "discord ${version}"\n`, { mode: 0o755 });
    fs.writeFileSync(
      path.join(resourcesDir, 'build_info.json'),
      JSON.stringify({ releaseChannel: 'stable', version }, null, 2)
    );
    for (const [relPath, content] of Object.entries(extraFiles)) {
      const full = path.join(discordDir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const archivePath = path.join(stage, `discord-${version}.tar.gz`);
    execFileSync('tar', ['-czf', archivePath, '-C', stage, 'Discord']);
    return fs.readFileSync(archivePath);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function writeInstalledDiscord(rootDir, version, extraFiles = {}) {
  const discordDir = path.join(rootDir, 'Discord');
  const resourcesDir = path.join(discordDir, 'resources');
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(discordDir, 'Discord'), `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
  fs.writeFileSync(
    path.join(resourcesDir, 'build_info.json'),
    JSON.stringify({ releaseChannel: 'stable', version })
  );
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const full = path.join(discordDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function createMockFetch({ headStatus = 302, headLocation, headError, downloadBuffer, downloadError }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url, method, redirect: init.redirect });
    if (method === 'HEAD') {
      if (headError) throw headError;
      return {
        ok: headStatus >= 200 && headStatus < 300,
        status: headStatus,
        headers: new Headers(headLocation ? { location: headLocation } : {}),
        body: null,
      };
    }
    if (downloadError) throw downloadError;
    const buf = downloadBuffer || Buffer.alloc(0);
    const mid = Math.max(1, Math.floor(buf.length / 2));
    const chunks = buf.length > 1 ? [buf.subarray(0, mid), buf.subarray(mid)] : [buf];
    let idx = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (idx < chunks.length) {
          controller.enqueue(chunks[idx++]);
        } else {
          controller.close();
        }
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

function mockExecFile({ flatpakOk }) {
  return (cmd, args, options, cb) => {
    if (typeof options === 'function') {
      cb = options;
      options = {};
    }
    if (cmd === 'flatpak' && args[0] === 'info') {
      if (flatpakOk) {
        cb(null, 'Discord - com.discordapp.Discord\n', '');
      } else {
        const err = new Error('not installed');
        err.code = 1;
        cb(err, '', 'error: app/com.discordapp.Discord not installed');
      }
      return;
    }
    execFile(cmd, args, options, cb);
  };
}

test('extractVersionFromUrl parses Discord Linux CDN redirect URLs', () => {
  assert.equal(
    extractVersionFromUrl('https://dl.discordapp.net/apps/linux/0.0.75/discord-0.0.75.tar.gz'),
    '0.0.75'
  );
  assert.equal(
    extractVersionFromUrl('https://dl.discordapp.net/apps/linux/0.0.102/discord-0.0.102.tar.gz?foo=bar'),
    '0.0.102'
  );
  assert.equal(extractVersionFromUrl('https://discord.com/download'), null);
  assert.equal(extractVersionFromUrl(''), null);
});

test('compareVersions handles numeric segments properly', () => {
  assert.equal(compareVersions('0.0.9', '0.0.10'), -1);
  assert.equal(compareVersions('0.0.75', '0.0.75'), 0);
  assert.equal(compareVersions('0.0.80', '0.0.75'), 1);
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1);
  assert.equal(compareVersions('0.0.75', null), null);
  assert.equal(compareVersions('bad', '0.0.75'), null);
});

test('Step A: Flatpak present launches com.discordapp.Discord with Wayland env and TZ, and skips network', async (t) => {
  const rootDir = makeTempDir('atrium-discord-fp-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const { fetchImpl, calls } = createMockFetch({
    headError: new Error('network should not be touched'),
  });

  const launch = await resolveElectronLaunch({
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
    'com.discordapp.Discord',
    '--multi-instance',
    '--no-sandbox',
    '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
    '--ozone-platform=wayland',
  ]);
  assert.equal(calls.length, 0);
});

test('detectHostTimezone and buildFlatpakArgs place TZ and notify talk-name before app id', () => {
  assert.equal(detectHostTimezone({ tz: 'America/New_York' }), 'America/New_York');
  assert.equal(typeof detectHostTimezone(), 'string');
  assert.deepEqual(buildFlatpakArgs('America/Chicago'), [
    'run',
    '--env=ELECTRON_OZONE_PLATFORM_HINT=wayland',
    '--talk-name=org.freedesktop.Notifications',
    '--talk-name=org.freedesktop.portal.Desktop',
    '--env=TZ=America/Chicago',
    'com.discordapp.Discord',
    '--multi-instance',
    '--no-sandbox',
    '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
    '--ozone-platform=wayland',
  ]);
  assert.deepEqual(buildFlatpakArgs(null), FLATPAK_ARGS);
});

test('Step B: Empty tarball dir downloads, extracts to Discord/Discord, cleans /tmp, and returns Wayland flags', async (t) => {
  const rootDir = makeTempDir('atrium-discord-root-');
  const tmpDir = makeTempDir('atrium-discord-tmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const archive = createTarGzFixture('0.0.75');
  const { fetchImpl, calls } = createMockFetch({
    headStatus: 302,
    headLocation: 'https://dl.discordapp.net/apps/linux/0.0.75/discord-0.0.75.tar.gz',
    downloadBuffer: archive,
  });

  const phases = [];
  const launch = await resolveElectronLaunch({
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
    onProgress: (ev) => phases.push(ev.phase),
  });

  assert.equal(launch.mode, 'tarball');
  assert.equal(launch.command, getTarballBinary(rootDir));
  assert.deepEqual(launch.args, TARBALL_ARGS);
  assert.deepEqual(launch.args, [
    '--multi-instance',
    '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer',
    '--ozone-platform=wayland',
    '--no-sandbox',
  ]);
  assert.equal(launch.version, '0.0.75');
  assert.equal(launch.updated, true);
  assert.equal(readLocalBuildVersion(rootDir), '0.0.75');
  assert.equal(fs.existsSync(getTarballBinary(rootDir)), true);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
  assert.equal(calls[0].method, 'HEAD');
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(calls[1].method, 'GET');
  assert.ok(phases.includes('download'));
  assert.ok(phases.includes('extract'));
});

test('Silent Auto-Updater: local < redirect version wipes old Discord/ and installs new version', async (t) => {
  const rootDir = makeTempDir('atrium-discord-upd-');
  const tmpDir = makeTempDir('atrium-discord-updtmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  writeInstalledDiscord(rootDir, '0.0.70', { 'stale.txt': 'old' });
  const archive = createTarGzFixture('0.0.75', { 'fresh.txt': 'new' });
  const { fetchImpl, calls } = createMockFetch({
    headStatus: 302,
    headLocation: 'https://dl.discordapp.net/apps/linux/0.0.75/discord-0.0.75.tar.gz',
    downloadBuffer: archive,
  });

  const launch = await resolveElectronLaunch({
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'tarball');
  assert.equal(launch.version, '0.0.75');
  assert.equal(launch.updated, true);
  assert.equal(readLocalBuildVersion(rootDir), '0.0.75');
  assert.equal(fs.existsSync(path.join(rootDir, 'Discord', 'stale.txt')), false);
  assert.equal(fs.existsSync(path.join(rootDir, 'Discord', 'fresh.txt')), true);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
  assert.equal(calls.length, 2);
});

test('Silent Auto-Updater: matching versions skip download', async (t) => {
  const rootDir = makeTempDir('atrium-discord-match-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  writeInstalledDiscord(rootDir, '0.0.75', { 'keep.txt': 'ok' });
  const { fetchImpl, calls } = createMockFetch({
    headStatus: 302,
    headLocation: 'https://dl.discordapp.net/apps/linux/0.0.75/discord-0.0.75.tar.gz',
  });

  const launch = await resolveElectronLaunch({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'tarball');
  assert.equal(launch.version, '0.0.75');
  assert.equal(launch.updated, false);
  assert.equal(fs.existsSync(path.join(rootDir, 'Discord', 'keep.txt')), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'HEAD');
});

test('Silent Auto-Updater: offline HEAD failure launches existing local binary', async (t) => {
  const rootDir = makeTempDir('atrium-discord-offline-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  writeInstalledDiscord(rootDir, '0.0.74', { 'keep.txt': 'ok' });
  const { fetchImpl } = createMockFetch({
    headError: new Error('getaddrinfo ENOTFOUND discord.com'),
  });

  const launch = await resolveElectronLaunch({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'tarball');
  assert.equal(launch.command, getTarballBinary(rootDir));
  assert.equal(launch.version, '0.0.74');
  assert.equal(launch.updated, false);
  assert.equal(fs.existsSync(path.join(rootDir, 'Discord', 'keep.txt')), true);
});

test('Silent Auto-Updater: download failure preserves existing installation and cleans tmp', async (t) => {
  const rootDir = makeTempDir('atrium-discord-dlfail-');
  const tmpDir = makeTempDir('atrium-discord-dlfailtmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  writeInstalledDiscord(rootDir, '0.0.74', { 'keep.txt': 'ok' });
  const { fetchImpl } = createMockFetch({
    headStatus: 302,
    headLocation: 'https://dl.discordapp.net/apps/linux/0.0.75/discord-0.0.75.tar.gz',
    downloadError: new Error('connection reset'),
  });

  const launch = await resolveElectronLaunch({
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'tarball');
  assert.equal(launch.version, '0.0.74');
  assert.equal(launch.updated, false);
  assert.match(launch.updateError, /connection reset/);
  assert.equal(fs.existsSync(path.join(rootDir, 'Discord', 'keep.txt')), true);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
});

test('inspectElectronStatus reports Flatpak vs Tarball state without network', async (t) => {
  const rootDir = makeTempDir('atrium-discord-inspect-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  writeInstalledDiscord(rootDir, '0.0.72');

  const tarballStatus = await inspectElectronStatus({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
  });
  assert.equal(tarballStatus.mode, 'tarball');
  assert.equal(tarballStatus.flatpakInstalled, false);
  assert.equal(tarballStatus.tarballInstalled, true);
  assert.equal(tarballStatus.tarballVersion, '0.0.72');

  const fpStatus = await inspectElectronStatus({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: true }),
  });
  assert.equal(fpStatus.mode, 'flatpak');
  assert.equal(fpStatus.flatpakInstalled, true);
});

test('fetchRemoteTarballInfo handles non-redirect status safely', async () => {
  const { fetchImpl } = createMockFetch({ headStatus: 503 });
  const info = await fetchRemoteTarballInfo({ fetchImpl });
  assert.equal(info.ok, false);
  assert.equal(info.status, 503);
});

test('mount: native forces Tarball even when Flatpak is installed', async (t) => {
  const rootDir = makeTempDir('atrium-discord-forcenative-');
  const tmpDir = makeTempDir('atrium-discord-forcenative-tmp-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const archive = createTarGzFixture('0.0.75');
  const { fetchImpl } = createMockFetch({
    headStatus: 302,
    headLocation: 'https://dl.discordapp.net/apps/linux/0.0.75/discord-0.0.75.tar.gz',
    downloadBuffer: archive,
  });

  const launch = await resolveElectronLaunch({
    mount: 'native',
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: true }),
    fetchImpl,
  });

  assert.equal(launch.mode, 'tarball');
  assert.equal(launch.command, getTarballBinary(rootDir));
  assert.deepEqual(launch.args, TARBALL_ARGS);
});

test('bridgeFlatpakRpcSocket creates/updates symlink and clearStaleRpcSymlink cleans it safely', async (t) => {
  const runtimeDir = makeTempDir('atrium-rpc-rt-');
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));

  const res1 = await bridgeFlatpakRpcSocket('com.discordapp.Discord', { runtimeDir });
  assert.equal(res1.ok, true);
  const linkPath = path.join(runtimeDir, 'discord-ipc-0');
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(
    fs.readlinkSync(linkPath),
    path.join(runtimeDir, 'app', 'com.discordapp.Discord', 'discord-ipc-0')
  );

  const res2 = await bridgeFlatpakRpcSocket('dev.vencord.Vesktop', { runtimeDir });
  assert.equal(res2.ok, true);
  assert.equal(
    fs.readlinkSync(linkPath),
    path.join(runtimeDir, 'app', 'dev.vencord.Vesktop', 'discord-ipc-0')
  );

  assert.equal(clearStaleRpcSymlink({ runtimeDir }), true);
  assert.equal(fs.existsSync(linkPath), false);

  // Lotus isolated runtime symlink must also be cleaned up by clearStaleRpcSymlink
  const nestTarget = path.join('/tmp', 'lotus-nest-12345-99999', 'discord-ipc-0');
  fs.symlinkSync(nestTarget, linkPath);
  assert.equal(clearStaleRpcSymlink({ runtimeDir }), true);
  assert.equal(fs.existsSync(linkPath), false);

  // Regular file/socket must NOT be deleted by clearStaleRpcSymlink
  fs.writeFileSync(linkPath, 'real-socket-placeholder');
  assert.equal(clearStaleRpcSymlink({ runtimeDir }), false);
  assert.equal(fs.existsSync(linkPath), true);
});

test('multi-hop redirect and updater_bootstrap tarball install resolve app/app-<ver>/Discord', async (t) => {
  const rootDir = makeTempDir('atrium-discord-bootstrap-');
  const tmpDir = makeTempDir('atrium-discord-bootstrap-tmp-');
  const stage = makeTempDir('atrium-discord-bootstrap-stage-');
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  });

  // Build mock bootstrapper tarball (Discord/updater_bootstrap)
  const discordDir = path.join(stage, 'Discord');
  fs.mkdirSync(discordDir, { recursive: true });
  const bootScript = `#!/bin/sh
set -e
APP_ROOT="$2"
mkdir -p "$APP_ROOT/app-1.0.170/resources"
printf '#!/bin/sh\\necho "bootstrapped 1.0.170"\\n' > "$APP_ROOT/app-1.0.170/Discord"
chmod +x "$APP_ROOT/app-1.0.170/Discord"
printf '{"releaseChannel":"stable","version":"1.0.170"}\\n' > "$APP_ROOT/app-1.0.170/resources/build_info.json"
echo "app-1.0.170"
`;
  fs.writeFileSync(path.join(discordDir, 'updater_bootstrap'), bootScript, { mode: 0o755 });
  const archivePath = path.join(stage, 'Discord.tar.gz');
  execFileSync('tar', ['-czf', archivePath, '-C', stage, 'Discord']);
  const archiveBuf = fs.readFileSync(archivePath);

  let getCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'HEAD') {
      if (url.includes('/api/download?')) {
        return {
          ok: false,
          status: 302,
          headers: new Headers({
            location:
              'https://discord.com/api/downloads/distributions/app/installers/latest?arch=x64&channel=stable&platform=linux&format=tar.gz',
          }),
          body: null,
        };
      }
      if (url.includes('/installers/latest')) {
        return {
          ok: false,
          status: 302,
          headers: new Headers({
            location: 'https://stable.dl2.discordapp.net/distro/app/stable/linux/x64/1.0.170/Discord.tar.gz',
          }),
          body: null,
        };
      }
      return { ok: true, status: 200, headers: new Headers(), body: null };
    }
    getCount++;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(archiveBuf.length) }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(archiveBuf);
          controller.close();
        },
      }),
    };
  };

  const remote = await fetchRemoteTarballInfo({ fetchImpl });
  assert.equal(remote.ok, true);
  assert.equal(remote.version, '1.0.170');
  assert.equal(
    remote.locationUrl,
    'https://stable.dl2.discordapp.net/distro/app/stable/linux/x64/1.0.170/Discord.tar.gz'
  );

  const launch = await resolveElectronLaunch({
    mount: 'native',
    rootDir,
    tmpDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
    fetchImpl,
  });

  const expectedBin = path.join(rootDir, 'app', 'app-1.0.170', 'Discord');
  assert.equal(launch.mode, 'tarball');
  assert.equal(launch.command, expectedBin);
  assert.equal(launch.version, '1.0.170');
  assert.equal(launch.updated, true);
  assert.equal(getCount, 1);

  const st = await inspectElectronStatus({
    rootDir,
    execFileImpl: mockExecFile({ flatpakOk: false }),
  });
  assert.equal(st.tarballInstalled, true);
  assert.equal(st.tarballVersion, '1.0.170');
});
