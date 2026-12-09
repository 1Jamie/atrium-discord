'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const QRCode = require('qrcode');

const {
  readSecret,
  writeSecret,
  clearSecret,
  lookupKeyring,
} = require('./lib/plugin_secret');
const {
  ensureGhostty,
  readReadyBinary,
  ghosttyEmbedArgs,
} = require('./lib/ghostty_runtime');
const { RemoteAuthSession, DESKTOP_UA_SHORT } = require('./remote_auth');
const {
  FLATPAK_APP_ID,
  resolveElectronLaunch,
  inspectElectronStatus,
  detectHostTimezone,
  bridgeFlatpakRpcSocket,
  clearStaleRpcSymlink,
} = require('./electron_backend');
const {
  VESKTOP_FLATPAK_ID,
  resolveVesktopLaunch,
  inspectVesktopStatus,
} = require('./vesktop_backend');
const { syncVesktopGlass } = require('./vesktop_glass');
const { createFlatpakPresenceBridge } = require('./flatpak_presence');

const DISCORDO = path.join(os.homedir(), '.local', 'bin', 'discordo');
const TOKEN_FILE = 'discord.token';
const PREFLIGHT_MS = 1500;
const EARLY_EXIT_MS = 3000;
const EXIT_WAIT_TIMEOUT_MS = 2000;

const NOTIFICATION_APPS = [
  'discordo',
  'Discord',
  'discord',
  'com.discordapp.Discord',
  'atrium-discordo',
  'vesktop',
  'Vesktop',
  'dev.vencord.Vesktop',
];

const ctxCleanups = new WeakMap();

function getPluginConfigPath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'atrium', 'plugins', 'discord.json');
}

function normalizeBackend(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'discordo') return 'discordo';
  if (v === 'vesktop') return 'vesktop';
  // 'discord', legacy 'electron', or unset default -> Official Discord
  return 'discord';
}

function normalizeMount(backend, mount) {
  if (backend === 'discordo') return 'native';
  const m = String(mount || '').trim().toLowerCase();
  if (m === 'flatpak') return 'flatpak';
  if (m === 'native' || m === 'tarball' || m === 'appimage') return 'native';
  return 'auto';
}

function readPluginConfig(ctx) {
  const cfgPath = getPluginConfigPath();
  let parsed = null;
  try {
    if (fs.existsSync(cfgPath)) {
      parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }
  } catch (_) {
    parsed = null;
  }
  const rawBackend =
    parsed && parsed.backend != null
      ? parsed.backend
      : ctx && ctx.storage
        ? ctx.storage.get('backend', 'discord')
        : 'discord';
  const backend = normalizeBackend(rawBackend);
  const rawMount =
    parsed && parsed.mount != null
      ? parsed.mount
      : ctx && ctx.storage
        ? ctx.storage.get('mount', 'auto')
        : 'auto';
  return {
    backend,
    mount: normalizeMount(backend, rawMount),
  };
}

function writePluginConfig(ctx, cfg) {
  const backend = normalizeBackend(cfg && cfg.backend);
  const mount = normalizeMount(backend, cfg && cfg.mount);
  const payload = { backend, mount };

  const cfgPath = getPluginConfigPath();
  const dir = path.dirname(cfgPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const tmp = `${cfgPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, cfgPath);

  if (ctx && ctx.storage) {
    ctx.storage.set('backend', backend);
    ctx.storage.set('mount', mount);
  }
  return payload;
}

function backendLabel(backend) {
  if (backend === 'vesktop') return 'Vesktop';
  if (backend === 'discordo') return 'Discordo';
  return 'Official Discord';
}

function readToken() {
  return readSecret(TOKEN_FILE);
}
function writeToken(token) {
  writeSecret(TOKEN_FILE, token);
}
function clearToken() {
  clearSecret(TOKEN_FILE);
}
function trySeedFromKeyring() {
  return lookupKeyring({ service: 'discordo', username: 'token' });
}

function hostSpawn(bin, args) {
  if (fs.existsSync(bin)) {
    return { command: bin, args };
  }
  const hostBin = bin.startsWith('/usr/') ? `/run/host${bin}` : null;
  if (hostBin && fs.existsSync(hostBin) && fs.existsSync('/usr/bin/host-spawn')) {
    return {
      command: '/usr/bin/host-spawn',
      args: [
        '-no-pty',
        '-env',
        'WAYLAND_DISPLAY,GDK_BACKEND,XDG_RUNTIME_DIR,HOME,SDL_VIDEODRIVER,QT_QPA_PLATFORM,LANG,LC_ALL,LC_CTYPE,DBUS_SESSION_BUS_ADDRESS,DISCORDO_TOKEN',
        bin,
        ...args,
      ],
    };
  }
  return null;
}

/**
 * Prefer cached Ghostty → discordo. Explicit ATRIUM_DISCORD_TERM=weston|ptyxis
 * keeps the old host-terminal path for debugging.
 */
function discordoLaunch(ghosttyBin) {
  const term = String(process.env.ATRIUM_DISCORD_TERM || 'ghostty').toLowerCase();
  if (term.includes('weston')) {
    const weston = hostSpawn('/usr/bin/weston-terminal', [`--shell=${DISCORDO}`]);
    if (weston) return weston;
  }
  if (term.includes('ptyxis')) {
    const ptyxisArgs = ['-s', '--fullscreen', '-T', 'Discord', '--', DISCORDO];
    const ptyxis = hostSpawn('/usr/bin/ptyxis', ptyxisArgs);
    if (ptyxis) return ptyxis;
    return { command: 'ptyxis', args: ptyxisArgs };
  }
  if (ghosttyBin) {
    return ghosttyEmbedArgs(ghosttyBin, DISCORDO, {
      className: 'atrium-discordo',
      background: '#080c14',
      foreground: '#93c5fd',
      cursor: '#60a5fa',
    });
  }
  // Last resort if ensure failed and override wasn't set.
  const ptyxisArgs = ['-s', '--fullscreen', '-T', 'Discord', '--', DISCORDO];
  const ptyxis = hostSpawn('/usr/bin/ptyxis', ptyxisArgs);
  if (ptyxis) return ptyxis;
  return { command: 'ptyxis', args: ptyxisArgs };
}

function baseSpawnEnv() {
  const uid = os.userInfo().uid;
  const env = {
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    LC_CTYPE: 'C.UTF-8',
    DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
  };
  const tz = detectHostTimezone();
  if (tz) env.TZ = tz;
  return env;
}

function spawnEnvForDiscordo(token) {
  const env = baseSpawnEnv();
  if (token) env.DISCORDO_TOKEN = token;
  return env;
}

function spawnEnvForDesktop(mode) {
  const env = baseSpawnEnv();
  if (mode !== 'flatpak') {
    env.ELECTRON_OZONE_PLATFORM_HINT = 'wayland';
  }
  return env;
}

/**
 * Parse `wpctl status` output to detect active Discord/WebRTC voice and video share streams.
 * @param {string} raw
 * @returns {{ inVc: boolean, screenSharing: boolean }}
 */
function parseWpctlMediaStatus(raw) {
  if (typeof raw !== 'string' || !raw) return { inVc: false, screenSharing: false };
  let section = '';
  let inStreams = false;
  let inVc = false;
  let screenSharing = false;
  let currentAudioStreamIsVoice = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === 'Audio' || trimmed === 'Video' || trimmed === 'Settings') {
      section = trimmed;
      inStreams = false;
      currentAudioStreamIsVoice = false;
      continue;
    }
    if (!section || section === 'Settings') continue;
    if (/^[├─└│\s]*Streams:\s*$/.test(rawLine)) {
      inStreams = true;
      currentAudioStreamIsVoice = false;
      continue;
    }
    if (inStreams && /^[├─└]\s+\w+/.test(trimmed) && !/^\d+\./.test(trimmed)) {
      inStreams = false;
      currentAudioStreamIsVoice = false;
      continue;
    }
    if (!inStreams || !trimmed) continue;

    const lower = trimmed.toLowerCase();
    if (section === 'Audio') {
      const isPortLine =
        trimmed.includes('>') ||
        lower.includes('capture_') ||
        lower.includes('input_') ||
        lower.includes('output_') ||
        lower.includes('playback_');
      const isStreamHeader = /^\d+\.\s+/.test(trimmed) && !isPortLine;
      if (isStreamHeader) {
        currentAudioStreamIsVoice =
          lower.includes('webrtc') ||
          lower.includes('discord') ||
          lower.includes('vesktop');
      } else if (
        currentAudioStreamIsVoice &&
        (lower.includes('capture_') || lower.includes('input_'))
      ) {
        inVc = true;
      }
    } else if (section === 'Video') {
      if (/^\d+\.\s+/.test(trimmed) || lower.includes('capture') || lower.includes('input_')) {
        screenSharing = true;
      }
    }
  }
  return { inVc, screenSharing };
}

async function preflightToken(token) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PREFLIGHT_MS);
  try {
    const res = await fetch('https://discord.com/api/v9/users/@me', {
      method: 'GET',
      headers: {
        Authorization: token,
        'User-Agent': DESKTOP_UA_SHORT,
      },
      signal: ac.signal,
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, unauthorized: true };
    }
    return { ok: res.ok, unauthorized: false, status: res.status };
  } catch (_) {
    return { ok: true, unauthorized: false, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

async function activate(ctx) {
  let selectedConfig = readPluginConfig(ctx);
  if (selectedConfig.backend === 'discordo' && !fs.existsSync(DISCORDO)) {
    ctx.log(`discordo missing at ${DISCORDO}`);
  }

  let authSession = null;
  let authTabDisp = null;
  let chatPaneDisp = null;
  let prepTabDisp = null;
  let settingsOpen = false;
  let ghosttyBin = readReadyBinary();
  let ghosttyEnsure = null;
  let glassSync = ctx && ctx.storage ? ctx.storage.get('glassSync', true) !== false : true;
  let currentTheme =
    typeof ctx.shell.getTheme === 'function' ? ctx.shell.getTheme() : '';

  function syncVesktopGlassForState(mountOverride, { forceStrip = false } = {}) {
    if (selectedConfig.backend !== 'vesktop' && !forceStrip) return null;
    if (typeof ctx.shell.getTheme === 'function') {
      const liveTheme = ctx.shell.getTheme();
      if (liveTheme) currentTheme = liveTheme;
    }
    const mount = mountOverride || effectiveMountFor('vesktop', selectedConfig.mount);
    try {
      const res = syncVesktopGlass({
        mount,
        theme: currentTheme,
        enabled: !forceStrip && glassSync,
        log: (...args) => ctx.log(...args),
      });
      if (res.transparentChanged) {
        ctx.log('enabled Vesktop native transparency in settings.json');
      }
      return res;
    } catch (e) {
      ctx.log('vesktop glass sync failed:', e && e.message ? e.message : e);
      return null;
    }
  }

  async function restartVesktopForTransparency() {
    if (deactivated || switching || activeBackend !== 'vesktop' || !ctx.getPane('app')) {
      return;
    }
    const myGen = ++switchGeneration;
    switching = true;
    try {
      await teardownAppPane();
      if (deactivated || myGen !== switchGeneration) return;
      if (!settingsOpen && ctx.shell.mode !== 'game') {
        await ensureAppPane();
      }
    } finally {
      switching = false;
      pushSettingsStateSync();
    }
  }

  let activeBackend = null;
  let runningConfig = null;
  let appPaneId = null;
  let paneSeq = 0;
  let switchGeneration = 0;
  let switching = false;
  let ensuringPromise = null;
  let failedConfigKey = null;
  let deactivated = false;
  let lastDiscordStatus = null;
  let lastVesktopStatus = null;
  let statusMessage = '';
  let statusKind = '';
  let flatpakPresence = null;

  const closingPaneIds = new Set();
  const exitWaiters = new Map();

  function stopFlatpakPresence() {
    if (!flatpakPresence) return;
    try {
      flatpakPresence.stop();
    } catch (_) {}
    flatpakPresence = null;
  }

  function configKey(backend, mount) {
    return `${backend}:${mount}`;
  }

  function effectiveMountFor(backend, mount) {
    if (backend === 'discordo') return 'native';
    const fpInstalled =
      backend === 'vesktop'
        ? Boolean(lastVesktopStatus && lastVesktopStatus.flatpakInstalled)
        : Boolean(lastDiscordStatus && lastDiscordStatus.flatpakInstalled);
    if (mount === 'flatpak') return fpInstalled ? 'flatpak' : 'native';
    if (mount === 'native') return 'native';
    return fpInstalled ? 'flatpak' : 'native';
  }

  function sendAuth(channel, data) {
    ctx.ipc.send(channel, data);
  }

  function sendPrep(data) {
    ctx.ipc.send('prep-status', data || {});
  }

  function pushSettingsStateSync() {
    ctx.ipc.send('settings-state', {
      backend: selectedConfig.backend,
      mount: effectiveMountFor(selectedConfig.backend, selectedConfig.mount),
      runningConfig: runningConfig ? { ...runningConfig } : null,
      activeBackend,
      running: !!(ctx.getPane('app') && appPaneId),
      switching,
      discordoHasToken: !!readToken(),
      discord: lastDiscordStatus,
      vesktop: lastVesktopStatus,
      configPath: getPluginConfigPath(),
      message: statusMessage,
      messageKind: statusKind,
    });
  }

  async function refreshDesktopStatuses() {
    const [d, v] = await Promise.all([
      inspectElectronStatus().catch(() => lastDiscordStatus),
      inspectVesktopStatus().catch(() => lastVesktopStatus),
    ]);
    lastDiscordStatus = d;
    lastVesktopStatus = v;
  }

  async function pushSettingsState({ refreshDesktop = false } = {}) {
    if (refreshDesktop || !lastDiscordStatus || !lastVesktopStatus) {
      await refreshDesktopStatuses().catch((e) => {
        ctx.log('desktop status check failed:', e && e.message ? e.message : e);
      });
    }
    if (!deactivated) {
      pushSettingsStateSync();
    }
  }

  function stopAuthSession() {
    if (authSession) {
      authSession.stop({ silent: true });
      authSession = null;
    }
  }

  function disposeAuthTab() {
    stopAuthSession();
    if (authTabDisp) {
      try {
        authTabDisp.dispose();
      } catch (_) {}
      authTabDisp = null;
    } else if (ctx.getPane('auth')) {
      try {
        ctx.destroyPane('auth');
      } catch (_) {}
      try {
        ctx.shell.removeDockSlot('discord-sidecar:auth');
      } catch (_) {}
    }
  }

  function wantGhostty() {
    const term = String(process.env.ATRIUM_DISCORD_TERM || 'ghostty').toLowerCase();
    return !term.includes('weston') && !term.includes('ptyxis');
  }

  /** Kick download/extract without awaiting — never blocks game seat. */
  function beginGhosttyEnsure() {
    if (selectedConfig.backend !== 'discordo') return null;
    if (!wantGhostty()) return null;
    if (ghosttyBin) return Promise.resolve(ghosttyBin);
    if (ghosttyEnsure) return ghosttyEnsure;
    ctx.log('ghostty: ensuring AppImage extract cache…');
    ghosttyEnsure = ensureGhostty((ev) => {
      sendPrep({
        text: ev.message || ev.phase,
        percent: ev.percent == null ? null : ev.percent,
        kind: ev.phase === 'ready' ? 'ok' : '',
      });
    })
      .then((bin) => {
        ghosttyBin = bin;
        ctx.log(`ghostty ready: ${bin}`);
        return bin;
      })
      .catch((e) => {
        ctx.log(`ghostty ensure failed: ${e.message || e}`);
        throw e;
      })
      .finally(() => {
        ghosttyEnsure = null;
      });
    return ghosttyEnsure;
  }

  async function showPreparingUi() {
    if (ctx.getPane('prep')) {
      const pane = ctx.getPane('prep');
      if (typeof ctx.shell.placeContributionPane === 'function') {
        ctx.shell.placeContributionPane('discord-sidecar:app', pane, ctx.shell.win);
      }
      pane.setVisible(true);
      return pane;
    }
    const pane = await ctx.createSurfacePane('prep', {
      entry: 'ui/preparing.html',
      defaultRect: { x: 0, y: 0, width: 400, height: 600 },
      layer: 'drawer',
      visibility: 'overlay-only',
      interactive: 'overlay-only',
      reposition(p, w) {
        if (typeof ctx.shell.placeContributionPane === 'function') {
          ctx.shell.placeContributionPane('discord-sidecar:app', p, w);
        }
      },
    });
    if (pane && typeof ctx.shell.placeContributionPane === 'function') {
      ctx.shell.placeContributionPane('discord-sidecar:app', pane, ctx.shell.win);
    }
    if (pane) pane.setVisible(true);
    return ctx.getPane('prep');
  }

  async function hidePreparingUi() {
    if (prepTabDisp) {
      try {
        prepTabDisp.dispose();
      } catch (_) {}
      prepTabDisp = null;
    } else if (ctx.getPane('prep')) {
      try {
        ctx.destroyPane('prep');
      } catch (_) {}
      try {
        ctx.shell.removeDockSlot('discord-sidecar:prep');
      } catch (_) {}
    }
  }

  /**
   * Wait for Ghostty when needed. Shows overlay preparing UI if the user is
   * already looking at Discord; otherwise downloads quietly in the background.
   */
  async function resolveGhosttyBin({ showUi } = { showUi: false }) {
    if (!wantGhostty()) return null;
    if (ghosttyBin) return ghosttyBin;
    const pending = beginGhosttyEnsure();
    if (!pending) return null;
    if (showUi) {
      await showPreparingUi();
      sendPrep({ text: 'Checking Ghostty…', percent: null });
    }
    try {
      const bin = await pending;
      if (showUi) await hidePreparingUi();
      return bin;
    } catch (_) {
      if (showUi) {
        sendPrep({
          text: 'Ghostty failed — falling back…',
          kind: 'error',
          percent: null,
        });
        await new Promise((r) => setTimeout(r, 600));
        await hidePreparingUi();
      }
      // Fall through to Ptyxis rather than hard-fail chat.
      return null;
    }
  }

  function discordHeaderActions() {
    return [
      {
        id: 'settings',
        label: 'Settings',
        title: 'Discord backend settings',
        icon: '⚙',
        active: () => settingsOpen,
        onClick: () => {
          void toggleSettings();
        },
      },
    ];
  }

  async function ensureSettingsPane() {
    const existing = ctx.getPane('settings');
    if (existing) return existing;
    const pane = await ctx.createSurfacePane('settings', {
      entry: 'ui/settings.html',
      defaultRect: { x: 0, y: 0, width: 480, height: 640 },
      layer: 'drawer',
      visibility: 'overlay-only',
      interactive: 'overlay-only',
      closeOnGameMode: true,
      reposition(p, w) {
        if (typeof ctx.shell.placeContributionPane === 'function') {
          ctx.shell.placeContributionPane('discord-sidecar:app', p, w);
        }
      },
    });
    if (pane && pane.visible) pane.setVisible(false);
    return pane;
  }

  async function openSettings() {
    settingsOpen = true;
    const appPane = ctx.getPane('app');
    if (appPane && appPane.visible) {
      appPane.setVisible(false);
    }
    stopAuthSession();
    const authPane = ctx.getPane('auth');
    if (authPane && authPane.visible) {
      authPane.setVisible(false);
    }
    const settingsPane = await ensureSettingsPane();
    if (settingsPane) {
      if (typeof ctx.shell.placeContributionPane === 'function') {
        ctx.shell.placeContributionPane('discord-sidecar:app', settingsPane, ctx.shell.win);
      }
      settingsPane.setVisible(true);
    }
    if (typeof ctx.shell.pushShellChrome === 'function') {
      ctx.shell.pushShellChrome({ immediate: true });
    }
    await pushSettingsState({ refreshDesktop: true });
  }

  async function closeSettings({ restoreApp = true } = {}) {
    settingsOpen = false;
    const settingsPane = ctx.getPane('settings');
    if (settingsPane) {
      settingsPane.setVisible(false);
    }
    if (typeof ctx.shell.pushShellChrome === 'function') {
      ctx.shell.pushShellChrome({ immediate: true });
    }
    if (!restoreApp || ctx.shell.mode === 'game') return;

    const authSlot = ctx.shell.getDockSlot && ctx.shell.getDockSlot('discord-sidecar:auth');
    if (authSlot && selectedConfig.backend === 'discordo' && !readToken()) {
      await ctx.shell.selectDockSlot('discord-sidecar:auth');
      return;
    }

    await ensureChatDock();
    await ctx.shell.selectDockSlot('discord-sidecar:app');
    if (settingsOpen || ctx.shell.mode === 'game') return;
    const curKey = configKey(
      selectedConfig.backend,
      effectiveMountFor(selectedConfig.backend, selectedConfig.mount)
    );
    if (failedConfigKey === curKey) return;
    let appPane = ctx.getPane('app');
    if (!appPane) {
      try {
        appPane = await ensureAppPane();
      } catch (_) {
        appPane = null;
      }
    }
    if (appPane && !settingsOpen && ctx.shell.mode !== 'game') {
      if (typeof ctx.shell.placeContributionPane === 'function') {
        ctx.shell.placeContributionPane('discord-sidecar:app', appPane, ctx.shell.win);
      }
      appPane.setVisible(true);
      try {
        if (appPane.raw && typeof appPane.raw.focus === 'function') {
          appPane.raw.focus();
        }
      } catch (_) {}
    }
  }

  async function toggleSettings() {
    if (settingsOpen) {
      await closeSettings({ restoreApp: true });
    } else {
      await openSettings();
    }
  }

  async function ensureAuthTab() {
    if (ctx.getPane('auth')) return ctx.getPane('auth');
    authTabDisp = await ctx.registerContribution({
      id: 'auth',
      label: 'Sign in',
      icon: '✎',
      sortKey: 5,
      content: { kind: 'servo', entry: 'ui/auth.html' },
      input: { mode: 'pointer' },
      headerActions: discordHeaderActions(),
      onFocusChange(focused) {
        if (focused) {
          if (settingsOpen) void closeSettings({ restoreApp: false });
          startAuthSession();
        } else {
          stopAuthSession();
          if (!switching && settingsOpen) void closeSettings({ restoreApp: false });
        }
      },
    });
    return ctx.getPane('auth');
  }

  function cancelExitWaiter(paneId) {
    const waiter = exitWaiters.get(paneId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    exitWaiters.delete(paneId);
    waiter.resolve();
  }

  /**
   * Cleanly tear down the active external child pane and wait up to 2s for its
   * process group to exit (Lotus RemovePane -> terminate_external_child SIGTERM -> SIGKILL).
   */
  async function teardownAppPane() {
    stopFlatpakPresence();
    const paneId = appPaneId;
    const hadPane = !!(typeof ctx.getPane === 'function' && ctx.getPane('app'));
    appPaneId = null;
    activeBackend = null;
    runningConfig = null;

    if (!hadPane && !paneId) return;

    let waitPromise = null;
    if (paneId) {
      closingPaneIds.add(paneId);
      waitPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          exitWaiters.delete(paneId);
          closingPaneIds.delete(paneId);
          resolve();
        }, EXIT_WAIT_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
        exitWaiters.set(paneId, { resolve, timer });
      });
    }

    if (hadPane) {
      try {
        ctx.destroyPane('app');
      } catch (e) {
        ctx.log('destroyPane(app) failed:', e && e.message ? e.message : e);
      }
    }

    if (waitPromise) {
      await waitPromise;
    }
  }

  /**
   * Create the shared external pane inside the host overlay slot `discord-sidecar:app`.
   * All backends share identical host-native physical pixel sizing (`clientSizing: 'dock'`).
   */
  async function createAppExternalPane(backend, mount, launch, env) {
    failedConfigKey = null;
    appPaneId = `plugin:discord-sidecar:app:${backend}:${Date.now()}:${++paneSeq}`;
    activeBackend = backend;
    runningConfig = { backend, mount };
    ctx.log(`discord pane (${backend}/${mount}) command: ${launch.command} ${(launch.args || []).join(' ')}`);
    await ctx.createExternalPane('app', {
      rawPaneId: appPaneId,
      command: launch.command,
      args: launch.args || [],
      env,
      defaultRect: { x: 0, y: 0, width: 480, height: 640 },
      layer: 'drawer',
      visibility: 'overlay-only',
      interactive: 'overlay-only',
      closeOnGameMode: true,
      clientSizing: 'dock',
      dbus: {
        notifications: 'mirror',
        notificationApps: NOTIFICATION_APPS,
      },
      reposition(p, w) {
        if (typeof ctx.shell.placeContributionPane === 'function') {
          ctx.shell.placeContributionPane('discord-sidecar:app', p, w);
        }
      },
    });
    return ctx.getPane('app');
  }

  async function resolveDiscordoToken() {
    if (!readToken()) {
      const seeded = await trySeedFromKeyring();
      if (seeded) {
        try {
          writeToken(seeded);
          ctx.log('seeded discord token from secret-tool');
        } catch (e) {
          ctx.log('keyring seed write failed:', e.message);
        }
      }
    }

    let token = readToken();
    if (token) {
      const check = await preflightToken(token);
      if (check.unauthorized) {
        ctx.log('vault token rejected (401) — clearing');
        clearToken();
        await teardownAppPane();
        token = null;
      }
    }
    return token;
  }

  async function launchDesktopBackend(backend, mount, myGen) {
    const isVesktop = backend === 'vesktop';
    const label = isVesktop ? 'Vesktop' : 'Discord';
    const resolver = isVesktop ? resolveVesktopLaunch : resolveElectronLaunch;

    let prepPromise = null;
    let prepShown = false;

    const triggerPrep = () => {
      if (prepShown || deactivated || myGen !== switchGeneration) return prepPromise;
      prepShown = true;
      prepPromise = showPreparingUi().catch(() => {});
      return prepPromise;
    };

    const prepTimer = setTimeout(() => {
      if (deactivated || myGen !== switchGeneration) return;
      Promise.resolve(triggerPrep()).then(() => {
        sendPrep({ text: `Checking ${label} client…`, percent: null });
      });
    }, 350);
    if (typeof prepTimer.unref === 'function') prepTimer.unref();

    let launch;
    try {
      launch = await resolver({
        mount,
        log: (...args) => ctx.log(...args),
        onProgress(ev) {
          if (deactivated || myGen !== switchGeneration) return;
          if (ev && (ev.phase === 'download' || ev.phase === 'extract')) {
            clearTimeout(prepTimer);
            void triggerPrep();
            sendPrep({
              text: ev.message || `Preparing ${label}…`,
              percent: ev.percent == null ? null : ev.percent,
              kind: '',
            });
          }
        },
      });
    } catch (e) {
      clearTimeout(prepTimer);
      if (prepPromise) await prepPromise;
      const errText = `${label} launch failed: ${e && e.message ? e.message : e}`;
      failedConfigKey = configKey(backend, mount);
      if (prepShown) {
        sendPrep({
          text: errText,
          kind: 'error',
          percent: null,
        });
        await new Promise((r) => setTimeout(r, 900));
        await hidePreparingUi();
      }
      statusMessage = errText;
      statusKind = 'error';
      pushSettingsStateSync();
      if (!deactivated && myGen === switchGeneration) {
        await openSettings().catch(() => {});
      }
      return null;
    }

    clearTimeout(prepTimer);
    if (prepPromise) await prepPromise;

    if (deactivated || myGen !== switchGeneration) {
      if (prepShown) await hidePreparingUi();
      return null;
    }

    // Bridge or clear Discord RPC socket ($XDG_RUNTIME_DIR/discord-ipc-0) before spawn.
    const actualMount = launch.mode === 'flatpak' ? 'flatpak' : 'native';
    if (isVesktop) {
      syncVesktopGlassForState(actualMount);
    }
    if (actualMount === 'flatpak') {
      const appId = isVesktop ? VESKTOP_FLATPAK_ID : FLATPAK_APP_ID;
      await bridgeFlatpakRpcSocket(appId, { log: (...args) => ctx.log(...args) });
    } else {
      clearStaleRpcSymlink({ log: (...args) => ctx.log(...args) });
    }

    await refreshDesktopStatuses().catch(() => {});
    statusMessage = launch.updated && launch.version
      ? `Updated ${label} to ${launch.version}`
      : launch.updateError
        ? `Update check failed (${launch.updateError}) — launched local`
        : '';
    statusKind = launch.updateError ? 'error' : launch.updated ? 'ok' : '';

    const pane = await createAppExternalPane(
      backend,
      actualMount,
      launch,
      spawnEnvForDesktop(launch.mode)
    );
    if (actualMount === 'flatpak') {
      stopFlatpakPresence();
      flatpakPresence = createFlatpakPresenceBridge({ log: (...args) => ctx.log(...args) });
      flatpakPresence.start();
    } else {
      stopFlatpakPresence();
    }
    if (prepShown) {
      try {
        await ctx.shell.selectDockSlot('discord-sidecar:app');
      } catch (_) {}
      await hidePreparingUi();
    }
    pushSettingsStateSync();
    return pane;
  }

  async function ensureAppPaneImpl(explicitToken) {
    if (settingsOpen && !explicitToken) return null;
    const myGen = switchGeneration;
    if (!lastDiscordStatus || !lastVesktopStatus) {
      await refreshDesktopStatuses().catch(() => {});
      if (deactivated || myGen !== switchGeneration) return null;
    }

    const backend = selectedConfig.backend;
    const resolvedMount = effectiveMountFor(backend, selectedConfig.mount);

    if (!explicitToken && failedConfigKey === configKey(backend, resolvedMount)) {
      if (!settingsOpen && !deactivated && ctx.shell.mode !== 'game') {
        void openSettings();
      }
      return null;
    }

    const existing = ctx.getPane('app');
    if (existing) {
      if (
        runningConfig &&
        runningConfig.backend === backend &&
        runningConfig.mount === resolvedMount
      ) {
        return existing;
      }
      await teardownAppPane();
      if (deactivated || myGen !== switchGeneration) return null;
    }

    if (backend === 'discord' || backend === 'vesktop') {
      return launchDesktopBackend(backend, resolvedMount, myGen);
    }

    // Discordo backend
    const token = explicitToken || (await resolveDiscordoToken());
    if (deactivated || myGen !== switchGeneration) return null;

    if (!token) {
      await showAuthUi();
      pushSettingsStateSync();
      return null;
    }

    const bin = await resolveGhosttyBin({ showUi: true });
    if (deactivated || myGen !== switchGeneration) {
      await hidePreparingUi();
      return null;
    }
    const launch = discordoLaunch(bin);
    const pane = await createAppExternalPane('discordo', 'native', launch, spawnEnvForDiscordo(token));
    pushSettingsStateSync();
    return pane;
  }

  function ensureAppPane(explicitToken) {
    if (ensuringPromise && !explicitToken) {
      return ensuringPromise;
    }
    const job = Promise.resolve()
      .then(() => ensureAppPaneImpl(explicitToken))
      .finally(() => {
        if (ensuringPromise === job) {
          ensuringPromise = null;
        }
      });
    if (!explicitToken) {
      ensuringPromise = job;
    }
    return job;
  }

  async function ensureChatDock() {
    if (ctx.shell.getDockSlot && ctx.shell.getDockSlot('discord-sidecar:app')) {
      return;
    }
    chatPaneDisp = await ctx.registerContribution({
      id: 'app',
      label: 'Chat',
      icon: '▤',
      sortKey: 10,
      input: { mode: 'raw' },
      headerActions: discordHeaderActions(),
      onFocusChange(focused) {
        if (!focused) {
          if (settingsOpen) {
            void closeSettings({ restoreApp: false });
          }
          const appPane = ctx.getPane('app');
          if (appPane && appPane.visible) {
            appPane.setVisible(false);
          }
          const prepPane = ctx.getPane('prep');
          if (prepPane && prepPane.visible) {
            prepPane.setVisible(false);
          }
        }
      },
      content: {
        kind: 'external',
        lazy: true,
        async ensure() {
          return ensureAppPane();
        },
      },
    });
  }

  async function startAuthSession() {
    stopAuthSession();
    const session = new RemoteAuthSession();
    authSession = session;

    session.on('status', (s) => {
      if (s === 'waiting') sendAuth('auth-status', { text: 'Scan with the Discord mobile app' });
      else if (s === 'connected') sendAuth('auth-status', { text: 'Connected…' });
    });
    session.on('qr', async (url) => {
      try {
        const dataUrl = await QRCode.toDataURL(url, {
          margin: 2,
          width: 280,
          errorCorrectionLevel: 'M',
        });
        sendAuth('auth-qr', { dataUrl, url });
      } catch (e) {
        sendAuth('auth-error', { message: e.message || String(e) });
      }
    });
    session.on('scanned', (user) => {
      sendAuth('auth-scanned', user);
    });
    session.on('token', async (token) => {
      try {
        writeToken(token);
        sendAuth('auth-done', {});
        sendAuth('auth-status', { text: 'Signed in', kind: 'ok' });
        await handoffToChat(token);
      } catch (e) {
        sendAuth('auth-error', { message: e.message || String(e) });
      }
    });
    session.on('error', (err) => {
      sendAuth('auth-error', { message: err.message || String(err) });
    });
    session.on('expired', () => {
      sendAuth('auth-status', { text: 'Code expired — refreshing…' });
    });

    session.start();
  }

  /**
   * Auth success: register/show Chat first, then dispose auth tab so
   * dock clamp lands on Chat (never OOB / dead surface).
   */
  async function handoffToChat(token) {
    stopAuthSession();
    await ensureChatDock();
    if (selectedConfig.backend === 'discordo') {
      await ensureAppPane(token);
    }
    await ctx.shell.selectDockSlot('discord-sidecar:app');
    disposeAuthTab();
    pushSettingsStateSync();
  }

  async function showAuthUi() {
    await hidePreparingUi();
    await ensureAuthTab();
    await ctx.shell.selectDockSlot('discord-sidecar:auth');
    sendAuth('auth-status', { text: 'Preparing QR…' });
  }

  /**
   * Staged Apply handler:
   * - If the requested config matches the currently running process, do nothing.
   * - Otherwise cleanly SIGTERM -> SIGKILL the inactive child group (up to 2s),
   *   save to ~/.config/atrium/plugins/discord.json, launch the new backend
   *   (with auto-updater + RPC routing), and flip back to the main app pane.
   */
  async function applyConfig(nextRaw) {
    await refreshDesktopStatuses().catch(() => {});
    const nextBackend = normalizeBackend(nextRaw && nextRaw.backend);
    const nextMount = effectiveMountFor(
      nextBackend,
      normalizeMount(nextBackend, nextRaw && nextRaw.mount)
    );

    if (
      ctx.getPane('app') &&
      runningConfig &&
      runningConfig.backend === nextBackend &&
      runningConfig.mount === nextMount
    ) {
      selectedConfig = writePluginConfig(ctx, { backend: nextBackend, mount: nextMount });
      statusMessage = 'Already running this configuration';
      statusKind = '';
      pushSettingsStateSync();
      return;
    }

    const myGen = ++switchGeneration;
    switching = true;
    failedConfigKey = null;
    statusMessage = `Switching to ${backendLabel(nextBackend)} (${nextMount})…`;
    statusKind = '';
    pushSettingsStateSync();

    disposeAuthTab();
    await hidePreparingUi();
    await teardownAppPane();
    if (deactivated || myGen !== switchGeneration) return;

    selectedConfig = writePluginConfig(ctx, { backend: nextBackend, mount: nextMount });
    await ensureChatDock();
    if (selectedConfig.backend === 'discordo') {
      beginGhosttyEnsure();
    }

    switching = false;
    statusMessage = '';
    statusKind = '';

    await closeSettings({ restoreApp: true });
    await pushSettingsState({ refreshDesktop: true });
  }

  ctx.ipc.on('auth-start', () => {
    const auth = ctx.getPane('auth');
    if (!auth || !auth.visible) return;
    startAuthSession();
  });
  ctx.ipc.on('auth-cancel', () => {
    disposeAuthTab();
  });

  ctx.ipc.on('settings-get', () => {
    void pushSettingsState({ refreshDesktop: true });
  });
  ctx.ipc.on('settings-apply', (payload) => {
    void applyConfig(payload);
  });
  ctx.ipc.on('settings-set-backend', (payload) => {
    void applyConfig(payload);
  });
  ctx.ipc.on('settings-open-chat', () => {
    void closeSettings({ restoreApp: true });
  });
  ctx.ipc.on('settings-discordo-auth', () => {
    if (selectedConfig.backend !== 'discordo') return;
    void (async () => {
      await closeSettings({ restoreApp: false });
      await showAuthUi();
    })();
  });
  ctx.ipc.on('settings-discordo-signout', () => {
    void (async () => {
      clearToken();
      if (activeBackend === 'discordo') {
        await teardownAppPane();
      }
      statusMessage = 'Signed out of Discordo';
      statusKind = '';
      pushSettingsStateSync();
    })();
  });
  ctx.ipc.on('settings-check-update', () => {
    void (async () => {
      const b = selectedConfig.backend;
      if ((b !== 'discord' && b !== 'vesktop') || switching) return;
      const isVesktop = b === 'vesktop';
      const label = isVesktop ? 'Vesktop' : 'Discord';
      const resolver = isVesktop ? resolveVesktopLaunch : resolveElectronLaunch;
      const mount = effectiveMountFor(b, selectedConfig.mount);

      switching = true;
      failedConfigKey = null;
      statusMessage = `Checking for ${label} updates…`;
      statusKind = '';
      pushSettingsStateSync();
      try {
        const launch = await resolver({
          mount,
          log: (...args) => ctx.log(...args),
          onProgress(ev) {
            if (!ev) return;
            statusMessage = ev.message || `Updating ${label}…`;
            statusKind = '';
            pushSettingsStateSync();
          },
        });
        if (launch.mode === 'flatpak') {
          const fpId = isVesktop ? VESKTOP_FLATPAK_ID : FLATPAK_APP_ID;
          statusMessage = `Managed by Flatpak (${fpId})`;
          statusKind = '';
        } else if (launch.updated) {
          if (activeBackend === b && ctx.getPane('app')) {
            await teardownAppPane();
          }
          statusMessage = `Updated ${label} to ${launch.version || 'latest'}`;
          statusKind = 'ok';
        } else if (launch.updateError) {
          statusMessage = `Update check failed: ${launch.updateError}`;
          statusKind = 'error';
        } else {
          statusMessage = `${label} is up to date (${launch.version || 'unknown'})`;
          statusKind = 'ok';
        }
      } catch (e) {
        statusMessage = `Update check failed: ${e && e.message ? e.message : e}`;
        statusKind = 'error';
      } finally {
        switching = false;
        await pushSettingsState({ refreshDesktop: true });
      }
    })();
  });

  const onExternalExit = (payload) => {
    const paneId = payload && payload.pane_id;
    if (!paneId) return;

    if (exitWaiters.has(paneId)) {
      cancelExitWaiter(paneId);
      closingPaneIds.delete(paneId);
      return;
    }
    if (closingPaneIds.has(paneId)) {
      closingPaneIds.delete(paneId);
      return;
    }
    if (!appPaneId || paneId !== appPaneId) return;

    const exitedBackend = activeBackend;
    stopFlatpakPresence();
    appPaneId = null;
    activeBackend = null;
    runningConfig = null;

    const life = Number(payload.lifetime_ms) || 0;
    const code = Number(payload.code);
    ctx.log(`discord child (${exitedBackend}) exited code=${code} lifetime_ms=${life}`);

    if (exitedBackend === 'discordo' && life > 0 && life < EARLY_EXIT_MS && code !== 0) {
      ctx.log('early non-zero exit — clearing vault and showing QR');
      clearToken();
      try {
        ctx.destroyPane('app');
      } catch (_) {}
      showAuthUi().catch(() => {});
    } else {
      try {
        ctx.destroyPane('app');
      } catch (_) {}
      if (
        (exitedBackend === 'discord' || exitedBackend === 'vesktop') &&
        life > 0 &&
        life < EARLY_EXIT_MS &&
        code !== 0
      ) {
        statusMessage = `${backendLabel(exitedBackend)} exited early (code ${code})`;
        statusKind = 'error';
      }
    }
    pushSettingsStateSync();
  };
  ctx.subscribe('nest:external-exit', onExternalExit);
  ctx.subscribe('mode-changed', (mode) => {
    if (mode === 'game') {
      void closeSettings({ restoreApp: false });
      const appPane = ctx.getPane('app');
      if (appPane && appPane.visible) {
        appPane.setVisible(false);
      }
    }
  });

  ctxCleanups.set(ctx, async () => {
    deactivated = true;
    settingsOpen = false;
    switchGeneration++;
    stopAuthSession();
    stopFlatpakPresence();
    if (runningConfig && runningConfig.mount === 'flatpak') {
      clearStaleRpcSymlink({ log: (...args) => ctx.log(...args) });
    }
    try {
      ctx.destroyPane('settings');
    } catch (_) {}
    for (const [paneId, waiter] of exitWaiters.entries()) {
      clearTimeout(waiter.timer);
      exitWaiters.delete(paneId);
      closingPaneIds.delete(paneId);
      waiter.resolve();
    }
    await teardownAppPane();
  });

  // Non-intrusive game-mode pill + live VC / screen-share status monitor.
  let vcOverlay = null;
  if (typeof ctx.registerGameOverlay === 'function') {
    vcOverlay = await ctx.registerGameOverlay({
      id: 'vc-pill',
      entry: 'ui/status_pill.html',
      anchor: 'top-right',
      width: 156,
      height: 32,
      defaultVisible: false,
    });
  }

  let lastMedia = { inVc: false, screenSharing: false };
  function syncMediaUi() {
    const merged =
      typeof ctx.shell.getDiscordStatus === 'function'
        ? ctx.shell.getDiscordStatus()
        : lastMedia;
    const show = !!(merged.inVc || merged.screenSharing) && !!appPaneId;
    if (vcOverlay && typeof vcOverlay.setShown === 'function') {
      vcOverlay.setShown(show);
    }
    ctx.ipc.send('vc-status', {
      inVc: !!(merged.inVc && appPaneId),
      screenSharing: !!(merged.screenSharing && appPaneId),
    });
  }

  ctx.subscribe('discord-status', () => syncMediaUi());
  ctx.subscribe('theme', (ev) => {
    currentTheme = ev && ev.theme ? ev.theme : typeof ctx.shell.getTheme === 'function' ? ctx.shell.getTheme() : '';
    const res = syncVesktopGlassForState();
    if (res && res.transparentChanged && activeBackend === 'vesktop' && ctx.getPane('app')) {
      void restartVesktopForTransparency();
    }
  });

  let pollInFlight = false;
  const mediaPollTimer = setInterval(() => {
    if (deactivated || !appPaneId) {
      if (lastMedia.inVc || lastMedia.screenSharing) {
        lastMedia = { inVc: false, screenSharing: false };
        if (typeof ctx.shell.setDiscordStatus === 'function') {
          ctx.shell.setDiscordStatus(lastMedia);
        }
        syncMediaUi();
      }
      return;
    }
    if (pollInFlight) return;
    pollInFlight = true;
    execFile('wpctl', ['status'], { timeout: 1500, encoding: 'utf8' }, (err, stdout) => {
      pollInFlight = false;
      if (deactivated || !appPaneId || err) return;
      const next = parseWpctlMediaStatus(stdout);
      if (next.inVc !== lastMedia.inVc || next.screenSharing !== lastMedia.screenSharing) {
        lastMedia = next;
        if (typeof ctx.shell.setDiscordStatus === 'function') {
          ctx.shell.setDiscordStatus(next);
        }
        syncMediaUi();
      }
    });
  }, 2500);
  if (typeof mediaPollTimer.unref === 'function') mediaPollTimer.unref();

  const prevCleanup = ctxCleanups.get(ctx);
  ctxCleanups.set(ctx, async () => {
    clearInterval(mediaPollTimer);
    if (selectedConfig.backend === 'vesktop') {
      syncVesktopGlassForState(null, { forceStrip: true });
    }
    if (typeof ctx.shell.setDiscordStatus === 'function') {
      ctx.shell.setDiscordStatus({ inVc: false, screenSharing: false });
    }
    if (prevCleanup) await prevCleanup();
  });

  // Background ensure on plugin init only for discordo — never blocks game seat.
  if (selectedConfig.backend === 'discordo') {
    beginGhosttyEnsure();
  } else if (selectedConfig.backend === 'vesktop') {
    syncVesktopGlassForState();
  }

  await ensureChatDock();
  if (typeof ctx.registerAction === 'function') {
    ctx.registerAction({
      id: 'open-settings',
      label: 'Discord Config',
      icon: '▤',
      badge: 'CFG',
      onTap() {
        void toggleSettings();
      },
    });
  }
  void pushSettingsState({ refreshDesktop: true });

  ctx.log(`discord-sidecar active (backend=${selectedConfig.backend}, mount=${selectedConfig.mount})`);
}

async function deactivate(ctx) {
  const cleanup = ctx ? ctxCleanups.get(ctx) : null;
  if (cleanup) {
    ctxCleanups.delete(ctx);
    try {
      await cleanup();
    } catch (_) {}
  }
  if (ctx && typeof ctx.disposeAll === 'function') ctx.disposeAll();
}

module.exports = {
  activate,
  deactivate,
  getPluginConfigPath,
  normalizeBackend,
  normalizeMount,
  readPluginConfig,
  writePluginConfig,
  spawnEnvForDiscordo,
  spawnEnvForDesktop,
  spawnEnvForElectron: spawnEnvForDesktop,
  parseWpctlMediaStatus,
};
