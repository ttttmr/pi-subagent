# Reload：纯数据交接，保留子 Agent 并向整棵树传播

状态：**已实施**，并按五轮独立 review 修订（见文末）。基于 `1160336` 与 Pi 1.5.2；macOS 上验证，Linux 未实测。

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
- `detach()`：先等写端已排队的数据全部写进内核（轮询 `writableLength` 归零；`drain` 只在写入越过高水位线后才发，不能当作完成通知。超时就**拒绝交接**，客户端保持原样继续负责这个进程——写了一半的命令会让下一代的第一帧变成坏帧）；然后**同步地**停止读 stdout，把尚未解码的全部字节（半行加上缓冲区里的）放进 `stdoutRemainder`，再关闭两端。之后旧代既不读也不写，期间不会有回调插进来，所以没有"旧代解码了、却没人处理"的事件。在途请求被拒绝，它们的响应留在 FIFO 里无人认领。返回 `{ pid, processIdentity, fifoIn, fifoOut, stdoutRemainder }`。
- 请求 ID 带每个客户端独有的命名空间（`rpc_<8 位随机>_<序号>`），响应还要核对 `command`：上一代请求的响应即使被新一代读到，也不会被当成新请求的结果。
- `RpcClient.attach(record)` 校验启动身份后按路径重新打开，先接好写端再解码 remainder（其中若有 dialog 请求，自动取消要能写回 stdin）；第一个监听者订阅前产生的事件先暂存，订阅时按序送出。
- 旧代交出后不留任何引用自身的东西：libuv 在进程退出前一直持有 `ChildProcess`，所以只在上面留内置的 `Function.prototype` 作为 `error` 处理函数（既不捕获客户端，也不属于本代模块），并 `unref()`。有子进程测试用 WeakRef 验证旧客户端能被回收（去掉这一点会失败）。
- 退出只凭证据确认：PID 已不存在（ESRCH），或读到了不同的启动身份；查不到身份（例如 `ps` 不可用）一律不算退出。
- 退出检测：启动它的那一代用 `ChildProcess` 的 `exit` 拿退出码；接入的一代用 signal-0 轮询（每 25 次再核对启动身份），退出码记为 `null`。macOS 上读 FIFO 拿不到 EOF，所以退出后等 stdout 静默 50 ms（上限 1 s）再发 `rpc_exit`，保证退出前的输出先送达。
- 父进程死亡不再让子进程收到 EOF，改由 `ParentWatchdog` 与 bridge 断开检测（实测父进程被 SIGKILL 后约 200 ms 退出）。
- 关闭：`close_request` 不变；原 stdin EOF 兜底改为等待 `min(2s, timeout/2)` 后核对身份发 `SIGTERM`，仍未退出则返回未确认（沿用 `PI_SUBAGENT_CLOSE_TIMEOUT`），不发 `SIGKILL`。
- `<tmp>/pi-subagent` 与每个根的 FIFO 目录在任何清理或打开之前都要校验：真实目录（不是 symlink）、属于当前用户、无 group/other 权限；`mkdir` 不会修正已有目录，所以已有目录只有通过校验才用。不安全时这个根不用 FIFO（子 Agent 用匿名管道，reload 退回停止子树）。共享目录在 peer 检查之前创建好，修复了全新 TMPDIR 上第一个根 peer 被禁用的问题。
- 根正常启动时清空自己的 FIFO 目录（只有 owner 锁持有者用它，里面必然是上次异常结束的残留），reload 启动时只保留交接来的；正常关闭时删除整个目录。测试与脚本驱动根进程时仍用匿名管道。

### 2. bridge 可重连（`src/bridge/`）

- 凭证 `{ connectionId, secret }` 在子进程生命周期内可复用，同一时刻只允许一条活动连接；进程退出、关闭或启动失败时吊销（`cancelAgentConnection`）。吊销同时结束该代的活动连接：已写入的帧（如 close_request）仍会送达，之后不能再发，收到的帧一律忽略；连接真正关闭时照常报告断开。关闭流程因此改为先发 close_request 再吊销。
- hello 携带 `protocol`（`BRIDGE_PROTOCOL_VERSION`），不一致时 `BRIDGE_PROTOCOL_MISMATCH` 拒绝；该子 Agent 随后退出，下次唤醒用新代码启动。新增帧类型时必须提升版本。
- 两种握手帧由传输层自己处理，不进入消息处理函数：
  - **根 reload**：根广播 `parent_reloading`，子 Agent 回 `parent_reloading_ack` 后把出站帧排队；ack 之前发出的帧照常到达旧根。之后 socket 关闭时，只要父进程身份仍在，子 Agent 退避重连（50→500 ms，宽限 30 s），成功后按序补发；否则按原逻辑判定父进程丢失。
  - **子 Agent reload**：子 Agent 发 `reloading`，根回 `reloading_ack` 并开始为它排队（ack 之前根发的帧子 Agent 都已读到）；子 Agent 断开、重连后根补发。子 Agent 等 ack 超时就立即发 `reload_cancelled`，根把队列发回原 socket。根这边的排队从 ack 起计时：子 Agent 一旦交出收件箱，这条连接上来的帧只会落进已封存的收件箱，所以排队只由它的取消或重连释放；到期时连接还在就继续排队（队列有上限，满了发送报失败），连接关闭后才报告断开。已封存的 MessageBox 收到消息会抛错，子 Agent 因而回拒收，不会回“已接收”再丢掉。
  - 根一旦开始宣布 reload，之后新认证的每条连接都在 `hello_ack` 后立刻收到 `parent_reloading`；静默后根冻结接入，迟到的 hello 收到可重试的 `BRIDGE_PARENT_RELOADING`，转去连下一代。客户端在 `hello_ack` 的处理里同步进入已连接状态，所以同一次读到的 `parent_reloading` 也能让它进入 reload 状态，只为真正进入的状态回 ack。
  - 子 Agent 自己 reload 时，BridgeClient 里还没发出的帧（例如父 Agent 也在 reload 时排队的 `delivered`）随交接带给新一代，新一代连上后先发。
  - 子 Agent 的新一代首次连接用 `retry`：父进程也可能正在 reload，所以在宽限期内、父进程身份仍在时重试；任何最终失败（含协议版本不符、凭证被拒）都触发 `parentLost`，不会留下没有父连接却继续运行的子进程。
- 排队上限 1000 帧；排队期间 `isAgentConnected` 视为可达，`sendToAgent` 入队。

### 3. 根 reload（`src/extension.ts`、`src/core/manager.ts`、`src/native/reload-handoff.ts`）

**`session_shutdown(reason: "reload")`（旧代）**

1. 只读 fork、无 session 文件、manager 不健康时走普通 shutdown。
2. 停止接收 peer，然后**静默**：反复 `announceParentReload()`（只问还没 ack 的连接，返回是否全部 ack）并等在飞桥接请求结束，直到"所有活动连接都已 ack 且没有在飞请求"同时成立。一次请求可能以启动一个新子 Agent 结束，它连上来之后会在下一轮被问到。上限 `READ_CONFIRM_TIMEOUT_MS + 3s`；到时仍未静默（例如有个 interrupt 还在等）就不交接，退回停止子树。
3. 冻结 bridge 接入，然后 `manager.handoff(root)`：任何后代在 starting/closing、有未完成的启停或接管操作、或是带 runtime 的 unknown，或 runtime 现在不能 detach（`canDetach`，例如匿名管道），就整体拒绝、什么都不改，退回普通 shutdown（停止子树）。否则按后代先于祖先的顺序逐个 `runtime.detach()`（父 Agent 交出后，本代不再有还在运行的后代能产生需要它转交的通知），得到 `{ agentId, connectionId, secret, rpc, pendingTurnError?, queuedFrames? }`。`pendingTurnError` 是 `agent_end` 已到、`agent_settled` 未到时缓冲的模型错误；`queuedFrames` 是根正为一个自身 reload 中的子 Agent 排着的帧，原样交给下一代、排在新帧之前。runtime 在 RPC 客户端排空期间保持订阅（这段时间解码的事件仍归旧代处理），detach 成功后才退订。中途失败则按身份 SIGTERM 已交出的子进程，再走普通 shutdown。
4. 根自己的收件箱：先按活动分支对账，再把未证实已提交的条目（待发、暂停、已注入未确认）连同"是否暂停"作为纯数据带走，然后关闭 RootRuntime（含其 MessageBox 计时器）。
5. 记录按 root session ID 存入 `globalThis[Symbol.for("pi-subagents.reload-handoff")]`，只在内存里（含 bridge 密钥，不能进 session）。兜底定时器 10 秒：无人取走就按身份 SIGTERM 并删除 FIFO；定时器以原始数字 id 保存，新代无需旧对象即可取消。
6. 走 `shutdown({ suspend: false })`：释放 UI、bridge、owner 锁、manager 等，不停止子进程、不删 FIFO 目录。

**`session_start(reason: "reload")`（新代）**

1. 立即取走并删除与当前 root session ID 匹配的记录。整个启动包在 try/finally 里：没被接管的子进程——任何提前返回（子会话被直接打开、只读 fork、无 session 文件、FIFO 目录不安全、bridge 路径不符）或异常，包括读取 session 条目就抛的 `STATE_CORRUPT`——都在 finally 里按身份结束。
2. 获取 owner 锁；共享目录不安全就拒绝启动（子 Agent 会把可复用凭证发到这里的 socket）；新建 bridge 并先登记凭证（排队等重连）；清理 FIFO 目录中不属于交接的文件。FIFO 目录不安全时不接管子进程，但根自己的收件箱照样恢复。
3. `new AgentManager(..., { live: { agentIds, messageIds } })`：`StateCore.restore` 让这些 Agent 保持 open、活动状态与 `lastObservation`，发往它们的 accepted 消息、以及根收件箱里带过来的消息都不降级为 unknown；随后根收件箱条目放回新的 MessageBox（原来暂停的保持暂停），它们被读到时照常升级为 delivered。
4. 注册桥接处理函数后，`manager.adopt()` 对每个 Agent 新建 runtime 并 `attach()`。adopt 作为该 Agent 的一个 operation 运行：期间再来一次 reload 会因"正在变化"拒绝交接、退回停止子树，close 会排队等它——同一个进程永远不会同时归两代管。同步部分（订阅 bridge、`RpcClient.attach`、订阅 RPC）在同一轮微任务内、`bridge.listen()` 真正接受连接之前完成，所以子 Agent 一连上来补发的帧不会漏；`awaitingRead` 是发往它的 accepted 消息，交接后到达的已读确认照常生效。随后 `get_state` 校验 pid、会话与名称。`session_start` 最多等 10 秒让接管完成。attach 失败：runtime 关闭进程（未能重新接上但进程还活着时按身份 SIGTERM 并等待）。只有确认退出才释放 runtime 并标记 stopped（下次唤醒用新代码启动）；未确认就保留 runtime、标记 unknown，后续 close 可以再试，不会因为“没有 runtime”就当作已退出。接管期间排队的 close 自己根据证据收尾。连 runtime 都建不出来时，先吊销本代登记的凭证，再按身份结束并确认。
5. 传播：接管完成后（不阻塞启动）对每个 attach 成功的 Agent 调 `requestReload()`——先 `get_commands` 确认有 `/pi-subagent-reload`（否则 prompt 会作为普通文本发给模型），再经 RPC `prompt` 发送；扩展命令即使在运行中也立即执行，返回 `handled`。

### 4. 子 Agent reload（`src/child-extension.ts`）

`/pi-subagent-reload` 的处理函数立即返回，后台执行：等空闲 → 等 bridge 重连完成（请求紧跟在根 reload 之后；若根此时又在 reload，握手失败就等重连后重试，最多 5 次）→ `reloading` 握手 → 再次等空闲（ack 之前到达的帧可能开启了一轮）→ 按活动分支对账后把 MessageBox 里未证实提交的条目（含 200 ms 合并窗口里已 ack 但未注入的、以及被中断暂停的）连同暂停状态存入进程内存 → `ctx.reload()`（遇到 `Wait for…` 最多重试 5 次；失败时把条目放回本代的新 MessageBox）。新一代在连接**之前**取回这些条目（排在重连后补发的帧前面），但在连上之前不注入任何东西（注入后的已读确认要经 bridge 发出）。根的 reload 请求若在下一次根 reload 交接时还在途，被拒绝不算故障，新一代会再发。失败时 `reload_cancelled` 并用前缀为 `PI_SUBAGENT_RELOAD_FAILED:` 的 notify 上报，根把它记为 runtime fault，该 Agent 继续以旧扩展运行。旧实例在 `session_shutdown` 中照常关闭 bridge；新实例从环境变量读同一凭证重连，根补发排队帧。RPC stdio 不受影响，因为进程没变。孙子 Agent 也由根持有，传播不需要逐层转发。

## reload 之后哪些是新代码

全部是新代码：根这边的 bridge、RPC client、runtime、manager、工具、UI 由新模块重建；子 Agent 传播后各自重建。跨 reload 保留的只有子进程本身、FIFO 和 socket 路径、凭证、session 里的状态。与 Pi 自身 reload 一样，子进程的 CLI 参数（模型、system prompt 文件）不会变；需要时用 `agent_config` 或关闭再恢复该 Agent。

## 已知边界

- 升级到本版本后的第一次 reload：之前启动的子进程用匿名管道，无法 detach，本次整体退回停止子树。
- 根进程被 SIGKILL 时 FIFO 留在它的私有目录里，直到同一 root session 下次启动时清理；从不再打开的 root 会留下零字节 FIFO（与现有 `.sock` 残留一致）。
- 子 Agent 自身 reload 失败只上报 runtime fault，不重试。
- 根或子 Agent 的收件箱条目在 reload 失败（交接记录无人取走、子 Agent `ctx.reload()` 之后进程没起来）时丢失，对应消息在下次恢复时为 unknown。

## 验证

- `test/rpc-fifo.test.ts`：FIFO 启动、3 MB 帧、dialog 取消、退出前输出先送达、两次 detach/attach（含 400 ms 空窗）无丢失无重复、半行拼接、拒绝已退出进程、接入后轮询检测退出、SIGTERM 兜底、启动失败。
- `test/bridge-reload.test.ts`：凭证复用与单连接、协议版本、子 Agent reload 排队与按序补发、宽限期到期报告一次、取消释放队列、根 reload 排队与重连、父进程已死或未宣布的断开为最终断开。
- `test/reload-handoff.test.ts`：`restore({ liveAgentIds })`、`handoff` 全有或全无且不关闭进程、`adopt` 成功与失败、兜底定时器按身份结束子进程、runtime detach/attach 往返（凭证、未读消息的已读确认、跨 reload 的 turn error）、残留 FIFO 清理、reload 失败与缺少命令的 runtime fault。
- `test/reload-e2e.test.ts`（真实 Pi 进程，无真实模型调用）：
  - 两个子 Agent，根 reload 两次：根与子进程 pid 不变，每个子 Agent 在原进程中 reload，FIFO 保留，reload 后 `agent_config` 与 `agent_close` 正常，退出时子进程全部结束。
  - 子 Agent 用本地慢速 OpenAI 兼容模型流式回复时根 reload：该轮未中断、未重跑、完整写入历史；子 Agent 在轮次结束后才 reload；空窗期事件回放后 activity 回到 idle，无 runtime fault。
- 回归测试与全量结果见下方“Review 修订”。

## Review 修订（2026-11-20）

独立 reviewer（另一个模型系列）对 `1160336..f158d78` 提出 13 项问题（3 blocker、10 major），其中 9 项有复现测试。全部修复，每项都有回归测试，关键几项做了反向验证（撤掉修复后测试失败）：

| # | 问题 | 修复 | 回归测试 |
|---|---|---|---|
| 1 | 接管未完成时下一次 reload 再交接同一 PID，旧代失败清理会 SIGTERM 已交出的进程 | adopt 作为 agent operation，handoff 拒绝；`session_start` 等待接管 | `reload-handoff`: mid-adoption；`reload-e2e`: back-to-back |
| 2 | 子 Agent reload 丢弃合并窗口里已 ack 的消息和暂停队列 | 收件箱纯数据交接（含暂停状态） | `reload-handoff`: self-reload carries（反向验证） |
| 3 | 排空期间旧代解码的事件丢失；写一半也报交接成功 | 同步冻结读端、未解码字节全进 remainder；排空失败拒绝交接 | `rpc-fifo`: flush refuses / events each once |
| 4 | 新代请求 ID 与旧代重号，拿到旧响应 | 每客户端命名空间 + 核对 command | `rpc-fifo`: previous generation's response |
| 5 | ack/drain 超时仍交接；迟到的子 Agent 未被通知；子 Agent reload 排队帧被清空 | 静默循环（全 ack 且无在飞）否则退回；`queuedFrames` 交接 | `bridge-reload`: announce / held frames move |
| 6 | 握手超时不取消，根永久排队 | 超时发 cancel；排队从 ack 起限时，仍连着就发回 | `bridge-reload`: cancel / hold released |
| 7 | 子 Agent 新代首次连接失败只抛异常，留下无父连接的进程 | `connect({ retry })`，最终失败触发 parentLost | `bridge-reload`: retrying first connect |
| 8 | detach 留下的闭包让旧 RpcClient 无法回收 | 模块级无上下文处理函数 + `unref` | `rpc-fifo`: garbage-collectable（反向验证） |
| 9 | 交接路径不关闭 RootRuntime/MessageBox | 根收件箱交接 + 显式关闭 | `reload-root`: coalescing window（反向验证） |
| 10 | 取走记录后的异常、adopt 失败的确认、兜底清理一处失败中断整批 | try/finally；确认退出才 stopped，否则 unknown；逐个清理 | `reload-root`: startup paths；`reload-handoff`: unconfirmed close |
| 11 | FIFO 目录未校验所有者/权限/symlink | 清理与打开前校验，不安全则不用 FIFO | 由 `ensurePrivateDirectory` 覆盖 |
| 12 | 吊销凭证不影响已建立的连接 | 吊销时结束该代连接、忽略其后续帧 | `bridge-reload`: revoking credentials |
| 13 | 全新 TMPDIR 上第一个根的 peer 被禁用 | peer 检查前创建并校验目录 | `reload-root`: fresh temp directory（反向验证） |

e2e 改为每个测试独占 TMPDIR（FIFO 统计不受其他会话影响），清理前核对子进程启动身份；新增连续三次根 reload、不等子 Agent reload 完成的用例。全量 527 个测试，526 通过；唯一失败的 `read-only fork lists compatible profiles…` 是改动前就有的本机环境问题。

## 第二轮 review 修订（2026-11-20）

reviewer 对 `f158d78..562d648` 复审，单项场景都已改善，但报告了 10 项组合交错（3 blocker、7 major），多数有真实传输上的复现。全部修复；每项的回归测试都做了反向验证（撤掉修复后失败；#7 用 562d648 的原逻辑，3 次中 2 次失败，取决于时序）：

| # | 问题 | 修复 | 回归测试 |
|---|---|---|---|
| 1 | 接管失败与并发 close 把活进程标成 closed | 未确认退出时保留 runtime；closing 交给排队的 close 按证据收尾 | `reload-handoff`: close queued behind a failed adoption |
| 2 | 自身 reload 的排队到期后发回旧连接，落进已封存的收件箱 | 连接仍在时不释放；已封存的 MessageBox 抛错，子 Agent 回拒收 | `reload-child`: refused；`bridge-reload`: hold outlives grace |
| 3 | 两边同时 reload，子 Agent 待发的 `delivered` 在关闭时被清空 | 待发帧随子 Agent 交接，新一代先发 | `reload-child`: both sides reload |
| 4 | 根的静默只是一次观察；hello_ack 与通知同一次读到时客户端不进入 reload 状态 | 宣布后新连接立即收到通知，静默后冻结接入（可重试拒绝）；客户端在 hello_ack 处理中同步切换状态 | `bridge-reload`: joining after the announcement / frozen generation |
| 5 | 恢复的收件箱排在重连回放之后，顺序颠倒 | 连接前恢复并暂不注入，`restore` 插到队首（两者各自足够） | `reload-child`: stay ahead |
| 6 | 查不到进程身份被当作已退出；建不出 runtime 时只同步 TERM 且不撤销凭证 | `isProcessGone` 只认证据；abandon 先吊销凭证再确认退出，未确认则 unknown | `reload-handoff`: only on evidence / cannot be built |
| 7 | 写入未越过高水位线时不发 `drain`，排空误报失败 | 轮询 `writableLength` | `rpc-fifo`: below the high-water mark |
| 8 | remainder 先于写端解码，其中的 dialog 无法自动取消 | 先接写端再解码 | `rpc-fifo`: auto-cancelled |
| 9 | FIFO 目录不安全时根收件箱也丢；共享目录不安全时仍在其中 bind | 收件箱与子进程接管解耦；共享目录不安全则拒绝启动 | `reload-root`: unsafe FIFO directory / unsafe shared directory |
| 10 | 先交出父 Agent，仍在运行的后代的通知无处投递 | 后代先于祖先交出 | `reload-handoff`: descendants before their parents |

另外：连续 reload 的 e2e 改为按代断言（每个子 Agent 的最后一次 reload 晚于最后一次根 reload，允许合并多个请求），去掉固定等待；libuv 句柄上改挂内置 `Function.prototype`。当时记为已知边界的两条（未接管且忽略 SIGTERM 的子进程被恢复为 stopped；ParentWatchdog 把 `ps` 失败当作父进程丢失）已在第三轮修复，见下。

全量测试 541 个，540 通过（同一个改动前就失败的 profile 测试）；reload 相关 58 个测试连跑三遍全部通过，没有残留 FIFO。

## 第三轮 review 修订（2026-11-20）

reviewer 对 `562d648..92f985c` 复审：上一轮 10 个原始复现都已关闭，又报告 7 项组合问题和 1 项 minor；连同上一轮记为已知边界的两条一起修复。每项回归测试都做了反向验证（单独撤掉该修复，测试失败）：

| # | 问题 | 修复 | 回归测试 |
|---|---|---|---|
| 1 | 建不出 runtime、结束未确认、并发 close 把活进程标成 closed | 所有失败路径都注册一个所有者：建不出传输 runtime 时用 `HandedProcessOwner`（吊销凭证、按身份结束并确认），未确认就保留 | `reload-handoff`: no runtime could be built |
| 2 | 首次连接重试连上正在 reload 的根被当作失败，收件箱一直不注入 | 认证成功（connected 或 parentReloading）即连接成功 | `bridge-reload`: lands on a reloading parent；`reload-child`: still releases |
| 3 | 交接来的待发帧被同一次读到的回放所产生的新帧超车 | 在 `hello_ack` 处理里切换状态的同时同步发出待发帧 | `bridge-reload`: carried over from a previous generation |
| 4 | 新一代按“后代先”的顺序接管，子 Agent 回放的通知找不到父 Agent | `adoptTree` 两阶段：先同步为整棵树注册 runtime（含 agent operation），再逐个 attach | `reload-handoff`: registers every runtime before any attach |
| 5 | 晚入网、带首消息的 `child_create`：子 Agent 把首消息的 ack 自己排队，静默等不到，整棵树被停 | 根 reload 期间，对父 Agent 请求的回应（`inbound_result`）照常直发；`delivered`、新请求仍排队 | `bridge-reload`: reply to its own request |
| 6 | 交接中途失败：已交出的子进程只收到一次 SIGTERM，状态却是 stopped | 回滚：本代用交接记录把已交出的子进程重新 attach（排队帧还给 bridge），再走正常 suspend，确认不了就是 unknown | `reload-handoff`: fails halfway takes the released children back |
| 7 | 拒绝不安全目录时仍按记录路径删除文件 | `removeOwnFifo`：目录仍通过私有校验、条目是本用户的 FIFO 才删，否则留着 | `reload-handoff`: no longer private / stale FIFO cleanup |
| minor | 子 Agent 自身 reload 卡死、连接还在：超时后没有任何状态变化 | 超时报一次 `PI_SUBAGENT_RELOAD_STALLED` runtime fault，之后新帧拒收；已排队的保留给取消或重连 | `bridge-reload`: stalls with its link open |
| 原边界 1 | FIFO 目录不安全时，交接来的子进程被恢复为可唤醒的 stopped，忽略 SIGTERM 的进程可能与新进程并存 | 这些子进程保持 open，经 fallback 所有者结束：确认退出才 stopped，否则 unknown | `reload-root`: stay accountable |
| 原边界 2 | ParentWatchdog 与子 Agent 重连判断把 `ps` 失败当作父进程退出 | 改用 `isProcessGone`，只认 ESRCH 或可读且不同的启动身份；父进程真死时 bridge 断开仍会立即触发 | `watchdog-evidence` |

另：连续 reload 的 e2e 在全量负载下偶发失败，原因是测试用 `Promise.all` 并发调用共享同一个结果文件的 fixture 命令，读到了对方的 PID；改为顺序调用。

剩余边界（第四轮又收窄了一处，见下）：会话不是可写的根（子会话被直接打开、只读 fork、没有 session 文件）时，交接来的子进程只能尽力 SIGTERM，没有可写的状态来记录未确认的退出；没人取走交接记录（reload 在 shutdown 之后失败）时同理。这些路径上忽略 SIGTERM 的子进程最多再活一个重连宽限期（约 30 秒，靠它自己的事件循环和 watchdog，不是操作系统保证的上限）。

全量测试 553 个，552 通过（同一个改动前就失败的 profile 测试），连跑三遍；reload 相关 70 个测试连跑三遍全部通过，没有残留 FIFO。

## 第四轮 review 修订（2026-11-20）

reviewer 对 `92f985c..a3a2a31` 复审：第三轮的原始复现全部关闭，新报 2 个 blocker、4 个 major 和 2 个较窄的边界，全部修复。每项回归测试都做了反向验证（单独撤掉该修复，测试失败）：

| # | 问题 | 修复 | 回归测试 |
|---|---|---|---|
| 1 | 可写根拿到交接记录后启动失败（如 `ps` 暂不可用），记录被消费，下次启动把活进程恢复成 stopped | 自身身份查询短暂重试；可写根启动失败时把记录**保留**（`retainReloadHandoff`，无终止计时器），本会话下次启动无论原因都取走并重新接管：活着就接上，确认退出才 stopped，否则 unknown。没被取走时子进程连不上父 Agent，宽限期后自行退出 | `reload-root`: startup fails keeps |
| 2 | 旧代 ack 超时后（记录为 unknown），晚到的已读确认在新代被丢掉 | 交接记录带上 runtime 仍在追踪的消息 ID（`awaitingRead`），新代据此接受迟到的 `delivered` | `reload-handoff`: after the queue ack timed out |
| 3 | fallback 所有者接管非 open 记录时，确认状态与所有权分离（closed 但进程可能还在；unknown 但已确认退出却卡住） | 按本次退出证据收敛：未确认一律 unknown 并保留所有者；确认退出则 open/unknown 变 stopped，closed/stopped 不变；只有进行中的 close（closing）由它自己收尾 | `reload-handoff`: not open converges |
| 4 | 普通 shutdown 用递归删除清 FIFO 目录，绕过 `removeOwnFifo` | 只删自有 FIFO，目录仍私有且为空时才 `rmdir` | `reload-root`: only its own FIFOs |
| 5 | rollback 后或子 Agent reload 卡住时，close_request 被放进排队，随后吊销把它丢掉 | `sendControlToAgent`：close_request 直接写到该连接代的活动链路，不经排队；没有活动链路才走信号兜底 | `reload-handoff`: as a control frame |
| 6 | 普通停树期间，父 Agent 新建的子 Agent 在遍历快照之外，停树结束后整条链又被唤醒（改动前就有） | 新增 `shutdownTree`：一开始就禁止再启动任何进程（`ROOT_SHUTTING_DOWN`），并反复扫描直到没有在运行的后代；`suspend` 的原有语义不变 | `reload-handoff`: starts no process |
| 窄 1 | `adoptTree` 中途遇到缺失记录，只准备了一半 | 先无副作用地预检整批 | `reload-handoff`: completely or not at all |
| 窄 2 | 没有记录的交接子进程也被恢复了凭证，可以重新连上 | 只为本树认识、要接管的子进程恢复凭证；其余连不上，宽限期后自行退出 | `reload-root`: only for handed children |

全量测试 561 个，560 通过（同一个改动前就失败的 profile 测试），连跑三遍；reload 相关 78 个测试连跑三遍全部通过，没有残留 FIFO。

## 第五轮 review 修订（2026-11-20）

reviewer 对 `a3a2a31..c42df6c` 复审：消息回执和 close 控制帧的修复有效；新报 3 个 blocker、2 个 major、1 个 minor，集中在“启动失败时谁持有进程”和“关闭过程中何时能释放树的所有权”。为此引入一个统一机制：

**待确认退出清单**（`src/native/pending-exit.ts`，文件在 root session 旁 `<session>.pi-subagent-pending`）。凡是本树放弃驱动、又没有退出证据的进程（启动失败保留的子进程、关闭时未确认的 close、到期未能结束的 fallback 所有者），都记一条 `{ agentId, pid, processIdentity, fifo 路径 }`，不含密钥和消息正文。任何一个之后拿到这棵树的写者——本进程或其他进程——启动时读它：恢复时这些 Agent 一律 unknown（不可唤醒），并注册一个只负责按身份结束进程的所有者；确认退出才变 stopped，条目也只在确认退出后移除。

| # | 问题 | 修复 | 回归测试 |
|---|---|---|---|
| 1 | 保留了交接记录，却在启动失败的清理里删掉了它指向的 FIFO；manager 建好、尚未接管时失败会把活进程写成 stopped | 启动失败而子进程还在手里时只回滚本次启动建立的东西：不停树、不删 FIFO、不写 stop | `reload-root`: survives its root's failed startup（真实 FIFO 子进程，重试后接回同一 PID）/ records no stop |
| 2a | 判定是否为可写根之前的异常（如读 session 条目失败）也会盲目结束子进程 | “不是可写根”必须由明确的提前返回确立；尚未判定的失败一律保留 | `reload-root`: undetermined failure retains |
| 2b | 保留记录只在本进程内存里，锁却已释放：另一个进程能拿到树并把活进程记成 stopped；quit 后同理 | 保留时不释放 owner 锁文件（其中 pid 是本进程，别的进程会 `ROOT_OWNER_CONFLICT`），并写入待确认清单；本进程下次启动认领这把锁；保留的子进程全部确认退出后自动释放锁、修剪清单。本进程退出后锁按 pid 可回收，清单接管后续 | 同 #1（锁冲突与清单）；`reload-root`: pending-exit ledger |
| 3 | `shutdownTree` 在已有 close 未确认时返回成功 | 每轮扫描都等待进行中的 agent operation（close、接管、启动，各自有超时）；结束时未确认的写入清单 | `reload-handoff`: waits for a close already in progress |
| 4 | fallback 所有者在下一次 reload 时消失，留下永远关不掉的 unknown | 关闭时把 `unresolvedExits` 写进清单，下一代据此重新注册所有者，按证据收敛 | `reload-root`: stay accountable / pending-exit ledger |
| 5 | 同一会话的保留记录与新交接记录冲突：误杀新记录引用的进程，或旧记录覆盖新记录 | 交接记录带递增 claim，较旧的保留永远不覆盖较新的；被替换的一方只结束赢家没有引用的进程，自己独有的未确认进程已在清单里 | `reload-handoff`: late retain never rolls back |
| minor | 关门期间写下的 `starting` 记录遗留 | create 在关门后直接拒绝；关门前已写下记录、因祖先停止而没启动的，收尾为 stopped | `reload-handoff`: starts no process |

另：未确认退出时总是把 unknown 写进 native 记录，即使内存里已经是 unknown（清单恢复的情况），否则下一次读日志会看到旧的 open。

全量测试 567 个，566 通过（同一个改动前就失败的 profile 测试），连跑三遍；reload 相关 84 个测试连跑三遍全部通过，干净运行后没有残留 FIFO 或进程。
