import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, linkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { initStorage, controlPath, initClaude, readablePath } from "../src/core/storage.js";
import { inspectStorage } from "../src/core/storage-health.js";
import { ContextStore, requireExecutionLayout } from "../src/core/execution/contexts.js";
import { writeJsonFileAtomic } from "../src/core/file-store.js";
import { executionRulesBlock } from "../src/core/execution/instructions.js";
import { initialSharedAgentsMd } from "../src/core/persona.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join("/tmp", "layout-"));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const saved = process.env;
  process.env = { CATMAN_DATA_DIR: dir };
  try { return {dir, config:loadConfig()}; }
  finally { process.env = saved; }
}

test("新装只创建规范路径，个人指令要求升级项目前先询问", t => {
  const {dir,config} = fixture(t);
  initStorage(config,"controller");
  initStorage(config,"courier");
  assert.equal(config.settingsPath,join(dir,"config/settings.json"));
  assert.equal(config.accountsPath,join(dir,"state/accounts.json"));
  assert.equal(initClaude(dir),join(dir,"execution/harness/claude"));
  assert.deepEqual(readdirSync(dir).sort(),["config","execution","state"]);
  for (const msg of [executionRulesBlock(), initialSharedAgentsMd("primary"),initialSharedAgentsMd("rescue")]) {
    assert.match(msg,/先询问用户.*明确同意/);
    assert.match(msg,/无人值守.*等待用户确认/);
  }
});

test("老盘按写者迁移，旧版回滚再写与重复启动不丢数据", t => {
  const {dir,config} = fixture(t);
  const old = join(dir,"settings.json"), legacyAccount = join(dir,"accounts.json");
  writeJsonFileAtomic(old,{v:1}); writeJsonFileAtomic(legacyAccount,{},0o600);
  mkdirSync(join(dir,"claude"));
  writeFileSync(join(dir,"claude","flag"),"test");
  initStorage(config,"controller");
  assert.equal(readlinkSync(old),"config/settings.json");
  assert.ok(lstatSync(legacyAccount).isFile());
  assert.equal(initClaude(dir,join(dir,"claude")),join(dir,"execution/harness/claude"));
  assert.equal(readFileSync(join(initClaude(dir),"flag"),"utf8"),"test");
  assert.equal(initClaude(dir,"/custom/claude"),"/custom/claude");
  initStorage(config,"courier");
  assert.equal(readlinkSync(legacyAccount),"state/accounts.json");
  assert.equal(lstatSync(config.accountsPath).mode & 0o777,0o600);
  writeJsonFileAtomic(config.settingsPath,{v:2});
  assert.equal(JSON.parse(readFileSync(old,"utf8")).v,2);
  writeJsonFileAtomic(old,{v:3});
  assert.equal(readablePath(dir,"settings.json"),old);
  initStorage(config,"controller"); initStorage(config,"controller");
  assert.equal(JSON.parse(readFileSync(config.settingsPath,"utf8")).v,3);
  const archive = join(dir,"archive");
  assert.equal(readdirSync(archive).length,1);
  assert.equal(JSON.parse(readFileSync(join(archive,readdirSync(archive)[0]!),"utf8")).v,2);
});

test("迁移不覆盖双份数据、错误链接和路径覆盖项", t => {
  const {dir,config} = fixture(t);
  const old = join(dir,"prefs.json");
  writeFileSync(old,"one"); writeJsonFileAtomic(config.prefsPath,{v:2});
  assert.throws(()=>initStorage(config,"controller"),/冲突/);
  assert.equal(readFileSync(old,"utf8"),"one");
  initStorage({...config,prefsPath:join(dir,"custom")},"controller");
  assert.equal(readFileSync(old,"utf8"),"one");
  rmSync(old); symlinkSync("state/users.json",old);
  assert.throws(()=>initStorage(config,"controller"),/非预期/);
});

test("硬链接建好后中断可重入，遗漏上下文迁移标记仍会拒绝旧数据",t=>{
  const {dir,config} = fixture(t);
  writeJsonFileAtomic(config.usersPath,{});
  assert.throws(()=>requireExecutionLayout(dir),/迁移/);
  linkSync(config.usersPath,join(dir,"users.json"));
  initStorage(config,"controller");
  assert.equal(readlinkSync(join(dir,"users.json")),"state/users.json");
});

test("健康检查只报告未知目录、过期临时物、孤立目录和断链，不删除或跟随", async t=>{
  const {dir,config}=fixture(t);
  initStorage(config,"controller");
  const contexts=new ContextStore(dir);
  const p=contexts.paths(contexts.chat("u"));
  const tmp=join(p.work,"tmp");
  mkdirSync(tmp); utimesSync(tmp,1,1);
  mkdirSync(join(p.root,"..","alien"));
  mkdirSync(join(dir,"releases")); symlinkSync("a".repeat(40),join(dir,"releases/current"));
  symlinkSync(dir,join(p.home,"unknown")); writeFileSync(join(dir,"unexpected"),"ok");
  const result=await inspectStorage(dir,contexts);
  for (const name of ["unknown","unexpected","alien","30 天","current"]) assert.ok(result.warnings.some(w=>w.includes(name)),name);
  assert.ok(existsSync(tmp)); assert.equal(readFileSync(join(dir,"unexpected"),"utf8"),"ok");
  assert.equal(controlPath(dir,"state.json"),config.statePath);
});

test("兼容入口不指向缺失数据，Claude 目录冲突时不合并", t => {
  const {dir, config}=fixture(t);
  writeFileSync(join(dir,"settings.json"),"{}");
  initStorage(config,"controller");
  assert.ok(!readdirSync(dir).includes("dashboard-token"));
  mkdirSync(join(dir,"claude"));
  mkdirSync(join(dir,"execution/harness/claude"),{recursive:true});
  assert.throws(()=>initClaude(dir),/同时存在/);
  rmSync(config.settingsPath);
  assert.throws(()=>initStorage(config,"controller"),/非预期/);
});

test("默认 umask 下新装先写 schema 再装配控制面，周检不应报告自身权限问题", async t => {
  const {dir,config}=fixture(t);
  const mask=process.umask(0o022);
  try {
    requireExecutionLayout(dir);
    initStorage(config,"controller");
    initClaude(dir);
  } finally { process.umask(mask); }
  for (const name of ["execution","execution/harness","execution/harness/claude","config","state"]) {
    assert.equal(lstatSync(join(dir,name)).mode & 0o777,0o700,name);
  }
  const report = await inspectStorage(dir,new ContextStore(dir));
  assert.deepEqual(report.warnings,[]);
});
