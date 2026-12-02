/**
 * 生成物：
 *   schema/capability.schema.json                 元 Schema（来自 src/meta-schema.ts）
 *   capabilities/<id>/capability.json             权威定义（来自同目录 capability.ts 的默认导出，规范化 JSON）
 *   capabilities/<id>/CAPABILITY.md               说明文档（来自定义本身）
 *
 *   npm run capabilities:build     写入
 *   npm run capabilities:check     只检查是否与已提交的一致（有漂移则退出码 1）
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { exportCapability, renderCapabilityMarkdown, type CapabilityDef } from "../src/index.js";
import { renderMetaSchemaJson } from "../src/internal.js";

const check = process.argv.includes("--check");
let drift = 0;

function emit(file: string, content: string) {
  const cur = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (cur === content) return console.log(`  ok      ${file}`);
  if (check) {
    drift++;
    return console.log(`  DRIFT   ${file}`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  console.log(`  wrote   ${file}`);
}

emit("schema/capability.schema.json", renderMetaSchemaJson());

for (const name of readdirSync("capabilities").sort()) {
  const dir = join("capabilities", name);
  const src = join(dir, "capability.ts");
  if (!statSync(dir).isDirectory() || !existsSync(src)) continue;
  const def = (await import(pathToFileURL(join(process.cwd(), src)).href)).default as CapabilityDef;
  const { json, droppedHooks } = exportCapability(def);
  if (droppedHooks.length) console.log(`  note    ${def.id}: code hooks are not exported to JSON (${droppedHooks.join(", ")})`);
  emit(join(dir, "capability.json"), json);
  emit(join(dir, "CAPABILITY.md"), renderCapabilityMarkdown(def));
}

if (check && drift) {
  console.error(`\n${drift} generated file(s) are out of date. Run: npm run capabilities:build`);
  process.exit(1);
}
