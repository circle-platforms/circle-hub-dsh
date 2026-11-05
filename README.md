# circle-hub-dsh

circle-hub 的 DeepSeek Harness 客户端插件。它把已部署 Hub 的六个 MCP 工具接入 DSH，让 `DSH ↔ circle-hub` 的交互与 `Circle ↔ circle-hub` 平级；**Hub 仍是唯一权威**：校验、沙箱、记录、知识树都在服务端，插件只做客户端适配，不实现、不缓存、不改写任何 Hub 语义。

## 安装（本机）

```sh
# 在插件检出目录里
npm install && npm run build

# 建一个独立 profile 并安装本包（需要 DSH 的 dsh CLI）
dsh plugin --profile circle-hub-dev add ./circle-hub-dsh
dsh --profile circle-hub-dev
```

安装后打开侧边栏 **插件**，在 `circle-hub-dsh` 的组件行 `circle-hub` 上打开配置表单（字段：`url`、`token`、`tokenEnv`；令牌为 secret，只写入不回显）。改完保存即写入 profile 并重载插件。Hub 未启动不会阻断 Harness 启动：插件保持未连接，按重连预算恢复。

## 配置

| 选项 | 默认 | 说明 |
|---|---|---|
| `url` | 空 | Hub 的 MCP 端点，如 `http://127.0.0.1:<端口>/mcp`；为空时插件加载但不连接 |
| `token` | 空 | Bearer 令牌（secret 角色，表单脱敏） |
| `tokenEnv` | 空 | 保存令牌的环境变量名；`token` 优先 |
| `toolCallTimeoutMs` | 60000 | 单次工具调用超时 |
| `toolTimeoutOverrides` | `start_run`/`submit_result` 300000 | 按工具覆盖 |
| `reconnect.*` | 开启 / 500ms / 30s / 10 次 | 断线重连与预算；预算耗尽后移除工具 |
| `failOnStartupError` | false | 首次连接失败是否让插件加载失败 |
| `injectInstructions` | true | 把 Hub 的服务器指令注入系统提示 |
| `uploadMaxBytes` | 16 MiB | 本地上传文件的上限（Hub 自身的源上限） |
| `presentationStyle` | compact | 结果呈现详略 |

## 六个工具

`mcp__circle-hub__list_task_packs`、`upload_file`、`start_run`、`get_nodes`、`resolve_reference`、`submit_result`。工具面在运行时发现：Hub 新增参数（例如个人/团队知识空间、共享）会自动透传，插件不改写参数。

DSH 侧对齐 Circle 分支的六项通用客户端改进：

1. `upload_file` 接受本地文件路径：插件读字节、base64 后发送（其余参数原样）；
2. 令牌走 secret 字段或环境变量，每请求 Bearer，不进日志/会话/Git；
3. 按工具超时（`submit_result`/`start_run` 默认 300s），超时给可操作错误；
4. `get_nodes`/`start_run` 的“下一页”cursor 由模型按 Hub 文本续读；
5. 结果以 `rec:` 引用经 `get_nodes` 读回；分区计数、未知项、拒收码按 Hub 原文呈现；
6. 重连与工具集刷新；客户端不改写 Hub 返回内容。

## 本地技能（客户端工具）

任务包的 `tools/` 是包作者发布的客户端代码，Hub 只核验、下发原字节。插件补上客户端这一半，和六个 MCP 工具分开注册：

- `hub_skill_install`：按 `list_task_packs`/`start_run` 回答里的 `<包>@<版本>` 与包号，从 `/local-tools` 取清单和每个文件，核对大小与 SHA-256 后安装到 `~/.agents/skills/<包>/`（`skillsRoot` 可改）。Circle 与 DSH 都读这个目录，所以装一次两边都能用；同一包号重复安装是空操作，不同版本默认拒绝，`replace:true` 才把旧目录备份到 `.hub-skills-backup` 后替换。
- `hub_skill_list`：列出已安装的包、版本和安装时的包号。
- `hub_skill_run`：只在已安装包的 `tools/` 下运行 TypeScript/JavaScript，用当前 Node；参数和 stdin 里的 `%HUB_URL%`（Hub 的 MCP 端基址）、`%HUB_TOKEN%`（插件持有的令牌）和配置的 `%NAME%` 在本地展开，输出里的密钥值写回 `%NAME%`；有超时与输出上限，拒绝 `tools/` 之外的路径。

本地工具默认关闭（`localTools.enabled: false`）：发布者代码不是沙箱里的内容，Hub 的静态扫描只限制导入；审阅要安装/执行的包后再开。令牌只由插件持有，不进入模型参数、结果、日志或 Git。客户端跑出来的结果只是预览，算数的是 Hub 的重算核验；产物生成需要的 run/result/原件字节走 Hub 的 `/run-export`（决定 104）。支持 macOS 与 Linux。

## 验证状态（2026-11-02）

- 单元测试用桩 Hub，覆盖注册、参数透传、上传转换、拒收可见、令牌不泄露、重连；本地工具覆盖安装、校验、替换、路径穿越、401、404、超时、输出上限和令牌脱敏。
- 对真实 Hub（合成 fixture）验证过：协议协商 `2025-11-25`，六工具与注解一致，上传得到 `src:<sha256>`，按引用读取内容，完整提交被受理，未受理的提交得到可见回执，`rec:` 结果引用可读回。
- 同一份字节经直连 MCP 客户端与本插件上传，`src:` 引用相同。
- 真实 DSH 会话（0.2.1-rc.5）里，本地路径上传、按引用读取，以及缺文件和坏包两条失败路径都符合预期。

## 已知限制

- 只支持 Streamable HTTP（Hub 的既有形态）；stdio 不适用。
- 只认 Hub 的 `/mcp` 端点与令牌；不代管 Hub 进程、不接触密钥库。
- MCP prompt 模板与资源订阅不实现（Hub 不使用）。
- 协议版本由两家 SDK 协商（当前为 `2025-11-25` 回落；Hub 提供更新的协议时需要重新验证）。
- 六个工具的 schema 合计约 370KB，进入每次模型请求；这是 Hub 契约决定的成本，瘦身需走 Hub 契约流程。
- `upload_file` 收到本地路径时会读该文件并发送其字节；只在用户信任的会话里使用。
- 本地工具默认关闭；开启后安装与执行的是发布者的 Node 代码，插件不做沙箱隔离。
- 技能目录在会话开始后新增的条目，可能要下一次提示或重载才进入 Available skills。
- 未实现按 MCP 注解的审批：Hub 标记 `destructiveHint` 的工具在本插件里不会自动要求确认，需在 DSH 的权限预设里配置；Circle 会按注解强制确认。

## 开发

```sh
npm install
npx tsc --noEmit        # 类型检查
npm test                # node --test "tests/**/*.test.ts"
npm run build           # 输出 lib/
```

`src/` 是源码；`lib/` 是发布产物（Node 不允许对 `node_modules` 下的 `.ts` 做类型剥离，所以包必须带构建产物）。测试只用合成 fixture，不接真实系统、不用真实模型密钥。

## License

Apache-2.0。见 [LICENSE](LICENSE)。
