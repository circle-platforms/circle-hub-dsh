// The upload convenience: the Hub's upload_file field is base64 content, and
// its description tells the model to give a local path because the client
// sends the bytes. This module is that client side: a readable local file wins
// over a base64 interpretation when it exists, so both forms work and nothing
// else in the arguments is changed.
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export class UploadError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'UploadError'
    this.code = code
  }
}

export function isCanonicalBase64(text: string): boolean {
  return text.length % 4 === 0 && CANONICAL_BASE64.test(text)
}

/** Bytes a base64 string carries, without decoding it. */
export function base64Bytes(text: string): number {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  return (text.length / 4) * 3 - padding
}

export interface UploadTranslation {
  /** The field value to send: canonical base64 content. */
  content: string
  /** Original file name when the value was a readable local file. */
  fileName: string | null
  /** Size in bytes of the content that will be sent. */
  size: number
}

/**
 * Turn the model-supplied upload_file value into base64 content.
 * A readable regular file at that path is read (bounded by maxBytes); otherwise
 * a canonical base64 value is passed through. Anything else is refused with a
 * message that says which two forms are accepted — the plugin never guesses.
 */
export async function translateUploadValue(value: string, maxBytes: number): Promise<UploadTranslation> {
  if (value.length === 0) throw new UploadError('UPLOAD_EMPTY', 'upload_file 的 file_path 为空：请给本地文件路径或 base64 内容')
  const file = await readableFile(value)
  if (file !== null) {
    if (file.size > maxBytes) {
      throw new UploadError('UPLOAD_TOO_LARGE', `本地文件 ${basename(value)} 有 ${file.size} 字节，超过上限 ${maxBytes} 字节；Hub 的上传上限是 16 MiB`)
    }
    const bytes = await readFile(value)
    return { content: bytes.toString('base64'), fileName: basename(value), size: bytes.byteLength }
  }
  if (isCanonicalBase64(value)) {
    const size = base64Bytes(value)
    if (size > maxBytes) {
      throw new UploadError('UPLOAD_TOO_LARGE', `base64 内容有 ${size} 字节，超过上限 ${maxBytes} 字节`)
    }
    return { content: value, fileName: null, size }
  }
  throw new UploadError(
    'UPLOAD_UNREADABLE',
    `file_path 不是可读的本地文件，也不是规范 base64：${value.length > 120 ? `${value.slice(0, 120)}…` : value}`,
  )
}

/** The file's size when the path names a readable regular file; null otherwise. */
async function readableFile(path: string): Promise<{ size: number } | null> {
  try {
    const info = await stat(path)
    return info.isFile() ? { size: info.size } : null
  } catch {
    return null
  }
}

/** What the description of file_path gains for the model: the Hub serves clients that send a file and clients that do not, and this one does. */
export const FILE_PATH_NOTE = "Give the local path of the file here: this client reads the file and sends its content. Never write the content or base64 yourself."

/** The input schema as the model sees it: as the Hub publishes it, with the note on file_path. */
export function modelSchema(toolName: string, schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema['properties'] as Record<string, unknown> | undefined
  const file = properties?.['file_path'] as Record<string, unknown> | undefined
  if (toolName !== 'upload_file' || typeof file !== 'object' || file === null) return schema
  const given = typeof file['description'] === 'string' ? `${file['description'].trim()} ` : ''
  return { ...schema, properties: { ...properties, file_path: { ...file, description: `${given}${FILE_PATH_NOTE}` } } }
}

/**
 * Translate one tool call's arguments. Only upload_file's file_path is
 * transformed; every other argument (including future ones the Hub adds) is
 * passed through untouched.
 */
export async function translateArguments(
  toolName: string,
  args: Record<string, unknown>,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  if (toolName !== 'upload_file') return args
  const value = args['file_path']
  if (typeof value !== 'string') return args
  const translated = await translateUploadValue(value, maxBytes)
  return { ...args, file_path: translated.content }
}
