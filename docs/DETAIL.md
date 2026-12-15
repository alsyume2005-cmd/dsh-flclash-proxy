# FlClash 代理助手（flclash-proxy）

DSH 宿主插件。当会话需要访问外网（google、github、X、youtube、telegram、openai 等被墙站点）时，
代理会自动把本机 FlClash 拉起来并开启 Windows 系统代理，无需用户手动点图标。

本机 FlClash 0.9.2 的 GUI 存在白屏卡死问题（窗口纯白、核心不启动、7890 不监听），
因此本插件实现了**无头接管**：插件在 DSH 进程内扮演 GUI 的 IPC 管道服务器角色，
通过 helper 服务驱动 mihomo 核心完成与 GUI 相同的启动序列，代理功能完全不依赖 GUI。

## 工作原理（本机实测验证，2026-12-15）

1. FlClash GUI 与核心之间是**内部命名管道**：GUI 绑定 `\\.\pipe\FlClashCore_<32位hex>`，
   FlClashCore.exe（mihomo）以 client 身份拨入（`services/helper/src/service/hub.rs` launch()：
   `Command::new(corePath).arg(pipeAddress)`）。
2. helper Windows 服务（FlClashHelperService；iKuuu 重 branding 版本另有 iKuuuVPNHelperService）
   在 `HKLM\SYSTEM\CurrentControlSet\Services\<svc>\Runtime\Port` 易失键里登记 TCP 端口，
   提供 `POST /start {address, sessionId}`、`POST /stop`、`GET /logs`，
   请求头 `x-flclash-helper-protocol: 8`。/start 会先杀掉旧核心再 spawn 新核心拨入我们的管道。
3. 已安装的 0.9.2 核心说**旧版 wire 协议**（裸驼峰方法名）：
   `getIsInit` → `initClash {home-dir, version}` → `setupConfig` → `startListener`。
   （仓库 HEAD 的 `core.init`/`config.setup`/`listener.start` 在已装核心上回 "unknown method"。）
4. 帧格式：4 字节小端长度 + JSON `{id,method,arguments}` → `{id,result}` / `{id,error}`。
5. **管道对端消失核心即自行退出**，所以插件把管道服务器持有在模块级变量里（DSH 进程长驻保活）。
   DSH 重启后核心会退出；v0.4.0 起代理是按需的：autoRecover 在启动后自动检测半开状态并关闭系统代理
   （恢复直连），退出/禁用时另有 exitCleanup 看门狗兜底；需要时再调用 flclash_start。

## 工具

| 工具 | 作用 |
| --- | --- |
| `flclash_start` | 确保代理可用：FlClash GUI 没运行就启动；端口未监听时通过 helper 服务做无头接管（管道服务器 + initClash + setupConfig + startListener，GUI 白屏卡死也能工作）；端口通后开启 Windows 系统代理（ProxyEnable=1，ProxyServer=127.0.0.1:7890）并广播 WM_SETTINGCHANGE；最后通过代理发一个 204 请求验证。返回 steps/test/hint。 |
| `flclash_status` | 只读检查：FlClash / FlClashCore / helper 服务进程、混合端口是否监听、系统代理注册表、代理 URL、`holder`（内核当前由谁持有：plugin-headless / gui / none）。 |
| `flclash_stop` | 释放插件持有的管道（核心随之退出）并退出 FlClash；`systemProxy:"off"` 可同时关闭系统代理。 |
| `flclash_proxy` | 只切换 Windows 系统代理注册表（开/关），不动 FlClash 进程。 |

## 配置项（插件设置页，均有默认值）

- `exePath`：FlClash.exe 路径，默认 `C:\Program Files\FlClash\FlClash.exe`
- `corePath`：FlClashCore.exe 路径（helper 服务不可达时直接 spawn 用），默认 `C:\Program Files\FlClash\FlClashCore.exe`
- `homeDir`：FlClash 数据目录（initClash 参数），默认 `C:\Users\Alsss\AppData\Roaming\com.follow\clash`
- `mixedPort`：混合端口，默认 7890（读取 FlClash config.yaml 的 mixed-port）
- `waitForSeconds`：flclash_start 等待端口的最长时间，默认 45
- `enableSystemProxy`：端口通后是否开启系统代理，默认 true
- `testUrl`：验证用 URL，默认 `http://www.gstatic.com/generate_204`（须为 http://）
- `restartOnStuck`：端口一直不通时是否重启一次 FlClash 并重试接管，默认 true
- `launchGui`：启动时是否同时拉起 FlClash GUI 窗口，默认 true
- `autoRecover`：DSH 启动约 4 秒后自检，若发现"系统代理已开但混合端口无人监听且 GUI 未运行"的半开状态
  （典型场景：DSH 重启杀掉了插件保活的核心），关闭系统代理恢复直连（不重新拉起），默认 true
- `exitCleanup`：DSH 关闭 / 插件禁用时，若系统代理仍开着但混合端口无人监听且 GUI 未运行，由分离看门狗
  （lib/exit-cleanup.ps1）关闭系统代理恢复直连，默认 true

## 已知限制

- DSH 的 `web_fetch`/`web_search`（Node undici）**不走** Windows 系统代理；开启系统代理后受益的是
  浏览器通道（用户 Chrome/Edge、DSH 浏览器）和其它应用。境外页面优先走浏览器通道；
  web_fetch 仍失败时如实报告，不要假装成功。
- 无头接管的核心由 DSH 进程保活：**DSH 重启后核心退出**。v0.4.0 起代理是按需的：`autoRecover`（启动后，
  默认 true）与 `exitCleanup`（关闭/禁用时，默认 true）会自动检测半开状态（系统代理开着、7890 无人监听、
  GUI 未运行）并关闭系统代理恢复直连；需要时再调用一次 flclash_start。设为 false 则半开状态需手动清理。
- 若用户手动打开 GUI 且 GUI 成功启动自己的核心（helper 的 last-wins 语义），核心归属会转移给
  GUI；插件在 7890 再次 down 时会重新接管。本机 GUI 白屏卡死，通常不会发生。
- 系统代理是 FlClash 自己的开关管理的：若用户在 FlClash 界面里把"系统代理"关掉且核心重启，
  注册表可能被改回 0；flclash_start 每次都会重新确保。
- WM_SETTINGCHANGE 广播为尽力而为（ConstrainedLanguage 下 Add-Type 可能失败），
  失败时新连接通常仍会在数秒内生效。
