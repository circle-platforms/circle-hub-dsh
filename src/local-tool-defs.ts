// The three client-side tools for a pack's local tools. They are not Hub MCP tools: the Hub
// still exposes exactly six. install/list/run act on the shared Agent Skills root, verify the
// pack digest before writing, and run a script only under the installed pack's tools/.
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { homedir } from 'node:os'
import {
  hubBaseUrl,
  installPack,
  listInstalled,
  LocalToolsError,
  runTool,
  type InstalledPack,
  type LocalToolsFile,
} from './local-tools.ts'
import type { HubPluginConfig } from './config.ts'

export const LOCAL_TOOL_NAMES = ['hub_skill_install', 'hub_skill_list', 'hub_skill_run'] as const

export interface LocalToolsOptions {
  url: string
  token: string
  config: HubPluginConfig
}

/** `~` and `~/…` in the configured skills root become the user's home directory. */
export function expandHome(path: string): string {
  const trimmed = path.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/')) return `${homedir()}/${trimmed.slice(2)}`
  return trimmed
}

function failure(error: unknown): never {
  if (error instanceof LocalToolsError) throw new Error(`${error.message}；${error.fix}`)
  throw error
}

function secretsOf(options: LocalToolsOptions): Record<string, string> {
  const secrets: Record<string, string> = {}
  if (options.token.length > 0) secrets.HUB_TOKEN = options.token
  for (const [name, variable] of Object.entries(options.config.secretEnv)) {
    const value = process.env[variable]
    if (value !== undefined && value.length > 0) secrets[name] = value
  }
  return secrets
}

const text = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

const filesSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: { path: { type: 'string' }, sha256: { type: 'string' }, size: { type: 'integer' } },
    additionalProperties: false,
  },
} as const

/**
 * Register the local-tool generation once. They stay registered while the Hub connection is
 * down (install/list report the connection error), and the localTools switch is checked at
 * call time so disabling it never hides the reason from the model.
 */
export function registerLocalTools(ctx: Context, options: LocalToolsOptions): () => void {
  const root = expandHome(options.config.skillsRoot)
  const disabled = (): never => {
    throw new Error('本地工具默认关闭：先在插件设置里开启 localTools 并审阅要安装/执行的包，再重试')
  }

  const install = defineTool({
    name: 'hub_skill_install',
    description:
      'Install a Hub pack\'s local tools into the shared Agent Skills root (~/.agents/skills/<pack>/), verifying the pack digest and every file byte-for-byte against /local-tools. Use after list_task_packs or start_run names the pack and its digest. No token argument: the plugin uses its own. An existing different version is refused unless replace is true; the old tree is backed up outside the skills root.',
    parameters: {
      pack: { type: 'string', description: 'Pack reference id@version, copied from the list_task_packs or start_run answer', required: true },
      digest: { type: 'string', description: 'Expected pack digest (SHA-256 of the canonical manifest); refuse when the Hub serves another' },
      replace: { type: 'boolean', description: 'Replace an installed different version, after backing it up outside the skills root' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pack: { type: 'string' },
          version: { type: 'string' },
          digest: { type: 'string' },
          directory: { type: 'string' },
          files: filesSchema,
          installed: { type: 'boolean' },
        },
      },
      render: (args, value) => text(value),
    },
    async execute(args) {
      if (!options.config.localTools.enabled) return disabled() as never
      try {
        const result: InstalledPack = await installPack({
          url: options.url,
          token: options.token,
          ref: args.pack,
          ...(args.digest !== undefined ? { digest: args.digest } : {}),
          ...(args.replace !== undefined ? { replace: args.replace } : {}),
          root,
          timeoutMs: options.config.localTools.timeoutMs,
        })
        return {
          pack: result.pack,
          version: result.version,
          digest: result.digest,
          directory: result.directory,
          files: result.files.map((file: LocalToolsFile) => ({ path: file.path, sha256: file.sha256, size: file.size })),
          installed: result.installed,
        }
      } catch (error) {
        return failure(error)
      }
    },
  })

  const list = defineTool({
    name: 'hub_skill_list',
    description: 'List the Hub packs installed under the shared Agent Skills root, with the version and digest each was installed from.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          skills: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { pack: { type: 'string' }, version: { type: 'string' }, digest: { type: 'string' }, directory: { type: 'string' } },
            },
          },
        },
      },
      render: (args, value) => text(value),
    },
    async execute() {
      try {
        return { skills: await listInstalled(root) }
      } catch (error) {
        return failure(error)
      }
    },
  })

  const run = defineTool({
    name: 'hub_skill_run',
    description:
      'Run one script under an installed pack\'s tools/ directory with the current Node. %HUB_URL% and %HUB_TOKEN% (and configured %NAME% variables) expand at execution; secret values are written back as their %NAME% in the output. This is a client preview: only the Hub\'s recomputation is evidence. Refuses paths outside tools/, times out, and caps output.',
    parameters: {
      pack: { type: 'string', description: 'Installed pack id (folder under the skills root)', required: true },
      script: { type: 'string', description: 'Script path relative to the pack, for example tools/fetch-run.ts', required: true },
      args: { type: 'array', items: { type: 'string' }, description: 'Command arguments; %NAME% placeholders expand at execution' },
      stdin: { type: 'string', description: 'Text for the script\'s standard input; %NAME% placeholders expand at execution' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          exit_code: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          truncated: { type: 'boolean' },
        },
      },
      render: (args, value) => text(value),
    },
    async execute(args) {
      if (!options.config.localTools.enabled) return disabled() as never
      try {
        return await runTool({
          root,
          pack: args.pack,
          script: args.script,
          ...(args.args !== undefined ? { args: args.args } : {}),
          ...(args.stdin !== undefined ? { stdin: args.stdin } : {}),
          variables: { HUB_URL: hubBaseUrl(options.url), ...options.config.variables },
          secrets: secretsOf(options),
          timeoutMs: options.config.localTools.timeoutMs,
          maxOutputBytes: options.config.localTools.maxOutputBytes,
        })
      } catch (error) {
        return failure(error)
      }
    },
  })

  const disposers = new Map<string, () => void>()
  for (const tool of [install, list, run]) disposers.set(tool.name, ctx.tools.register(tool))
  return () => {
    for (const dispose of disposers.values()) dispose()
  }
}
