'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const GLASS_START = '/* atrium-glass:start */';
const GLASS_END = '/* atrium-glass:end */';
const TRANSLUCENT_THEMES = new Set(['theme4', 'theme1']);

function isTranslucentTheme(theme) {
  return TRANSLUCENT_THEMES.has(String(theme || ''));
}

function getVesktopSettingsDir(mount, opts = {}) {
  const home = opts.homeDir || os.homedir();
  if (mount === 'flatpak') {
    return path.join(home, '.var', 'app', 'dev.vencord.Vesktop', 'config', 'vesktop', 'settings');
  }
  const xdgConfig =
    opts.xdgConfigHome !== undefined
      ? opts.xdgConfigHome
      : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdgConfig, 'vesktop', 'settings');
}

function buildAtriumGlassCss(theme) {
  const isBotanical = theme === 'theme1';
  const railBg = isBotanical ? 'rgba(8, 12, 14, 0.24)' : 'rgba(12, 12, 16, 0.24)';
  const sideBg = isBotanical ? 'rgba(8, 12, 14, 0.22)' : 'rgba(12, 12, 16, 0.22)';
  const chatBg = isBotanical ? 'rgba(10, 14, 16, 0.20)' : 'rgba(14, 14, 18, 0.20)';
  const panelFrostBg = isBotanical ? 'rgba(8, 14, 16, 0.84)' : 'rgba(14, 14, 18, 0.84)';
  const overlayFrostBg = isBotanical ? 'rgba(10, 16, 18, 0.90)' : 'rgba(16, 16, 22, 0.90)';
  const frostBorder = isBotanical ? 'rgba(45, 212, 191, 0.22)' : 'rgba(255, 255, 255, 0.12)';
  const cardBg = isBotanical ? 'rgba(45, 212, 191, 0.06)' : 'rgba(255, 255, 255, 0.06)';
  const cardBorder = isBotanical ? 'rgba(45, 212, 191, 0.18)' : 'rgba(255, 255, 255, 0.08)';

  return [
    GLASS_START,
    `/* Managed automatically by Atrium (${theme}) — do not edit between markers. */`,
    'html,',
    'body,',
    '#app-mount,',
    '[class*="appAsidePanelWrapper_"],',
    '[class*="notAppAsidePanel_"],',
    '[class*="app_"],',
    '[class*="bg_"],',
    '[class*="layers_"],',
    '[class*="layers_"] > [class*="layer_"],',
    '[class*="base_"],',
    '[class*="content_"] {',
    '  background: transparent !important;',
    '  background-color: transparent !important;',
    '}',
    ':root,',
    '.theme-dark,',
    '.visual-refresh {',
    '  --background-base-low: transparent !important;',
    '  --background-base-lower: transparent !important;',
    '  --background-base-lowest: transparent !important;',
    '  --bg-overlay-app-frame: transparent !important;',
    '  --bg-overlay-chat: transparent !important;',
    `  --background-primary: ${chatBg} !important;`,
    `  --background-secondary: ${sideBg} !important;`,
    `  --background-secondary-alt: ${railBg} !important;`,
    `  --background-tertiary: ${railBg} !important;`,
    `  --background-floating: ${overlayFrostBg} !important;`,
    `  --channeltextarea-background: ${cardBg} !important;`,
    '}',
    'nav[class*="guilds_"],',
    '[class*="wrapper_"][class*="guilds_"] {',
    `  background: ${railBg} !important;`,
    '}',
    '[class*="sidebar_"],',
    '[class*="sidebarList_"],',
    '[class*="members_"],',
    '[class*="membersWrap_"] {',
    `  background: ${sideBg} !important;`,
    '}',
    '[class*="chat_"],',
    '[class*="chatContent_"],',
    'main[class*="chatContent_"],',
    '[class*="chat_"] > [class*="content_"] {',
    `  background: ${chatBg} !important;`,
    '}',
    '/* Internal overlapping/floating Discord panels (user status, current game, bars, headers): frost over DOM below */',
    'section[class*="panels_"],',
    '[class*="panels_"] {',
    `  background: ${panelFrostBg} !important;`,
    '  backdrop-filter: blur(20px) saturate(1.2) !important;',
    '  -webkit-backdrop-filter: blur(20px) saturate(1.2) !important;',
    `  border: 1px solid ${frostBorder} !important;`,
    '  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45) !important;',
    '}',
    '[class*="panels_"] [class*="container_"],',
    '[class*="panels_"] [class*="activityPanel_"],',
    '[class*="panels_"] [class*="wrapper_"] {',
    '  background: transparent !important;',
    '  background-color: transparent !important;',
    '}',
    'section[class*="title_"][class*="container_"],',
    '[class*="newMessagesBar_"],',
    '[class*="jumpToPresentBar_"],',
    '[class*="messagesErrorBar_"],',
    '[class*="unread_"][class*="bar_"],',
    '[class*="searchHeader_"],',
    '[class*="bar_"][class*="unreadBar_"] {',
    `  background: ${panelFrostBg} !important;`,
    '  backdrop-filter: blur(16px) saturate(1.15) !important;',
    '  -webkit-backdrop-filter: blur(16px) saturate(1.15) !important;',
    `  border: 1px solid ${frostBorder} !important;`,
    '}',
    '[class*="menu_"],',
    '[class*="popout_"],',
    '[class*="tooltip_"],',
    '[class*="autocomplete_"],',
    '[class*="userPopoutOuter_"],',
    '[class*="userProfileOuter_"],',
    '[class*="drawerSizingWrapper_"],',
    '[class*="contentWrapper_"],',
    '[class*="searchResultsWrap_"],',
    '[role="dialog"][class*="root_"],',
    '[class*="modal_"] {',
    `  background: ${overlayFrostBg} !important;`,
    '  backdrop-filter: blur(20px) saturate(1.15) !important;',
    '  -webkit-backdrop-filter: blur(20px) saturate(1.15) !important;',
    `  border: 1px solid ${frostBorder} !important;`,
    '}',
    '[class*="scrollableContainer_"] {',
    `  background: ${cardBg} !important;`,
    `  border: 1px solid ${cardBorder} !important;`,
    '}',
    GLASS_END,
  ].join('\n');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BLOCK_RE = new RegExp(
  `\\n?${escapeRegExp(GLASS_START)}[\\s\\S]*?${escapeRegExp(GLASS_END)}\\n?`,
  'g'
);

function upsertAtriumGlassBlock(existingCss, blockOrNull) {
  const src = String(existingCss || '');
  const stripped = src.replace(BLOCK_RE, '\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n').trimEnd();
  if (!blockOrNull) {
    return stripped ? `${stripped}\n` : '';
  }
  return stripped ? `${stripped}\n\n${blockOrNull}\n` : `${blockOrNull}\n`;
}

function writeFileAtomic(targetPath, content, mode = 0o644) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, targetPath);
}

// Preserve file inode when updating quickCss.css so Electron/Vencord fs.watch stays attached.
function writeQuickCssInPlace(targetPath, content, mode = 0o644) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(targetPath, content, { mode });
}

function syncVesktopGlass({
  mount = 'native',
  theme = '',
  enabled = true,
  homeDir,
  xdgConfigHome,
  log,
} = {}) {
  const settingsDir = getVesktopSettingsDir(mount, { homeDir, xdgConfigHome });
  const settingsPath = path.join(settingsDir, 'settings.json');
  const quickCssPath = path.join(settingsDir, 'quickCss.css');

  if (!fs.existsSync(settingsDir)) {
    return {
      applied: false,
      stripped: false,
      transparentChanged: false,
      skipped: true,
      settingsPath,
      quickCssPath,
    };
  }

  const wantGlass = !!enabled && isTranslucentTheme(theme);
  let transparentChanged = false;
  let applied = false;
  let stripped = false;

  if (wantGlass) {
    let settingsObj = {};
    let parseFailed = false;
    if (fs.existsSync(settingsPath)) {
      try {
        settingsObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch (e) {
        parseFailed = true;
        if (typeof log === 'function') {
          log(`[vesktop-glass] skipped settings.json update (${e.message})`);
        }
      }
    }
    if (!parseFailed && settingsObj && typeof settingsObj === 'object') {
      const needQuickCss = settingsObj.useQuickCss !== true;
      const needTransparent = settingsObj.transparent !== true;
      if (needQuickCss || needTransparent) {
        transparentChanged = needTransparent;
        settingsObj.useQuickCss = true;
        settingsObj.transparent = true;
        writeFileAtomic(settingsPath, `${JSON.stringify(settingsObj, null, 4)}\n`);
      }
    }

    const prevCss = fs.existsSync(quickCssPath) ? fs.readFileSync(quickCssPath, 'utf8') : '';
    const nextCss = upsertAtriumGlassBlock(prevCss, buildAtriumGlassCss(theme));
    if (nextCss !== prevCss) {
      writeQuickCssInPlace(quickCssPath, nextCss);
      applied = true;
    }
  } else if (fs.existsSync(quickCssPath)) {
    const prevCss = fs.readFileSync(quickCssPath, 'utf8');
    if (prevCss.includes(GLASS_START)) {
      const nextCss = upsertAtriumGlassBlock(prevCss, null);
      if (nextCss !== prevCss) {
        writeQuickCssInPlace(quickCssPath, nextCss);
        stripped = true;
      }
    }
  }

  return {
    applied,
    stripped,
    transparentChanged,
    skipped: false,
    settingsPath,
    quickCssPath,
  };
}

module.exports = {
  GLASS_START,
  GLASS_END,
  isTranslucentTheme,
  getVesktopSettingsDir,
  buildAtriumGlassCss,
  upsertAtriumGlassBlock,
  syncVesktopGlass,
};
