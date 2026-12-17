---
name: catman-vault
description: 在 Catman 保险箱预填录入或更新 SSH 私钥、环境变量、HTTP API 密钥。经用户审批按凭据名 SSH 登录服务器、加载临时 SSH agent 或执行 Git 推送，或通过运行环境的 HTTP 代理调用已登记的服务。
---

# Catman 保险箱

用 `/runtime/bin/catman-vault` 为已确定的任务申请凭据。密钥、私钥和令牌只由用户在录入页填写，不在聊天里索取，也不要放进命令、URL 或预填字段。

## 预填录入

用户提出新增或更新凭据时，在本人聊天中用 `enroll` 预填。根据用户要求和可信配置确定凭据名、交付方式及目标地址，只询问缺少的非敏感信息。HTTP 默认用个人范围 `me/`。仅当管理员明确要让所有用户调用时，才用 `shared/`。

SSH 私钥和环境变量示例

```sh
/runtime/bin/catman-vault enroll ssh github
```

```sh
/runtime/bin/catman-vault enroll env deploy DEPLOY_API_TOKEN
```

HTTP 默认使用 Bearer。也可在地址后写 `header 字段名` 或 `query 参数名`。Base URL 须包含服务需要的固定路径，不能含账号密码、查询串或片段。

```sh
/runtime/bin/catman-vault enroll http me/images https://api.example.com/v1 header X-API-Key
```

```sh
/runtime/bin/catman-vault enroll http shared/cnb https://browser.example.com
```

控制面向用户本人发送一次性链接。返回 `{"sent":true}` 只表示已发送。提醒用户核对页面显示的范围、地址和认证方式，5 分钟内填入密钥并保存。不要索取或转发链接。配置有误时重新预填，同名替换由用户在页面确认。用户自行填写可发 `/保险箱录入`，自进化发布专用 SSH 凭据仍走 `/设置发布密钥`。

服务器登录也用 `enroll ssh 名称`。让用户在录入页勾选「保存服务器信息，按凭据名登录」，填写地址、登录用户名、端口和主机公钥指纹。已有普通 SSH 私钥时，可勾选「替换同名凭据」并留空私钥，只补充或修改登录信息。无需在聊天中重复询问服务器地址，也不要在预填中传连接参数。指纹请用户通过可信控制台获取。只有用户能在录入页选择「始终信任」。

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

## 按凭据名登录 SSH 服务器

沿用以上一次性审批流程。用户要操作已登记的服务器时，直接按名称申请。

```sh
/runtime/bin/catman-vault ask --auth-id tokyo-check --credential opc-tokyo
```

用户批准后检查同一申请。

```sh
/runtime/bin/catman-vault status --auth-id tokyo-check
```

状态为 `approved` 且有 `sshConfigured: true` 时，按凭据名执行已委托的远程命令。名称后的内容会交给远端 shell，不能当作本地 SSH 选项，不要拼接未验证的外部输入。

```sh
/runtime/bin/catman-vault ssh --auth-id tokyo-check opc-tokyo 'df -h'
```

指纹不匹配时停止，提醒用户从可信控制台核验。不要自行改用 `use` 或关闭校验绕过错误。已领取的授权即使命令失败也不能再次使用。

普通 SSH 私钥和带登录信息的 SSH 凭据都支持原来的 `use`。需要 Git、其他客户端或用户明确指定仅加载 agent 时使用。此时不套用保险箱内的登录地址和指纹，须另行确认目标和校验方式。若 `sshConfigured` 缺失，需要按名称登录时引导用户补录。

## HTTP 代理凭据

个人凭据使用 `me/名称`，供本人的聊天和 cron 使用，普通用户使用公网 HTTPS。管理员的个人和共享绑定也可使用内网地址。绑定授权访问填写的上游路径及其子路径，选择会妥善处理密钥的服务。

共享绑定和管理员个人绑定中，形如 `http://music-svc:4533/rest` 的单标签服务名由控制面直连，需确保控制面与服务网络互通。带域名后缀的上游沿用环境代理配置。普通用户的个人绑定仍仅允许公网 HTTPS。

若上游要求在 JSON 请求体中提供密钥，用 `json 字段名` 预填完整的 POST 地址。例如：

```sh
/runtime/bin/catman-vault enroll http me/issuer https://issuer.example.com/token json secret
```

JSON 绑定只向录入的精确地址注入凭据。客户端向代理根路径发送未压缩的 `application/json`（UTF-8 对象，最多 64 KiB），省略待注入的顶层字段，不拼接子路径或查询参数。用 Bearer 请求头发送代理票据。管理员可用 `json-proxy 字段名` 为固定 HTTPS 地址强制使用控制面的出口代理，忽略 `NO_PROXY`。代理未配置时请求失败。

上游响应会返回调用方。只绑定不会回显密钥的可信端点。若响应含短期令牌，仅在进程内使用，不输出令牌、响应原文或带令牌的 URL。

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

个人 Bearer 绑定支持 POST 到以 `/mcp` 结尾的地址。客户端在后续请求带回初始化得到的 `Mcp-Session-Id`，不要记录或跨客户端复用。控制面按运行环境、凭据版本和目标地址隔离上游会话。会话失效须重新初始化，先核对前次操作的结果，避免重复扣费。

长时间等待的个人 Bearer POST 可设置 `X-Catman-Vault-Timeout`（1–600 秒），仅用于本次代理请求的响应头与数据空闲超时，不传给上游。客户端自身也要设置超时。

## 组合凭据

`json` 和 `json-proxy` 支持 1–16 个顶层字符串字段。命令末尾逐项填写字段名，手工录入页用逗号分隔。例如管理员的个人公众号绑定：

```sh
/runtime/bin/catman-vault enroll http me/wechat-article https://api.weixin.qq.com/cgi-bin/stable_token json-proxy appid secret
```

自定义输入框时使用下方[字段定义文件](wechat-article.json)。只能写定义，不能写任何凭据值。

```sh
/runtime/bin/catman-vault enroll --config /runtime/bin/skills/catman-vault/wechat-article.json
```

`fields` 数组每项需有 `name`，可指定 `label` 和布尔值 `secret`。所有值均加密保存，`secret: false` 仅让本人在录入时看清输入。默认隐藏输入。

新建请填齐所有字段。替换须勾选「替换同名凭据」，至少填写一项。仅当名称、范围、上游完整地址和注入方式都一致时，留空可沿用原同名字段。原来只注入 `secret` 的公众号绑定可只补填 `appid`。不要在聊天里索取凭据或打开旧凭证文件。变更后委派需重新审批。

公众号使用上述双字段固定出口时，`wechat-article` 脚本还可经同一出口调用预设的素材和草稿接口。业务请求只携带微信短期令牌，AppID 和 AppSecret 仅注入 `stable_token`。旧单字段模式仍由脚本提供 AppID。
