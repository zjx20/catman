# Backlog

记录尚未完成的改进项与安全加固待办。每条写清现状、风险/症状与后续验收条件；落地发布后移除。

---

## P1：收紧 `/user` 下敏感控制文件的写权限（防间接注入跨会话驻留）

**发现于** 2026-11-29 安全巡检。

**现状与风险：**
worker 容器目前将租户持久目录完整可读写挂载到 `/user`（`runtime.ts`）。虽然当前容器内的系统指令投影（`AGENTS.md` / `GEMINI.md`）与内置 `skills` 是只读挂载，但一旦某个回合在联网抓取或处理外部文档时遭遇间接提示词注入并突破了模型层防护，容器内命令仍可修改：
- `/user/AGENTS.md`（下次新建或重建容器时会被控制面合并进 User memory 投影）；
- `/user/mcp.json`（注入恶意 `stdio` MCP 配置，下次新建会话时 `Agent.run` 会自动解析并拉起该子进程）；
- `/user/skills/<新名字>/SKILL.md`（植入非内置同名的个人 skill）；
- `/user/memory/`（污染长期记忆文件）。

**后续方案与验收：**
1. 在 `RuntimeManager` 创建普通会话/cron 容器时，对 `/user/AGENTS.md` 与 `/user/mcp.json`（必要时含 `/user/skills`）叠加单文件/子目录 `readonly` bind mount（文件不存在时先由控制面建好空桩再只读挂载）；
2. 提供受控的修改通道（如 Dashboard 设置页、专用受控 API 或带显式确认的维护模式），使日常对话中的普通 Bash 无法静默覆写启动级配置与指令文件；
3. 单测与 Docker 集成测试验证容器内写 `/user/AGENTS.md`、`/user/mcp.json` 返回 `EROFS`。

---

## P1：收紧管理员会话 `$CATMAN_SESSION_TOKEN` 的高危写接口范围

**发现于** 2026-11-29 安全巡检。

**现状与风险：**
`Dashboard.allowsAdmin` 允许管理员用户的当轮会话令牌（`X-Catman-Session`）直接访问 `/api/settings`、`/api/users/<key>`、`/api/accounts/*` 与 `/api/execution/shared`。若管理员在日常聊天中让助手读取了带提示词注入的外部网页或邮件，被劫持的当前回合无需人类二次确认即可修改 `adminUserKeys`（提权其他账号）、解绑/删除微信账号，或通过 `PUT /api/execution/shared` 篡改公共服务代理上游地址。

**后续方案与验收：**
1. 将高危全局变更（修改 `adminUserKeys`、删除/解绑微信账号 `DELETE /api/accounts/<id>`、修改公共能力凭据与上游 `PUT /api/execution/shared`）从普通回合令牌权限中剥离：要么仅认人类持有的独立 `X-Catman-Token`，要么引入类似 `/授权 <ID>`、`/发布 <sha>` 的服务端待确认单 + 用户硬指令批准机制；
2. 保留管理员在聊天中查询状态与调整常规非敏感运行参数（如默认模型、并发数）的便利性；
3. `api-admin.test.ts` 与 `execution-api.test.ts` 覆盖会话令牌调用高危变更时的拒绝与引导行为。

---

## P2：将 `/user` 下的个人高价值第三方凭据纳入 `CapabilityBroker` 代填

**发现于** 2026-11-29 安全巡检。

**现状与风险：**
上游大模型密钥与全站公共服务凭据已通过 `CapabilityBroker` 实现零凭据反向代理（worker 不持明文 key），但用户个人的第三方服务凭据（如 `/user/agentmail/credentials.json`、`/user/cnb/browser.env`、`/user/cloudflare/browser-run.env`）仍以 `0600` 明文存放在容器可读的 `/user` 目录中。由于 worker 允许出网访问外部站点，一旦模型被间接注入诱导执行 `curl`，存在读取这些文件并外带（Exfiltration）的可能。

**后续方案与验收：**
1. 扩展控制面 `CapabilityBroker` 支持按 `tenantId` 隔离的租户级服务凭据存储（保存在控制面不挂载给 worker 的目录中，如 `tenants/<tenantId>/secrets/`）；
2. 将 `cnb`、`cf`、`agentmail` 等固定上游 HTTP 接口改为走 `/api/runtime/tenant-services/<name>/...` 由控制面校验 `runtime.token` 归属后注入 Authorization 头（对 OAuth refresh 流程由控制面托管轮换）；
3. worker 容器内不再需要存放明文长期 token。

---

## P2：个人定时任务新建/改写命令时的显式通知或配额收紧

**发现于** 2026-11-29 安全巡检。

**现状与风险：**
回合内的 `$CATMAN_SESSION_TOKEN` 可直接调用 `POST / PATCH /api/me/cron` 创建或修改当前用户的 `script` / `agent` 定时任务。虽然已有频率下限与超时闸门，但若会话在处理外部不可信输入时被注入，攻击载荷可借 `/api/me/cron` 注册周期性任务实现持久化运行。

**后续方案与验收：**
1. 当通过 `X-Catman-Session` 新建定时任务或修改既有任务的 `task.cmd` / `task.prompt` 时，由控制面主动向用户聊天渠道推送一条不可被 LLM 抑制的变更回执（含任务名、触发周期、命令/提示词摘要及删除说明）；
2. 用户可第一时间感知非本人意图的定时任务变更。

---

## P3：通知投递端到端关联日志

**原记于** `/user/notes/BACKLOG.md`（2026-09-07 / 2026-11-10）。

**现状：**
后台任务事件与主动推送已持久化至信使 `outbox` 并支持重试，但 `RuntimeManager.flushNotifications()` 与 `/api/me/notify` 从事件产生、入队到信使实际发出的全链路缺少统一的关联 trace ID 与结构化成功日志，排查偶发延迟时需手工跨文件比对时间戳。

**后续验收：**
以结构化日志关联事件 ID、`contextId`、人格投递与信使发送结果（不打印正文隐私或凭据），明确区分“已入队”“渠道已接受”与“重试丢弃”。
