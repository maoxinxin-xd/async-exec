/**
 * 生成物：schema/capability.schema.json（元 Schema，来自 src/meta-schema.ts）。
 *   npm run schema:build   写入
 *   npm run schema:check   只检查是否与已提交的一致（有漂移则退出码 1）
 *
 * 能力定义不在这个仓库里：各能力目录用 `async-exec build [--check]` 生成自己的 CAPABILITY.md / capability.json。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { renderMetaSchemaJson } from "../src/internal.js";

const check = process.argv.includes("--check");
const file = "schema/capability.schema.json";
const meta = renderMetaSchemaJson();
if ((existsSync(file) ? readFileSync(file, "utf8") : undefined) === meta) console.log(`  ok      ${file}`);
else if (check) {
  console.error(`  DRIFT   ${file}\n\n${file} is out of date. Run: npm run schema:build`);
  process.exit(1);
} else {
  writeFileSync(file, meta);
  console.log(`  wrote   ${file}`);
}
