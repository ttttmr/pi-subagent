# Reload：纯数据交接，保留子 Agent 并向整棵树传播

状态：**实施中**。第 1 步（FIFO stdio）已完成，其余未实现。基于 `1160336` 与 Pi 1.5.2。

## 目标

- 根会话 reload 时，不停止子 Agent。reload 完成后，每个活着的子 Agent 也 reload 一次。
- **reload 后不保留任何旧代码对象。** 与 Pi 自己的 reload 预期一致：旧实例清理掉自己的全部对象，新实例用新代码重建一切。跨 reload 只传递数据：session 里已持久化的状态，加上一份内存中的纯数据交接记录。
- 退出（`quit`）、`new`、`resume`、`fork` 保持现状：停止整棵子树。
- 提供 `/reload-runtime` 入口，取代已删除的 `~/.pi/agent/extensions/reload-runtime.ts`。

## 非目标

- 不中断正在运行的轮次。reload 一律等目标空闲后执行。
- 不提供“Agent 通过工具 reload 自己”，也不提供 v1 的 `agent_reload` 工具。
- 不支持 Windows：FIFO 依赖 POSIX，bridge 本来也用 Unix socket。

## 为什么现在做不到纯数据

根与子进程之间有两条通道，都绑在进程内对象上：

1. **RPC stdio。** 子进程以 `pi --mode rpc` 运行，stdin/stdout 是 `spawn` 创建的匿名管道，只能通过 `ChildProcess` 的流对象访问。Pi 的 RPC 模式在 stdin EOF 时退出（`rpc-mode.js` 的 `onInputEnd`）；stdout 必须有人读（Pi 遵守背压）；dialog（`select/confirm/input/editor`）需要从 stdin 应答，当前由 `RpcClient` 自动取消（`src/rpc/client.ts:148`）。
2. **bridge 连接。** 子进程一断线就判定父进程丢失并退出（`src/child-extension.ts:99`）；连接凭证只能用一次（`src/bridge/server.ts:174`），无法重连。

## 设计

### 1. RPC stdio 改用 FIFO，按路径重新接入

每个子 Agent 在私有目录（`0700`，与 bridge socket 同目录）下建两个 FIFO：`<agentId>.in` 和 `<agentId>.out`。

- 启动时，根以 `O_RDWR` 打开两个 FIFO，作为子进程的 stdin/stdout 传入 `spawn`，随后立即关闭自己的这两份 fd。子进程对两个 FIFO 都同时持有读端和写端，所以：stdin 永远不会 EOF；没有读者时 stdout 写入也不会 EPIPE，缓冲区满了只会阻塞（背压，等同于短暂停顿）。
- 根以 `O_RDONLY|O_NONBLOCK` 打开 `.out` 读事件（`net.Socket({ fd })`），以 `O_WRONLY|O_NONBLOCK` 打开 `.in` 写命令。这两份 fd 属于“当前这一代”的 `RpcClient`，reload 时关闭，新一代按路径重新打开。
- stderr 重定向到 `<childSessionFile>.stderr.log`。
- 已验证（macOS，Node 24）：读写两端都关闭约 600 ms 后子进程仍存活，重新打开后数据从断点继续，没有丢行。
- **半行处理**：旧一代关闭前，把解码器里尚未成行的剩余字节放进交接记录，新一代先把它拼回去再继续解码。
- **退出检测**：macOS 上通过 `net.Socket` 读 FIFO 拿不到 EOF（已验证）。改用 bridge 断开 + 进程身份轮询（`getProcessIdentity`，pid 加启动时间，防 pid 复用）。当前这一代如果是 spawn 的那一代，仍然用 `ChildProcess` 的 `exit` 拿退出码；reload 后接入的这一代退出码记为 `null`。
- **父进程死亡**：stdin 不再随根进程退出而 EOF，改由现有的 `ParentWatchdog`（100 ms 轮询）和 bridge 断线判断负责。
- **关闭**：`close_request` 保持不变。原来的 stdin EOF 兜底改成：等待 `min(2s, timeout/2)`，仍未退出则校验进程身份后 `SIGTERM`；到超时仍未退出就返回未确认，沿用现有的 `PI_SUBAGENT_CLOSE_TIMEOUT` 语义，不发 `SIGKILL`。

RPC 协议本身（命令、事件、dialog 自动取消）保持不变，`NativeProcessRuntime` 的事件映射逻辑基本不用改。

### 2. bridge 支持重连

- 凭证 `{ connectionId, secret }` 从“一次性”改为“在该子进程生命周期内可复用”，同一时刻仍只允许一条活动连接。凭证已在子进程的环境变量里，子进程自身 reload 后仍然可用；根这边通过交接记录保留。
- hello 增加 `protocol` 版本号。不一致时根拒绝连接（`BRIDGE_PROTOCOL_MISMATCH`），该 Agent 按退出处理，下次唤醒时用新代码重启。
- **子进程侧断线**：如果父进程身份仍然存活，进入重连：退避重试（50 ms 起，上限 500 ms），宽限期 30 秒；父进程不在了，或者宽限期到期，按原逻辑退出。断线期间要发往根的帧（`delivered`、`message`、`child_action` 等）进入出站队列，重连后按序发出；队列有上限，超出则当前工具调用报错。
- **根侧断线**：如果子进程先发了 `reloading`，或者交接记录里标为待重连，就等待重连，不报故障；超过宽限期仍未重连，就检查进程身份：已退出则标记 `stopped`，还活着则报 runtime fault 并关闭它。其他断线保持现有行为。

### 3. 根 reload 流程

**`session_shutdown(reason: "reload")`**（旧代码）：

1. 只有可写的根（非 fork、有 session 文件、manager 正常，且所有活着的子 Agent 都由支持重连的版本启动）才走交接，否则走现有的退出清理。
2. 停止接收新请求：bridge 上新到的 `child_action`/`child_create`/`message` 回复可重试的错误 `PI_SUBAGENT_PARENT_RELOADING`；peer 请求回复 `PEER_SHUTTING_DOWN`。在途请求最多等 2 秒处理完并回复。
3. 生成交接记录（纯 JSON）：
   ```json
   { "protocol": 1, "rootSessionId": "...", "createdAt": "...",
     "agents": [{ "agentId": "...", "pid": 123, "processIdentity": "...",
                  "connectionId": "...", "secret": "...",
                  "fifoIn": "...", "fifoOut": "...", "stdoutRemainder": "<base64>" }] }
   ```
   存入 `globalThis[Symbol.for("pi-subagents.reload-handoff")]`，按 root session ID 存放。只存在内存里：里面有 bridge 密钥，不能写进 session。
4. 用旧代码完成自己的清理：关闭 bridge server 和所有 socket、关闭 FIFO 读写端、摘掉 `ChildProcess` 监听、`manager.dispose()`、释放 owner 锁、释放 UI。**不调用 `suspend`，不关闭子进程。**
5. 兜底：10 秒内没有被接管，说明 reload 在 shutdown 之后失败了。这时只用记录里的数据清理：对每个 pid 校验身份后 `SIGTERM`，删除 FIFO。这里需要一个与模块无关的定时器，因此兜底函数用 `globalThis` 上的数据和 Node 内置 API 实现。

**`session_start(reason: "reload")`**（新代码）：

1. 取出并**立即删除**与当前 root session ID 匹配的交接记录，取消兜底。没有匹配则正常启动。
2. 重新获取 owner 锁，在同一路径上 `listen` bridge，把记录里每个 Agent 的凭证登记为待重连。
3. 新建 `AgentManager`。`StateCore.restore()` 增加 `liveAgentIds` 参数：这些 Agent 保持 `open` 和 `lastObservation`，`activity` 先置为 `unknown`；发往它们的 `accepted` 消息不降级为 `unknown`。
4. 对每个 Agent 用 `NativeProcessRuntime.attach(record)`（新增）建 runtime：按路径打开 FIFO、拼回半行、绑定 bridge 凭证。接着发一次 `get_state` 校验 pid、session 文件和名称，并取回当前的 activity。
5. 子进程重连后，向它发 bridge 帧 `reload_request`（见下节）。

### 4. 传播：子 Agent reload

- `child-extension.ts` 注册 `/pi-subagent-reload`，处理函数是 `await ctx.waitForIdle(); await ctx.reload();`。
- 收到 `reload_request` 时：空闲则立即 `pi.sendUserMessage("/pi-subagent-reload", { expandPromptTemplates: true })`；忙则等 `agent_settled` 再发。正在运行的轮次不会被打断。
- 子进程旧实例在 `session_shutdown(reason: "reload")` 时先发 `reloading`，再关闭 BridgeClient、停止 `ParentWatchdog`。新实例从环境变量读凭证，重连。RPC stdio 不受影响，因为 Pi 进程没变。
- 根直接向所有活着的 Agent 发 `reload_request`，包括孙子：整棵树的进程都由根持有，不需要逐层转发。
- 子 Agent 自身 reload 出错时会通过 `notify` 报错，根把它记为 runtime fault；该 Agent 继续以旧扩展运行。

### 5. 入口

| 入口 | 位置 | 行为 |
|---|---|---|
| `/reload-runtime` | 根扩展 | 用户在 T3 或 TUI 中触发：`waitForIdle()` 后 `ctx.reload()` |
| TUI 内置 `/reload`、其他扩展的 `ctx.reload()`、inspector 注入 | — | 同样产生 `reason: "reload"`，交接与传播不依赖入口 |
| `/pi-subagent-reload` | `child-extension.ts` | 仅由 `reload_request` 触发 |

## reload 之后哪些是新代码

全部是新代码。根这边的 bridge、RPC client、runtime、manager、工具、UI 都由新模块重建；子 Agent 在传播后各自重建。跨 reload 保留的只有：子进程本身、FIFO 和 socket 路径、凭证、session 里的状态。与 Pi 自身 reload 一样，子进程的 CLI 参数（模型、system prompt 文件）不会变；需要变更时用 `agent_config` 或重启该 Agent。

## 失败与竞态

- **交接窗口里子进程的输出**：留在 FIFO 缓冲区里，新一代接入后读取；缓冲区满时子进程暂停。
- **交接窗口里子进程发来的 bridge 帧**：子进程断线期间进入出站队列，重连后发出。旧根在关闭前对新请求回复 `PARENT_RELOADING`，在途请求处理完再关，因此不会出现“根已执行、回复丢失”的情况。
- **交接窗口里子进程退出**：新一代接入时 `get_state` 失败、身份校验失败或宽限期内未重连，标记为 `stopped`。
- **同一进程里有多个 session**（`/new`、`/resume`、SDK 宿主）：记录按 root session ID 匹配，一次性取走；`new/resume/fork` 不产生交接记录。
- **旧版本启动的子进程**（匿名管道、一次性凭证）：无法交接。只要树里有这种子进程，本次 reload 就整体退回到现有的退出清理，下次唤醒时用新代码启动。这只在升级后的第一次 reload 发生。
- **FIFO 残留**：Agent 关闭、退出或兜底清理时删除；根启动时清理不属于任何活动 Agent 的 FIFO。

## 测试计划

确定性测试：

1. `session_shutdown(reload)` 不关闭子进程，生成的交接记录可以 `JSON.stringify` 往返；`session_start(reload)` 后由新 runtime 接管，Agent 保持 `open`。
2. `quit/new/resume/fork` 仍停止整棵子树（回归）。
3. FIFO 接入：半行剩余字节拼接正确，交接窗口内的事件不丢、按序到达。
4. bridge 重连：凭证可复用、只允许一条活动连接、协议版本不一致时拒绝；子进程断线期间出站队列在重连后按序发出。
5. 兜底到期：只凭数据关闭子进程并删除 FIFO。
6. `restore({ liveAgentIds })` 保留 `open` 和 `accepted`，未列出的 Agent 仍降级。
7. 传播：每个活着的 Agent 收到一次 `reload_request`；忙的 Agent 在 `agent_settled` 后才 reload。
8. 退出检测：reload 后接入的子进程退出时，通过 bridge 断开和身份轮询标记为 `stopped`。

真实验证（`scripts/actual-reload-check.mjs`）：起一个 RPC 根，创建子 Agent 和孙子 Agent，在子 Agent 运行中向根发 `/reload-runtime`。确认：子孙进程 PID 不变；子 Agent 那一轮跑完后各自 reload 一次；之后 `agent_send` 往返、`agent_interrupt`、`agent_close` 都正常。最后发 quit，确认所有子进程退出、FIFO 被删除。

## 实施顺序

1. ✅ FIFO stdio：`RpcClient` 改为基于 FIFO 的 spawn 与 `attach`，关闭改为身份校验加信号；身份轮询检测退出。FIFO 以 connectionId 命名；Windows 退回匿名管道。测试：`test/rpc-fifo.test.ts`；真实 Pi 子进程验证了父进程被 SIGKILL 后约 200 ms 自行退出。待办：根进程被强杀时 FIFO 会残留，在第 3 步的启动清理里处理。
2. bridge 重连：可复用凭证、协议版本、子进程侧重连与出站队列、根侧宽限期。
3. 根交接：交接记录、`restore({ liveAgentIds })`、`NativeProcessRuntime.attach`、兜底、`/reload-runtime`。
4. 传播：`reload_request`、子进程侧 `/pi-subagent-reload` 与 `reloading` 通知。
5. 测试、真实验证脚本，更新 `docs/design.md` 和 README 里的生命周期说明。
