/**
 * 本仓库的生成物：
 *   schema/capability.schema.json        元 Schema（来自 src/meta-schema.ts）
 *   capabilities/<id>/capability.json    由同目录 capability.ts 生成的规范化定义
 *   capabilities/<id>/CAPABILITY.md      说明文档
 *   archive/<id>/…                       已归档定义的同类生成物
 *
 *   npm run capabilities:build     写入
 *   npm run capabilities:check     只检查是否与已提交的一致（有漂移则退出码 1）
 *
 * 能力部分与对外的 `async-exec build` 是同一实现（src/cli.ts）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { buildDir } from "../src/cli.js";
import { renderMetaSchemaJson } from "../src/internal.js";

const check = process.argv.includes("--check");
const io = { out: (l: string) => console.log(l), err: (l: string) => console.error(l), cwd: process.cwd() };

let drift = 0;
const metaFile = "schema/capability.schema.json";
const meta = renderMetaSchemaJson();
if ((existsSync(metaFile) ? readFileSync(metaFile, "utf8") : undefined) === meta) io.out(`  ok      ${metaFile}`);
else if (check) {
  drift++;
  io.out(`  DRIFT   ${metaFile}`);
} else {
  writeFileSync(metaFile, meta);
  io.out(`  wrote   ${metaFile}`);
}

let errors = 0;
// archive/ 里是已归档的定义：不再维护，但生成物仍要与定义一致（SDK 改了渲染方式时一起更新）
for (const dir of ["capabilities", "archive"]) {
  const r = await buildDir(dir, { check, io });
  drift += r.drift;
  errors += r.errors;
}
if (errors) process.exit(1);
if (check && drift) {
  console.error(`\n${drift} generated file(s) are out of date. Run: npm run capabilities:build`);
  process.exit(1);
}
