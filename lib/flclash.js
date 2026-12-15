// Windows helpers for the flclash-proxy DSH bundle. Pure Node — no cordis imports,
// so the logic can be unit-tested outside the DSH runtime.
//
// Architecture (verified on this machine, 2026-12-15):
// - FlClash 0.9.2's GUI is a Flutter app whose IPC transport is an INTERNAL
//   named-pipe server: the GUI binds \\.\pipe\FlClashCore_<32-hex> and the
//   FlClashCore.exe (mihomo) dials it as a client (services/helper/src/service/
//   hub.rs launch(): Command::new(corePath).arg(pipeAddress)).
// - The helper Windows service (FlClashHelperService, rebranded iKuuuVPN builds
//   also ship iKuuuVPNHelperService) exposes HTTP endpoints /ping /start /stop
//   /logs on a volatile port in HKLM\...\Services\<svc>\Runtime\Port, with
//   request header x-flclash-helper-protocol: 8. POST /start {address, sessionId}
//   kills any managed core and spawns a new one dialing our pipe.
// - The installed 0.9.2 core speaks the OLD wire names (bare camelCase):
//   getIsInit / initClash / setupConfig / startListener (HEAD repo names like
//   core.init / config.setup / listener.start answer "unknown method").
// - Frames are 4-byte little-endian length + JSON {id,method,arguments} →
//   {id,result} | {id,error{code,message,details}}.
// - The core exits on its own when its pipe peer disappears, so the plugin
//   holds a pipe server in-process (module-level `hold`) to keep the core alive.
// - This machine's GUI is stuck white-screened and never starts a core, so the
//   plugin acts as a headless GUI replacement: same pipe server + same wire
//   sequence the GUI would perform.
import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const HELPER_SVC_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Services\\FlClashHelperService\\Runtime',
  'HKLM\\SYSTEM\\CurrentControlSet\\Services\\iKuuuVPNHelperService\\Runtime',
]
const DEFAULT_HELPER_PORT = 47890
const PROTOCOL_HEADER = { 'x-flclash-helper-protocol': '8' }
const DEFAULT_HOME_DIR = 'C:\\Users\\Alsss\\AppData\\Roaming\\com.follow\\clash'
const DEFAULT_CORE_EXE = 'C:\\Program Files\\FlClash\\FlClashCore.exe'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function run(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

export async function tcpOpen(host, port, timeoutMs = 900) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    const done = (ok) => { sock.destroy(); resolve(ok) }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

export async function processRunning(name) {
  const { stdout } = await run('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/NH', '/FO', 'CSV'])
  return stdout.toLowerCase().includes(name.toLowerCase())
}

export async function regGet(valueName) {
  const { stdout } = await run('reg', ['query', REG_KEY, '/v', valueName])
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^\s+(\w+)\s+(REG_[A-Z_]+)\s+(.+?)\s*$/)
    if (m && m[1] === valueName) {
      if (m[2] === 'REG_DWORD') {
        const n = m[3].startsWith('0x') ? parseInt(m[3], 16) : parseInt(m[3], 10)
        return { found: true, value: Number.isNaN(n) ? null : n }
      }
      return { found: true, value: m[3] }
    }
  }
  return { found: false, value: null }
}

export async function regSet(valueName, regType, data) {
  const { ok } = await run('reg', ['add', REG_KEY, '/v', valueName, '/t', regType, '/d', String(data), '/f'])
  return ok
}

// Best-effort WM_SETTINGCHANGE broadcast so already-running apps (browsers)
// pick up the proxy change without a restart.
export async function broadcastSettingChange() {
  const script = [
    'try {',
    '  Add-Type -Namespace Win32 -Name Msg -MemberDefinition \'[DllImport("user32.dll", SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);\'',
    '  foreach ($l in @("Internet Settings", "Environment")) { $r = [UIntPtr]::Zero; [Win32.Msg]::SendMessageTimeout([IntPtr]0xFFFF, 0x1A, [UIntPtr]::Zero, $l, 2, 2000, [ref]$r) | Out-Null }',
    '} catch {}',
  ].join('\n')
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 30000)
}

// Exit hook (Plan A / on-demand): runs DETACHED after DSH shuts down, so it
// outlives the process that spawned it. The headless mihomo core dies with its
// pipe peer (the DSH process), but the Windows system-proxy registry persists
// machine-wide. If the system proxy is still ON while nothing serves the mixed
// port and the FlClash GUI is not running, the detached watcher
// (lib/exit-cleanup.ps1) turns the proxy OFF so the machine falls back to a
// direct connection. Skips when the port is still up (plugin reload, GUI
// takeover) so it never fights a live core and otherwise leaves FlClash alone.
export function spawnExitCleanup(cfg) {
  const port = Number(cfg && cfg.mixedPort) || 7890
  try {
    const scriptPath = fileURLToPath(new URL('./exit-cleanup.ps1', import.meta.url))
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Port', String(port)],
      { detached: true, stdio: 'ignore', windowsHide: true },
    )
    child.unref()
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// state probe
// ---------------------------------------------------------------------------

export async function probe(cfg) {
  const [app, core, helper1, helper2] = await Promise.all([
    processRunning('FlClash.exe'),
    processRunning('FlClashCore.exe'),
    processRunning('FlClashHelperService.exe'),
    processRunning('iKuuuVPNHelperService.exe'),
  ])
  const enable = await regGet('ProxyEnable')
  const server = await regGet('ProxyServer')
  const portListening = await tcpOpen('127.0.0.1', cfg.mixedPort, 900)
  const held = !!(hold && hold.conn)
  return {
    checkedAt: new Date().toISOString(),
    appRunning: app,
    coreRunning: core,
    helperServiceRunning: helper1 || helper2,
    portListening,
    mixedPort: cfg.mixedPort,
    systemProxyEnabled: enable.found ? enable.value === 1 : false,
    proxyServer: server.found ? server.value : '',
    proxyUrl: `http://127.0.0.1:${cfg.mixedPort}`,
    holder: held ? 'plugin-headless' : (portListening && core ? 'gui' : 'none'),
  }
}

// ---------------------------------------------------------------------------
// headless pipe server (the plugin acts as the GUI's IPC peer)
// ---------------------------------------------------------------------------

let hold = null // { server, conn, pipeName, sessionId } | null
let ensureInFlight = null

export function holdInfo() {
  return hold ? { pipeName: hold.pipeName, sessionId: hold.sessionId, coreConnected: !!hold.conn } : null
}

function hex32() {
  return crypto.randomBytes(16).toString('hex')
}

export function releaseHold() {
  if (!hold) return false
  try { hold.conn && hold.conn.destroy() } catch { /* ignore */ }
  try { hold.server.close() } catch { /* ignore */ }
  hold = null
  return true
}

function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32LE(body.length)
  return Buffer.concat([len, body])
}

function listenPipe(pipeName) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    const state = { conn: null, buf: Buffer.alloc(0), seq: 0, pending: new Map() }
    server.on('connection', (socket) => {
      state.conn = socket
      socket.on('data', (d) => {
        state.buf = Buffer.concat([state.buf, d])
        for (;;) {
          if (state.buf.length < 4) break
          const len = state.buf.readUInt32LE(0)
          if (state.buf.length < 4 + len) break
          let msg
          try { msg = JSON.parse(state.buf.subarray(4, 4 + len).toString('utf8')) }
          catch { state.buf = state.buf.subarray(4 + len); continue }
          state.buf = state.buf.subarray(4 + len)
          if (msg.id && state.pending.has(msg.id)) { state.pending.get(msg.id)(msg); state.pending.delete(msg.id) }
        }
      })
      socket.on('error', () => { /* handled via close */ })
      socket.on('close', () => {
        state.conn = null
        if (hold && hold.conn === socket) hold.conn = null
      })
    })
    server.on('error', reject)
    server.listen(pipeName, () => resolve({ server, state }))
  })
}

function callOn(state, method, args, timeoutMs) {
  if (!state.conn) return Promise.reject(new Error('pipe not connected'))
  const id = 'dsh-' + (++state.seq)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { state.pending.delete(id); reject(new Error(method + ' timed out')) }, timeoutMs || 20000)
    state.pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
    state.conn.write(encodeFrame({ id, method, arguments: args === undefined ? {} : args }))
  })
}

function unwrapped(res, method) {
  if (!res || res.error) {
    const e = (res && res.error) || {}
    throw new Error(`${method} failed: ${e.code || 'error'} ${e.message || ''}`)
  }
  return res.result
}

async function httpJson(port, method, reqPath, bodyObj, timeoutMs = 10000) {
  const body = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj), 'utf8')
  return new Promise((resolve, reject) => {
    const headers = { ...PROTOCOL_HEADER }
    if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(body.length) }
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers, timeout: timeoutMs }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('timeout', () => req.destroy(new Error(`helper ${reqPath} timeout`)))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function helperPorts() {
  const ports = []
  for (const key of HELPER_SVC_KEYS) {
    const { stdout } = await run('reg', ['query', key, '/v', 'Port'])
    const m = stdout.match(/0x([0-9a-fA-F]+)/)
    if (m) {
      const p = parseInt(m[1], 16)
      if (Number.isFinite(p) && p > 0 && !ports.includes(p)) ports.push(p)
    }
  }
  if (!ports.includes(DEFAULT_HELPER_PORT)) ports.push(DEFAULT_HELPER_PORT)
  return ports
}

async function helperLogs(port) {
  try {
    const r = await httpJson(port, 'GET', '/logs', undefined, 5000)
    return String(r.body).split('\n').slice(-12).join('\n')
  } catch { return '' }
}

// Full headless takeover: bind our pipe server, ask the helper service to
// spawn a core dialing it, then run the same init → setupConfig →
// startListener sequence the GUI would. The pipe server is kept alive in
// module scope (`hold`) so the core does not exit.
async function headlessTakeover(cfg, steps) {
  releaseHold()
  const sessionId = hex32()
  const pipeName = '\\\\.\\pipe\\FlClashCore_' + sessionId
  const { server, state } = await listenPipe(pipeName)
  steps.push(`pipe server bound: ${pipeName}`)

  const ports = await helperPorts()
  let started = false
  let lastErr = ''
  for (const port of ports) {
    try {
      const r = await httpJson(port, 'POST', '/start', { address: pipeName, sessionId })
      if (r.status === 200) { started = true; steps.push(`helper /start ok on port ${port}: ${r.body.slice(0, 120)}`); break }
      lastErr = `port ${port} → ${r.status} ${r.body.slice(0, 120)}`
    } catch (e) { lastErr = `port ${port} → ${String(e && e.message || e)}` }
  }
  if (!started) {
    // No helper reachable: spawn the core directly (equivalent of the GUI's
    // DirectCoreLauncher; skips the SHA-256 verify step).
    const coreExe = cfg.corePath || DEFAULT_CORE_EXE
    try {
      const child = spawn(coreExe, [pipeName], { detached: true, stdio: 'ignore' })
      child.unref()
      steps.push(`helper unreachable (${lastErr}); spawned core directly: ${coreExe}`)
    } catch (e) {
      server.close()
      throw new Error(`no helper service and direct spawn failed: ${String(e && e.message || e)} (${lastErr})`)
    }
  }

  // Wait for the core to dial our pipe.
  const t0 = Date.now()
  while (!state.conn) {
    if (Date.now() - t0 > 15000) {
      const logs = ports.length ? await helperLogs(ports[0]) : ''
      server.close()
      throw new Error(`core never connected to pipe within 15s. ${logs ? 'helper logs: ' + logs : ''}`)
    }
    await sleep(200)
  }
  steps.push(`core connected after ${Date.now() - t0}ms`)

  // Old wire names (installed 0.9.2 core).
  const isInit = unwrapped(await callOn(state, 'getIsInit', {}, 10000), 'getIsInit')
  steps.push(`getIsInit → ${JSON.stringify(isInit)}`)
  if (!isInit || isInit === false || (isInit && typeof isInit === 'object' && isInit.isInit === false)) {
    const r = unwrapped(await callOn(state, 'initClash', { 'home-dir': cfg.homeDir || DEFAULT_HOME_DIR, version: 29 }, 25000), 'initClash')
    steps.push(`initClash → ${JSON.stringify(r)}`)
  }
  const setup = unwrapped(await callOn(state, 'setupConfig', {
    'selected-map': {},
    options: {
      'test-url': cfg.testUrl || 'http://www.gstatic.com/generate_204',
      'skip-cert-verify': false,
      'delay-test-timeout': 5000,
    },
  }, 40000), 'setupConfig')
  steps.push(`setupConfig → ${JSON.stringify(setup).slice(0, 120)}`)
  const lis = unwrapped(await callOn(state, 'startListener', {}, 20000), 'startListener')
  steps.push(`startListener → ${JSON.stringify(lis)}`)

  hold = { server, conn: state.conn, pipeName, sessionId }
  // Give mihomo a moment to bind the mixed port.
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (await tcpOpen('127.0.0.1', cfg.mixedPort, 800)) break
    await sleep(700)
  }
  return hold
}

// ---------------------------------------------------------------------------
// launch / kill
// ---------------------------------------------------------------------------

export async function launch(cfg) {
  try {
    const child = spawn(cfg.exePath, [], { detached: true, stdio: 'ignore', cwd: path.dirname(cfg.exePath) })
    child.unref()
    return true
  } catch {
    return false
  }
}

export async function killApp() {
  await run('taskkill', ['/F', '/IM', 'FlClash.exe'], 15000)
  await sleep(1200)
  await run('taskkill', ['/F', '/IM', 'FlClashCore.exe'], 15000)
}

// HTTP-proxy check: absolute-form GET through the mixed port (testUrl must be http://).
export async function testViaProxy(host, port, url, timeoutMs = 9000) {
  let u
  try { u = new URL(url) } catch { return { ok: false, error: `bad testUrl: ${url}` } }
  return new Promise((resolve) => {
    const req = http.request({
      host, port, method: 'GET',
      path: u.protocol + '//' + u.host + u.pathname + (u.search || ''),
      headers: { Host: u.host, Connection: 'close' },
      timeout: timeoutMs,
    }, (res) => {
      res.resume()
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }))
    req.end()
  })
}

export async function setSystemProxy(enable, cfg) {
  if (enable) {
    const srv = await regGet('ProxyServer')
    await regSet('ProxyEnable', 'REG_DWORD', 1)
    if (!srv.found || !srv.value) await regSet('ProxyServer', 'REG_SZ', `127.0.0.1:${cfg.mixedPort}`)
  } else {
    await regSet('ProxyEnable', 'REG_DWORD', 0)
  }
  await broadcastSettingChange()
  return probe(cfg)
}

// ---------------------------------------------------------------------------
// ensure: the full "make the proxy work" flow
// ---------------------------------------------------------------------------

export async function ensure(cfg, opts = {}) {
  if (ensureInFlight) return ensureInFlight
  ensureInFlight = ensureOnce(cfg, opts).finally(() => { ensureInFlight = null })
  return ensureInFlight
}

async function ensureOnce(cfg, opts = {}) {
  const enableSystemProxy = opts.systemProxy !== false && cfg.enableSystemProxy !== false
  const waitSeconds = Math.max(5, Math.min(300, Number(opts.waitSeconds) || cfg.waitForSeconds || 45))
  const steps = []
  let st = await probe(cfg)
  steps.push(`probe: app=${st.appRunning}, core=${st.coreRunning}, helper=${st.helperServiceRunning}, port=${st.portListening}, sysProxy=${st.systemProxyEnabled}, holder=${st.holder}`)
  let restarted = false

  if (st.portListening) {
    steps.push('mixed port already listening — nothing to start')
  } else {
    // Per-call override so the auto-recovery path can take over silently.
    const launchGui = opts.launchGui !== undefined ? opts.launchGui !== false : cfg.launchGui !== false
    if (!st.appRunning && launchGui) {
      const launched = await launch(cfg)
      await sleep(1500)
      steps.push(launched ? 'launched FlClash GUI' : `GUI launch failed: ${cfg.exePath}`)
    }
    // Headless takeover — works whether or not the GUI is running (on this
    // machine the GUI is white-screened and never starts a core).
    try {
      await headlessTakeover(cfg, steps)
    } catch (e) {
      steps.push(`headless takeover failed: ${String(e && e.message || e)}`)
    }
    st = await probe(cfg)

    if (!st.portListening && st.appRunning) {
      // The GUI may still be starting its own core — give it a chance.
      const deadline = Date.now() + waitSeconds * 1000
      while (Date.now() < deadline) {
        await sleep(1500)
        st = await probe(cfg)
        if (st.portListening) break
      }
      steps.push(`waited ${waitSeconds}s for GUI core: port ${st.portListening ? 'up' : 'down'}`)
    }

    if (!st.portListening && opts.restart !== false && cfg.restartOnStuck !== false) {
      await killApp()
      await sleep(1500)
      await launch(cfg)
      await sleep(3000)
      try { await headlessTakeover(cfg, steps) } catch (e) { steps.push(`retry takeover failed: ${String(e && e.message || e)}`) }
      st = await probe(cfg)
      restarted = true
      steps.push(`restarted once; port ${st.portListening ? 'up' : 'down'}`)
    }
  }

  let proxySet = false
  if (st.portListening && enableSystemProxy && st.systemProxyEnabled !== true) {
    await regSet('ProxyEnable', 'REG_DWORD', 1)
    if (!st.proxyServer) await regSet('ProxyServer', 'REG_SZ', `127.0.0.1:${cfg.mixedPort}`)
    await broadcastSettingChange()
    proxySet = true
    st = await probe(cfg)
    steps.push(`Windows system proxy enabled → ${st.proxyServer || `127.0.0.1:${cfg.mixedPort}`}`)
  }

  let test = null
  if (st.portListening && cfg.testUrl) test = await testViaProxy('127.0.0.1', cfg.mixedPort, cfg.testUrl)
  const ok = st.portListening && (!test || test.ok !== false)
  const result = { ok, ...st, restarted, proxySet, steps }
  if (test) result.test = test
  if (!st.portListening) {
    result.hint = st.coreRunning
      ? 'FlClashCore is running but the mixed port never listens. Check the FlClash profile/node, or restart the helper service from an elevated terminal (Restart-Service FlClashHelperService).'
      : `Nothing is serving 127.0.0.1:${cfg.mixedPort}. Check exePath/corePath in the flclash-proxy plugin config, or the FlClash subscription profile (the selected node may be down).`
  } else if (test && test.ok === false) {
    result.hint = `Proxy port is up but the test request failed (${test.error || (test.status !== undefined ? 'status ' + test.status : 'no status')}); the selected FlClash profile/node may be down.`
  }
  return result
}
