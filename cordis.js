import Type from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { probe, ensure, killApp, setSystemProxy, releaseHold, sleep, spawnExitCleanup } from './lib/flclash.js'

export const inject = ['tools', 'systemPrompt']

export const Config = Type.object({
  exePath: Type.string('FlClash executable path. Default: C:\\Program Files\\FlClash\\FlClash.exe.'),
  corePath: Type.string('FlClashCore.exe path used for direct spawn when no helper service is reachable. Default: C:\\Program Files\\FlClash\\FlClashCore.exe.'),
  homeDir: Type.string('FlClash data directory passed to the core init. Default: C:\\Users\\<user>\\AppData\\Roaming\\com.follow\\clash.'),
  mixedPort: Type.number('FlClash mixed port to wait for and to enable as system proxy. Default: 7890.'),
  waitForSeconds: Type.number('Max seconds flclash_start waits for the mixed port. Default: 45.'),
  enableSystemProxy: Type.boolean('Enable the Windows system proxy once the proxy is up. Default: true.'),
  testUrl: Type.string('http:// URL used to verify the proxy through it. Default: http://www.gstatic.com/generate_204.'),
  restartOnStuck: Type.boolean('Restart FlClash once when the mixed port stays down after waiting. Default: true.'),
  launchGui: Type.boolean('Also launch the FlClash GUI window when starting. Default: true.'),
  autoRecover: Type.boolean('On DSH startup, if the Windows system proxy is enabled but nothing serves the mixed port and the FlClash GUI is not running (half-open state, e.g. after a DSH restart or crash killed the held core), turn the system proxy OFF so the machine falls back to a direct connection instead of leaving a dead proxy. Default: true.'),
  exitCleanup: Type.boolean('On DSH shutdown / plugin disable, if the system proxy is still ON but nothing serves the mixed port and the FlClash GUI is not running, a detached watcher turns the system proxy OFF (direct connection) so the machine is not left half-open. Default: true.'),
})

const DEFAULTS = {
  exePath: 'C:\\Program Files\\FlClash\\FlClash.exe',
  corePath: 'C:\\Program Files\\FlClash\\FlClashCore.exe',
  homeDir: 'C:\\Users\\Alsss\\AppData\\Roaming\\com.follow\\clash',
  mixedPort: 7890,
  waitForSeconds: 45,
  enableSystemProxy: true,
  testUrl: 'http://www.gstatic.com/generate_204',
  restartOnStuck: true,
  launchGui: true,
  autoRecover: true,
  exitCleanup: true,
}

function normalize(config) {
  const out = { ...DEFAULTS }
  for (const [key, value] of Object.entries(config || {})) {
    if (value !== undefined && value !== null && value !== '') out[key] = value
  }
  if (!Number.isFinite(out.mixedPort)) out.mixedPort = DEFAULTS.mixedPort
  if (!Number.isFinite(out.waitForSeconds)) out.waitForSeconds = DEFAULTS.waitForSeconds
  return out
}

const text = { type: 'string' }
const bool = { type: 'boolean' }
const int = { type: 'integer' }
const array = (items) => ({ type: 'array', items })
const obj = (properties) => ({
  type: 'object',
  properties: Object.fromEntries(Object.entries(properties).map(([key, schema]) => [key, { ...schema, required: true }])),
  additionalProperties: false,
})
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

const stateFields = {
  checkedAt: text, appRunning: bool, coreRunning: bool, helperServiceRunning: bool,
  portListening: bool, mixedPort: int, systemProxyEnabled: { type: 'boolean' },
  proxyServer: text, proxyUrl: text, holder: text,
}
const statusOutput = obj(stateFields)
// test/hint are only present on some paths and systemProxyEnabled/proxyServer are
// optional descriptions, so they must not be required in the output schema.
const startOutput = {
  type: 'object',
  properties: {
    ok: { ...bool, required: true },
    checkedAt: { ...text, required: true },
    appRunning: { ...bool, required: true },
    coreRunning: { ...bool, required: true },
    helperServiceRunning: { ...bool, required: true },
    portListening: { ...bool, required: true },
    mixedPort: { ...int, required: true },
    systemProxyEnabled: bool,
    proxyServer: text,
    proxyUrl: { ...text, required: true },
    holder: text,
    restarted: { ...bool, required: true },
    proxySet: { ...bool, required: true },
    test: { type: 'object', properties: { ok: bool, status: int, error: text }, additionalProperties: true },
    steps: { ...array(text), required: true },
    hint: text,
  },
  additionalProperties: false,
}
const stopOutput = obj({ ...stateFields, stopped: bool })
const proxyOutput = obj({ ...stateFields, changed: bool })

const prompt = () => 'FlClash 代理（本机 Windows）：当任务需要访问外网/被墙站点（google、github、twitter/X、youtube、telegram、openai 等），或 web_fetch/web_search 对境外主机超时、连接被重置时，先调用 flclash_start：它启动 FlClash GUI（若未运行），并通过 helper 服务以"管道服务器接管"方式无头启动 mihomo 内核（本机 GUI 白屏卡死时也能工作），等待混合端口（默认 127.0.0.1:7890）监听、开启 Windows 系统代理并用 204 请求验证，然后重试原访问。代理是按需的：内核由 DSH 进程内的管道服务器保活、系统代理随之开启；代理任务做完、后续用不到翻墙时，主动调用 flclash_proxy {enable:false} 关闭系统代理恢复直连（内核留作快速复用），确定近期不再用则 flclash_stop 彻底退出内核。DSH 关闭或重启后插件会自动清理"半开"状态（关系统代理恢复直连，autoRecover + 退出钩子，默认开启），无需手动。浏览外网页面优先用浏览器通道（遵守系统代理）；DSH 的 web_fetch 不走 Windows 系统代理，若仍失败请如实报告。flclash_status 查看状态（holder 字段显示内核当前由谁持有）；flclash_proxy {enable:false} 关闭系统代理；flclash_stop 释放管道、退出 FlClash 并关闭系统代理（systemProxy:"keep" 可保留）。EN: when a task needs overseas sites (google, github, X, youtube, telegram, …) or web_fetch/web_search times out or is reset on foreign hosts, call flclash_start first: it launches the FlClash GUI if absent and brings up the mihomo core headlessly via the helper service (pipe-server takeover — works even when the GUI is stuck white-screened), waits for the mixed port (default 127.0.0.1:7890), enables the Windows system proxy and verifies with a 204 check; then retry. The proxy is on-demand: the core is held by a pipe server in the DSH process and the system proxy follows it; after a proxy task, when no further step needs it, call flclash_proxy {enable:false} to disable the system proxy (direct connection; the core stays for fast reuse) or flclash_stop for a full cleanup. After a DSH shutdown or restart the plugin auto-cleans the half-open state (system proxy off, direct connection; autoRecover + exit hook, default on). Prefer the browser lane for overseas pages (it follows the system proxy); DSH web_fetch ignores the Windows system proxy — report honestly if it still fails. flclash_status shows state (holder = who owns the core); flclash_proxy {enable:false} disables the system proxy; flclash_stop releases the pipe, quits FlClash and disables the system proxy (systemProxy:\"keep\" retains it).'

export function apply(ctx, config) {
  const cfg = normalize(config)
  ctx.effect(() => {
    const status = ctx.tools.register(defineTool({
      name: 'flclash_status',
      description: 'Read FlClash state: app/core/helper-service processes, mixed-port listening, Windows system proxy registry, proxy URL.',
      parameters: {},
      output: { schema: statusOutput, render },
      execute: async () => probe(cfg),
    }))
    const start = ctx.tools.register(defineTool({
      name: 'flclash_start',
      description: 'Start the proxy: launch the FlClash GUI if absent, then bring up 127.0.0.1:<mixedPort> headlessly through the FlClash helper service (pipe-server takeover of the mihomo core, works even when the GUI is stuck), enable the Windows system proxy, verify through the proxy. Returns steps, test result and a hint on failure.',
      parameters: {
        restart: { ...bool, description: 'Restart FlClash once when the mixed port stays down after waiting (default true).' },
        systemProxy: { ...bool, description: 'Enable the Windows system proxy when the proxy is up (default true).' },
        waitSeconds: { ...int, description: 'Override how long to wait for the mixed port, in seconds.' },
      },
      output: { schema: startOutput, render },
      execute: async (args) => ensure(cfg, args || {}),
    }))
    const stop = ctx.tools.register(defineTool({
      name: 'flclash_stop',
      description: 'Stop the proxy: release the plugin-held core pipe and quit FlClash (the mihomo core exits with its pipe peer). By default the Windows system proxy is disabled too (matching FlClash native quit); systemProxy:"keep" leaves the registry as-is.',
      parameters: {
        systemProxy: { ...text, description: '"keep" leaves the Windows system proxy registry untouched; any other value (the default) disables it.' },
      },
      output: { schema: stopOutput, render },
      execute: async (args) => {
        releaseHold()
        await sleep(1200)
        await killApp()
        await sleep(1500)
        const keep = String((args && args.systemProxy) || 'off').toLowerCase() === 'keep'
        const st = keep ? await probe(cfg) : await setSystemProxy(false, cfg)
        return { ...st, stopped: true }
      },
    }))
    const proxy = ctx.tools.register(defineTool({
      name: 'flclash_proxy',
      description: 'Toggle only the Windows system proxy registry (127.0.0.1:<mixedPort>) and broadcast the change; leaves FlClash itself running.',
      parameters: {
        enable: { ...bool, required: true, description: 'true enables the Windows system proxy, false disables it.' },
      },
      output: { schema: proxyOutput, render },
      execute: async (args) => ({ ...(await setSystemProxy(Boolean(args && args.enable), cfg)), changed: true }),
    }))
    const section = ctx.systemPrompt.section.length === 1
      ? ctx.systemPrompt.section({ name: 'flclash-proxy', order: 10, text: prompt })
      : ctx.systemPrompt.section('flclash-proxy', prompt)

    return () => {
      section?.()
      proxy?.()
      stop?.()
      start?.()
      status?.()
      // Exit hook (Plan A): DSH is going away (or this plugin is being disabled).
      // The headless core dies with this process; leave the machine on a direct
      // connection rather than a half-open system proxy. Detached + guarded
      // (skips when the port is still up), so it is harmless on plugin reload.
      if (cfg.exitCleanup !== false) spawnExitCleanup(cfg)
    }
  }, 'flclash-proxy')

  // On-demand cleanup (autoRecover): the headless core's life is tied to this
  // DSH process while the system-proxy registry persists machine-wide. After a
  // DSH restart or crash the registry can still point every app at
  // 127.0.0.1:<port> with nothing listening (half-open state). Detect that
  // shortly after load and turn the system proxy back OFF (direct connection)
  // rather than re-launching FlClash — the proxy is on-demand, so an idle DSH
  // leaves FlClash untouched.
  if (cfg.autoRecover !== false) {
    const timer = setTimeout(async () => {
      try {
        const st = await probe(cfg)
        if (st.systemProxyEnabled && !st.portListening && !st.appRunning) {
          if (ctx.logger && ctx.logger.info) ctx.logger.info('flclash-proxy: half-open state detected (system proxy on, port dead, no GUI) - disabling system proxy (direct connection)')
          await setSystemProxy(false, cfg)
          if (ctx.logger && ctx.logger.info) ctx.logger.info('flclash-proxy: half-open cleanup done (system proxy disabled)')
        }
      } catch (e) {
        if (ctx.logger && ctx.logger.warn) ctx.logger.warn('flclash-proxy: auto-recovery failed: ' + String((e && e.message) || e))
      }
    }, 4000)
    if (typeof timer.unref === 'function') timer.unref()
    ctx.effect(() => () => clearTimeout(timer), 'flclash-proxy-auto-recover')
  }
}
