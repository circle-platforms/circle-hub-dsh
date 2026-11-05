// One Streamable HTTP connection to the Hub with the reconnect policy the
// mcp-client bridge documents: on a lost connection the last tool generation
// stays registered (calls fail until recovery), retries back off, and after the
// attempt budget the tools are removed and reconnection stops until reload.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Implementation, Tool } from '@modelcontextprotocol/client'
import { readFileSync } from 'node:fs'

/** Client identity sent in initialize; package.json is the single source. */
export const CLIENT_NAME = 'circle-hub-dsh'
export const CLIENT_VERSION: string = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version as string

export interface ReconnectPolicy {
  enabled: boolean
  initialDelayMs: number
  maxDelayMs: number
  maxAttempts: number
}

export interface ConnectionState {
  client: Client
  tools: Tool[]
  instructions: string
  serverInfo: Implementation | undefined
}

export interface ConnectionEvents {
  /** Report a connection event; the plugin decides how it reaches the operator. */
  log: (message: string) => void
  /** A successful (re)connection with the discovered tool generation. */
  onConnected: (state: ConnectionState) => Promise<void> | void
  /** The reconnect budget is spent: remove the tools and stop retrying. */
  onExhausted: () => void
}

export interface ConnectionOptions {
  url: string
  token: string
  reconnect: ReconnectPolicy
  maxInstructionBytes: number
  events: ConnectionEvents
}

export class HubConnection {
  readonly #options: ConnectionOptions
  #client: Client | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #attempt = 0
  #stopped = false
  #connecting = false

  constructor(options: ConnectionOptions) {
    this.#options = options
  }

  get client(): Client | undefined {
    return this.#client
  }

  /** Connect once; a failure schedules a retry when reconnecting is enabled. */
  async start(): Promise<{ ok: boolean; error?: unknown }> {
    return await this.#connect()
  }

  async dispose(): Promise<void> {
    this.#stopped = true
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
    const client = this.#client
    this.#client = undefined
    if (client !== undefined) await client.close().catch(() => undefined)
  }

  async #connect(): Promise<{ ok: boolean; error?: unknown }> {
    if (this.#stopped || this.#connecting) return { ok: true }
    this.#connecting = true
    try {
      const transport = new StreamableHTTPClientTransport(new URL(this.#options.url), {
        requestInit: { headers: { authorization: `Bearer ${this.#options.token}` } },
      })
      const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION }, { capabilities: {} })
      client.onclose = () => this.#lost('Hub 连接已断开')
      client.onerror = (error) => this.#options.events.log(`Hub 连接错误：${describeError(error)}`)
      await client.connect(transport)
      if (this.#stopped) {
        await client.close().catch(() => undefined)
        return { ok: false, error: new Error('插件已停止') }
      }
      const instructions = (client.getInstructions() ?? '').trimEnd()
      const instructionBytes = Buffer.byteLength(instructions, 'utf8')
      if (instructionBytes > this.#options.maxInstructionBytes) {
        await client.close().catch(() => undefined)
        throw new Error(`Hub 的服务器指令有 ${instructionBytes} 字节，超过上限 ${this.#options.maxInstructionBytes} 字节`)
      }
      const { tools } = await client.listTools()
      this.#client = client
      this.#attempt = 0
      await this.#options.events.onConnected({ client, tools, instructions, serverInfo: client.getServerVersion() })
      return { ok: true }
    } catch (error) {
      this.#client = undefined
      this.#options.events.log(`连接 Hub 失败：${describeError(error)}`)
      this.#schedule()
      return { ok: false, error }
    } finally {
      this.#connecting = false
    }
  }

  #lost(reason: string): void {
    if (this.#stopped) return
    this.#client = undefined
    this.#options.events.log(reason)
    this.#schedule()
  }

  #schedule(): void {
    if (this.#stopped || !this.#options.reconnect.enabled) return
    const policy = this.#options.reconnect
    if (this.#attempt >= policy.maxAttempts) {
      this.#options.events.log(`连续 ${this.#attempt} 次重连失败，已移除工具并停止重试；修改配置或重启 Harness 后恢复`)
      this.#options.events.onExhausted()
      return
    }
    const delay = Math.min(policy.initialDelayMs * 2 ** this.#attempt, policy.maxDelayMs)
    this.#attempt += 1
    this.#options.events.log(`将在 ${delay} ms 后重连 Hub（第 ${this.#attempt} 次）`)
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.#connect()
    }, delay)
    this.#timer.unref?.()
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
