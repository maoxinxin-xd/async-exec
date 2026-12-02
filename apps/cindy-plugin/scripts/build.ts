/**
 * 构建插件包目录 plugin/：
 *   1) 为能力生成预编译校验器 → src/validators.generated.cjs（沙箱禁止动态代码）
 *   2) esbuild 打包 src/main.ts → plugin/main.js（浏览器、IIFE），并确认没有混入 Node 专属模块
 *   3) 由能力说明卡生成工具参数，写出 plugin/ghost.json（清单定义在 src/manifest.ts）
 *
 * 用法（在 apps/cindy-plugin 下）：npm run build
 */
import { build } from "esbuild";
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Executor, generateStandaloneValidators, MemoryStore } from "@miragari/async-exec";
import { ADDRESS, capability } from "../src/app.js";
import { buildManifest } from "../src/manifest.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const appBuild = (() => {
  try {
    const sha = execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim();
    const dirty = execSync("git status --porcelain", { cwd: root }).toString().trim() ? "+dirty" : "";
    return sha + dirty;
  } catch {
    return "unknown";
  }
})();

// 1) 预编译校验器
const { code, keys } = generateStandaloneValidators([capability]);
writeFileSync(join(root, "src/validators.generated.cjs"), code);
console.log(`validators: ${keys.length} schemas`);

// 2) 打包
const r = await build({
  entryPoints: [join(root, "src/main.ts")],
  absWorkingDir: root,
  tsconfig: join(root, "tsconfig.json"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome120",
  outfile: join(root, "plugin/main.js"),
  define: { __APP_BUILD__: JSON.stringify(appBuild) },
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
});
const out = Object.values(r.metafile.outputs)[0]!;
const leaked = Object.keys(r.metafile.inputs).filter((f) => /^node:|better-sqlite3|sqlite-store|src\/loader\.ts|src\/standalone\.ts|src\/index\.ts/.test(f));
if (leaked.length) throw new Error(`Node-only modules in the plugin bundle: ${leaked.join(", ")}`);
console.log(`main.js: ${(out.bytes / 1024).toFixed(0)} KB (build ${appBuild})`);

// 3) 清单
const ex = new Executor({ store: new MemoryStore() });
ex.register(capability);
const manifest = buildManifest(ex.describe(ADDRESS)!);
writeFileSync(join(root, "plugin/ghost.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`ghost.json: ${manifest.id}@${manifest.version}, ${manifest.tools.length} tools`);
