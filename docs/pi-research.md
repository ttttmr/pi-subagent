# Pi 接口调研

调研基线： `@earendil-works/pi-coding-agent` **0.85.1**。以下是已阅读文档/源码得到的能力，不是本插件实测结果。未运行新模型探针、未安装依赖、未修改 Pi。

## 1. 已阅读资料

官方仓库：[earendil-works/pi-mono](https://github.com/earendil-works/pi-mono)。下列相对路径均相对其 `packages/coding-agent/`；本次核对的是安装包内对应文件，线上 main 可能变化。

| 资料 | 本次阅读范围 | 与设计相关的结论 |
|---|---|---|
| `README.md` | 全文 | Pi 明确将 sub-agents 留给扩展；支持 SDK、RPC 和包分发 |
| `docs/extensions.md` | 全文 | 工具、事件、消息注入、session 生命周期、自定义记录；factory 不应启动后台资源 |
| `docs/sdk.md` | 全文 | createAgentSession、ModelRuntime、SessionManager、ResourceLoader、队列/取消/事件 |
| `docs/rpc.md` | 全文 | 常驻进程协议、请求 ID、流事件、queue/abort/get_state/get_entries |
| `docs/packages.md` | 全文 | 独立 npm/git/local package，pi manifest；无需放入业务仓库 |
| `examples/extensions/subagent/README.md` | 全文 | 官方子 Agent 示例的独立进程、并行/链式任务、模型继承和信任边界 |
| `examples/extensions/subagent/index.ts` | 定点检索启动/参数/退出位置 | 当前示例使用 `--mode json -p --no-session`，不是长期交互会话 |
| `examples/sdk/01-minimal.ts` | 全文 | create/subscribe/prompt/dispose 最小结构；具体成员仍以版本 API 为准 |

安装包基目录通过 `getDocsPath()` / `getExamplesPath()` 或当前 Pi 安装定位；不把某台机器的绝对安装路径写进产品运行逻辑。

实现前还需按所选路线完整阅读相关 `docs/session-format.md`、`docs/environment-variables.md`、SDK 资源/会话示例及对应公开类型。涉及自定义 TUI 时再读 `docs/tui.md`；初稿不定义自绘 UI。不遍历与当前设计无关的全部文档。

## 2. 可以直接利用的能力

### 扩展入口

`pi.registerTool()` 暴露模型工具；`pi.sendMessage()` 可以注入有自定义来源的消息并触发处理。优先使用可识别来源的 custom message，而不是把所有子 Agent 输出伪装成用户输入。

`session_start` / `session_shutdown` 支持资源生命周期。`/reload` 与会话替换会使旧实例的上下文失效，不能保留旧 `pi`/ctx 闭包继续投递。启动工厂可能用于不运行会话的命令，因此后台资源不能在 factory 中无条件创建。

### SDK 会话

`createAgentSession()` 支持 cwd、model、thinkingLevel、tools/customTools、resourceLoader、sessionManager 等输入。`ModelRuntime` 可利用已有鉴权，`SessionManager` 能创建和重开持久会话。

`session.prompt()` 等待接受的运行完成，`preflightResult(true)` 仅表示被接受/排队/处理；不能代表业务成功。`steer()` 和 `followUp()` 有不同投递时机，运行中 prompt 必须明确队列方式。

`agent_end` 是低层运行结束；`agent_settled` 才表示 Pi 没有自动重试、压缩重试或排队续跑。两者都不能独立证明项目任务成功。

### RPC

RPC 是 LF 分隔 JSONL，不能用会把 Unicode 分隔符当换行的读取器。请求 ID 用于关联命令回执，异步 agent 事件并不普遍携带同一个请求 ID，因此插件仍需任务关联层。

RPC 已有模型/推理强度设置、prompt/steer/follow_up、abort、get_state、会话恢复等能力。`abort` 前后的排队消息尤其重要：文档说明保留队列时 abort 之后仍可能续跑，必须在取消语义中处理。

RPC 的 `success: true` 不是消息持久投递确认，也不是任务完成；不能把 RPC 自身当作完整 Agent 消息服务。

### 包分发

通过 package.json 的 `pi.extensions` 声明扩展入口。独立仓库可作为本地包开发，之后选择 npm 或 Git 分发。当前未创建虚假的可安装入口，也未修改全局 settings。

## 3. 官方 subagent 示例为什么不能原样使用

它已经说明“独立上下文 + 创建进程 + 聚合输出”是可行的起点，不需要从底层 LLM 协议重写。

但本次所需的差异是：

- 同一个 Agent 持续存在，多轮任务复用；示例每次走一次性 print/JSON、no-session。
- Agent 双向主动发消息、提出问题、后台结果通知，而不只是一个工具调用等待最终输出。
- 三层协作中创建下游不能改变上游通信能力。
- 持久消息 ID、明确接受/投递/回应阶段、进程重启代次和恢复策略。

因此应该借鉴其模型配置、工具范围、输出展示和进程控制经验，但不把一次性 chain 模式包装成长期协作能力。该示例的工具 allowlist 也不等于沙箱。

## 4. 尚不能从文档推导的结论

- 当前实际 Pi 安装与发布后的包，是否都能稳定加载 SDK worker 及其 peer dependencies。
- 队列消息在压缩、重载、切换会话时的精确持久边界。
- SDK 取消能否覆盖所有已启动工具/后代进程，以及本插件自己的控制消息如何避免被阻塞。
- 多进程共享用户鉴权时的并发刷新行为；需要测试，不能复制认证文件规避。
- 多层并发时消息注入、结果确认、父会话异步通知是否稳定。

这些需要[验证计划](roadmap.md)中的实际实验。文档支持可行方向，不等于产品已经具备可靠通信保证。
