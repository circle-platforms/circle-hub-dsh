// Registration of the discovered Hub tools on the harness ToolRuntime. The
// model-facing names are the mcp-client naming contract, and the only argument
// transformation is upload_file's file_path (local path to base64 content),
// which its description says too; every other argument, including parameters the Hub adds later, is passed
// through untouched so the Hub stays the only validator.
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import type { Tool } from '@modelcontextprotocol/client'
import { publicToolName } from './naming.ts'
import { modelSchema, translateArguments } from './upload.ts'

export interface ToolCallExecution {
  signal?: AbortSignal
}

export interface HubToolBridge {
  ctx: Context
  serverName: string
  uploadMaxBytes: number
  timeoutOf: (rawName: string) => number
  call: (tool: Tool, args: Record<string, unknown>, execution: ToolCallExecution) => Promise<unknown>
}

/**
 * Build and register one generation of Hub tools.
 * A registration conflict rolls the whole generation back and rethrows, so the
 * model never sees a partial tool set from this plugin.
 */
export function registerHubTools(options: HubToolBridge, tools: readonly Tool[]): Map<string, () => void> {
  const definitions: Array<[string, ToolDefinition]> = []
  for (const tool of tools) {
    const name = publicToolName(options.serverName, tool.name)
    definitions.push([
      name,
      createMcpToolDefinition(options.ctx, {
        name,
        rawName: tool.name,
        description: tool.description ?? '',
        inputSchema: modelSchema(tool.name, tool.inputSchema as Record<string, unknown>),
        outputSchema: tool.outputSchema,
        taskRequired: tool.execution?.taskSupport === 'required',
        call: async (args, execution) => {
          const translated = await translateArguments(tool.name, args, options.uploadMaxBytes)
          return await options.call(tool, translated, execution)
        },
      }),
    ])
  }
  const disposers = new Map<string, () => void>()
  try {
    for (const [name, definition] of definitions) disposers.set(name, options.ctx.tools.register(definition))
  } catch (error) {
    for (const dispose of disposers.values()) dispose()
    throw error
  }
  return disposers
}
