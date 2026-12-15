# flclash-proxy

A [DeepSeek Harness (DSH)](https://github.com/ranxianglei/billion-context) plugin that automatically
launches [FlClash](https://github.com/chen08209/FlClash) and enables the Windows system proxy whenever
the agent needs overseas sites (Google, GitHub, YouTube, X, Telegram, OpenAI, …). No manual clicking.

## What it does

When a session needs an overseas site, the agent calls `flclash_start`:

1. If FlClash is not running, it launches the GUI.
2. If the mixed port (default `127.0.0.1:7890`) is not listening, the plugin performs a **headless
   takeover**: it impersonates the GUI's internal IPC pipe server inside the DSH process and drives the
   mihomo core through the FlClash helper service (`/start`, then the `getIsInit → initClash →
   setupConfig → startListener` wire sequence). This works even when the FlClash GUI window itself is
   stuck (white/frozen window — a known issue on some machines); the proxy does not depend on the GUI.
3. It enables the Windows system proxy (`ProxyEnable=1`, `ProxyServer=127.0.0.1:7890`), broadcasts
   `WM_SETTINGCHANGE`, and verifies with a real request through the proxy (HTTP 204).

## Tools

| Tool | Purpose |
| --- | --- |
| `flclash_start` | Ensure the proxy is up: launch FlClash if needed, headless-takeover the core if the port is down, enable the system proxy, verify via the proxy. |
| `flclash_status` | Read-only check: FlClash / core / helper-service processes, port listening, system-proxy registry, proxy URL, and who currently holds the core (`plugin-headless` / `gui` / `none`). |
| `flclash_stop` | Release the pipe held by the plugin (core exits) and quit FlClash; `systemProxy:"off"` also disables the system proxy (default). |
| `flclash_proxy` | Toggle only the Windows system proxy registry on/off; leaves FlClash processes untouched. |

## Install

1. Copy or clone this folder somewhere stable.
2. Install it as a DSH bundle (plugin manager `install_bundle` with the absolute folder path), or copy /
   symlink it into `<profile>/node_modules/flclash-proxy`.
3. Enable it in `cordis.patch.yml`: add `flclash-proxy` to the plugin includes and make sure the entry
   is not `disabled`.

All configuration has sane defaults (FlClash executable path and data directory are auto-detected);
see the table below to override them in the plugin settings page.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `exePath` | `C:\Program Files\FlClash\FlClash.exe` | FlClash GUI executable |
| `corePath` | `C:\Program Files\FlClash\FlClashCore.exe` | mihomo core (spawned directly if the helper service is unreachable) |
| `homeDir` | `%APPDATA%\com.follow\clash` | FlClash data directory (`initClash` argument) |
| `mixedPort` | `7890` | Mixed port (read from FlClash `config.yaml` `mixed-port`) |
| `waitForSeconds` | `45` | Max seconds `flclash_start` waits for the port |
| `enableSystemProxy` | `true` | Enable the Windows system proxy once the port is up |
| `testUrl` | `http://www.gstatic.com/generate_204` | Verification URL (must be http://) |
| `restartOnStuck` | `true` | Restart FlClash once and retry the takeover if the port never comes up |
| `launchGui` | `true` | Also launch the FlClash GUI window on start |
| `autoRecover` | `true` | On DSH startup, if the system proxy is enabled but nothing serves the mixed port and the FlClash GUI is not running (half-open state — e.g. a DSH restart killed the held core), turn the system proxy OFF so the machine falls back to a direct connection ~4 s after load |
| `exitCleanup` | `true` | On DSH shutdown / plugin disable, if the system proxy is still ON but nothing serves the mixed port and the GUI is not running, a detached watcher turns the system proxy OFF (direct connection) |

## Limitations

- The headless core is kept alive by the DSH process: **after a DSH restart the core exits**. Since
  v0.4.0 the proxy is on-demand: the plugin notices the half-open state (system proxy enabled, mixed
  port dead, no GUI) and turns the system proxy back OFF so the machine falls back to a direct
  connection (`autoRecover` on startup, `exitCleanup` on shutdown/disable, both default `true`).
  Call `flclash_start` again when you next need the proxy.
- DSH's `web_fetch` / `web_search` (Node undici) do **not** honor the Windows system proxy; the system
  proxy benefits the browser lane (user Chrome/Edge, DSH browser) and other applications.
- If the user opens the FlClash GUI and it successfully starts its own core, core ownership moves to
  the GUI (helper service is last-wins); the plugin re-takes over when the port goes down again.

## Requirements

- Windows, FlClash installed (its helper Windows service must exist), and a DSH build with plugin support.

## 中文说明

完整中文文档见 [docs/DETAIL.md](docs/DETAIL.md)：无头接管的管道协议、helper 服务端点、wire 协议细节、
配置项与已知限制。一句话概括：会话需要外网时，插件自动拉起 FlClash 并开启 Windows 系统代理；
GUI 白屏卡死也能通过 helper 服务无头驱动 mihomo 核心完成代理。

## License

[MIT](LICENSE)
