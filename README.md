# atrium-discord

Chat plugin for [Atrium](https://github.com/1Jamie/Atrium). It is not shipped inside Atrium. Current version is **0.5.2**, aimed at Atrium `0.5.0-rc.0`.

It uses Atrium's helpers `lib/plugin_secret.js` (token file and keyring lookup) and `lib/ghostty_runtime.js` (`ghosttyEmbedArgs`) from the installed `ATRIUM_ROOT`.

## Backends, Mounts, & Staged Settings

Click the **⚙ Settings** button in the Atrium header (next to the active `Chat` tab chip) to configure the client without disrupting an active call. Selections are staged until you press **Apply Changes**, which tears down the previous child process tree (`SIGTERM` -> `SIGKILL` + session-tagged cleanup), saves to `~/.config/atrium/plugins/discord.json`, bridges Rich Presence sockets, launches the new backend, and returns to the `Chat` pane (`discord-sidecar:app`, `clientSizing: 'dock'`):

- **`discord`** (default): Official Discord Linux desktop client:
  - **Native Tarball (Auto-Updating)**: Checks `https://discord.com/api/download?platform=linux&format=tar.gz` via HTTP `HEAD` redirect against `~/.local/share/atrium/apps/discord/Discord/resources/build_info.json`, updates silently when newer, and launches `Discord/Discord --multi-instance --enable-features=UseOzonePlatform --ozone-platform=wayland --no-sandbox`.
  - **Flatpak** (when `com.discordapp.Discord` is installed): Launches `flatpak run --env=ELECTRON_OZONE_PLATFORM_HINT=wayland --talk-name=org.freedesktop.Notifications --talk-name=org.freedesktop.portal.Desktop [--env=TZ=<host-tz>] com.discordapp.Discord --multi-instance --no-sandbox --enable-features=UseOzonePlatform --ozone-platform=wayland`.
- **`vesktop`**: Vencord Vesktop client (for native Wayland/PipeWire screensharing + Atrium glass theme sync):
  - **AppImage (Auto-Updating)**: Queries `https://api.github.com/repos/Vencord/Vesktop/releases/latest`, compares `tag_name` against `~/.local/share/atrium/apps/vesktop/version.txt`, extracts via `--appimage-extract` to `~/.local/share/atrium/apps/vesktop/squashfs-root/`, and launches `squashfs-root/vesktop --enable-features=UseOzonePlatform --ozone-platform=wayland --no-sandbox`.
  - **Flatpak** (when `dev.vencord.Vesktop` is installed): Launches `flatpak run --env=ELECTRON_OZONE_PLATFORM_HINT=wayland --talk-name=org.freedesktop.Notifications --talk-name=org.freedesktop.portal.Desktop [--env=TZ=<host-tz>] dev.vencord.Vesktop --no-sandbox --enable-features=UseOzonePlatform --ozone-platform=wayland`.
- **`discordo`**: Lightweight terminal client (`~/.local/bin/discordo`) running inside Ghostty with QR remote-auth sign-in.

## Vesktop Glass Sync

When running **Vesktop** on a translucent Atrium theme (**Blur my Shell** or **Botanical Glass**), `vesktop_glass.js` sets `"useQuickCss": true` and `"transparent": true` in Vesktop's `settings.json` and writes a `/* atrium-glass:start */ ... /* atrium-glass:end */` block into `quickCss.css` in-place (keeping Vencord's `fs.watch` inode and your own QuickCSS intact). Root layers go transparent over Atrium's Dual-Kawase backdrop while overlapping panels (status/game bar, unread bars, menus, popouts) keep frosted `backdrop-filter` backing. Switching back to an opaque theme or unloading the plugin strips the block.

## Game Mode Go Live (Gamescope) & VC Pill

- In Steam Game Mode, Atrium installs a Gamescope-only ScreenCast portal backend that returns Gamescope's PipeWire capture node (full Atrium frame, including overlays). Focus Atrium in Gamescope, then use Discord/Vesktop Go Live as usual.
- `discord-sidecar` also polls `wpctl status` and shows a **VC / LIVE** status pill while in voice chat or screen sharing.

## Discord Rich Presence (RPC) Routing

Host-level games (e.g. Proton/Wine games) expect `$XDG_RUNTIME_DIR/discord-ipc-0`:
- **Native Tarball / AppImage**: Electron binds `$XDG_RUNTIME_DIR/discord-ipc-0` directly (any stale Flatpak symlink is cleared first).
- **Flatpak**: Before spawning Flatpak Discord or Vesktop, the plugin runs `ln -sf $XDG_RUNTIME_DIR/app/<app.id>/discord-ipc-0 $XDG_RUNTIME_DIR/discord-ipc-0` so host games connect into the sandboxed client.

## Install

Install Atrium first so `atrium` is on `PATH`. Then, from the [0.5.2 release](https://github.com/1Jamie/atrium-discord/releases/tag/v0.5.2) zip:

```bash
atrium --install-plugin discord-sidecar-0.5.2.zip
```

A directory or GitHub repo works the same way:

```bash
atrium --install-plugin 1Jamie/atrium-discord
atrium --install-plugin /path/to/atrium-discord
```

That copies the plugin to `~/.config/lotus-atrium/plugins/discord-sidecar` and marks it as a user plugin, so it is the one Atrium loads. Remove it with:

```bash
atrium --remove-plugin discord-sidecar
```

From an Atrium checkout, `npx atrium-dev install plugin <dir|zip>` does the same copy.
