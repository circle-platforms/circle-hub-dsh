// A minimal Streamable HTTP MCP stub for plugin tests: it answers the JSON-RPC
// messages a client sends (initialize, notifications/initialized, tools/list,
// tools/call) and records every request, so a test can assert the wire shape
// without a Hub deployment or a model.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface StubTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
}

export interface StubCall {
  method: string
  tool?: string
  args?: Record<string, unknown>
  authorization?: string
  protocolVersion?: string
}

export interface StubHubOptions {
  tools: StubTool[]
  instructions?: string
  /** Refuse every request unless it carries this exact bearer value. */
  token?: string
  /** Answer one tools/call; the default is an accepted text answer. */
  answer?: (name: string, args: Record<string, unknown>) => Record<string, unknown>
  /** Fail the next N tools/call requests with an isError result. */
  failures?: number
}

export interface StubHub {
  url: string
  calls: StubCall[]
  close(): Promise<void>
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    response.writeHead(status)
    response.end()
    return
  }
  const text = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })
  response.end(text)
}

export async function startStubHub(options: StubHubOptions): Promise<StubHub> {
  const calls: StubCall[] = []
  let failures = options.failures ?? 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      send(response, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: '只接受 POST' } })
      return
    }
    const authorization = request.headers.authorization
    if (options.token !== undefined && authorization !== `Bearer ${options.token}`) {
      send(response, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: '未认证' } })
      return
    }
    const text = await readBody(request)
    let message: Record<string, unknown>
    try {
      message = JSON.parse(text) as Record<string, unknown>
    } catch {
      send(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      return
    }
    const method = typeof message.method === 'string' ? message.method : ''
    const params = (message.params ?? {}) as Record<string, unknown>
    const id = message.id
    const record: StubCall = {
      method,
      authorization: typeof authorization === 'string' ? authorization : undefined,
      protocolVersion:
        typeof request.headers['mcp-protocol-version'] === 'string' ? request.headers['mcp-protocol-version'] : undefined,
    }
    calls.push(record)
    if (method === 'initialize') {
      record.protocolVersion = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : undefined
      send(response, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params['protocolVersion'] ?? '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'stub-hub', version: '0.0.0-test' },
          instructions: options.instructions ?? '',
        },
      })
      return
    }
    if (method === 'notifications/initialized') {
      send(response, 202)
      return
    }
    if (method === 'tools/list') {
      send(response, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          tools: options.tools.map((tool) => ({
            name: tool.name,
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
          })),
        },
      })
      return
    }
    if (method === 'tools/call') {
      const tool = typeof params['name'] === 'string' ? params['name'] : ''
      const args = (params['arguments'] ?? {}) as Record<string, unknown>
      record.tool = tool
      record.args = args
      if (failures > 0) {
        failures -= 1
        send(response, 200, {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'stub failure' }], isError: true },
        })
        return
      }
      const answer = options.answer?.(tool, args) ?? { content: [{ type: 'text', text: `ok ${tool}` }] }
      send(response, 200, { jsonrpc: '2.0', id, result: answer })
      return
    }
    send(response, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      }),
  }
}
