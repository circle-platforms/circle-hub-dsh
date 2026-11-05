// The circle-hub client plugin: connects to a Hub deployment over Streamable
// HTTP and registers its six tools as native DSH tools. The Hub verifies and
// records; this plugin is only the DSH client side — it never re-implements a
// Hub check, never rewrites an answer, and never generates content.
import type { Context } from '@deepseek-ai/cordis'
import { Config, SERVER_NAME, resolveToken, type HubPluginConfig } from './config.ts'
import { HubConnection } from './connection.ts'
import { registerHubTools } from './tools.ts'
import { registerLocalTools } from './local-tool-defs.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'circle-hub-client'

/** Services required by this plugin. */
export const inject = ['tools']

export { Config }

/** The subset of the system-prompt service this plugin contributes to. */
interface SystemPromptService {
  section(options: { name: string; order: number; interpolate: boolean; text: () => string }): unknown
  getSectionOrder(key: string): number
}

/** Upper bound of the Hub's server instructions, in UTF-8 bytes. */
const MAX_INSTRUCTION_BYTES = 32_768

export async function apply(ctx: Context, config: HubPluginConfig): Promise<void> {
  const url = config.url.trim()
  // The local tools are the client half of a pack's tools/ directory; they stay registered
  // even while the Hub is unconnected, so install/list can explain what is missing.
  const disposeLocal = registerLocalTools(ctx, { url, token: resolveToken(config), config })
  ctx.effect(() => disposeLocal, 'circle-hub-client.local-tools')
  if (url.length === 0) {
    ctx.logger.error('circle-hub-client: 未配置 url，插件保持未连接；请在设置里填入 Hub 的 MCP 端点（例如 http://127.0.0.1:<端口>/mcp）')
    return
  }
  const token = resolveToken(config)
  if (token.length === 0) {
    ctx.logger.error('circle-hub-client: 没有 Bearer 令牌；请在设置里填 token，或设置 tokenEnv 指向的环境变量')
    return
  }

  let disposers = new Map<string, () => void>()
  let instructions = ''
  const dropTools = (): void => {
    for (const dispose of disposers.values()) dispose()
    disposers = new Map()
  }

  const connection = new HubConnection({
    url,
    token,
    reconnect: config.reconnect,
    maxInstructionBytes: MAX_INSTRUCTION_BYTES,
    events: {
      log: (message) => ctx.logger.info(message),
      onConnected: async ({ client, tools, instructions: text, serverInfo }) => {
        instructions = text
        const next = registerHubTools(
          {
            ctx,
            serverName: SERVER_NAME,
            uploadMaxBytes: config.uploadMaxBytes,
            timeoutOf: (rawName) => config.toolTimeoutOverrides[rawName] ?? config.toolCallTimeoutMs,
            call: async (tool, args, execution) =>
              await client.callTool(
                { name: tool.name, arguments: args },
                {
                  signal: execution.signal,
                  timeout: config.toolTimeoutOverrides[tool.name] ?? config.toolCallTimeoutMs,
                  toolDefinition: tool,
                },
              ),
          },
          tools,
        )
        dropTools()
        disposers = next
        const version = serverInfo?.version === undefined ? '' : ` ${serverInfo.version}`
        ctx.logger.info(`circle-hub-client: 已连接 ${serverInfo?.name ?? 'Hub'}${version}，注册 ${tools.length} 个工具`)
      },
      onExhausted: () => {
        dropTools()
      },
    },
  })

  ctx.effect(
    () => () => {
      dropTools()
      void connection.dispose()
    },
    'circle-hub-client.lifecycle',
  )

  if (config.injectInstructions) {
    ctx.inject(['systemPrompt'], (inner) => {
      const systemPrompt = (inner as unknown as { systemPrompt: SystemPromptService }).systemPrompt
      systemPrompt.section({
        name: `mcp:${SERVER_NAME}`,
        order: systemPrompt.getSectionOrder('MCP_SERVERS'),
        interpolate: false,
        text: () =>
          instructions.length === 0 ? '' : `### MCP server: ${SERVER_NAME}\n\n${instructions}`,
      })
    })
  }

  const outcome = await connection.start()
  if (!outcome.ok && config.failOnStartupError) {
    throw new Error('circle-hub-client: 初次连接或工具同步失败', { cause: outcome.error })
  }
}
