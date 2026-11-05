// A minimal cordis context for plugin tests: it implements the
// services apply() touches (tools registration, logger, effect, inject) and
// records what happened, so tests assert the plugin's behavior without the
// harness.
export interface RegisteredTool {
  name: string
  execute: (args: Record<string, unknown>, exec: unknown) => Promise<unknown>
}

export interface FakeSection {
  name: string
  order: number
  interpolate: boolean
  text: () => string
}

export interface FakeContext {
  ctx: Record<string, unknown>
  registered: Map<string, RegisteredTool>
  logs: string[]
  sections: FakeSection[]
  dispose: () => void
}

export function fakeContext(): FakeContext {
  const registered = new Map<string, RegisteredTool>()
  const owned = new Map<string, () => void>()
  const disposers: Array<() => void> = []
  const logs: string[] = []
  const sections: FakeSection[] = []
  const ctx = {
    tools: {
      register(definition: RegisteredTool) {
        const drop = (): void => {
          owned.delete(definition.name)
          registered.delete(definition.name)
        }
        owned.set(definition.name, drop)
        registered.set(definition.name, definition)
        return drop
      },
    },
    logger: {
      info: (message: string) => logs.push(message),
      error: (message: string) => logs.push(message),
    },
    effect(callback: () => () => void): () => void {
      const disposer = callback()
      disposers.push(disposer)
      return disposer
    },
    inject(_services: string[], callback: (inner: unknown) => void): void {
      callback({
        systemPrompt: {
          section: (options: FakeSection) => sections.push(options),
          getSectionOrder: () => 12,
        },
      })
    },
  }
  return {
    ctx,
    registered,
    logs,
    sections,
    dispose: () => {
      for (const disposer of disposers) disposer()
    },
  }
}
