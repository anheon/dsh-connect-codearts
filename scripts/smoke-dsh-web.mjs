// Run the packaged plugin through an actual DSH Web host in an isolated profile.
// Usage: node scripts/smoke-dsh-web.mjs <dsh/lib/bin.js> <plugin.tgz>
// Do not use the caller's profile or credentials, or contact the CodeArts gateway.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'

const [cli, archive] = process.argv.slice(2).map(s => resolve(s))
assert.ok(cli && archive, 'expected DSH CLI and plugin archive paths')
const root = await mkdtemp(join(tmpdir(), 'dsh-codearts-smoke-'))
const userHome = join(root, 'user')
await mkdir(userHome)
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:CODEARTS|HUAWEICLOUD|DEEPSEEK|DSH_)|(?:KEY|PASSWORD|SECRET|TOKEN)/i.test(key))),
  HOME: userHome, USERPROFILE: userHome, DSH_HOME: join(root, 'dsh'),
  DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1',
  SSH_CONNECTION: '', SSH_TTY: '', PNPM_HOME: join(root, 'pnpm'),
}
const redact = log => log.replace(/([?&](?:token|secret)=)[^&\s]+/gi, '$1[redacted]')
const read = (url, opts) => fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'manual', ...opts })
const base = '/plugins/dsh-connect-codearts'
try {
  const install = spawnSync(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', archive], {
    cwd: root, env, encoding: 'utf8', timeout: 120_000,
  })
  if (install.status !== 0) throw new Error(redact(`Plugin install failed: ${install.error ?? ''}\n${install.stdout}\n${install.stderr}`))
  const child = spawn(process.execPath, [cli, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  let log = ''
  try {
    const url = await new Promise((ok, reject) => {
      const timer = setTimeout(() => reject(new Error('DSH web did not become ready')), 90_000)
      const failed = (error) => { clearTimeout(timer); reject(error) }
      child.once('error', failed)
      child.once('exit', code => failed(new Error(`DSH web exited: ${code}`)))
      const append = chunk => {
        log = (log + chunk).slice(-40_000)
        const match = /dsh web: (http:\/\/127\.0\.0\.1:\d+[^\s]*)[\r\n]/u.exec(log)
        if (match) { clearTimeout(timer); ok(new URL(match[1])) }
      }
      child.stdout.on('data', append)
      child.stderr.on('data', append)
    })
    const endpoint = route => new URL(base + route, url.origin)
    assert.equal((await read(endpoint('/status'))).status, 401, 'unauthenticated status')
    const login = await read(url)
    assert.ok(login.headers.getSetCookie().length > 0, `DSH did not issue cookie (HTTP ${login.status})`)
    const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    const result = await read(endpoint('/status'), { headers: { cookie } })
    assert.equal(result.status, 200, 'authenticated status')
    const snapshot = await result.json()
    assert.equal(snapshot.credential.signedIn, false, 'smoke must not use real credentials')
    assert.ok(snapshot.host.providers.some(p => p.id === 'codearts'), 'provider not registered')
    assert.ok(snapshot.host.configurable.some(p => p.provider === 'codearts' && p.settingsNs === 'dsh-connect-codearts'), 'provider settings namespace not registered')
    const post = (route, body, headers) => read(endpoint(route), {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    assert.equal((await post('/preferences', { hiddenModelIds: [] }, { origin: url.origin })).status, 401, 'unauthenticated write')
    assert.equal((await post('/preferences', {}, { cookie, origin: 'https://example.invalid' })).status, 403, 'cross-origin write')
    assert.equal((await post('/preferences', { hiddenModelIds: [] }, { cookie, origin: url.origin })).status, 200, 'same-origin preference write')
    assert.equal((await post('/settings', {}, { cookie, origin: url.origin })).status, 400, 'authenticated settings route validates body')
    const { showCredits, revision, pollIntervalMs, defaultEfforts } = snapshot.settings
    assert.ok(Number.isInteger(revision), 'settings revision unavailable')
    const saved = await post('/settings', { revision, showCredits: !showCredits, pollIntervalMs, defaultEfforts }, { cookie, origin: url.origin })
    assert.equal(saved.status, 200, 'authenticated settings save')
    assert.equal((await saved.json()).settings.showCredits, !showCredits, 'settings save did not apply')
    assert.equal((await post('/welfare/claim', {}, { cookie, origin: url.origin })).status, 400, 'authenticated claim route validates body')
    console.log('DSH web smoke passed: bundle, provider, authenticated status and preferences, rejected unauthenticated/cross-origin writes.')
  } catch (e) {
    throw new Error(`${e.message}\n${redact(log)}`, { cause: e })
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      const stop = setTimeout(() => child.kill('SIGKILL'), 5_000)
      stop.unref()
      await exited
      clearTimeout(stop)
    }
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
