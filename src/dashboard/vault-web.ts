import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { VaultError } from "../core/execution/vault-store.js";
import type { VaultService } from "../core/execution/vault.js";

const PAGE = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Catman 保险箱</title>
<link rel="stylesheet" href="/vault/enroll.css">
<script defer src="/vault/enroll.js"></script>
<main>
<h1>录入保险箱凭据</h1>
<form id="enroll" method="post" autocomplete="off" hidden>
  <dl id="summary" hidden></dl>
  <div id="details">
    <label for="alias">凭据名</label>
    <input id="alias" required pattern="[a-zA-Z0-9][a-zA-Z0-9_\\-]{0,63}" placeholder="github">
    <label for="kind">交付方式</label>
    <select id="kind"><option value="ssh">SSH agent</option><option value="env">环境变量</option><option value="http">HTTP 代理</option></select>
  </div>
  <div id="ssh-fields">
    <div id="ssh-login-row">
      <label class="replace"><input id="ssh-login" type="checkbox"> 保存服务器信息，按凭据名登录</label>
      <div id="ssh-target" hidden>
        <label for="ssh-host">服务器地址</label>
        <input id="ssh-host" maxlength="253" placeholder="域名或 IP，不含端口" spellcheck="false" autocapitalize="off">
        <div class="ssh-pair">
          <div><label for="ssh-user">登录用户名</label>
            <input id="ssh-user" maxlength="64" placeholder="opc" spellcheck="false" autocapitalize="off"></div>
          <div><label for="ssh-port">端口</label>
            <input id="ssh-port" type="number" min="1" max="65535" value="22" inputmode="numeric"></div>
        </div>
        <div id="ssh-check">
          <label for="ssh-fingerprint">服务器主机公钥指纹</label>
          <input id="ssh-fingerprint" placeholder="SHA256:…" spellcheck="false" autocapitalize="off" aria-describedby="ssh-help">
          <div id="ssh-help">
            从云厂商控制台或已验证的终端登录服务器，执行
            <pre><code>ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub</code></pre>
            只复制输出中以 <code>SHA256:</code> 开头的一段。若没有此文件，可改用 <code>ssh_host_ecdsa_key.pub</code> 或 <code>ssh_host_rsa_key.pub</code>。请勿使用个人登录密钥的指纹。
          </div>
        </div>
        <label class="replace"><input id="ssh-trust" type="checkbox" aria-describedby="ssh-warning"> 始终信任此服务器，不校验指纹</label>
        <p id="ssh-warning" role="alert" hidden>即使主机密钥改变也会继续连接。冒充服务器的人可能获取你发送的命令和数据。</p>
        <p>地址、用户名、端口和校验设置会作为明文配置保存在保险箱中。私钥单独加密保护。</p>
        <p>登录信息仅供 <code>catman-vault ssh</code> 使用。通过 <code>use</code> 加载私钥时，由调用程序选择目标并校验。</p>
        <p>补充或修改连接信息时，可勾选下方「替换同名凭据」并留空私钥，沿用原 SSH 私钥。</p>
      </div>
    </div>
    <label for="ssh-value">粘贴 SSH 私钥（无口令）</label>
    <textarea id="ssh-value" rows="6" maxlength="32768" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
    <label for="ssh-file">或上传 SSH 私钥文件</label>
    <input id="ssh-file" type="file">
  </div>
  <div id="env-fields" hidden>
    <div id="env-config">
      <label for="env-name">环境变量名</label>
      <input id="env-name" placeholder="DEPLOY_API_TOKEN" maxlength="128">
    </div>
    <label for="value">凭据</label>
    <input id="value" type="password" maxlength="32768" autocomplete="new-password">
  </div>
  <div id="http-fields" hidden>
    <div id="http-config">
      <label for="scope">使用范围</label>
      <select id="scope"><option value="me">个人（可授权委派）</option><option value="shared">全局共享（仅管理员可录入）</option></select>
      <label for="upstream">上游 Base URL（可含固定路径）</label>
      <input id="upstream" type="url" maxlength="2048" placeholder="https://api.example.com/v1/">
      <label for="inject">密钥注入位置</label>
      <select id="inject"><option value="bearer">Authorization: Bearer</option><option value="header">指定请求头</option><option value="query">指定查询参数</option><option value="json">JSON 顶层字段（仅 POST 到固定地址）</option><option value="json-proxy">JSON 顶层字段（固定 HTTPS 地址，强制出口代理，仅管理员）</option></select>
      <div id="field-row" hidden><label for="field">字段名</label><input id="field" maxlength="96"></div>
    </div>
    <div id="single-http">
      <label for="http-value">上游 API 密钥</label>
      <input id="http-value" type="password" maxlength="32768" autocomplete="new-password">
    </div>
    <div id="json-inputs" hidden></div>
  </div>
  <label class="replace" id="release-row"><input id="release" type="checkbox"> 自进化发布专用（须先配置绑定）</label>
  <label class="replace" id="replace-row"><input id="replace" type="checkbox"> 替换同名凭据</label>
  <button id="submit" disabled>加密保存</button>
</form>
<noscript>此表单需要 JavaScript。</noscript>
<p id="result" role="status"></p>
</main>
</html>`;

const CSS = `
:root { color-scheme: light dark; font: 16px system-ui,sans-serif; }
body { margin: 0; }
[hidden] { display: none !important; }
main { max-width: 28rem; margin: 2rem auto; padding: 0 1.25rem; }
h1 { font-size: 1.6rem; }
label, input:not([type=checkbox]), textarea, select, button { display: block; }
label { margin: 1rem 0 .4rem; font-weight: 600; }
input:not([type=checkbox]), textarea, select, button { box-sizing: border-box; max-width: 100%; width: 100%; padding: .6rem; font: inherit; }
.ssh-pair { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: .75rem; }
#ssh-target { padding: 0 .9rem .2rem; border: 1px solid #8886; border-radius: .6rem; }
#ssh-help, #ssh-target p { font-size: .9rem; line-height: 1.5; margin-top: .6rem; overflow-wrap: anywhere; }
#ssh-help pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: .65rem; background: #8882; user-select: all; }
#ssh-warning { border-inline-start: .25rem solid #e59425; padding-inline-start: .6rem; font-weight: 600; }
textarea { resize: vertical; font-family: monospace; }
.replace { font-weight: 400; }
#summary { border-block: 1px solid #8886; padding: 1rem 0; }
#summary dt { font-size: .875rem; opacity: .8; }
#summary dd { margin: .25rem 0 0; font-weight: 600; overflow-wrap: anywhere; }
#summary dd + dt { margin-top: .9rem; }
button { margin-top: 1.4rem; }
#result { overflow-wrap: anywhere; }
`;

const JS = `
const get = id => document.getElementById(id);
const [first, second] = location.hash.slice(1).split("/");
const prefilled = first === "prefill";
const token = prefilled ? second : first;
const releaseName = prefilled ? undefined : second;
history.replaceState(null, "", location.pathname);
const form = get("enroll");
const button = get("submit");
const result = get("result");
const kind = get("kind");
const file = get("ssh-file");
const envName = get("env-name");
const value = get("value");
let inputs = [];
function renderFields(fields) {
  const box = get("json-inputs");
  box.replaceChildren();
  inputs = fields.map(({name,label,secret}, index) => {
    const input = document.createElement("input");
    input.id = "credential-" + index;
    input.type = secret === false ? "text" : "password";
    input.autocomplete = "new-password";
    input.autocapitalize = "off";
    input.spellcheck = false;
    input.maxLength = 32768;
    const caption = document.createElement("label");
    caption.htmlFor = input.id;
    caption.textContent = label && label !== name ? label + " (" + name + ")" : name;
    box.append(caption,input);
    return { name, input };
  });
  const hint = document.createElement("p");
  hint.textContent = "新建时请填齐。勾选替换后，留空保留同地址、同注入方式的同名字段。原值不会显示。";
  box.append(hint);
  box.hidden = !fields.length;
  get("single-http").hidden = !!fields.length;
  get("http-value").required = !fields.length && kind.value === "http";
  if (fields.length) get("replace-row").hidden = false;
  get("http-value").value = "";
}
function manualFields() {
  if (prefilled) return;
  const json = kind.value === "http" && ["json", "json-proxy"].includes(get("inject").value);
  const field = get("field");
  field.maxLength = json ? 1600 : 96;
  field.placeholder = json ? "多个字段用逗号分隔，如 appid,secret" : "字段名";
  const names = json ? field.value.split(/[,，]/).map(v => v.trim()) : [];
  if (names.length > 1 && names.length <= 16 && names.every(n => /^[A-Za-z][A-Za-z0-9_-]{0,95}$/.test(n)) && new Set(names).size === names.length) {
    if (names.join() !== inputs.map(v => v.name).join()) renderFields(names.map(name => ({ name })));
  } else if (inputs.length) renderFields([]);
}
get("field").oninput = manualFields;
const update = () => {
  const ssh = kind.value === "ssh";
  get("ssh-fields").hidden = !ssh;
  const http = kind.value === "http";
  get("env-fields").hidden = kind.value !== "env";
  get("http-fields").hidden = !http;
  get("upstream").disabled = !http;
  get("upstream").required = http;
  get("http-value").required = http && !inputs.length;
  get("field-row").hidden = !http || get("inject").value === "bearer";
  get("field").required = !get("field-row").hidden;
  get("release").disabled = !ssh || prefilled || !!releaseName;
  if (!ssh) get("release").checked = false;
  const canLogin = ssh && !get("release").checked;
  get("ssh-login-row").hidden = !canLogin;
  const login = canLogin && get("ssh-login").checked;
  get("ssh-target").hidden = !login;
  if (!login) get("ssh-trust").checked = false;
  const trust = get("ssh-trust").checked;
  get("ssh-check").hidden = trust;
  get("ssh-warning").hidden = !trust;
  for (const id of ["ssh-host", "ssh-user", "ssh-port", "ssh-fingerprint"]) {
    const enabled = login && !(id === "ssh-fingerprint" && trust);
    get(id).disabled = !enabled;
    get(id).required = !!enabled;
  }
  envName.required = value.required = kind.value === "env";
  if (!prefilled && (http || inputs.length)) manualFields();
};
if (releaseName) {
  get("alias").value = releaseName;
  get("alias").readOnly = true;
  kind.value = "ssh";
  kind.disabled = true;
  get("release").checked = true;
  document.querySelector("h1").textContent = "录入发布专用凭据";
}
update();
for (const id of ["release", "ssh-login", "ssh-trust"]) get(id).onchange = update;
kind.addEventListener("change", update);
get("inject").onchange = update;
async function post(data) {
  const response = await fetch(location.pathname, {
    method: "POST", cache: "no-store", credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const payload = await response.json();
  if (!response.ok) {
    if (response.status === 409) get("replace-row").hidden = false;
    throw new Error(payload.error);
  }
  return payload;
}

function showPreset(data) {
  const summary = get("summary");
  function row(label, text) {
    const term = document.createElement("dt");
    const detail = document.createElement("dd");
    term.textContent = label;
    detail.textContent = text;
    summary.append(term, detail);
  }
  kind.value = data.kind;
  update();
  get("replace").checked = false;
  for (const id of ["details", "env-config", "http-config", "release-row", "replace-row"]) get(id).hidden = true;
  if (data.kind === "ssh") get("replace-row").hidden = false;
  for (const id of ["alias", "kind", "env-name", "scope", "upstream", "inject", "field", "release"]) get(id).disabled = true;
  row("凭据名", data.scope ? data.scope + "/" + data.name : data.name);
  if (data.kind === "http") {
    row("使用范围", data.scope === "shared" ? "全局共享，所有用户均可调用" : "个人聊天、定时任务及经你授权的委派任务");
    row("上游 Base URL", data.upstream);
    row("密钥注入位置", data.inject === "bearer" ? "Authorization: Bearer" :
      (data.inject === "header" ? "请求头 " : data.inject === "json-proxy" ? "固定地址 POST 经出口代理注入 JSON 字段 " : data.inject === "json" ? "固定地址 POST 的 JSON 顶层字段 " : "查询参数 ") + (data.fields ? data.fields.map(f => f.name).join(", ") : data.field));
    if (data.fields) renderFields(data.fields);
  } else {
    row("交付方式", data.kind === "env" ? "环境变量 " + data.envName : "SSH agent");
  }
  summary.hidden = false;
}

async function openForm() {
  if (!/^[a-zA-Z0-9_-]{32}$/.test(token)) {
    result.textContent = "录入链接无效，请从 Catman 重新打开链接。";
    return;
  }
  if (prefilled) {
    result.textContent = "正在读取预填信息…";
    showPreset(await post({ token, preview: true }));
    result.textContent = "";
  }
  form.hidden = false;
  button.disabled = false;
}

function readSshTarget() {
  if (get("ssh-target").hidden) return;
  const target = { host: get("ssh-host").value.trim(), user: get("ssh-user").value.trim(), port: Number(get("ssh-port").value) };
  if (get("ssh-trust").checked) target.trustAlways = true;
  else target.fingerprint = get("ssh-fingerprint").value.trim();
  return target;
}

async function readSshKey(keepKey) {
  const pasted = get("ssh-value").value.trim();
  const selected = file.files[0];
  if (pasted && selected) throw new Error("请只粘贴私钥或上传文件，两者选一。");
  if (keepKey && !pasted && !selected) return "";
  if (!pasted && !selected) throw new Error("请粘贴 SSH 私钥或选择私钥文件。");
  if (selected && selected.size === 0) throw new Error("SSH 私钥文件为空。");
  if (selected && selected.size > 32768) throw new Error("SSH 私钥不能超过 32 KiB。");
  const key = selected ? await selected.text() : pasted;
  if (new TextEncoder().encode(key).length > 32768) throw new Error("SSH 私钥不能超过 32 KiB。");
  return key;
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  result.textContent = "正在加密保存…";
  let saved = false;
  try {
    const mode = kind.value;
    const target = mode === "ssh" ? readSshTarget() : undefined;
    const replace = !get("replace-row").hidden && get("replace").checked;
    const secret = mode === "ssh" ? await readSshKey(target && replace) : mode === "env" ? value.value : get("http-value").value;
    const multi = mode === "http" && inputs.length > 0;
    const input = { token, value: multi ? Object.fromEntries(inputs.filter(f => f.input.value !== "").map(f => [f.name,f.input.value])) : secret };
    if (target) input.target = target;
    if (replace) input.replace = true;
    if (!prefilled) {
      input.name = get("alias").value;
      input.kind = mode;
      if (get("release").checked) input.purpose = "release";
      if (mode === "env") input.envName = envName.value;
      if (mode === "http") {
        input.scope = get("scope").value;
        input.upstream = get("upstream").value;
        input.inject = get("inject").value;
        if (multi) input.fields = inputs.map(f => ({ name: f.name }));
        else if (input.inject !== "bearer") input.field = get("field").value;
      }
    }
    const data = await post(input);
    saved = true;
    form.reset();
    form.hidden = true;
    const delivery = data.delivery.kind === "http" ? "HTTP 代理 " + data.scope + "/" + data.name : data.purpose === "release" ? "自进化发布专用" : data.delivery.kind === "env" ? "环境变量 " + data.delivery.envName : "SSH agent";
    result.textContent = "凭据「" + data.name + "」已加密保存，交付方式为 " + delivery + "。";
    if (data.delivery.target) result.textContent += data.delivery.target.trustAlways
      ? "已保存登录信息。始终信任服务器，未启用指纹校验。" : "已保存登录信息，将校验服务器指纹。";
  } catch (error) {
    result.textContent = error.message || "保存失败，请重试。";
  } finally {
    if (!saved) button.disabled = false;
  }
});

openForm().catch(error => { result.textContent = error.message || "无法读取预填信息，请重新打开链接。"; });
`;

function reply(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, {
    "content-type": type, "cache-control": "no-store", "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

async function entryBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    // JSON escaping may expand a 32 KiB value.
    if (bytes > 224 * 1024) throw new VaultError("请求过大", 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new VaultError("表单内容无效"); }
}

export function createVaultWeb(vault: VaultService): ReturnType<typeof createServer> {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const json = (status: number, body: object) => reply(res, status, "application/json; charset=utf-8", JSON.stringify(body));
    if (req.method === "GET") {
      if (req.url === "/vault/enroll") return reply(res, 200, "text/html; charset=utf-8", PAGE);
      if (req.url === "/vault/enroll.js") return reply(res, 200, "text/javascript; charset=utf-8", JS);
      if (req.url === "/vault/enroll.css") return reply(res, 200, "text/css; charset=utf-8", CSS);
    }
    if (req.method !== "POST" || req.url !== "/vault/enroll") return json(404, { error: "没有此页面" });
    if (req.headers.origin !== vault.origin || req.headers["content-type"] !== "application/json") {
      return json(403, { error: "请从保险箱录入页提交" });
    }
    try {
      const input = await entryBody(req);
      if (input && typeof input === "object" && "preview" in input && input.preview === true) {
        return json(200, vault.preview(input));
      }
      json(201, await vault.enroll(input));
    }
    catch (error) {
      if (error instanceof VaultError) json(error.status, { error: error.message });
      else json(503, { error: "保险箱保存失败，请联系部署管理员" });
    }
  });
}

export async function startVaultWeb(server: ReturnType<typeof createServer>, port: number): Promise<void> {
  server.listen(port, "0.0.0.0");
  await once(server, "listening");
}


export function vaultWebConfig(dataDir: string, env: NodeJS.ProcessEnv): { origin: string; dataDir: string; keyDir: string; port: number } | undefined {
  if (!env.CATMAN_VAULT_ORIGIN) return undefined;
  const publicUrl = URL.parse(env.CATMAN_VAULT_ORIGIN);
  if (!publicUrl || publicUrl.protocol !== "https:" || publicUrl.username || publicUrl.password
    || publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
    throw new Error("CATMAN_VAULT_ORIGIN 须为独立的 HTTPS 源地址");
  }
  if (!env.CATMAN_VAULT_KEY_DIR || !isAbsolute(env.CATMAN_VAULT_KEY_DIR)) throw new Error("须指定 CATMAN_VAULT_KEY_DIR");
  const keyDir = realpathSync(env.CATMAN_VAULT_KEY_DIR);
  const keyStat = statSync(keyDir);
  if (!keyStat.isDirectory() || (keyStat.mode & 0o077)) throw new Error("保险箱私钥目录必须仅服务账户可访问");
  const within = (parent: string, child: string) => {
    const path = relative(parent, child);
    return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
  };
  const dataRoot = realpathSync(dataDir);
  if (within(dataRoot, keyDir) || within(keyDir, dataRoot)) throw new Error("保险箱私钥目录须独立于 CATMAN_DATA_DIR");
  const port = Number(env.CATMAN_VAULT_PORT || 8790);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("CATMAN_VAULT_PORT 须为 1024–65535");
  return { origin: publicUrl.origin, dataDir: join(dataRoot, "vault"), keyDir, port };
}
