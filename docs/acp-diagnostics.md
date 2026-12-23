# ACP 回合无进展排查

在主人格控制服务日志里筛选 `[turn]` 和目标 `contextId`，再按 `turnId` 还原单轮。时间戳为 Unix 毫秒。不要用运行时令牌或审批口令做检索键。

1. 从 `vault.decision` 看审批是否改变、组是否就绪、本会话是否仍有回合。按随机 `groupTrace` 查看 `vault.resume` 的分派方式和 `vault.dispatched` 的实际目标。排队时这两条日志可能分属不同回合。未触发时看 `vault.resume.skipped`。
2. `gateway.feed.accepted` 只说明本地接收。按 `feedId` 查 `feed.queued`、`rpc.send` 和 `feed.confirmed`。明确拒绝后可见 `feed.rejected` 和顺序补送的 `feed.dequeue`。ACP 对端确认也不能证明外部操作已提交。
3. 同一回合内按 `id` 对照 `rpc.send` 和 `rpc.end`。没有 `feedId` 的首个 `session/prompt` 是主请求。若主请求已结束而 `phase=steers`，查剩余的追加 RPC。若 `phase=tool`，按序号找缺失的 `tool.end`。工具参数、消息和凭据都不进入快照。
4. 按 `requestId` 查通用模型代理的 `model.start`、`model.headers`、`model.first` 和 `model.end`。结束记录含最后一块到达时间和原因。客户端重试没有可靠的原请求标识，`possibleRetryOf` 仅表示前一个请求失败后又发起请求。代理以同一上下文当前活跃的 ACP 回合关联请求，后台并发请求也可能计入。独立 Codex 账号代理与绕过通用代理的流量不可见。
5. `acp.stall` 包含等待阶段、请求时长、活动和管道状态。进程状态来自 ACP 启动器的退出事件，不能证明容器内进程正在推进。管理员可用现有只读接口 `GET /api/execution/diagnostics?contextId=会话ID` 查询当前人格的活跃快照。无此回合返回 404。旧守护人格可从原诊断接口的主人格日志尾部查找已打印快照，日志滚出窗口后需查完整日志。

看门狗每 10 秒检查一次。初始化 RPC 限 90 秒。普通请求无进展 90 秒开始记录快照，每 90 秒最多一条，超时前另记最终快照。普通等待 5 分钟，待审批 12 分钟，工具或子任务等待 30 分钟。保险箱申请本身仍按原有过期规则处理。超时会请求取消、关闭本轮 ACP 连接并请求终止对应 agent，下一次输入再启动进程。工作目录和会话记录保留。交付结果未知时应先检查外部系统状态。
