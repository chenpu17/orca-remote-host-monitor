# Remote Host Monitor for Orca

Monitor **CPU, memory, disk, and network** for this computer and supported remote hosts in [Orca](https://orca.dev). The sidebar follows Orca's light and dark themes.

![Remote Host Monitor in Orca](./assets/cover.png)

## Install

```sh
orca plugin install chenpu17/orca-remote-host-monitor
```

## Features

- **Compact rotating status bar** displays CPU (▣) and memory (▥) as whole percentages. In `▣ 18% ▥ 62% │ 1/3 ▣ 34% ▥ 58%`, the first pair is local and the second is the first of three connected remote hosts. The compact readout stops at 99% to keep a stable width. Hover to see host names and uncapped readings, including 100%, or click the summary to toggle the right sidebar.
- **Zero remote installation**: Streams lightweight `/proc` + `df` samples over a single persistent `ssh` connection per connected host, honoring Orca's verified `ssh-host-keys.json`.
- **Graceful Orca fallback**: Automatically discovers both paired **Remote Servers** and **SSH Hosts** configured in Orca. When SSH key auth is not yet configured for a paired Remote Server, falls back cleanly to Orca's built-in diagnostics channel (CPU & Memory) until SSH key auth is enabled.
- **Compact progress-bar cards + 1-click ring view**: Aligned `CPU`, `MEM`, `DSK` bars with capacity details and live `NET ↓ / ↑` throughput. Click any host card to expand disk mounts, load average, uptime, and recent CPU/MEM sparkline.
- **Native light/dark & bilingual UI**: Automatically follows Orca's theme tokens (`--orca-*`) and locale (English / 简体中文).

## Reading the metrics

| Source | Available metrics |
| --- | --- |
| Local macOS and Linux | CPU, memory, disk mounts, and network traffic |
| Local Windows | CPU, memory, system drive usage, and aggregate traffic from `netstat -e` |
| SSH to Linux or macOS | Requires a POSIX shell and standard system tools. Linux uses `/proc`. macOS estimates CPU from load. |
| Paired server via Orca diagnostics | Memory and estimated CPU when available. Native Windows SSH shells do not run the POSIX sampler. |

- **≈CPU** in the sidebar indicates the one-minute load divided by the core count. Hover over the status bar to see estimated CPU readings marked with **≈**. The first sample may be an estimate while the monitor waits for CPU counters.
- Network rates need two valid readings. A missing rate can mean the counters reset or the sampling interval was invalid. A measured idle connection shows `0 B/s`.
- If a container exposes only an overlay root filesystem, disk usage reflects that mount. Only the Windows system drive is collected on Windows.
- A stale warning means samples stopped arriving. The sidebar hides expired measurements until data resumes. Local monitoring continues if remote discovery fails.

## Custom SSH aliases

In the plugin settings, enter one mapping per line under **Custom SSH aliases**. A unique name works directly, for example `build-server=build-alias`. If two hosts share a name, run `orca host list --json` and use the host's ID with the prefix for its kind.

```text
env:<environment-id>=build-alias
ssh:<ssh-target-id>=ops@192.0.2.10:2222
```

Use the `env:` and `ssh:` prefixes only for IDs. A bare SSH alias inherits its OpenSSH configuration. An explicit port, including `:22`, takes precedence over the configuration file.

Only an explicit SSH target link merges a Remote Server with an SSH host. An unlinked Remote Server uses Orca diagnostics unless you configure an override.

If an SSH target is replaced under the same ID, the old environment stays separate. Only an explicit `env:<environment-id>` override applies to it. Without a confirmed online state, automatic probing stays off unless you enable probing disconnected SSH hosts. You can still probe the override manually.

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

1. Add the `orca-plugin` topic to the public repository.
2. Check that `orca plugin validate .` passes and the version in `orca-plugin.json` matches the new `vX.Y.Z` tag.
3. Push the version tag. The [community catalog](https://github.com/stablyai/orca-community-plugins) indexes it automatically. Check the [listing status](https://onorca.dev/plugins/chenpu17/orca-remote-host-monitor/). Publish corrections under a new tag.

## License

MIT
