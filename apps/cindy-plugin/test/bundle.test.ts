import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const bundle = fileURLToPath(new URL("../plugin/main.js", import.meta.url));
const runner = fileURLToPath(new URL("./run-bundle.mjs", import.meta.url));

describe("打包产物（plugin/main.js）", () => {
  it("在禁止动态代码的环境里走通完整工具流程", () => {
    assert.ok(existsSync(bundle), "先运行 npm run build（npm test 会自动构建）");
    const out = execFileSync(process.execPath, ["--disallow-code-generation-from-strings", runner], { encoding: "utf8", timeout: 60_000 });
    const report = JSON.parse(out.trim().split("\n").pop()!);
    assert.equal(report.ok, true);
    assert.equal(report.env.validatorEngine, "precompiled");
    assert.match(String(report.env.evalAllowed), /^blocked/);
    assert.equal(report.requests, 3);
  });
});
