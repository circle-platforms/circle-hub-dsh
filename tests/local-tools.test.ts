import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  hubBaseUrl,
  installPack,
  listInstalled,
  LocalToolsError,
  parsePackRef,
  runTool,
  verifyInstalled,
} from '../src/local-tools.ts'

const TOKEN = 'synthetic-token-value'
const sha = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

interface PackFiles {
  [path: string]: string
}

const ECHO_TOOL = `const chunks: Buffer[] = []
for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
console.log(JSON.stringify({ args: process.argv.slice(2), stdin: Buffer.concat(chunks).toString(), hub: process.env.HUB_URL, token: process.env.HUB_TOKEN }))
`
const SLEEP_TOOL = `await new Promise((resolve) => setTimeout(resolve, 30000))
`
const NOISY_TOOL = `process.stdout.write('x'.repeat(20000))
`

function manifestFor(id: string, version: string, files: PackFiles): { manifest: Buffer; digest: string } {
  const entries = Object.entries(files)
    .map(([path, content]) => ({ path, sha256: sha(content), size: Buffer.byteLength(content) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const manifest = Buffer.from(
    JSON.stringify({ schema: 'pack@1', id, version, kind: 'workflow', title: '合成', description: '合成', files: entries }),
  )
  return { manifest, digest: sha(manifest) }
}

interface StubHub {
  url: string
  close(): Promise<void>
  calls: string[]
}

/** A /local-tools endpoint: the manifest at <ref>, each manifest path at <ref>/<path>. */
async function stubHub(packs: Map<string, { manifest: Buffer; files: PackFiles }>): Promise<StubHub> {
  const calls: string[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = request.url ?? ''
    calls.push(url)
    const reply = (status: number, bytes: Uint8Array | string): void => {
      response.writeHead(status, { 'content-type': 'application/octet-stream', 'content-length': Buffer.byteLength(bytes) })
      response.end(bytes)
    }
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, 'unauthorized')
    const rest = url.startsWith('/local-tools/') ? url.slice('/local-tools/'.length) : null
    if (rest === null) return reply(404, 'not found')
    const pack = packs.get(rest)
    if (pack !== undefined) return reply(200, pack.manifest)
    for (const [ref, value] of packs) {
      if (!rest.startsWith(`${ref}/`)) continue
      const file = value.files[rest.slice(ref.length + 1)]
      if (file !== undefined) return reply(200, file)
    }
    return reply(404, 'not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    async close() {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    },
  }
}

function pack(id = 'demo-tools', version = '1.0.0', files: PackFiles = { 'SKILL.md': '# 合成\n', 'functions/helper.ts': 'export const x = 1\n', 'tools/echo.ts': ECHO_TOOL }): { ref: string; manifest: Buffer; digest: string; files: PackFiles } {
  const { manifest, digest } = manifestFor(id, version, files)
  return { ref: `${id}@${version}`, manifest, digest, files }
}

async function tempRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'dsh-local-tools-'))
}

test('hubBaseUrl strips the MCP suffix and parsePackRef accepts only id@version', () => {
  assert.equal(hubBaseUrl('http://127.0.0.1:8080/mcp'), 'http://127.0.0.1:8080')
  assert.equal(hubBaseUrl('http://127.0.0.1:8080/mcp/'), 'http://127.0.0.1:8080')
  assert.equal(hubBaseUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080')
  assert.deepEqual(parsePackRef('case-compile@3.9.14'), { id: 'case-compile', version: '3.9.14' })
  assert.equal(parsePackRef('case-compile'), null)
  assert.equal(parsePackRef('Case@1.0.0'), null)
  assert.equal(parsePackRef('demo@1.0'), null)
})

test('installs a pack under <root>/<pack>, verifies every byte, and lists it', async () => {
  const root = await tempRoot()
  const value = pack()
  const hub = await stubHub(new Map([[value.ref, { manifest: value.manifest, files: value.files }]]))
  try {
    const result = await installPack({ url: hub.url, token: TOKEN, ref: value.ref, digest: value.digest, root })
    assert.equal(result.installed, true)
    assert.equal(result.digest, value.digest)
    assert.equal(result.directory, join(root, 'demo-tools'))
    assert.equal(await readFile(join(result.directory, 'pack.json'), 'utf8'), value.manifest.toString('utf8'))
    assert.equal(await readFile(join(result.directory, 'tools', 'echo.ts'), 'utf8'), ECHO_TOOL)
    assert.equal(await readFile(join(result.directory, 'functions', 'helper.ts'), 'utf8'), 'export const x = 1\n')
    const verified = await verifyInstalled(result.directory, value.digest)
    assert.deepEqual({ pack: verified.pack, version: verified.version, files: verified.files }, { pack: 'demo-tools', version: '1.0.0', files: 3 })
    assert.deepEqual(await listInstalled(root), [{ pack: 'demo-tools', version: '1.0.0', digest: value.digest, directory: join(root, 'demo-tools') }])
    // Installing the same digest again is a no-op, not a rewrite.
    const again = await installPack({ url: hub.url, token: TOKEN, ref: value.ref, digest: value.digest, root })
    assert.equal(again.installed, false)
  } finally {
    await hub.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses a digest mismatch, a tampered file, a missing tools/ and an unsafe path, leaving nothing behind', async () => {
  const root = await tempRoot()
  const value = pack()
  const hub = await stubHub(new Map([[value.ref, { manifest: value.manifest, files: value.files }]]))
  try {
    await assert.rejects(
      installPack({ url: hub.url, token: TOKEN, ref: value.ref, digest: 'f'.repeat(64), root }),
      (error: unknown) => error instanceof LocalToolsError && error.message.includes('不符'),
    )
    assert.equal(await stat(join(root, 'demo-tools')).catch(() => null), null)

    const noTools = pack('no-tools', '1.0.0', { 'SKILL.md': '# x\n' })
    const noToolsHub = await stubHub(new Map([[noTools.ref, { manifest: noTools.manifest, files: noTools.files }]]))
    await assert.rejects(
      installPack({ url: noToolsHub.url, token: TOKEN, ref: noTools.ref, root }),
      (error: unknown) => error instanceof LocalToolsError && error.message.includes('tools/'),
    )
    await noToolsHub.close()

    const tampered = await stubHub(new Map([[value.ref, { manifest: value.manifest, files: { ...value.files, 'tools/echo.ts': 'tampered' } }]]))
    await assert.rejects(
      installPack({ url: tampered.url, token: TOKEN, ref: value.ref, root }),
      (error: unknown) => error instanceof LocalToolsError && error.message.includes('不符'),
    )
    await tampered.close()
    assert.equal(await stat(join(root, 'demo-tools')).catch(() => null), null)

    const traversal = pack('traverse', '1.0.0', { 'SKILL.md': '# x\n', 'tools/echo.ts': ECHO_TOOL })
    const evilManifest = Buffer.from(
      JSON.stringify({
        schema: 'pack@1',
        id: 'traverse',
        version: '1.0.0',
        kind: 'workflow',
        title: 'x',
        description: 'x',
        files: [
          { path: '../outside.ts', sha256: sha('x'), size: 1 },
          { path: 'tools/echo.ts', sha256: sha(ECHO_TOOL), size: Buffer.byteLength(ECHO_TOOL) },
        ],
      }),
    )
    const traverseHub = await stubHub(new Map([['traverse@1.0.0', { manifest: evilManifest, files: { 'tools/echo.ts': ECHO_TOOL } }]]))
    await assert.rejects(
      installPack({ url: traverseHub.url, token: TOKEN, ref: traversal.ref, root }),
      (error: unknown) => error instanceof LocalToolsError && error.message.includes('不安全'),
    )
    await traverseHub.close()
  } finally {
    await hub.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses 401 and 404 with actionable messages', async () => {
  const root = await tempRoot()
  const value = pack()
  const hub = await stubHub(new Map([[value.ref, { manifest: value.manifest, files: value.files }]]))
  try {
    await assert.rejects(
      installPack({ url: hub.url, token: 'wrong', ref: value.ref, root }),
      (error: unknown) => error instanceof LocalToolsError && (error.message.includes('令牌') || error.message.includes('HTTP 401')),
    )
    await assert.rejects(
      installPack({ url: hub.url, token: TOKEN, ref: 'absent@1.0.0', root }),
      (error: unknown) => error instanceof LocalToolsError && error.message.includes('没有分给你'),
    )
  } finally {
    await hub.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a different installed version is refused unless replace is asked for, and replace keeps a backup outside the skills root', async () => {
  const root = await tempRoot()
  const first = pack('demo-tools', '1.0.0')
  const second = pack('demo-tools', '2.0.0', { 'SKILL.md': '# 合成 v2\n', 'tools/echo.ts': ECHO_TOOL })
  const hub = await stubHub(
    new Map([
      [first.ref, { manifest: first.manifest, files: first.files }],
      [second.ref, { manifest: second.manifest, files: second.files }],
    ]),
  )
  try {
    await installPack({ url: hub.url, token: TOKEN, ref: first.ref, root })
    await assert.rejects(
      installPack({ url: hub.url, token: TOKEN, ref: second.ref, root }),
      (error: unknown) => error instanceof LocalToolsError && error.message.includes('已经装有'),
    )
    const replaced = await installPack({ url: hub.url, token: TOKEN, ref: second.ref, root, replace: true })
    assert.equal(replaced.installed, true)
    assert.equal((await verifyInstalled(join(root, 'demo-tools'), second.digest)).version, '2.0.0')
    const backup = join(root, '..', '.hub-skills-backup', 'demo-tools@1.0.0')
    assert.equal((await verifyInstalled(backup, first.digest)).version, '1.0.0')
  } finally {
    await hub.close()
    await rm(root, { recursive: true, force: true })
    await rm(join(root, '..', '.hub-skills-backup'), { recursive: true, force: true })
  }
})

test('verifyInstalled reports a changed byte, a missing file, an extra file and a wrong digest', async () => {
  const root = await tempRoot()
  const value = pack()
  const hub = await stubHub(new Map([[value.ref, { manifest: value.manifest, files: value.files }]]))
  try {
    const { directory } = await installPack({ url: hub.url, token: TOKEN, ref: value.ref, root })
    await writeFile(join(directory, 'tools', 'echo.ts'), 'changed')
    await assert.rejects(verifyInstalled(directory), (error: unknown) => error instanceof LocalToolsError && error.message.includes('不符'))
    await writeFile(join(directory, 'tools', 'echo.ts'), ECHO_TOOL)
    await writeFile(join(directory, 'extra.txt'), 'x')
    await assert.rejects(verifyInstalled(directory), (error: unknown) => error instanceof LocalToolsError && error.message.includes('多出的文件'))
    await rm(join(directory, 'extra.txt'))
    await assert.rejects(verifyInstalled(directory, 'a'.repeat(64)), (error: unknown) => error instanceof LocalToolsError && error.message.includes('不符'))
  } finally {
    await hub.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('runTool expands %HUB_URL% and %HUB_TOKEN%, runs under the pack directory and redacts secret values', async () => {
  const root = await tempRoot()
  const value = pack()
  const hub = await stubHub(new Map([[value.ref, { manifest: value.manifest, files: value.files }]]))
  try {
    await installPack({ url: hub.url, token: TOKEN, ref: value.ref, root })
    const result = await runTool({
      root,
      pack: 'demo-tools',
      script: 'tools/echo.ts',
      args: ['--hub', '%HUB_URL%', 'literal'],
      stdin: '%HUB_TOKEN%\n',
      variables: { HUB_URL: 'http://127.0.0.1:1' },
      secrets: { HUB_TOKEN: TOKEN },
    })
    assert.equal(result.exit_code, 0)
    const printed = JSON.parse(result.stdout) as { args: string[]; stdin: string; hub: string; token: string }
    assert.deepEqual(printed.args, ['--hub', 'http://127.0.0.1:1', 'literal'])
    assert.equal(printed.stdin, '%HUB_TOKEN%\n', 'the child read the expanded value; the output shows the placeholder again')
    assert.equal(printed.hub, 'http://127.0.0.1:1')
    assert.equal(printed.token, '%HUB_TOKEN%')
    assert.ok(!result.stdout.includes(TOKEN), 'the token value never reaches the model-facing output')
    assert.ok(result.stdout.includes('%HUB_TOKEN%'))
  } finally {
    await hub.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('runTool refuses a path outside tools/, and reports a timeout and an output cap', async () => {
  const root = await tempRoot()
  const files: PackFiles = {
    'SKILL.md': '# 合成\n',
    'tools/echo.ts': ECHO_TOOL,
    'tools/sleep.ts': SLEEP_TOOL,
    'tools/noisy.ts': NOISY_TOOL,
  }
  const value = pack('demo-tools', '1.0.0', files)
  const hub = await stubHub(new Map([[value.ref, { manifest: value.manifest, files: value.files }]]))
  try {
    await installPack({ url: hub.url, token: TOKEN, ref: value.ref, root })
    await assert.rejects(
      runTool({ root, pack: 'demo-tools', script: 'functions/helper.ts' }),
      (error: unknown) => error instanceof LocalToolsError && error.message.includes('tools/'),
    )
    await assert.rejects(
      runTool({ root, pack: 'demo-tools', script: '../demo-tools/tools/echo.ts' }),
      (error: unknown) => error instanceof LocalToolsError,
    )
    const slow = await runTool({ root, pack: 'demo-tools', script: 'tools/sleep.ts', timeoutMs: 200 })
    assert.equal(slow.exit_code, null)
    assert.equal(slow.truncated, true)
    const noisy = await runTool({ root, pack: 'demo-tools', script: 'tools/noisy.ts', maxOutputBytes: 1000 })
    assert.equal(noisy.truncated, true)
    assert.ok(Buffer.byteLength(noisy.stdout) <= 1000)
  } finally {
    await hub.close()
    await rm(root, { recursive: true, force: true })
  }
})
