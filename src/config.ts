// The plugin configuration. Fields marked with the secret role are redacted by
// the Settings form and never cross a wire boundary; the token itself is read
// from the environment when `tokenEnv` is set, so it need not be stored here.
import z from '@deepseek-ai/schemastery'

/** The MCP server namespace: public tool names are mcp__circle-hub__<rawName>. */
export const SERVER_NAME = 'circle-hub'

/** Byte cap of one upload, the Hub's own source cap (16 MiB). */
export const DEFAULT_UPLOAD_MAX_BYTES = 16 * 1024 * 1024

/** Per-call timeout default; the Hub re-runs pack checks, so the default is raised for two tools. */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000
export const DEFAULT_TOOL_TIMEOUT_OVERRIDES: Record<string, number> = {
  start_run: 300_000,
  submit_result: 300_000,
}

const Reconnect = z.object({
  enabled: z.boolean().default(true),
  initialDelayMs: z.number().step(1).min(1).default(500),
  maxDelayMs: z.number().step(1).min(1).default(30_000),
  maxAttempts: z.number().step(1).min(1).default(10),
})

export const Config = z.object({
  /** Hub MCP endpoint, for example http://127.0.0.1:<port>/mcp. Empty keeps the plugin loaded but unconnected. */
  url: z.string().default('').volatile().description('Hub MCP 端点，例如 http://127.0.0.1:<端口>/mcp'),
  /** Bearer token. Prefer tokenEnv so the value stays out of the profile file. */
  token: z.string().role('secret').default('').volatile().description('Hub 的 Bearer 令牌；优先用 tokenEnv 提供'),
  /** Name of the environment variable that holds the Bearer token; read at connect time. */
  tokenEnv: z.string().default('').volatile().description('保存 Bearer 令牌的环境变量名'),
  /** Timeout of one tools/call or list request, in milliseconds. */
  toolCallTimeoutMs: z.number().step(1).min(1).default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
  /** Per-tool timeout overrides, keyed by the Hub's raw tool name. */
  toolTimeoutOverrides: z.dict(z.number().step(1).min(1)).default(DEFAULT_TOOL_TIMEOUT_OVERRIDES),
  /** Reconnect policy after a lost connection; mirrors dsh-mcp-client semantics. */
  reconnect: Reconnect,
  /** When true, a failed initial connection rejects plugin activation. */
  failOnStartupError: z.boolean().default(false),
  /** Contribute the Hub's server instructions to the system prompt. */
  injectInstructions: z.boolean().default(true),
  /** Byte cap for local files sent through upload_file. */
  uploadMaxBytes: z.number().step(1).min(1).default(DEFAULT_UPLOAD_MAX_BYTES),
  /** Presentation detail of tool results: compact or detailed. */
  presentationStyle: z.union([z.const('compact'), z.const('detailed')]).default('compact'),
  /** Where installed pack trees live: the universal Agent Skills root Circle and DSH both read. */
  skillsRoot: z.string().default('~/.agents/skills').description('本地技能安装根；Circle 与 DSH 都读 ~/.agents/skills'),
  /** Client-side local tools (hub_skill_install/list/run). Off until the owner reviews what will run. */
  localTools: z
    .object({
      enabled: z.boolean().default(false),
      timeoutMs: z.number().step(1).min(1).default(300_000),
      maxOutputBytes: z.number().step(1).min(1).default(1024 * 1024),
    })
    .description('本地工具：安装与执行发布者代码；默认关闭，审阅后再开'),
  /** Plain variables expanded from %NAME% in local-tool arguments (HUB_URL is added from url). */
  variables: z.dict(z.string()).default({}).description('本地工具展开的普通变量名与值'),
  /** Secret placeholders: %NAME% -> the value of the named environment variable; never shown. */
  secretEnv: z.dict(z.string()).default({}).description('本地工具的密钥占位符：名字 -> 保存值的环境变量名'),
})

export type HubPluginConfig = {
  url: string
  token: string
  tokenEnv: string
  toolCallTimeoutMs: number
  toolTimeoutOverrides: Record<string, number>
  reconnect: { enabled: boolean; initialDelayMs: number; maxDelayMs: number; maxAttempts: number }
  failOnStartupError: boolean
  injectInstructions: boolean
  uploadMaxBytes: number
  presentationStyle: 'compact' | 'detailed'
  skillsRoot: string
  localTools: { enabled: boolean; timeoutMs: number; maxOutputBytes: number }
  variables: Record<string, string>
  secretEnv: Record<string, string>
}

/** Read the bearer token: the secret field first, the named environment variable otherwise. */
export function resolveToken(config: HubPluginConfig): string {
  if (config.token.length > 0) return config.token
  if (config.tokenEnv.length > 0) {
    const value = process.env[config.tokenEnv]
    if (value !== undefined && value.length > 0) return value
  }
  return ''
}
