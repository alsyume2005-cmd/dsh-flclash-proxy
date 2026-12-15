// test-ensure.js — unit test for the flclash-proxy ensure() flow.
// Run: $env:ELECTRON_RUN_AS_NODE='1'; & 'C:\Program Files\DSH NEXT\DSH NEXT.exe' test-ensure.js
import { ensure, probe, holdInfo } from './lib/flclash.js'

const cfg = {
  exePath: 'C:\\Program Files\\FlClash\\FlClash.exe',
  corePath: 'C:\\Program Files\\FlClash\\FlClashCore.exe',
  homeDir: 'C:\\Users\\Alsss\\AppData\\Roaming\\com.follow\\clash',
  mixedPort: 7890,
  waitForSeconds: 45,
  enableSystemProxy: true,
  testUrl: 'http://www.gstatic.com/generate_204',
  restartOnStuck: true,
  launchGui: false,
}

const before = await probe(cfg)
console.log('BEFORE:', JSON.stringify(before))
const t0 = Date.now()
const r = await ensure(cfg, {})
console.log(`RESULT (${Date.now() - t0}ms):`, JSON.stringify(r, null, 2))
console.log('HOLD:', JSON.stringify(holdInfo()))
process.exit(r.ok ? 0 : 1)
