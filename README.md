# Remote Host Monitor for Orca

Live **CPU, Memory, Disk, and Network** observability for your local machine and every Remote Server / SSH host in [Orca](https://orca.dev), styled to match Orca's native light and dark themes.

![Remote Host Monitor in Orca](./assets/cover.png)

## Install

```sh
orca plugin install chenpu17/orca-remote-host-monitor
```

## Features

- **Compact rotating status bar**: Displays local `CPU%·MEM%` alongside a rotating remote host summary (`18%·62% | 3·1 34%·58%`), with a numbered hover tooltip and **click-to-toggle** right sidebar access.
- **Zero remote installation**: Streams lightweight `/proc` + `df` samples over a single persistent `ssh` connection per connected host, honoring Orca's verified `ssh-host-keys.json`.
- **Graceful Orca fallback**: Automatically discovers both paired **Remote Servers** and **SSH Hosts** configured in Orca. When SSH key auth is not yet configured for a paired Remote Server, falls back cleanly to Orca's built-in diagnostics channel (CPU & Memory) until SSH key auth is enabled.
- **Compact progress-bar cards + 1-click ring view**: Aligned `CPU`, `MEM`, `DSK` bars with capacity details and live `NET ↓ / ↑` throughput. Click any host card to expand disk mounts, load average, uptime, and recent CPU/MEM sparkline.
- **Native light/dark & bilingual UI**: Automatically follows Orca's theme tokens (`--orca-*`) and locale (English / 简体中文).

## Custom SSH aliases

In the plugin settings, enter one mapping per line under **Custom SSH aliases**. A unique name works directly, for example `build-server=build-alias`. If two hosts share a name, run `orca host list --json` and use the host's ID with the prefix for its kind.

```text
env:<environment-id>=build-alias
ssh:<ssh-target-id>=ops@192.0.2.10:2222
```

Only an explicit SSH target link merges a Remote Server with an SSH host. An unlinked Remote Server uses Orca diagnostics unless you configure an override.

## Screenshots

| Deep Diagnostics & Sparklines | Ring Gauge Mode & Status Bar |
| --- | --- |
| ![Deep Diagnostics & Sparklines](./assets/screenshot-details.png) | ![Ring Gauge Mode & Status Bar](./assets/screenshot-rings.png) |

![Native Light Mode & Bilingual UI](./assets/screenshot-light.png)

## Development

```sh
# Validate manifest & code
orca plugin validate .

# Run unit tests
orca plugin test .

# Load and watch with hot reload
orca plugin dev watch .
```

## Publishing to Orca Community Catalog

1. Ensure the `orca-plugin` topic is set on GitHub:
   ```sh
   gh repo edit chenpu17/orca-remote-host-monitor --add-topic orca-plugin
   ```
2. Generate the pinned release entry for `stablyai/orca-community-plugins`:
   ```sh
   orca plugin release-entry .
   ```
   and submit it to `orca-catalog.json` via pull request.

## License

MIT
