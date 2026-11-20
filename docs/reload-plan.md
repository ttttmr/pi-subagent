# Reload：纯数据交接，保留子 Agent 并向整棵树传播

状态：**已实施**。基于 `1160336` 与 Pi 1.5.2；macOS 上验证，Linux 未实测。

## 目标与结果

- 根会话 reload 时不停止子 Agent；reload 完成后，每个活着的子 Agent 在自己的进程里也 reload 一次。
- reload 后不保留任何旧代码对象：旧代清理自己创建的全部对象，新代用新代码重建一切；跨 reload 只传数据——session 里已持久化的状态，加一份内存中的纯数据交接记录。
- 退出（`quit`）、`new`、`resume`、`fork` 保持原样：停止整棵子树。
- 根扩展提供 `/reload-runtime`，取代已删除的全局扩展 `~/.pi/agent/extensions/reload-runtime.ts`。协调逻辑只看 `reason: "reload"`，因此 TUI 的 `/reload`、其他扩展的 `ctx.reload()`、inspector 注入同样生效。

## 非目标

- 不中断正在运行的轮次：根只在空闲时 reload（Pi 的限制），子 Agent 等自己当前轮次结束。
- 不提供“Agent 通过工具 reload 自己”，也不提供 `agent_reload` 工具。
- 不支持 Windows：FIFO 依赖 POSIX（bridge 本来就用 Unix socket）；Windows 上子进程退回匿名管道，reload 退回停止子树。

## 设计

### 1. RPC stdio 用 FIFO（`src/rpc/client.ts`）

每个子 Agent 在根私有目录 `<tmp>/pi-subagent/<rootSessionId>.fifo/`（`0700`）下有 `<connectionId>.rpc-in/.rpc-out`。

- 启动时根以 `O_RDWR` 打开两个 FIFO 交给子进程作 stdin/stdout，随后关闭自己的这两份 fd。子进程同时持有两端：stdin 永不 EOF；无人读时 stdout 只阻塞（Pi 遵守背压）。stderr 写到 `<childSessionFile>.stderr.log`。
- 根这一代的读端（`O_RDONLY|O_NONBLOCK`）和写端（`O_WRONLY|O_NONBLOCK`）都包成 `net.Socket`，写端因此有背压，可写超过管道缓冲区的大帧。
- `detach()` 交出写端的已排队数据后关闭两端，返回 `{ pid, processIdentity, fifoIn, fifoOut, stdoutRemainder }`；`RpcClient.attach(record)` 校验启动身份后按路径重新打开，先拼回半行。
- 退出检测：启动它的那一代用 `ChildProcess` 的 `exit` 拿退出码；接入的一代用 signal-0 轮询（每 25 次再核对启动身份），退出码记为 `null`。macOS 上读 FIFO 拿不到 EOF，所以退出后等 stdout 静默 50 ms（上限 1 s）再发 `rpc_exit`，保证退出前的输出先送达。
- 父进程死亡不再让子进程收到 EOF，改由 `ParentWatchdog` 与 bridge 断开检测（实测父进程被 SIGKILL 后约 200 ms 退出）。
- 关闭：`close_request` 不变；原 stdin EOF 兜底改为等待 `min(2s, timeout/2)` 后核对身份发 `SIGTERM`，仍未退出则返回未确认（沿用 `PI_SUBAGENT_CLOSE_TIMEOUT`），不发 `SIGKILL`。
- 根正常启动时清空自己的 FIFO 目录（只有 owner 锁持有者用它，里面必然是上次异常结束的残留），reload 启动时只保留交接来的；正常关闭时删除整个目录。测试与脚本驱动根进程时仍用匿名管道。

### 2. bridge 可重连（`src/bridge/`）

- 凭证 `{ connectionId, secret }` 在子进程生命周期内可复用，同一时刻只允许一条活动连接；进程退出、关闭或启动失败时吊销（`cancelAgentConnection`）。
- hello 携带 `protocol`（`BRIDGE_PROTOCOL_VERSION`），不一致时 `BRIDGE_PROTOCOL_MISMATCH` 拒绝；该子 Agent 随后退出，下次唤醒用新代码启动。新增帧类型时必须提升版本。
- 两种握手帧由传输层自己处理，不进入消息处理函数：
  - **根 reload**：根广播 `parent_reloading`，子 Agent 回 `parent_reloading_ack` 后把出站帧排队；ack 之前发出的帧照常到达旧根。之后 socket 关闭时，只要父进程身份仍在，子 Agent 退避重连（50→500 ms，宽限 30 s），成功后按序补发；否则按原逻辑判定父进程丢失。
  - **子 Agent reload**：子 Agent 发 `reloading`，根回 `reloading_ack` 并开始为它排队（ack 之前根发的帧子 Agent 都已读到）；子 Agent 断开、重连后根补发。取消时子 Agent 发 `reload_cancelled`，根把队列发回原 socket。重连迟于宽限期才报告断开。
- 排队上限 1000 帧；排队期间 `isAgentConnected` 视为可达，`sendToAgent` 入队。

### 3. 根 reload（`src/extension.ts`、`src/core/manager.ts`、`src/native/reload-handoff.ts`）

**`session_shutdown(reason: "reload")`（旧代）**

1. 只读 fork、无 session 文件、manager 不健康时走普通 shutdown。
2. `announceParentReload()`；停止接收 peer；等在飞桥接请求处理完（上限 `READ_CONFIRM_TIMEOUT_MS + 3s`，因为一次转发可能在等已读确认）。
3. `manager.handoff(root)`：任何后代在 starting/closing、有未完成的启停操作、或是带 runtime 的 unknown，或 runtime 不能 detach，就整体拒绝、什么都不改，退回普通 shutdown（停止子树）。否则逐个 `runtime.detach()`，得到 `{ agentId, connectionId, secret, rpc, pendingTurnError? }`（`pendingTurnError` 是 `agent_end` 已到、`agent_settled` 未到时缓冲的模型错误）。中途失败则按身份 SIGTERM 已交出的子进程，再走普通 shutdown。
4. 记录按 root session ID 存入 `globalThis[Symbol.for("pi-subagents.reload-handoff")]`，只在内存里（含 bridge 密钥，不能进 session）。兜底定时器 10 秒：无人取走就按身份 SIGTERM 并删除 FIFO；定时器以原始数字 id 保存，新代无需旧对象即可取消。
5. 走 `shutdown({ suspend: false })`：释放 UI、bridge、owner 锁、manager 等，不停止子进程、不删 FIFO 目录。

**`session_start(reason: "reload")`（新代）**

1. 立即取走并删除与当前 root session ID 匹配的记录；后续任何不接管的路径（子会话被直接打开、只读 fork、无 session 文件、bridge 路径不符、启动异常）都按身份结束这些子进程。
2. 获取 owner 锁；新建 bridge 并先登记凭证（排队等重连）；清理 FIFO 目录中不属于交接的文件。
3. `new AgentManager(..., { liveAgentIds })`：`StateCore.restore` 让这些 Agent 保持 open、活动状态与 `lastObservation`，发往它们的 accepted 消息不降级为 unknown。
4. 注册桥接处理函数后，`manager.adopt()` 对每个 Agent 新建 runtime 并 `attach()`：同步部分（订阅 bridge、`RpcClient.attach`、订阅 RPC）在 `bridge.listen()` 之前完成，所以子 Agent 一连上来补发的帧不会漏；`awaitingRead` 是发往它的 accepted 消息，交接后到达的已读确认照常生效。随后 `get_state` 校验 pid、会话与名称。attach 失败：关闭 runtime、标记 stopped(unknown)，下次唤醒用新代码启动。
5. 传播：对每个 attach 成功的 Agent 调 `requestReload()`——先 `get_commands` 确认有 `/pi-subagent-reload`（否则 prompt 会作为普通文本发给模型），再经 RPC `prompt` 发送；扩展命令即使在运行中也立即执行，返回 `handled`。

### 4. 子 Agent reload（`src/child-extension.ts`）

`/pi-subagent-reload` 的处理函数立即返回，后台执行：等空闲 → 等 bridge 重连完成（请求紧跟在根 reload 之后）→ `reloading` 握手 → 再次等空闲（ack 之前到达的帧可能开启了一轮）→ `ctx.reload()`（遇到 `Wait for…` 最多重试 5 次）。失败时 `reload_cancelled` 并用前缀为 `PI_SUBAGENT_RELOAD_FAILED:` 的 notify 上报，根把它记为 runtime fault，该 Agent 继续以旧扩展运行。旧实例在 `session_shutdown` 中照常关闭 bridge；新实例从环境变量读同一凭证重连，根补发排队帧。RPC stdio 不受影响，因为进程没变。孙子 Agent 也由根持有，传播不需要逐层转发。

## reload 之后哪些是新代码

全部是新代码：根这边的 bridge、RPC client、runtime、manager、工具、UI 由新模块重建；子 Agent 传播后各自重建。跨 reload 保留的只有子进程本身、FIFO 和 socket 路径、凭证、session 里的状态。与 Pi 自身 reload 一样，子进程的 CLI 参数（模型、system prompt 文件）不会变；需要时用 `agent_config` 或关闭再恢复该 Agent。

## 已知边界

- 升级到本版本后的第一次 reload：之前启动的子进程用匿名管道，无法 detach，本次整体退回停止子树。
- 根进程被 SIGKILL 时 FIFO 留在它的私有目录里，直到同一 root session 下次启动时清理；从不再打开的 root 会留下零字节 FIFO（与现有 `.sock` 残留一致）。
- 子 Agent 自身 reload 失败只上报 runtime fault，不重试。
- 交接窗口里根 MessageBox 中尚未投递的条目沿用 reload 时丢弃的现有行为（根只在空闲时 reload，通常为空）。

## 验证

- `test/rpc-fifo.test.ts`：FIFO 启动、3 MB 帧、dialog 取消、退出前输出先送达、两次 detach/attach（含 400 ms 空窗）无丢失无重复、半行拼接、拒绝已退出进程、接入后轮询检测退出、SIGTERM 兜底、启动失败。
- `test/bridge-reload.test.ts`：凭证复用与单连接、协议版本、子 Agent reload 排队与按序补发、宽限期到期报告一次、取消释放队列、根 reload 排队与重连、父进程已死或未宣布的断开为最终断开。
- `test/reload-handoff.test.ts`：`restore({ liveAgentIds })`、`handoff` 全有或全无且不关闭进程、`adopt` 成功与失败、兜底定时器按身份结束子进程、runtime detach/attach 往返（凭证、未读消息的已读确认、跨 reload 的 turn error）、残留 FIFO 清理、reload 失败与缺少命令的 runtime fault。
- `test/reload-e2e.test.ts`（真实 Pi 进程，无真实模型调用）：
  - 两个子 Agent，根 reload 两次：根与子进程 pid 不变，每个子 Agent 在原进程中 reload，FIFO 保留，reload 后 `agent_config` 与 `agent_close` 正常，退出时子进程全部结束。
  - 子 Agent 用本地慢速 OpenAI 兼容模型流式回复时根 reload：该轮未中断、未重跑、完整写入历史；子 Agent 在轮次结束后才 reload；空窗期事件回放后 activity 回到 idle，无 runtime fault。
- 全量测试 509 个，508 通过；唯一失败的 `read-only fork lists compatible profiles…` 在改动前即失败（读到本机额外的 profile）。
