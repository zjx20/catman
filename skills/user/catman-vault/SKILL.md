---
name: catman-vault
description: Use a user's Catman vault credential for a Git push over SSH, an API token, or a command that needs several credentials, with user approval, or access a registered HTTP service through a runtime-scoped proxy.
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

## HTTP 代理凭据

通过 `/保险箱录入` 选择「HTTP 代理」，登记可信服务的上游 Base URL 和密钥注入方式。可以注入 Bearer、自定义请求头或查询参数。个人凭据使用 `me/名称`，供本人的聊天和 cron 使用，普通用户使用公网 HTTPS。管理员的个人绑定也可使用内网地址。管理员可以登记 `shared/名称` 供所有 worker 使用，也可以绑定内网服务。绑定授权访问填写的上游路径及其子路径，选择会妥善处理密钥的服务。

使用 `proxy` 启动客户端。它自动申请当前容器、当前绑定的票据，把配置放进子进程需要的变量。每次启动都可用同一调用名，无需 ask 或逐次审批。上游协议的版本前缀（如 `/v1`）按客户端的 Base URL 约定填在录入页。

例如，客户端读取 `IMAGE_BASE_URL`、`IMAGE_API_KEY`，并用 Bearer 或 API key 请求头发送票据：

```sh
/runtime/bin/catman-vault proxy shared/images --base-url-env IMAGE_BASE_URL --api-key-env IMAGE_API_KEY -- ./generate-image
```

支持 `Authorization: Bearer`、`X-API-Key`、`X-Goog-API-Key`，也可直接使用录入时指定的 header 或 query 字段。如果客户端只能设置 Base URL，省略 `--api-key-env`，CLI 会把票据放进路径：

```sh
/runtime/bin/catman-vault proxy me/images --base-url-env IMAGE_BASE_URL -- ./generate-image
```

客户端须保留 Base URL 的路径前缀。代理将匹配字段替换为真实上游密钥。票据在容器回收时失效，请避免记录认证头、带票据的 URL 或环境变量。替换同名凭据后，下一次代理请求使用新配置。
