# circle-hub-dsh

DeepSeek Harness client plugin for a circle-hub deployment. It brings the deployed Hub's six MCP tools into DSH, so `DSH ↔ circle-hub` stands beside `Circle ↔ circle-hub`; **the Hub stays the only authority**: verification, sandbox, records and the knowledge tree are all server-side, and the plugin is client adaptation only. It never re-implements, caches or rewrites Hub semantics.

## Install (local)

```sh
npm install && npm run build

dsh plugin --profile circle-hub-dev add ./circle-hub-dsh
dsh --profile circle-hub-dev
```

Then open **Plugins** in the sidebar and open the `circle-hub` component row: its form edits `url`, `token` and `tokenEnv` (the token is a secret, written but never shown). Saving writes the profile and reloads the plugin. A Hub that is down does not block Harness startup: the plugin stays disconnected and recovers within its reconnect budget.

## Configuration

| Option | Default | Meaning |
|---|---|---|
| `url` | empty | The Hub MCP endpoint, for example `http://127.0.0.1:<port>/mcp`; empty keeps the plugin loaded but unconnected |
| `token` | empty | Bearer token (secret role, redacted in the Settings form) |
| `tokenEnv` | empty | Environment variable holding the token; `token` wins |
| `toolCallTimeoutMs` | 60000 | Per-call timeout |
| `toolTimeoutOverrides` | 300000 for `start_run`/`submit_result` | Per-tool override |
| `reconnect.*` | enabled / 500ms / 30s / 10 attempts | Reconnect policy; the tools are removed when the budget is spent |
| `failOnStartupError` | false | Whether a failed first connection rejects plugin activation |
| `injectInstructions` | true | Contribute the Hub's server instructions to the system prompt |
| `uploadMaxBytes` | 16 MiB | Cap for a local file sent through `upload_file` |
| `presentationStyle` | compact | Detail of result rendering |

## The six tools

`mcp__circle-hub__list_task_packs`, `upload_file`, `start_run`, `get_nodes`, `resolve_reference`, `submit_result`. The tool surface is discovered at runtime: parameters the Hub adds (personal/team spaces, sharing) pass through untouched.

The six DSH-side counterparts of Circle's generic MCP-client improvements:

1. `upload_file` accepts a local file path — the plugin reads the bytes, encodes base64 and sends them; every other argument is unchanged;
2. the token comes from a secret field or an environment variable, is sent as Bearer per request, and never reaches logs, sessions or Git;
3. per-tool timeouts (300 s for `submit_result`/`start_run` by default) with actionable errors;
4. the “next page” cursor of `get_nodes`/`start_run` is read on from the Hub's own text;
5. results are read back by their `rec:` reference through `get_nodes`; partition counts, unknown reasons and refusal codes appear exactly as the Hub states them;
6. reconnect and tool-refresh; the client never rewrites Hub answers.

## Local skills (client tools)

A pack's `tools/` are client-side code published by the pack author; the Hub only verifies and serves the original bytes. The plugin adds the client half, registered separately from the six MCP tools:

- `hub_skill_install`: takes the `<pack>@<version>` and digest from the `list_task_packs`/`start_run` answer, downloads the manifest and every file from `/local-tools`, verifies size and SHA-256, and installs into `~/.agents/skills/<pack>/` (`skillsRoot` configurable). Circle and DSH both read that root, so one install serves both. The same digest is a no-op; a different version is refused unless `replace:true`, which backs the old tree up to `.hub-skills-backup` first.
- `hub_skill_list`: lists installed packs with the version and digest they were installed from.
- `hub_skill_run`: runs a TypeScript/JavaScript script only under an installed pack's `tools/` with the current Node. `%HUB_URL%` (the Hub MCP endpoint base), `%HUB_TOKEN%` (the plugin's token) and configured `%NAME%` variables expand locally in arguments and stdin; secret values are written back as their `%NAME%` in the output. Timeout and output caps apply, and paths outside `tools/` are refused.

Local tools are off by default (`localTools.enabled: false`): published code is not sandboxed and the Hub's static scan only restricts imports, so review the pack before enabling. The token stays in the plugin and never enters model arguments, results, logs or Git. What runs locally is a preview; only the Hub's recomputation is evidence. Artifact generation reads run/result/source bytes from the Hub's `/run-export` (decision 104). macOS and Linux only.

## Verification status (2026-11-02)

- Unit tests use a stub Hub: registration, argument pass-through, upload translation, visible refusal, token never logged, reconnect. Local tools cover install, verification, replacement, path traversal, 401, 404, timeout, output limit and token redaction.
- Checked against a real Hub with synthetic fixtures: protocol negotiated `2025-11-25`, six tools and annotations match, an upload yields `src:<sha256>`, content reads back by reference, a full submission is accepted, a refused one gets a visible receipt, and the `rec:` result reference reads back.
- The same bytes uploaded through a direct MCP client and through this plugin produce the same `src:` reference.
- In a real DSH session (0.2.1-rc.5), a local-path upload, a read by reference, and two failure paths (a missing file, an unknown pack) behaved as designed.

## Known limitations

- Streamable HTTP only (the Hub's shape); stdio does not apply.
- Only the Hub's `/mcp` endpoint and token; the plugin neither manages the Hub process nor touches the keychain.
- No MCP prompt templates or resource subscriptions (the Hub uses neither).
- Protocol version is negotiated by the two SDKs (`2025-11-25` today); check again when the Hub offers a newer revision.
- The six tool schemas total about 370 KB in every model request — a Hub contract cost; slimming it is a Hub contract change.
- A local path given to `upload_file` is read and sent; use it only in sessions you trust.
- No annotation-driven approval: a tool the Hub marks `destructiveHint` does not automatically require confirmation here; configure a DSH permission preset instead. Circle asks by the annotation.\n

## Development

```sh
npm install
npx tsc --noEmit        # typecheck
npm test                # node --test "tests/**/*.test.ts"
npm run build           # emits lib/
```

`src/` is the source; `lib/` is the published build (Node does not type-strip `.ts` under `node_modules`, so the package ships compiled JavaScript). Tests use synthetic fixtures only — no real systems and no real model keys.

## License

Apache-2.0. See [LICENSE](LICENSE).
