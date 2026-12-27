import {expect} from 'chai'
import {execFile} from 'node:child_process'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'

const commandTimeout = 60_000

describe('V1 API key login', () => {
  it('sends Bearer, keeps a good profile after failure and exits nonzero on revocation', async function () {
    // Five independent CLI startups, each with its own deadline.
    this.timeout(5 * commandTimeout + 10_000)
    const key = 'hub_' + 'a'.repeat(32) + '_' + 'b'.repeat(43)
    const home = await mkdtemp(join(tmpdir(), 'hub-cli-'))
    const requests: string[] = []
    let revoked = false
    const server = createServer((req, res) => {
      requests.push(req.method + ' ' + req.url)
      res.setHeader('Content-Type', 'application/json')
      res.statusCode = !revoked && req.headers.authorization === 'Bearer ' + key ? 200 : 401
      res.end(JSON.stringify(res.statusCode === 200 ? {user: {email: 'test@example.test'}} : {}))
    })
    try {
      await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing test server')
      const run = async (args: string[], secret = '', apiPath = '/api/v1/') => {
        // Node resolves os.homedir() from USERPROFILE on Windows.
        const env = {HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
          APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
          // The child has no interactive shell. Avoid oclif spawning PowerShell
          // and querying Win32_Process synchronously on every Windows startup.
          SHELL: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
          ComSpec: process.env.ComSpec, PATH: process.env.PATH, CI: 'true', CHABOK_NO_UPDATE_CHECK: '1',
          CHABOK_API_URL: `http://127.0.0.1:${address.port}${apiPath}`, CHABOK_API_KEY: secret}
        const label = args.join(' ') + ' ' + apiPath
        const started = Date.now()
        const task = promisify(execFile)(process.execPath, ['bin/run.js', ...args], {
          env, timeout: commandTimeout, windowsHide: true,
        })
        task.child.stdin?.end()
        try {
          const result = await task
          expect(result.stdout + result.stderr).not.to.contain(key)
          return 0
        } catch (error) {
          const failure = error as {killed: boolean, code: number, stdout: string, stderr: string}
          if (failure.killed) throw new Error(`${label} timed out after ${commandTimeout}ms (${requests.length} requests received)`)
          if (typeof failure.code !== 'number') throw error
          expect(failure.stdout + failure.stderr).not.to.contain(key)
          if (secret) expect(failure.stdout + failure.stderr).not.to.contain(secret)
          return failure.code
        } finally {
          if (process.env.CI) console.log(`${label} took ${Date.now() - started}ms`)
        }
      }
      expect(await run(['login'], key)).to.equal(0)
      expect(await run(['account', 'info'])).to.equal(0)
      const config = join(home, '.chabok.json')
      const saved = await readFile(config, 'utf8')
      expect(JSON.parse(saved).users['test@example.test'].apiUrl).to.equal(
        `http://127.0.0.1:${address.port}/api/v1/`,
      )
      expect(await run(['account', 'info'], '', '/other/api/v1/')).to.equal(1)
      expect(await readFile(config, 'utf8')).to.equal(saved)
      revoked = true
      expect(await run(['login'], key.slice(0, -1) + 'c')).to.equal(1)
      expect(await readFile(config, 'utf8')).to.equal(saved)
      expect(await run(['account', 'info'])).to.equal(1)
      expect(requests).to.deep.equal(Array.from({length: 4}, () => 'GET /api/v1/accounts/info/'))
    } finally {
      server.close()
      await rm(home, {recursive: true, force: true})
    }
  })
})
