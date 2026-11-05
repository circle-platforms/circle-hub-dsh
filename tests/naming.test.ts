import { test } from 'node:test'
import assert from 'node:assert/strict'
import { publicToolName } from '../src/naming.ts'

test('a short raw name keeps the mcp-client shape verbatim', () => {
  assert.equal(publicToolName('circle-hub', 'list_task_packs'), 'mcp__circle-hub__list_task_packs')
})

test('a name over the 64-character budget is truncated with a stable identity hash', () => {
  const long = 'a'.repeat(80)
  const name = publicToolName('circle-hub', long)
  assert.equal(name.length, 64)
  assert.match(name, /_[0-9a-f]{12}$/)
  assert.equal(name, publicToolName('circle-hub', long))
  assert.notEqual(name, publicToolName('circle-hub', `${long}b`))
})

test('characters outside the function-name alphabet are normalized', () => {
  const name = publicToolName('circle-hub', 'weird.name/with space')
  assert.match(name, /^mcp__circle-hub__weird_name_with_space_[0-9a-f]{12}$/)
})
