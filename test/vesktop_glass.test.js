'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  GLASS_START,
  GLASS_END,
  isTranslucentTheme,
  getVesktopSettingsDir,
  upsertAtriumGlassBlock,
  syncVesktopGlass,
} = require('../vesktop_glass');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('resolves native vs flatpak settings dir and translucent themes', () => {
  assert.equal(isTranslucentTheme('theme4'), true);
  assert.equal(isTranslucentTheme('theme1'), true);
  assert.equal(isTranslucentTheme('theme2'), false);
  assert.equal(isTranslucentTheme('theme3'), false);
  assert.equal(isTranslucentTheme('theme5'), false);

  const flatpakDir = getVesktopSettingsDir('flatpak', { homeDir: '/tmp/u1' });
  assert.equal(
    flatpakDir,
    '/tmp/u1/.var/app/dev.vencord.Vesktop/config/vesktop/settings'
  );
  const nativeDir = getVesktopSettingsDir('native', {
    homeDir: '/tmp/u1',
    xdgConfigHome: '/tmp/xdg',
  });
  assert.equal(nativeDir, '/tmp/xdg/vesktop/settings');
});

test('syncVesktopGlass enables transparent:true, injects delimited QuickCSS without double-tinting, and strips cleanly', (t) => {
  const home = makeTempDir('atrium-vesktop-glass-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const xdgCfg = path.join(home, '.config');
  const settingsDir = path.join(xdgCfg, 'vesktop', 'settings');
  fs.mkdirSync(settingsDir, { recursive: true });

  const settingsPath = path.join(settingsDir, 'settings.json');
  const quickCssPath = path.join(settingsDir, 'quickCss.css');
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ useQuickCss: false, transparent: false, customKey: 42 }, null, 4) + '\n'
  );
  fs.writeFileSync(quickCssPath, '.my-custom-rule { color: #ff00ff; }\n');

  // 1. Sync for Blur my Shell (theme4)
  const r1 = syncVesktopGlass({
    mount: 'native',
    theme: 'theme4',
    enabled: true,
    homeDir: home,
    xdgConfigHome: xdgCfg,
  });
  assert.equal(r1.applied, true);
  assert.equal(r1.transparentChanged, true);

  const updatedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(updatedSettings.useQuickCss, true);
  assert.equal(updatedSettings.transparent, true);
  assert.equal(updatedSettings.customKey, 42);

  const css1 = fs.readFileSync(quickCssPath, 'utf8');
  const ino1 = fs.statSync(quickCssPath).ino;
  assert.ok(css1.includes('.my-custom-rule { color: #ff00ff; }'));
  assert.ok(css1.includes(GLASS_START));
  assert.ok(css1.includes(GLASS_END));
  assert.ok(css1.includes('rgba(14, 14, 18, 0.20)'));
  assert.ok(css1.includes('backdrop-filter: blur(20px)'));
  assert.ok(css1.includes('[class*="panels_"]'));
  assert.ok(!css1.includes('\n[class*="layer_"],'));

  // 2. Switch to opaque theme (theme2): strips only atrium-glass block, keeps user CSS and inode
  const r2 = syncVesktopGlass({
    mount: 'native',
    theme: 'theme2',
    enabled: true,
    homeDir: home,
    xdgConfigHome: xdgCfg,
  });
  assert.equal(r2.stripped, true);
  assert.equal(fs.statSync(quickCssPath).ino, ino1);
  const css2 = fs.readFileSync(quickCssPath, 'utf8');
  assert.equal(css2, '.my-custom-rule { color: #ff00ff; }\n');
  assert.ok(!css2.includes(GLASS_START));

  // 3. Switch back to Botanical Glass (theme1): re-applies in-place preserving same inode
  const r3 = syncVesktopGlass({
    mount: 'native',
    theme: 'theme1',
    enabled: true,
    homeDir: home,
    xdgConfigHome: xdgCfg,
  });
  assert.equal(r3.applied, true);
  assert.equal(fs.statSync(quickCssPath).ino, ino1);
  const css3 = fs.readFileSync(quickCssPath, 'utf8');
  assert.ok(css3.includes('rgba(8, 14, 16, 0.84)'));
  assert.ok(css3.includes('Atrium (theme1)'));
});

test('upsertAtriumGlassBlock replaces existing block cleanly', () => {
  const first = upsertAtriumGlassBlock('body.user {}', `${GLASS_START}\nold\n${GLASS_END}`);
  const second = upsertAtriumGlassBlock(first, `${GLASS_START}\nnew\n${GLASS_END}`);
  assert.equal(second.match(/atrium-glass:start/g).length, 1);
  assert.ok(second.includes('new'));
  assert.ok(!second.includes('\nold\n'));
  assert.ok(second.startsWith('body.user {}'));
});
