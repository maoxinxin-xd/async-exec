import { type Driver } from "./driver.js";
import { type CapabilityDef } from "./types.js";
/** 用 TS / JS 写的定义源文件（默认导出一个能力定义） */
export declare const MODULE_FILE_NAMES: readonly ["capability.ts", "capability.mts", "capability.mjs", "capability.js"];
export declare const SKILL_NAME = "async-exec-capability";
export interface CliIO {
    out(line: string): void;
    err(line: string): void;
    cwd: string;
}
export interface Loaded {
    def: CapabilityDef;
    /** 定义文件 */
    file: string;
    /** 能力目录 */
    dir: string;
    kind: "data" | "module";
}
export declare function loadAt(path: string): Promise<Loaded>;
/**
 * 加载 --driver 指定的模块：包名（从当前目录解析）或文件路径。
 * 模块的默认导出（或名为 driver 的导出）是一个 Driver，或返回 Driver 的无参工厂函数。
 */
export declare function loadDrivers(specs: string[], cwd: string): Promise<Driver[]>;
export interface ValidateResult {
    id?: string;
    file: string;
    ok: boolean;
    errors: string[];
    warnings: string[];
    suggestions: string[];
    notes: string[];
    scenarios: string[];
    secrets: string[];
    config: string[];
}
export declare function validateTarget(target: string, opts: {
    root: string;
    config: Record<string, string>;
    drivers?: Driver[];
    skipEvidence?: boolean;
}): Promise<ValidateResult>;
/**
 * 生成物：用 TS/JS 写定义时生成规范化的 capability.json；每个能力生成 CAPABILITY.md。
 * --check 只比对，不写入；有差异则退出码 1。
 */
export declare function buildDir(dir: string, opts: {
    check: boolean;
    io: CliIO;
    drivers?: Driver[];
}): Promise<{
    drift: number;
    errors: number;
}>;
export declare function scaffold(id: string, opts: {
    mode: "sync" | "poll";
}): Record<string, unknown>;
export declare const skillSourceDir: () => string;
export declare const HELP = "async-exec \u2014\u2014 \u80FD\u529B\u5B9A\u4E49\u7684\u547D\u4EE4\u884C\u5DE5\u5177\uFF08\u4E0D\u53D1\u7F51\u7EDC\u8BF7\u6C42\uFF0C\u4E0D\u8BFB\u53D6\u771F\u5B9E\u5BC6\u94A5\uFF09\n\n\u7528\u6CD5\uFF1Aasync-exec <\u547D\u4EE4> [\u53C2\u6570]\n\n  new <id>                 \u65B0\u5EFA\u80FD\u529B\u76EE\u5F55\uFF08capability.json + fixtures/\uFF09\n      --dir <\u76EE\u5F55>          \u7F3A\u7701 capabilities\n      --mode sync|poll   --ts\uFF08\u751F\u6210 capability.ts\uFF09   --force\n  validate [\u8DEF\u5F84...]        \u6821\u9A8C\u80FD\u529B\uFF1A\u5143 Schema\u3001\u6A21\u677F\u3001\u63D0\u53D6\u8DEF\u5F84\u3001\u573A\u666F\u3001\u89C4\u5219\u3001\u9519\u8BEF\u76EE\u5F55\u3001\u793A\u4F8B\u3001\u8BC1\u636E\u8DEF\u5F84\n      --root <\u76EE\u5F55>         \u8BC1\u636E\u8DEF\u5F84\u7684\u57FA\u51C6\u76EE\u5F55\uFF0C\u7F3A\u7701\u5F53\u524D\u76EE\u5F55\n      --config NAME=value   \u90E8\u7F72\u914D\u7F6E\uFF08\u53EF\u91CD\u590D\uFF09     --json   \u673A\u5668\u53EF\u8BFB\u8F93\u51FA\n      --driver <\u5305\u540D|\u6587\u4EF6>   \u52A0\u8F7D\u7B2C\u4E09\u65B9 driver\uFF08\u53EF\u91CD\u590D\uFF1Bvalidate / dry-run / describe / build \u90FD\u652F\u6301\uFF09\n      --skip-evidence       \u4E0D\u68C0\u67E5\u8BC1\u636E\u8DEF\u5F84\uFF08\u6821\u9A8C\u4ECE npm \u5B89\u88C5\u6765\u7684\u5B9A\u4E49\u65F6\u7528\uFF1A\u8BC1\u636E\u6587\u4EF6\u5728\u53D1\u5E03\u65B9\u7684\u4ED3\u5E93\u91CC\uFF09\n  dry-run <\u8DEF\u5F84>            \u9884\u6F14\uFF1A\u663E\u793A\u8865\u5168\u540E\u7684\u5165\u53C2\u548C\u5C06\u8981\u53D1\u51FA\u7684\u8BF7\u6C42\uFF08\u4E0D\u53D1\u9001\uFF1B\u5BC6\u94A5\u663E\u793A\u4E3A\u5360\u4F4D\u7B26\uFF09\n      --scenario <\u540D\u79F0>     --input <JSON|@\u6587\u4EF6>\uFF08\u7F3A\u7701\u7528\u573A\u666F example\uFF09   --config NAME=value\n  describe <\u8DEF\u5F84>           \u8F93\u51FA\u80FD\u529B\u8BF4\u660E\u5361\uFF08Agent \u770B\u5230\u7684\u6241\u5E73 Schema\u3001\u793A\u4F8B\u3001\u89C4\u5219\u3001\u9519\u8BEF\u76EE\u5F55\uFF09\n      --scenario <\u540D\u79F0>\n  build [\u76EE\u5F55]              \u751F\u6210 CAPABILITY.md\uFF1BTS/JS \u5199\u7684\u5B9A\u4E49\u540C\u65F6\u751F\u6210\u89C4\u8303\u5316 capability.json\n      --check               \u53EA\u68C0\u67E5\u751F\u6210\u7269\u662F\u5426\u8FC7\u671F\uFF08CI \u7528\uFF09\uFF0C\u8FC7\u671F\u5219\u9000\u51FA\u7801 1\n  skill install             \u628A\u7EF4\u62A4\u80FD\u529B\u7684 Agent skill \u5B89\u88C5\u5230\u9879\u76EE\u91CC\uFF08\u7F3A\u7701 .claude/skills\uFF09\n      --to <\u76EE\u5F55>  --force\n  skill path                \u8F93\u51FA skill \u5728\u5305\u91CC\u7684\u4F4D\u7F6E\n\n\u8DEF\u5F84\u53EF\u4EE5\u662F\u80FD\u529B\u76EE\u5F55\u3001\u5B9A\u4E49\u6587\u4EF6\uFF0C\u6216\u5305\u542B\u591A\u4E2A\u80FD\u529B\u76EE\u5F55\u7684\u76EE\u5F55\uFF08\u7F3A\u7701 ./capabilities\uFF09\u3002\nTypeScript \u5B9A\u4E49\uFF08capability.ts\uFF09\u9700\u8981 Node \u80FD\u6267\u884C .ts\uFF0C\u5426\u5219\u7528\uFF1Anpx tsx node_modules/.bin/async-exec <\u547D\u4EE4>\n\u9000\u51FA\u7801\uFF1A0 \u6210\u529F\uFF1B1 \u6821\u9A8C / \u68C0\u67E5\u4E0D\u901A\u8FC7\uFF1B2 \u7528\u6CD5\u9519\u8BEF\u3002";
export declare function runCli(argv: string[], io?: CliIO): Promise<number>;
