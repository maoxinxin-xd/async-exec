import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { runCli, SKILL_NAME } from "../src/cli.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "async-exec-cli-"));
  dirs.push(d);
  return d;
};

async function cli(args: string[], cwd = ROOT) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l), cwd });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("cli：new → validate → dry-run → build", () => {
  it("三种模板一生成就能通过校验", async () => {
    const d = tmp();
    assert.equal((await cli(["new", "demo.sync"], d)).code, 0);
    assert.equal((await cli(["new", "demo.poll", "--mode", "poll"], d)).code, 0);
    assert.equal((await cli(["new", "demo.cindy", "--driver", "cindy-media"], d)).code, 0);
    assert.ok(existsSync(join(d, "capabilities/demo.sync/fixtures/.gitkeep")));
    const v = await cli(["validate"], d);
    assert.equal(v.code, 0, v.out);
    assert.match(v.out, /3 个能力全部通过/);
    // 模板里的占位内容会被提醒（警告，不影响退出码）
    assert.match(v.out, /处 TODO 没改.*description/);
  });

  it("new：非法 id、已存在的目录、不支持的组合都给出用法错误", async () => {
    const d = tmp();
    assert.equal((await cli(["new", "bad id"], d)).code, 2);
    await cli(["new", "x.y"], d);
    const again = await cli(["new", "x.y"], d);
    assert.equal(again.code, 2);
    assert.match(again.err, /已存在/);
    assert.equal((await cli(["new", "x.z", "--driver", "cindy-media", "--mode", "poll"], d)).code, 2);
  });

  it("--ts：build 生成规范化 capability.json 与 CAPABILITY.md；改了源文件后 build --check 报过期", async () => {
    const d = tmp();
    // 让模板里的 "@miragari/async-exec" 能在临时目录解析到本仓库源码
    assert.equal((await cli(["new", "demo.ts", "--ts"], d)).code, 0);
    const src = join(d, "capabilities/demo.ts/capability.ts");
    writeFileSync(src, readFileSync(src, "utf8").replace('"@miragari/async-exec"', JSON.stringify(join(ROOT, "src/index.ts"))));
    const b = await cli(["build"], d);
    assert.equal(b.code, 0, b.out + b.err);
    assert.ok(existsSync(join(d, "capabilities/demo.ts/capability.json")));
    assert.ok(existsSync(join(d, "capabilities/demo.ts/CAPABILITY.md")));
    assert.equal((await cli(["build", "--check"], d)).code, 0);
    assert.equal((await cli(["validate"], d)).code, 0);
    // 真实使用时每条命令是独立进程：用新进程检查改动后的源文件（同一进程里 tsx 会缓存已加载的模块）
    writeFileSync(src, readFileSync(src, "utf8").replace('version: "1"', 'version: "2"'));
    const c = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(ROOT, "src/bin.ts"), "build", "--check"], { cwd: d, encoding: "utf8" });
    assert.equal(c.status, 1, c.stdout + c.stderr);
    assert.match(c.stdout, /DRIFT .*capability\.json/);
  });

  it("validate：拼写错误给出 did you mean；示例不合法、证据缺失都算错误；--json 可机读", async () => {
    const d = tmp();
    await cli(["new", "demo.v"], d);
    const file = join(d, "capabilities/demo.v/capability.json");
    const def = JSON.parse(readFileSync(file, "utf8"));
    def.completoin = def.completion;
    delete def.completion;
    writeFileSync(file, JSON.stringify(def));
    let v = await cli(["validate"], d);
    assert.equal(v.code, 1);
    assert.match(v.out, /did you mean "completion"/);

    def.completion = def.completoin;
    delete def.completoin;
    def.scenarios = { generate: { example: { prompt: "" } } };
    def.verified = { date: "2026-12-02", evidence: ["capabilities/demo.v/fixtures/missing.json"] };
    writeFileSync(file, JSON.stringify(def));
    v = await cli(["validate", "--json"], d);
    assert.equal(v.code, 1);
    const [r] = JSON.parse(v.out);
    assert.ok(r.errors.some((e: string) => /example is invalid/.test(e)), r.errors.join("\n"));
    assert.ok(r.errors.some((e: string) => /missing\.json" does not exist/.test(e)), r.errors.join("\n"));
  });

  it("validate：仓库里的真实能力与 skill 示例全部通过", async () => {
    assert.equal((await cli(["validate", "capabilities"])).code, 0);
    const v = await cli(["validate", `skills/${SKILL_NAME}/examples`]);
    assert.equal(v.code, 0, v.out);
  });

  it("dry-run：用场景示例，显示补全后的入参与请求；密钥是占位符；不调用全局 fetch", async () => {
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = (async () => {
      called++;
      throw new Error("network must not be used");
    }) as typeof fetch;
    try {
      const r = await cli(["dry-run", "capabilities/image.seedream-5-pro", "--scenario", "layers"]);
      assert.equal(r.code, 0, r.out + r.err);
      assert.match(r.out, /POST https:\/\/ark\.cn-beijing\.volces\.com\/api\/v3\/images\/generations/);
      assert.match(r.out, /Authorization: Bearer <secret:ARK_API_KEY>/);
      assert.match(r.out, /"model": "doubao-seedream-5-0-pro-260628"/);
      assert.match(r.out, /"layer_decomposition": true/);
      assert.equal(called, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("dry-run：cindy-media 显示宿主消息；--config 覆盖配置；--input 读文件", async () => {
    const r = await cli(["dry-run", "capabilities/image.seedream-5-pro.cindy-media", "--input", '{"prompt":"猫","size":"1K"}']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /cindy\.send/);
    assert.match(r.out, /"model": "bytedance-seed\/seedream-5-pro"/);

    const d = tmp();
    writeFileSync(join(d, "in.json"), '{"prompt":"x"}');
    const c = await cli(["dry-run", join(ROOT, "capabilities/image.seedream-5-pro"), "--scenario", "generate", "--input", "@in.json", "--config", "BASE_URL=https://staging.example.com"], d);
    assert.equal(c.code, 0, c.err);
    assert.match(c.out, /POST https:\/\/staging\.example\.com\//);
  });

  it("dry-run：入参不合法时退出码 1 并说明原因；多个场景不指定时是用法错误", async () => {
    const bad = await cli(["dry-run", "capabilities/image.seedream-5-pro", "--scenario", "generate", "--input", '{"prompt":"x","nope":1}']);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /unknown field "nope"/);
    const amb = await cli(["dry-run", "capabilities/image.seedream-5-pro"]);
    assert.equal(amb.code, 2);
    assert.match(amb.err, /--scenario/);
  });

  it("describe：输出说明卡（扁平、严格的入参 Schema）", async () => {
    const r = await cli(["describe", "capabilities/image.seedream-5-pro", "--scenario", "layers"]);
    assert.equal(r.code, 0, r.err);
    const card = JSON.parse(r.out);
    assert.equal(card.address, "image.seedream-5-pro#layers");
    assert.equal(card.inputSchema.additionalProperties, false);
    assert.deepEqual(card.fixed, { layer_decomposition: true });
  });
});

describe("cli：skill 与杂项", () => {
  it("skill install 复制完整的 skill；已存在时不覆盖，--force 覆盖", async () => {
    const d = tmp();
    const r = await cli(["skill", "install"], d);
    assert.equal(r.code, 0, r.err);
    const dest = join(d, ".claude/skills", SKILL_NAME);
    for (const f of ["SKILL.md", "references/fields.md", "references/scenarios.md", "references/evidence.md", "references/checklist.md"]) {
      assert.ok(existsSync(join(dest, f)), f);
    }
    assert.equal((await cli(["skill", "install"], d)).code, 2);
    assert.equal((await cli(["skill", "install", "--force"], d)).code, 0);
    assert.equal((await cli(["skill", "install", "--to", "agents/skills"], d)).code, 0);
    assert.ok(existsSync(join(d, "agents/skills", SKILL_NAME, "SKILL.md")));
    assert.ok((await cli(["skill", "path"])).out.endsWith(join("skills", SKILL_NAME)));
  });

  it("--help / --version / 未知命令", async () => {
    assert.equal((await cli(["--help"])).code, 0);
    const v = await cli(["--version"]);
    assert.equal(v.out, JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
    const u = await cli(["frobnicate"]);
    assert.equal(u.code, 2);
    assert.match(u.err, /未知命令/);
    assert.equal((await cli([])).code, 2);
  });
});
