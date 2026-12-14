#!/usr/bin/env node
// 上游动作参考先同步到 owner 的技能状态目录；检查后由管理员更新公共资料。
import fs from 'node:fs'
import path from 'node:path'
const input = process.argv[2] || (fs.existsSync('/user/state/webgrab/CNB_BROWSER_SKILL.md')
  ? '/user/state/webgrab/CNB_BROWSER_SKILL.md' : '/user/notes/CNB_BROWSER_SKILL.md')
const output = process.argv[3] || '/user/state/webgrab/cnb-browser.md'
// 注意：本脚本只生成上游那部分。cnb-browser.md 里的「出口：WARP 与代理开关」一节是
// 部署侧自己加的，上游没有；重新生成后要手工把那一节合回去。同理，文件头的 CLI 列表
// 也要补回 proxy / warp。
const source = fs.readFileSync(input, 'utf8')
if (!/^---\r?\n/.test(source)) throw new Error('上游格式变了：没有 frontmatter')
const start = source.indexOf('## 调用约定\n')
if (start < 0) throw new Error('上游格式变了：没有调用约定')
let body = source.slice(start)
// 保留动作协议，把直接携带凭据的 curl 示例改走本地入口。
body = body.replace(/curl -s -H "\$AUTH" -H 'content-type: application\/json' \\\n\s*-X POST "\$CNB_BROWSER_URL\/" \\\n\s*-d /g, 'P ')
body = body.replace(/curl -s -H "\$AUTH" -H 'content-type: application\/json' -X POST "\$CNB_BROWSER_URL\/" -d /g, 'P ')
body = body.replace(/P\(\) \{[^\n]*; \}/g, 'P() { "$WG" cnb do "$1" --timeout 45; }')
body = body.replaceAll('curl -s -H "$AUTH" "$CNB_BROWSER_URL/screenshot/browser?whLargest=512" -o page.png', '"$WG" cnb shot --out page.png')
body = body.replaceAll('curl -s -H "$AUTH" "$CNB_BROWSER_URL/screenshot/desktop?whLargest=512" -o desktop.png', '"$WG" cnb shot --desktop --out desktop.png')
body = body.replaceAll('curl -s -H "$AUTH" "$CNB_BROWSER_URL/gw/status"', '"$WG" cnb status --timeout 15')
body = body.replaceAll('curl -s -H "$AUTH" "$CNB_BROWSER_URL/state"', '"$WG" cnb do \'{"action":"get_page_info"}\' --timeout 15')
body = body.replaceAll('检查 `$AUTH` 拼写；`/healthz` 之外都要带', '检查 `CNB_BROWSER_TOKEN` 或 `shared/cnb` 的 Bearer 凭据')
body = body.replace(/"wait_until":\s*"networkidle"/g, '"wait_until":"domcontentloaded"')
if (body.includes('$AUTH')) throw new Error('上游出现新的凭据使用方式，请人工检查')
const header = `> webgrab 的 cnb 动作参考。通道选择、超时与停止条件以 SKILL.md 为准。

直连时导出 CNB_BROWSER_URL 和 CNB_BROWSER_TOKEN。未提供令牌时，Catman 使用 shared/cnb 代理。
动作 timeout 使用秒，导航默认 30 秒、不重试。
冷启动也受命令总超时约束，不无限循环直到 ready。

\`\`\`bash
WG=/runtime/bin/skills/webgrab/webgrab
P() { "$WG" cnb do "$1" --timeout 45; }
"$WG" cnb status --timeout 15
\`\`\`

`
fs.mkdirSync(path.dirname(output), { recursive: true })
fs.writeFileSync(output, header + body)
console.log('写好', output)
