/**
 * 可移植性检查：把浏览器可用的入口按“浏览器平台”打包。只要还残留 node: 依赖或原生模块，就会失败。
 *   npm run check:portable
 */
import { build } from "esbuild";

for (const entry of ["core", "indexeddb"]) {
  const r = await build({
    entryPoints: [`src/${entry}.ts`],
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const inputs = Object.keys(r.metafile.inputs);
  const nodeish = inputs.filter((f) => /^node:|better-sqlite3|sqlite-store|loader\.ts|standalone\.ts/.test(f));
  const bytes = r.outputFiles[0]!.contents.length;
  console.log(`${entry} bundle (browser): ${(bytes / 1024).toFixed(0)} KB, ${inputs.length} input files`);
  if (nodeish.length) {
    console.error(`Node-only modules leaked into the portable entry "${entry}":`, nodeish);
    process.exit(1);
  }
}
console.log("portable ✓ (no node: builtins, no native modules, no file loader / SQLite / validator generator)");
