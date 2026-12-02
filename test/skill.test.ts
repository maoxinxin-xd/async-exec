/**
 * skill 不能和代码脱节：字段参考覆盖元 Schema 的每个字段；链接都能打开；示例能通过校验；
 * “常见报错”表里引用的原文真实存在于源码中。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { capabilityMetaSchema } from "../src/index.js";
import { SKILL_NAME, validateTarget } from "../src/cli.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKILL = join(ROOT, "skills", SKILL_NAME);
const read = (f: string) => readFileSync(join(SKILL, f), "utf8");

function mdFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? mdFiles(p) : n.endsWith(".md") ? [p] : [];
  });
}

describe("skill：async-exec-capability", () => {
  it("SKILL.md 有合法的 frontmatter（name 与目录同名，description 不超过 1024 字符）", () => {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(read("SKILL.md"));
    assert.ok(m, "missing frontmatter");
    const fm = Object.fromEntries(m[1]!.split("\n").map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]));
    assert.equal(fm.name, SKILL_NAME);
    assert.match(fm.name!, /^[a-z0-9-]+$/);
    assert.ok(fm.description && fm.description.length > 50 && fm.description.length <= 1024, `description length ${fm.description?.length}`);
  });

  it("所有相对链接都指向 skill 内真实存在的文件（复制到别的项目后仍然有效）", () => {
    for (const file of mdFiles(SKILL)) {
      for (const [, href] of readFileSync(file, "utf8").matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|#|mailto:)/.test(href!)) continue;
        const target = resolve(dirname(file), href!.split("#")[0]!);
        assert.ok(target.startsWith(SKILL), `${file}: link leaves the skill: ${href}`);
        assert.ok(existsSync(target), `${file}: broken link ${href}`);
      }
    }
  });

  it("fields.md 覆盖元 Schema 里的每一个字段（新增字段时必须同步写说明）", () => {
    const doc = read("references/fields.md");
    const keys = new Set<string>(Object.keys((capabilityMetaSchema as any).properties));
    for (const def of Object.values((capabilityMetaSchema as any).definitions ?? {}) as any[]) for (const k of Object.keys(def.properties ?? {})) keys.add(k);
    const missing = [...keys].filter((k) => !doc.includes(`\`${k}\``) && !new RegExp("`[\\w.]*\\b" + k.replace("$", "\\$") + "\\b`").test(doc));
    assert.deepEqual(missing, [], `fields.md 缺少这些字段的说明：${missing.join(", ")}`);
  });

  it("示例能直接通过校验（没有错误）", async () => {
    const ex = join(SKILL, "examples");
    const dirs = readdirSync(ex).filter((n) => statSync(join(ex, n)).isDirectory());
    assert.ok(dirs.length >= 2);
    for (const n of dirs) {
      const r = await validateTarget(join(ex, n), { root: ROOT, config: {} });
      assert.deepEqual(r.errors, [], `${n}: ${r.errors.join("\n")}`);
      assert.deepEqual(r.warnings, [], `${n}: ${r.warnings.join("\n")}`);
    }
  });

  it("“常见报错”表里引用的原文真实存在于源码中", () => {
    const src = readdirSync(join(ROOT, "src"), { recursive: true })
      .filter((f) => String(f).endsWith(".ts"))
      .map((f) => readFileSync(join(ROOT, "src", String(f)), "utf8"))
      .join("\n");
    const table = read("SKILL.md").split("## 常见报错")[1]!.split("\n## ")[0]!;
    let checked = 0;
    for (const line of table.split("\n").filter((l) => l.startsWith("| `"))) {
      const quoted = /^\| `([^`]+)`/.exec(line)![1]!;
      // 去掉示例里的占位部分（引号里的名字、省略号、模板标签），剩下的片段必须逐字出现在源码里
      for (const frag of quoted.split(/"[^"]*"|…|\{\{[^}]*\}\}|\([^)]*\)|<[^>]*>/).map((s) => s.trim()).filter((s) => s.length >= 8)) {
        assert.ok(src.includes(frag), `SKILL.md 报错表的原文片段在源码里找不到：「${frag}」（来自 ${quoted}）`);
        checked++;
      }
    }
    assert.ok(checked >= 8, `checked ${checked} fragments`);
  });
});
