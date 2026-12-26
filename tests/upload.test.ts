import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { base64Bytes, FILE_PATH_NOTE, isCanonicalBase64, modelSchema, translateArguments, translateUploadValue, UploadError } from '../src/upload.ts'

async function scratch(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'circle-hub-dsh-upload-'))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('a readable local file becomes base64 content with its name and size', async () => {
  const { dir, cleanup } = await scratch()
  try {
    const path = join(dir, 'note.md')
    await writeFile(path, '# 合成文档\n')
    const translated = await translateUploadValue(path, 1024)
    assert.equal(translated.fileName, 'note.md')
    assert.equal(translated.size, Buffer.byteLength('# 合成文档\n'))
    assert.equal(Buffer.from(translated.content, 'base64').toString('utf8'), '# 合成文档\n')
  } finally {
    await cleanup()
  }
})

test('canonical base64 content is passed through unchanged', async () => {
  const content = Buffer.from('hello').toString('base64')
  const translated = await translateUploadValue(content, 1024)
  assert.equal(translated.content, content)
  assert.equal(translated.fileName, null)
  assert.equal(translated.size, 5)
})

test('a file over the cap is refused before it is read', async () => {
  const { dir, cleanup } = await scratch()
  try {
    const path = join(dir, 'big.bin')
    await writeFile(path, Buffer.alloc(64, 7))
    await assert.rejects(translateUploadValue(path, 16), (error: unknown) => {
      assert.ok(error instanceof UploadError)
      assert.equal(error.code, 'UPLOAD_TOO_LARGE')
      return true
    })
  } finally {
    await cleanup()
  }
})

test('a value that is neither a readable path nor canonical base64 is refused with guidance', async () => {
  await assert.rejects(translateUploadValue('missing.md', 1024), (error: unknown) => {
    assert.ok(error instanceof UploadError)
    assert.equal(error.code, 'UPLOAD_UNREADABLE')
    assert.match(error.message, /base64/)
    return true
  })
})

test('an empty value is refused', async () => {
  await assert.rejects(translateUploadValue('', 1024), (error: unknown) => {
    assert.ok(error instanceof UploadError)
    assert.equal(error.code, 'UPLOAD_EMPTY')
    return true
  })
})

test('only upload_file arguments are translated; everything else passes through', async () => {
  const args = { run: 'run_abc', other: { nested: true } }
  assert.equal(await translateArguments('submit_result', args, 1024), args)
  const uploadArgs = { file_path: 'missing-path.txt', media_type: 'text/markdown', keep: 1 }
  await assert.rejects(translateArguments('upload_file', uploadArgs, 1024), UploadError)
  const passthrough = { file_path: Buffer.from('x').toString('base64'), media_type: 'text/markdown', future: 'kept' }
  const translated = await translateArguments('upload_file', passthrough, 1024)
  assert.deepEqual(translated, passthrough)
})

test('the model reads that file_path takes a path here, and the rest of a schema stays as the Hub publishes it', () => {
  const published = { type: 'object', properties: { file_path: { type: 'string', contentEncoding: 'base64', description: 'The file.' }, name: { type: 'string' } } }
  const shown = modelSchema('upload_file', published) as typeof published
  assert.deepEqual(shown, { ...published, properties: { ...published.properties, file_path: { ...published.properties.file_path, description: `The file. ${FILE_PATH_NOTE}` } } })
  assert.equal(published.properties.file_path.description, 'The file.', 'the schema of the Hub is not changed')
  assert.equal(modelSchema('get_nodes', published), published)
})

test('base64 helpers agree on the canonical form', () => {
  assert.equal(isCanonicalBase64('aGVsbG8='), true)
  assert.equal(isCanonicalBase64('aGVsbG8'), false)
  assert.equal(base64Bytes('aGVsbG8='), 5)
})
