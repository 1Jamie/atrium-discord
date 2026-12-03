'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ATRIUM_ROOT = '/home/autumn/src/atrium';

function createMockCtx({ initialStorage = {}, emitExitOnDestroy = true } = {}) {
  const storageMap = new Map(Object.entries(initialStorage));
  const panes = new Map();
  const contributions = new Map();
  const ipcHandlers = new Map();
  const sentIpc = [];
  const subscriptions = new Map();
  const destroyedPanes = [];
  const placedSlots = [];
  const selectedSlots = [];
  let activeSlot = null;

  const ctx = {
    id: 'discord-sidecar',
    log() {},
    storage: {
      get(key, fallback) {
        return storageMap.has(key) ? storageMap.get(key) : fallback;
      },
      set(key, val) {
        storageMap.set(key, val);
      },
    },
    ipc: {
      send(channel, data) {
        sentIpc.push({ channel, data });
      },
      on(channel, fn) {
        let set = ipcHandlers.get(channel);
        if (!set) {
          set = new Set();
          ipcHandlers.set(channel, set);
        }
        set.add(fn);
        return { dispose: () => set.delete(fn) };
      },
    },
    subscribe(event, fn) {
      let set = subscriptions.get(event);
      if (!set) {
        set = new Set();
        subscriptions.set(event, set);
      }
      set.add(fn);
      return { dispose: () => set.delete(fn) };
    },
    getPane(localId) {
      return panes.get(localId) || null;
    },
    destroyPane(localId) {
      const p = panes.get(localId);
      if (!p) return;
      panes.delete(localId);
      destroyedPanes.push(p.rawPaneId || p.id);
      if (emitExitOnDestroy && p.rawPaneId) {
        setTimeout(() => {
          ctx._emitEvent('nest:external-exit', {
            pane_id: p.rawPaneId,
            code: 143,
            lifetime_ms: 5000,
          });
        }, 15);
      }
    },
    async createSurfacePane(localId, options) {
      const pane = {
        id: `plugin:discord-sidecar:${localId}`,
        localId,
        visible: true,
        options,
        setVisible(v) {
          this.visible = !!v;
        },
        setRect(x, y, width, height) {
          this.rect = { x, y, width, height };
        },
      };
      panes.set(localId, pane);
      return pane;
    },
    async createExternalPane(localId, options) {
      const pane = {
        id: options.rawPaneId,
        rawPaneId: options.rawPaneId,
        localId,
        visible: true,
        options,
        setVisible(v) {
          this.visible = !!v;
        },
        setRect(x, y, width, height) {
          this.rect = { x, y, width, height };
        },
      };
      panes.set(localId, pane);
      if (typeof options.reposition === 'function') {
        options.reposition(pane, {});
      }
      return pane;
    },
    async registerContribution(spec) {
      contributions.set(spec.id, spec);
      if (spec.content && spec.content.kind === 'servo') {
        panes.set(spec.id, {
          id: `plugin:discord-sidecar:${spec.id}`,
          localId: spec.id,
          visible: false,
          setVisible(v) {
            this.visible = !!v;
          },
        });
      }
      return {
        id: `discord-sidecar:${spec.id}`,
        dispose() {
          contributions.delete(spec.id);
          ctx.destroyPane(spec.id);
        },
        update() {},
        focus() {
          return ctx.shell.selectDockSlot(`discord-sidecar:${spec.id}`);
        },
      };
    },
    shell: {
      mode: 'overlay',
      getDockSlot(key) {
        const localId = key.replace(/^discord-sidecar:/, '');
        return contributions.has(localId) ? { key, localId } : null;
      },
      removeDockSlot(key) {
        const localId = key.replace(/^discord-sidecar:/, '');
        contributions.delete(localId);
      },
      placeContributionPane(slotKey, pane) {
        placedSlots.push(slotKey);
        if (pane && typeof pane.setRect === 'function') {
          pane.setRect(10, 20, 480, 640);
        }
      },
      pushShellChrome() {},
      async selectDockSlot(key) {
        selectedSlots.push(key);
        activeSlot = key;
        const localId = key.replace(/^discord-sidecar:/, '');
        const spec = contributions.get(localId);
        if (spec && spec.content && spec.content.kind === 'external' && !panes.has(localId)) {
          await spec.content.ensure();
        }
        return panes.get(localId) || null;
      },
    },
    disposeAll() {
      for (const localId of [...panes.keys()]) {
        ctx.destroyPane(localId);
      }
      contributions.clear();
    },
    _triggerIpc(channel, data) {
      const set = ipcHandlers.get(channel);
      if (!set) return;
      for (const fn of set) fn(data);
    },
    _emitEvent(event, payload) {
      const set = subscriptions.get(event);
      if (!set) return;
      for (const fn of set) fn(payload);
    },
    _state() {
      return {
        storageMap,
        panes,
        contributions,
        sentIpc,
        destroyedPanes,
        placedSlots,
        selectedSlots,
        get activeSlot() {
          return activeSlot;
        },
      };
    },
  };

  return ctx;
}

function loadHostWithMocks({
  xdgConfigHome,
  xdgRuntimeDir,
  discordResolveMock,
  discordInspectMock,
  vesktopResolveMock,
  vesktopInspectMock,
}) {
  process.env.ATRIUM_ROOT = ATRIUM_ROOT;
  process.env.XDG_CONFIG_HOME = xdgConfigHome;
  process.env.XDG_RUNTIME_DIR = xdgRuntimeDir;

  const hostPath = require.resolve('../host');
  const electronPath = require.resolve('../electron_backend');
  const vesktopPath = require.resolve('../vesktop_backend');
  const ghosttyPath = require.resolve(path.join(ATRIUM_ROOT, 'lib', 'ghostty_runtime.js'));
  const secretPath = require.resolve(path.join(ATRIUM_ROOT, 'lib', 'plugin_secret.js'));

  delete require.cache[hostPath];
  delete require.cache[electronPath];
  delete require.cache[vesktopPath];
  delete require.cache[ghosttyPath];
  delete require.cache[secretPath];

  require.cache[ghosttyPath] = {
    id: ghosttyPath,
    filename: ghosttyPath,
    loaded: true,
    exports: {
      ensureGhostty: async () => '/fake/ghostty',
      readReadyBinary: () => '/fake/ghostty',
      ghosttyEmbedArgs: (bin, cmd) => ({ command: bin, args: ['-e', cmd] }),
    },
  };

  const realElectron = require(electronPath);
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      ...realElectron,
      resolveElectronLaunch: discordResolveMock,
      inspectElectronStatus: discordInspectMock,
    },
  };

  const realVesktop = require(vesktopPath);
  require.cache[vesktopPath] = {
    id: vesktopPath,
    filename: vesktopPath,
    loaded: true,
    exports: {
      ...realVesktop,
      resolveVesktopLaunch: vesktopResolveMock,
      inspectVesktopStatus: vesktopInspectMock,
    },
  };

  const host = require(hostPath);
  const cleanup = () => {
    delete require.cache[hostPath];
    delete require.cache[electronPath];
    delete require.cache[vesktopPath];
    delete require.cache[ghosttyPath];
    delete require.cache[secretPath];
  };
  return { host, cleanup };
}

test('Staged apply, persistent discord.json, mount switching, and RPC symlink routing', async (t) => {
  const xdgConfigHome = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-xdg-'));
  const xdgRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-rt-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevRt = process.env.XDG_RUNTIME_DIR;
  const prevRoot = process.env.ATRIUM_ROOT;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/users/@me')) {
      return { ok: true, status: 200 };
    }
    throw new Error(`Unexpected fetch in host_switching.test.js: ${url}`);
  };

  let discordCalls = 0;
  let vesktopCalls = 0;

  const { host, cleanup } = loadHostWithMocks({
    xdgConfigHome,
    xdgRuntimeDir,
    discordResolveMock: async (opts = {}) => {
      discordCalls++;
      if (opts.mount === 'flatpak') {
        return {
          mode: 'flatpak',
          command: 'flatpak',
          args: ['run', '--env=ELECTRON_OZONE_PLATFORM_HINT=wayland', 'com.discordapp.Discord', '--multi-instance', '--no-sandbox'],
          version: null,
          updated: false,
        };
      }
      return {
        mode: 'tarball',
        command: '/fake/apps/discord/Discord/Discord',
        args: ['--multi-instance', '--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer', '--ozone-platform=wayland', '--no-sandbox'],
        version: '0.0.75',
        updated: false,
      };
    },
    discordInspectMock: async () => ({
      mode: 'flatpak',
      flatpakInstalled: true,
      tarballInstalled: true,
      tarballVersion: '0.0.75',
      tarballPath: '/fake/apps/discord',
    }),
    vesktopResolveMock: async (opts = {}) => {
      vesktopCalls++;
      if (opts.mount === 'flatpak') {
        return {
          mode: 'flatpak',
          command: 'flatpak',
          args: ['run', '--env=ELECTRON_OZONE_PLATFORM_HINT=wayland', 'dev.vencord.Vesktop', '--no-sandbox'],
          version: null,
          updated: false,
        };
      }
      return {
        mode: 'appimage',
        command: '/fake/apps/vesktop/squashfs-root/vesktop',
        args: ['--enable-features=UseOzonePlatform,WebRTCPipeWireCapturer', '--ozone-platform=wayland', '--no-sandbox'],
        version: 'v1.6.8',
        updated: false,
      };
    },
    vesktopInspectMock: async () => ({
      mode: 'flatpak',
      flatpakInstalled: true,
      appImageInstalled: true,
      version: 'v1.6.8',
      installPath: '/fake/apps/vesktop',
    }),
  });

  t.after(() => {
    cleanup();
    globalThis.fetch = prevFetch;
    fs.rmSync(xdgConfigHome, { recursive: true, force: true });
    fs.rmSync(xdgRuntimeDir, { recursive: true, force: true });
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevRt === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = prevRt;
    if (prevRoot === undefined) delete process.env.ATRIUM_ROOT;
    else process.env.ATRIUM_ROOT = prevRoot;
  });

  const { readSecret, writeSecret } = require(path.join(ATRIUM_ROOT, 'lib', 'plugin_secret.js'));
  writeSecret('discord.token', 'secret-discordo-token');

  const ctx = createMockCtx({ initialStorage: {} });
  await host.activate(ctx);

  const st = ctx._state();
  const appSpec = st.contributions.get('app');
  const rpcLink = path.join(xdgRuntimeDir, 'discord-ipc-0');

  // 1. Default activation launches Official Discord (auto -> flatpak because flatpakInstalled=true)
  await ctx.shell.selectDockSlot('discord-sidecar:app');
  const pane1 = ctx.getPane('app');
  assert.ok(pane1);
  assert.equal(discordCalls, 1);
  assert.equal(pane1.options.command, 'flatpak');
  assert.equal(pane1.options.clientSizing, 'dock');
  assert.equal(fs.lstatSync(rpcLink).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(rpcLink), path.join(xdgRuntimeDir, 'app', 'com.discordapp.Discord', 'discord-ipc-0'));

  // 2. Open Settings -> Applying exact running config { discord, flatpak } is a no-op (active call stays alive!)
  appSpec.headerActions[0].onClick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pane1.visible, false);
  assert.equal(ctx.getPane('settings').visible, true);

  ctx._triggerIpc('settings-apply', { backend: 'discord', mount: 'flatpak' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ctx.getPane('app'), pane1);
  assert.equal(discordCalls, 1);
  assert.equal(st.destroyedPanes.length, 0);

  // 3. Apply { backend: 'discord', mount: 'native' } -> destroys Flatpak Discord, saves discord.json, clears symlink, launches Tarball, flips back to Chat
  ctx._triggerIpc('settings-apply', { backend: 'discord', mount: 'native' });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(discordCalls, 2);
  assert.ok(st.destroyedPanes.includes(pane1.rawPaneId));
  assert.equal(fs.existsSync(rpcLink), false);
  assert.equal(ctx.getPane('settings').visible, false);
  const pane2 = ctx.getPane('app');
  assert.ok(pane2);
  assert.equal(pane2.visible, true);
  assert.equal(pane2.options.command, '/fake/apps/discord/Discord/Discord');
  assert.deepEqual(
    JSON.parse(fs.readFileSync(host.getPluginConfigPath(), 'utf8')),
    { backend: 'discord', mount: 'native' }
  );

  // 4. Apply { backend: 'vesktop', mount: 'flatpak' } -> destroys Tarball Discord, bridges Vesktop RPC symlink, launches Vesktop Flatpak, flips back
  appSpec.headerActions[0].onClick();
  await new Promise((r) => setTimeout(r, 20));
  ctx._triggerIpc('settings-apply', { backend: 'vesktop', mount: 'flatpak' });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(vesktopCalls, 1);
  assert.ok(st.destroyedPanes.includes(pane2.rawPaneId));
  assert.equal(fs.lstatSync(rpcLink).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(rpcLink), path.join(xdgRuntimeDir, 'app', 'dev.vencord.Vesktop', 'discord-ipc-0'));
  const pane3 = ctx.getPane('app');
  assert.ok(pane3);
  assert.equal(pane3.visible, true);
  assert.equal(pane3.options.command, 'flatpak');
  assert.deepEqual(
    JSON.parse(fs.readFileSync(host.getPluginConfigPath(), 'utf8')),
    { backend: 'vesktop', mount: 'flatpak' }
  );

  // 5. Apply { backend: 'vesktop', mount: 'native' } -> clears Flatpak symlink, launches Vesktop AppImage
  appSpec.headerActions[0].onClick();
  await new Promise((r) => setTimeout(r, 20));
  ctx._triggerIpc('settings-apply', { backend: 'vesktop', mount: 'native' });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(vesktopCalls, 2);
  assert.ok(st.destroyedPanes.includes(pane3.rawPaneId));
  assert.equal(fs.existsSync(rpcLink), false);
  const pane4 = ctx.getPane('app');
  assert.ok(pane4);
  assert.equal(pane4.options.command, '/fake/apps/vesktop/squashfs-root/vesktop');

  // 6. Apply { backend: 'discordo', mount: 'native' } -> destroys Vesktop, launches Ghostty + Discordo, preserves token
  appSpec.headerActions[0].onClick();
  await new Promise((r) => setTimeout(r, 20));
  ctx._triggerIpc('settings-apply', { backend: 'discordo', mount: 'native' });
  await new Promise((r) => setTimeout(r, 80));

  assert.ok(st.destroyedPanes.includes(pane4.rawPaneId));
  const pane5 = ctx.getPane('app');
  assert.ok(pane5);
  assert.equal(pane5.options.command, '/fake/ghostty');
  assert.equal(pane5.options.env.DISCORDO_TOKEN, 'secret-discordo-token');
  assert.equal(readSecret('discord.token'), 'secret-discordo-token');

  // 7. Re-activate reads persisted discord.json
  await host.deactivate(ctx);
  assert.equal(ctx.getPane('app'), null);

  const ctx2 = createMockCtx({ initialStorage: {} });
  await host.activate(ctx2);
  assert.deepEqual(host.readPluginConfig(ctx2), { backend: 'discordo', mount: 'native' });
  await host.deactivate(ctx2);
});

test('failed desktop backend launch stops retrying, opens settings with error, and allows switching', async (t) => {
  const xdgConfigHome = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-xdg-fail-'));
  const xdgRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-rt-fail-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevRt = process.env.XDG_RUNTIME_DIR;
  const prevRoot = process.env.ATRIUM_ROOT;

  let discordCalls = 0;
  let vesktopCalls = 0;

  const { host, cleanup } = loadHostWithMocks({
    xdgConfigHome,
    xdgRuntimeDir,
    discordResolveMock: async () => {
      discordCalls++;
      await new Promise((r) => setTimeout(r, 40));
      throw new Error('simulated tarball failure');
    },
    discordInspectMock: async () => ({
      mode: 'tarball',
      flatpakInstalled: false,
      tarballInstalled: false,
      tarballVersion: null,
      tarballPath: '/fake/apps/discord',
    }),
    vesktopResolveMock: async () => {
      vesktopCalls++;
      return {
        mode: 'appimage',
        command: '/fake/apps/vesktop/squashfs-root/vesktop',
        args: ['--no-sandbox'],
        version: '1.7.0',
        updated: false,
      };
    },
    vesktopInspectMock: async () => ({
      mode: 'appimage',
      flatpakInstalled: false,
      appImageInstalled: true,
      version: '1.7.0',
      installPath: '/fake/apps/vesktop',
    }),
  });

  t.after(() => {
    cleanup();
    fs.rmSync(xdgConfigHome, { recursive: true, force: true });
    fs.rmSync(xdgRuntimeDir, { recursive: true, force: true });
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevRt === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = prevRt;
    if (prevRoot === undefined) delete process.env.ATRIUM_ROOT;
    else process.env.ATRIUM_ROOT = prevRoot;
  });

  const ctx = createMockCtx({ initialStorage: {} });
  host.writePluginConfig(ctx, { backend: 'discord', mount: 'native' });

  await host.activate(ctx);
  await ctx.shell.selectDockSlot('discord-sidecar:app');
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(discordCalls, 1);
  assert.equal(ctx.getPane('app'), null);
  assert.equal(ctx.getPane('prep'), null);
  assert.ok(ctx.getPane('settings') && ctx.getPane('settings').visible);

  // Calling selectDockSlot again for the failed config must NOT loop back into prep/launch
  const stateMsgs = ctx._state().sentIpc.filter((m) => m.channel === 'settings-state');
  const lastState = stateMsgs[stateMsgs.length - 1];
  assert.match(lastState.data.message, /Discord launch failed/i);
  assert.equal(lastState.data.messageKind, 'error');

  await ctx.shell.selectDockSlot('discord-sidecar:app');
  assert.equal(discordCalls, 1);
  assert.equal(ctx.getPane('prep'), null);

  // Switching to Vesktop recovers cleanly
  ctx._triggerIpc('settings-apply', { backend: 'vesktop', mount: 'native' });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(vesktopCalls, 1);
  const appPane = ctx.getPane('app');
  assert.ok(appPane);
  assert.equal(appPane.options.command, '/fake/apps/vesktop/squashfs-root/vesktop');
  assert.equal(ctx.getPane('settings').visible, false);

  await host.deactivate(ctx);
});
