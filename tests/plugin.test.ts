import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startStubHub } from './support/stub-hub.ts'
import { apply } from '../src/index.ts'
import { fakeContext } from './support/fake-ctx.ts'

const TOOLS = [
  { name: 'list_task_packs', description: 'List packs', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'upload_file',
    description: 'Upload a file',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
  },
  { name: 'start_run', description: 'Start a run', inputSchema: { type: 'object', properties: { pack: { type: 'string' } } } },
  { name: 'get_nodes', description: 'Read nodes', inputSchema: { type: 'object', properties: {} } },
  { name: 'resolve_reference', description: 'Resolve', inputSchema: { type: 'object', properties: {} } },
  { name: 'submit_result', description: 'Submit', inputSchema: { type: 'object', properties: {} } },
]

function configFor(url: string, overrides: Record<string, unknown> = {}): Parameters<typeof apply>[1] {
  return {
    url,
    token: 'test-token',
    tokenEnv: '',
    toolCallTimeoutMs: 5000,
    toolTimeoutOverrides: {},
    reconnect: { enabled: true, initialDelayMs: 50, maxDelayMs: 200, maxAttempts: 3 },
    failOnStartupError: false,
    injectInstructions: true,
    uploadMaxBytes: 1024,
    presentationStyle: 'compact',
    skillsRoot: '~/.agents/skills',
    localTools: { enabled: false, timeoutMs: 5000, maxOutputBytes: 1024 },
    variables: {},
    secretEnv: {},
    ...overrides,
  } as Parameters<typeof apply>[1]
}

test('connects, registers the six Hub tools under the mcp-client names, and passes arguments through', async () => {
  const hub = await startStubHub({ tools: TOOLS, instructions: 'Use the Hub as usual.', token: 'test-token' })
  const fake = fakeContext()
  try {
    await apply(fake.ctx as never, configFor(hub.url))
    assert.deepEqual(
      [...fake.registered.keys()].sort(),
      [...TOOLS.map((tool) => `mcp__circle-hub__${tool.name}`), 'hub_skill_install', 'hub_skill_list', 'hub_skill_run'].sort(),
    )
    const list = fake.registered.get('mcp__circle-hub__list_task_packs')
    assert.ok(list !== undefined)
    await list.execute({ kind: 'workflow' }, { signal: undefined })
    const call = hub.calls.find((item) => item.method === 'tools/call')
    assert.equal(call?.tool, 'list_task_packs')
    assert.deepEqual(call?.args, { kind: 'workflow' })
    assert.equal(call?.authorization, 'Bearer test-token')
    const initialize = hub.calls.find((item) => item.method === 'initialize')
    const discovery = hub.calls.find((item) => item.method === 'tools/list')
    assert.ok(typeof initialize?.protocolVersion === 'string' && initialize.protocolVersion.length > 0)
    assert.equal(discovery?.protocolVersion, initialize?.protocolVersion)

    const section = fake.sections.find((item) => item.name === 'mcp:circle-hub')
    assert.ok(section !== undefined)
    assert.equal(section.text(), '### MCP server: circle-hub\n\nUse the Hub as usual.')
    assert.ok(fake.logs.some((line) => line.includes('注册 6 个工具')))
    assert.ok(fake.logs.every((line) => !line.includes('test-token')))
  } finally {
    fake.dispose()
    await hub.close()
  }
})

test('upload_file sends a readable local file as base64 and keeps the other arguments', async () => {
  const hub = await startStubHub({ tools: TOOLS, token: 'test-token' })
  const fake = fakeContext()
  const dir = await mkdtemp(join(tmpdir(), 'circle-hub-dsh-plugin-'))
  try {
    const path = join(dir, 'case.md')
    await writeFile(path, '# 脑图\n条目 A\n')
    await apply(fake.ctx as never, configFor(hub.url))
    const upload = fake.registered.get('mcp__circle-hub__upload_file')
    assert.ok(upload !== undefined)
    await upload.execute({ file_path: path, media_type: 'text/markdown' }, { signal: undefined })
    const call = hub.calls.find((item) => item.method === 'tools/call')
    assert.equal(call?.tool, 'upload_file')
    assert.equal(Buffer.from(String(call?.args?.['file_path']), 'base64').toString('utf8'), '# 脑图\n条目 A\n')
    assert.equal(call?.args?.['media_type'], 'text/markdown')
  } finally {
    fake.dispose()
    await hub.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('an MCP isError result fails the tool call instead of reporting a success', async () => {
  const hub = await startStubHub({ tools: TOOLS, token: 'test-token', failures: 1 })
  const fake = fakeContext()
  try {
    await apply(fake.ctx as never, configFor(hub.url))
    const submit = fake.registered.get('mcp__circle-hub__submit_result')
    assert.ok(submit !== undefined)
    await assert.rejects(submit.execute({}, { signal: undefined }), /stub failure/)
  } finally {
    fake.dispose()
    await hub.close()
  }
})

test('an unreachable Hub keeps the plugin loaded and schedules a retry unless failOnStartupError is set', async () => {
  const fake = fakeContext()
  await apply(fake.ctx as never, configFor('http://127.0.0.1:1/mcp', { reconnect: { enabled: true, initialDelayMs: 60_000, maxDelayMs: 60_000, maxAttempts: 2 } }))
  assert.equal(fake.registered.size, 3, 'the three local tools stay registered while the Hub is unreachable')
  assert.ok(fake.logs.some((line) => line.includes('连接 Hub 失败')))
  fake.dispose()

  const strict = fakeContext()
  await assert.rejects(
    apply(strict.ctx as never, configFor('http://127.0.0.1:1/mcp', { failOnStartupError: true, reconnect: { enabled: false, initialDelayMs: 60_000, maxDelayMs: 60_000, maxAttempts: 1 } })),
  )
  strict.dispose()
})

test('disposing the plugin unregisters every tool and closes the connection', async () => {
  const hub = await startStubHub({ tools: TOOLS, token: 'test-token' })
  const fake = fakeContext()
  try {
    await apply(fake.ctx as never, configFor(hub.url))
    assert.equal(fake.registered.size, TOOLS.length + 3)
    fake.dispose()
    assert.equal(fake.registered.size, 0)
  } finally {
    await hub.close()
  }
})

test('the local tools stay registered without a Hub connection, list the skills root, and explain a disabled switch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'circle-hub-dsh-local-'))
  const fake = fakeContext()
  try {
    await apply(fake.ctx as never, configFor('', { skillsRoot: dir }))
    const list = fake.registered.get('hub_skill_list')
    assert.ok(list !== undefined, 'hub_skill_list is registered even when no Hub url is configured')
    assert.deepEqual(await list.execute({}, { signal: undefined }), { skills: [] })
    assert.ok(fake.registered.has('hub_skill_install') && fake.registered.has('hub_skill_run'))
    await assert.rejects(
      fake.registered.get('hub_skill_run')!.execute({ pack: 'demo', script: 'tools/x.ts' }, { signal: undefined }),
      /localTools/,
      'the disabled switch is explained, not hidden',
    )
  } finally {
    fake.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('an enabled local-tool run refuses a path outside tools/ and a script that is not installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'circle-hub-dsh-local-'))
  const fake = fakeContext()
  try {
    await apply(fake.ctx as never, configFor('http://127.0.0.1:1/mcp', { skillsRoot: dir, localTools: { enabled: true, timeoutMs: 5000, maxOutputBytes: 1024 } }))
    const run = fake.registered.get('hub_skill_run')!
    await assert.rejects(run.execute({ pack: 'demo', script: 'functions/helper.ts' }, { signal: undefined }), /tools\//)
    await assert.rejects(run.execute({ pack: 'demo', script: 'tools/absent.ts' }, { signal: undefined }), /没有这个脚本/)
  } finally {
    fake.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
