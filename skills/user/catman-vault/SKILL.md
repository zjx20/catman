---
name: catman-vault
description: Use a user's Catman vault credential for a Git push over SSH, an API token, or a command that needs several credentials, with user approval.
---

# Catman 保险箱

用 `/runtime/bin/catman-vault` 为已确定的任务申请凭据。用户通过 Catman 的 `/保险箱录入` 打开网页录入。聊天中只询问凭据名，不让用户粘贴密钥或令牌。

## 申请、审批、执行

1. 为本次任务选择一个新的 `auth-id`。同一任务的一批凭据复用同一个 ID，各调用一次 `ask`。需要多项时先把申请都发出。环境变量名若与工具需要的不同，在 `ask` 时加 `--env-name`。
2. 如命令返回 `pending`，告诉用户等待审批并结束当前回合。不要轮询。审批后回到原会话，用 `status` 核对原申请。
3. 只有所需凭据都为 `approved` 时才调用 `use`。沿用已经批准的交付方式和变量名。凭据缺失时引导用户录入，被拒绝或过期时先报告状态。

```bash
/runtime/bin/catman-vault ask --auth-id task-123 --credential github
```

```bash
/runtime/bin/catman-vault status --auth-id task-123
```

```bash
/runtime/bin/catman-vault use --auth-id task-123 --credential github -- git push
```

同一条命令需要两份凭据时，重复写 `--credential`。CLI 会一起领取，全部准备好之后才执行。

```bash
/runtime/bin/catman-vault use --auth-id task-123 --credential github --credential deploy-api -- ./deploy.sh
```

授权一次性。执行失败时报告实际命令结果，先核对外部状态再决定是否重新申请。审批只批准凭据的交付。执行的命令仍须符合用户委托。用到 `env` 时，命令和它的子进程能读取凭据，排查时避免环境转储、shell 跟踪和打印包含密钥的请求。
