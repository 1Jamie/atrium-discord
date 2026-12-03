'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const {
  IPC_OP,
  encodeIpcFrame,
  createIpcFrameDecoder,
  buildDetectableIndex,
  loadDetectableIndex,
  extractCandidateExeNames,
  scanHostProcesses,
  detectCurrentGame,
  createFlatpakPresenceBridge,
} = require('../flatpak_presence');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SAMPLE_DETECTABLE_APPS = [
  {
    id: '356875221078245376',
    name: 'Overwatch',
    executables: [{ is_launcher: false, name: 'overwatch.exe', os: 'win32' }],
    third_party_skus: [{ distributor: 'steam', id: '2357570' }],
  },
  {
    id: '1337634070422753391',
    name: 'Rift of the NecroDancer',
    executables: [
      {
        is_launcher: false,
        name: 'riftofthenecrodancerostvolume1/riftofthenecrodancer.exe',
        os: 'win32',
      },
    ],
    third_party_skus: [{ distributor: 'steam', id: '2073250' }],
  },
  {
    id: '999000111222333',
    name: 'LauncherApp',
    executables: [{ is_launcher: true, name: 'launcher.exe', os: 'win32' }],
    third_party_skus: [],
  },
  {
    id: '356875570916753438',
    name: 'Minecraft',
    executables: [{ is_launcher: false, name: '>javaw.exe', arguments: 'net.minecraft.client.main.Main', os: 'win32' }],
    third_party_skus: [],
  },
  {
    id: '111222333444555',
    name: 'Some64Game',
    executables: [{ is_launcher: false, name: 'coolgame.exe', os: 'win32' }],
    third_party_skus: [],
  },
];

test('encodeIpcFrame and createIpcFrameDecoder handle split chunks, coalesced frames, and PING/PONG', () => {
  const f1 = encodeIpcFrame(IPC_OP.HANDSHAKE, { v: 1, client_id: '356875221078245376' });
  const f2 = encodeIpcFrame(IPC_OP.PING, { n: 42 });
  const combined = Buffer.concat([f1, f2]);

  const decoded = [];
  const push = createIpcFrameDecoder((frame) => decoded.push(frame));

  // Feed byte-by-byte across the boundary and in coalesced tail
  push(combined.subarray(0, 5));
  assert.equal(decoded.length, 0);
  push(combined.subarray(5, f1.length - 1));
  assert.equal(decoded.length, 0);
  push(combined.subarray(f1.length - 1));

  assert.equal(decoded.length, 2);
  assert.equal(decoded[0].opcode, IPC_OP.HANDSHAKE);
  assert.deepEqual(decoded[0].data, { v: 1, client_id: '356875221078245376' });
  assert.equal(decoded[1].opcode, IPC_OP.PING);
  assert.deepEqual(decoded[1].data, { n: 42 });
});

test('detectCurrentGame matches SteamAppId and Proton / Wine / exact / argument executables', async () => {
  const index = buildDetectableIndex(SAMPLE_DETECTABLE_APPS);

  // 1. SteamAppId match with PID lookup from /proc list
  const owBySteam = await detectCurrentGame(index, {
    env: { SteamAppId: '2357570' },
    listProcesses: async () => [
      { pid: 44123, argv: ['Z:\\var\\home\\autumn\\.local\\share\\Steam\\steamapps\\common\\Overwatch\\_retail_\\Overwatch.exe'] },
    ],
  });
  assert.deepEqual(owBySteam, {
    id: '356875221078245376',
    name: 'Overwatch',
    pid: 44123,
  });

  // 2. SteamAppId match for Rift of the NecroDancer without matching process falls back to process.pid
  const riftBySteam = await detectCurrentGame(index, {
    env: { STEAM_GAME: '2073250' },
    skipProcPidLookup: true,
    fallbackPid: 7777,
  });
  assert.deepEqual(riftBySteam, {
    id: '1337634070422753391',
    name: 'Rift of the NecroDancer',
    pid: 7777,
  });

  // 3. Process scan ignores is_launcher: true and finds Wine-wrapped Proton exe + arch variants
  const procScan = await scanHostProcesses(index, {
    listProcesses: async () => [
      { pid: 1001, argv: ['/games/launcher.exe'] },
      { pid: 2002, argv: ['/usr/bin/javaw.exe', 'other.Main'] },
      { pid: 3003, argv: ['wine64-preloader', 'Z:\\games\\coolgame_x64.exe'] },
    ],
  });
  assert.deepEqual(procScan, {
    id: '111222333444555',
    name: 'Some64Game',
    pid: 3003,
  });

  // 4. Exact-basename '>' + arguments filter
  const exactArg = await scanHostProcesses(index, {
    listProcesses: async () => [
      { pid: 4004, argv: ['/opt/java/bin/javaw.exe', '-Xmx4G', 'net.minecraft.client.main.Main'] },
    ],
  });
  assert.deepEqual(exactArg, {
    id: '356875570916753438',
    name: 'Minecraft',
    pid: 4004,
  });

  // 5. extractCandidateExeNames ignores wine helper exes
  const cands = extractCandidateExeNames([
    'wine64-preloader',
    'C:\\windows\\system32\\conhost.exe',
  ]);
  assert.equal(cands.candidates.includes('conhost.exe'), false);
});

test('loadDetectableIndex caches to disk and reuses fresh cache without fetching', async (t) => {
  const dir = makeTempDir('atrium-detectable-cache-');
  const cachePath = path.join(dir, 'detectable.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let fetchCount = 0;
  const fetchMock = async () => {
    fetchCount += 1;
    return {
      ok: true,
      json: async () => SAMPLE_DETECTABLE_APPS,
    };
  };

  const idx1 = await loadDetectableIndex({ cachePath, fetchImpl: fetchMock, useMemoryCache: false });
  assert.equal(fetchCount, 1);
  assert.equal(idx1.bySteamAppId.get('2357570').id, '356875221078245376');
  assert.equal(fs.existsSync(cachePath), true);

  const idx2 = await loadDetectableIndex({ cachePath, fetchImpl: fetchMock, useMemoryCache: false });
  assert.equal(fetchCount, 1);
  assert.equal(idx2.bySteamAppId.get('2073250').id, '1337634070422753391');
});

test('createFlatpakPresenceBridge completes HANDSHAKE -> READY -> SET_ACTIVITY -> clear on stop()', async (t) => {
  const dir = makeTempDir('atrium-fp-ipc-');
  const sockPath = path.join(dir, 'discord-ipc-0');
  const cachePath = path.join(dir, 'detectable.json');
  fs.writeFileSync(cachePath, JSON.stringify(SAMPLE_DETECTABLE_APPS));

  const received = [];
  let serverSocket = null;

  const server = net.createServer((sock) => {
    serverSocket = sock;
    const push = createIpcFrameDecoder(({ opcode, data }) => {
      received.push({ opcode, data });
      if (opcode === IPC_OP.HANDSHAKE) {
        sock.write(
          encodeIpcFrame(IPC_OP.FRAME, {
            cmd: 'DISPATCH',
            evt: 'READY',
            data: { v: 1, user: { id: '1' } },
          })
        );
      }
    });
    sock.on('data', push);
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  t.after(async () => {
    if (serverSocket && !serverSocket.destroyed) serverSocket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const logs = [];
  const bridge = createFlatpakPresenceBridge({
    socketPath: sockPath,
    cachePath,
    env: { SteamAppId: '2357570' },
    listProcesses: async () => [{ pid: 99123, argv: ['Z:\\games\\Overwatch.exe'] }],
    scanIntervalMs: 60000,
    ipcRetryMs: 50,
    useMemoryCache: false,
    log: (...args) => logs.push(args.join(' ')),
  });

  bridge.start();

  // Wait until SET_ACTIVITY is received
  const deadline = Date.now() + 2000;
  while (received.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.equal(received.length >= 2, true);
  assert.equal(received[0].opcode, IPC_OP.HANDSHAKE);
  assert.equal(received[0].data.v, 1);
  assert.equal(received[0].data.client_id, '356875221078245376');

  assert.equal(received[1].opcode, IPC_OP.FRAME);
  assert.equal(received[1].data.cmd, 'SET_ACTIVITY');
  assert.equal(received[1].data.args.pid, 99123);
  assert.equal(typeof received[1].data.args.activity.timestamps.start, 'number');
  assert.ok(received[1].data.args.activity.timestamps.start > 1_000_000_000);
  assert.equal(bridge.getState().ready, true);
  assert.ok(logs.some((l) => l.includes('Overwatch')));

  bridge.stop();

  const clearDeadline = Date.now() + 2000;
  while (received.length < 3 && Date.now() < clearDeadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(received.length >= 3, true);
  assert.equal(received[2].opcode, IPC_OP.FRAME);
  assert.equal(received[2].data.cmd, 'SET_ACTIVITY');
  assert.equal(received[2].data.args.activity, null);
  assert.equal(bridge.getState().running, false);
});
