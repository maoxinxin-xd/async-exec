/**
 * 命令行工具 `async-exec`：新增 / 校验 / 预演 / 生成文档 / 安装 skill。入口见 bin.ts。
 * 全部命令不发任何网络请求、不读取真实密钥。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderCapabilityMarkdown } from "./docs.js";
import { taskError, type Driver, type DriverRegistry } from "./driver.js";
import { builtinRegistry } from "./drivers/index.js";
import { CapabilityError, ScenarioError } from "./errors.js";
import { execOf } from "./execution.js";
import { Executor, createExecutor } from "./executor.js";
import { exportCapability } from "./format.js";
import { CAPABILITY_FILE_NAMES, checkEvidence, loadCapability } from "./loader.js";
import { MemoryStore } from "./memory-store.js";
import { CAPABILITY_SCHEMA_URL } from "./meta-schema.js";
import { addressOf } from "./scenario.js";
import { validateCapability } from "./schema.js";
import { render } from "./template.js";
import { isTerminal, type CapabilityDef, type ConfigValue } from "./types.js";

/** 用 TS / JS 写的定义源文件（默认导出一个能力定义） */
export const MODULE_FILE_NAMES = ["capability.ts", "capability.mts", "capability.mjs", "capability.js"] as const;
export const SKILL_NAME = "async-exec-capability";

/** 包根目录：dist/cli.js 或 src/cli.ts 的上一级 */
const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));

export interface CliIO {
  out(line: string): void;
  err(line: string): void;
  cwd: string;
}

const defaultIO: CliIO = { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`), cwd: process.cwd() };

class UsageError extends Error {}

// ───────────────────────── 参数解析 ─────────────────────────

interface Args {
  _: string[];
  flags: Record<string, string | true>;
  config: Record<string, string>;
  /** --driver：第三方 driver 模块（可重复） */
  drivers: string[];
}

const BOOLEAN_FLAGS = new Set(["check", "json", "force", "ts", "help", "version", "skip-evidence"]);

function parseArgs(argv: string[]): Args {
  const a: Args = { _: [], flags: {}, config: {}, drivers: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === "-h") a.flags.help = true;
    else if (t === "-v") a.flags.version = true;
    else if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq > 0 ? t.slice(2, eq) : t.slice(2);
      let value: string | true;
      if (eq > 0) value = t.slice(eq + 1);
      else if (BOOLEAN_FLAGS.has(name)) value = true;
      else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) throw new UsageError(`--${name} 需要一个值`);
        value = next;
        i++;
      }
      if (name === "config") {
        const s = String(value);
        const k = s.indexOf("=");
        if (k <= 0) throw new UsageError(`--config 的格式是 NAME=value，收到 "${s}"`);
        a.config[s.slice(0, k)] = s.slice(k + 1);
      } else if (name === "driver") a.drivers.push(String(value));
      else a.flags[name] = value;
    } else a._.push(t);
  }
  return a;
}

const str = (a: Args, name: string): string | undefined => (typeof a.flags[name] === "string" ? (a.flags[name] as string) : undefined);

// ───────────────────────── 加载 ─────────────────────────

export interface Loaded {
  def: CapabilityDef;
  /** 定义文件 */
  file: string;
  /** 能力目录 */
  dir: string;
  kind: "data" | "module";
}

function findDefinitionFile(dir: string): { file: string; kind: "data" | "module" } | undefined {
  for (const f of CAPABILITY_FILE_NAMES) if (existsSync(join(dir, f))) return { file: join(dir, f), kind: "data" };
  for (const f of MODULE_FILE_NAMES) if (existsSync(join(dir, f))) return { file: join(dir, f), kind: "module" };
  return undefined;
}

const looksLikeCapability = (v: unknown): v is CapabilityDef =>
  !!v && typeof v === "object" && typeof (v as CapabilityDef).id === "string" && "input" in (v as object) && "completion" in (v as object);

async function importModule(file: string): Promise<CapabilityDef> {
  let mod: Record<string, unknown>;
  try {
    const url = pathToFileURL(resolve(file));
    url.searchParams.set("mtime", String(statSync(file).mtimeMs)); // 同一进程里文件改动后重新加载，而不是拿缓存
    mod = (await import(url.href)) as Record<string, unknown>;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (/\.m?ts$/.test(file) && (code === "ERR_UNKNOWN_FILE_EXTENSION" || code === "ERR_MODULE_NOT_FOUND")) {
      throw new CapabilityError(`无法直接加载 TypeScript 定义 ${file}`, [
        `当前 Node 不能执行 .ts（或 .ts 里的 .js 导入无法解析）。改用 tsx 运行：npx tsx node_modules/.bin/async-exec …`,
        `原始错误：${(e as Error).message.split("\n")[0]}`,
      ]);
    }
    throw new CapabilityError(`加载 ${file} 失败`, [(e as Error).message.split("\n")[0] ?? String(e)]);
  }
  if (looksLikeCapability(mod.default)) return mod.default;
  const named = Object.values(mod).filter(looksLikeCapability);
  if (named.length === 1) return named[0]!;
  throw new CapabilityError(`${file} 没有导出能力定义`, [
    named.length ? `找到 ${named.length} 个能力定义，请用 export default 指定一个` : "请用 export default 导出 defineCapability({...}) 的结果",
  ]);
}

export async function loadAt(path: string): Promise<Loaded> {
  const p = resolve(path);
  if (!existsSync(p)) throw new UsageError(`找不到 ${path}`);
  let file = p;
  let kind: "data" | "module";
  if (statSync(p).isDirectory()) {
    const found = findDefinitionFile(p);
    if (!found) throw new UsageError(`${path} 里没有 capability.json / .yaml / .ts`);
    ({ file, kind } = found);
  } else kind = /\.(json|ya?ml)$/i.test(p) ? "data" : "module";
  const def = kind === "data" ? loadCapability(file) : await importModule(file);
  return { def, file, dir: dirname(file), kind };
}

/** 把参数展开成能力目录 / 文件：能力目录本身、能力文件，或“包含若干能力目录的目录” */
function collectTargets(paths: string[], cwd: string): string[] {
  const list = paths.length ? paths : [existsSync(join(cwd, "capabilities")) ? "capabilities" : "."];
  const out: string[] = [];
  for (const raw of list) {
    const p = resolve(cwd, raw);
    if (!existsSync(p)) throw new UsageError(`找不到 ${raw}`);
    if (!statSync(p).isDirectory() || findDefinitionFile(p)) {
      out.push(p);
      continue;
    }
    const subs = readdirSync(p)
      .sort()
      .map((n) => join(p, n))
      .filter((d) => statSync(d).isDirectory() && findDefinitionFile(d));
    if (!subs.length) throw new UsageError(`${raw} 下没有找到能力（需要 <目录>/capability.json|yaml|ts）`);
    out.push(...subs);
  }
  return out;
}

// ───────────────────────── 第三方 driver ─────────────────────────

const looksLikeDriver = (v: unknown): v is Driver =>
  !!v && typeof v === "object" && typeof (v as Driver).name === "string" && typeof (v as Driver).submit === "function" && typeof (v as Driver).validate === "function";

/**
 * 加载 --driver 指定的模块：包名（从当前目录解析）或文件路径。
 * 模块的默认导出（或名为 driver 的导出）是一个 Driver，或返回 Driver 的无参工厂函数。
 */
export async function loadDrivers(specs: string[], cwd: string): Promise<Driver[]> {
  const out: Driver[] = [];
  for (const spec of specs) {
    // 写成路径（./ ../ / 开头，或当前目录下确有此文件）按文件加载，否则按包名从当前目录解析
    const isPath = /^(\.{1,2}[\\/]|\/|[A-Za-z]:[\\/])/.test(spec) || existsSync(resolve(cwd, spec));
    let url: string;
    try {
      if (isPath && !existsSync(resolve(cwd, spec))) throw new Error(`文件不存在：${resolve(cwd, spec)}`);
      url = pathToFileURL(isPath ? resolve(cwd, spec) : createRequire(join(cwd, "package.json")).resolve(spec)).href;
    } catch (e) {
      throw new UsageError(`找不到 driver 模块 "${spec}"：${(e as Error).message.split("\n")[0]}`);
    }
    let mod: Record<string, unknown>;
    try {
      mod = (await import(url)) as Record<string, unknown>;
    } catch (e) {
      throw new UsageError(`加载 driver 模块 "${spec}" 失败：${(e as Error).message.split("\n")[0]}`);
    }
    let d: unknown = mod.default ?? mod.driver;
    if (typeof d === "function") d = (d as () => unknown)();
    if (!looksLikeDriver(d)) throw new UsageError(`driver 模块 "${spec}" 的默认导出不是 Driver（或返回 Driver 的无参工厂函数）`);
    out.push(d);
  }
  return out;
}

function registryWith(drivers: Driver[]): DriverRegistry {
  const reg = new Map(builtinRegistry());
  for (const d of drivers) reg.set(d.name, d);
  return reg;
}

/** 能力用了没加载的第三方 driver 时，告诉作者怎么加载 */
function driverHint(problems: string[]): string[] {
  return problems.some((p) => /driver "x-[^"]*" is not supported/.test(p))
    ? [...problems, "第三方 driver 需要用 --driver <包名或文件> 加载，例如 --driver @miragari/async-exec-cindy"]
    : problems;
}

// ───────────────────────── 部署配置 ─────────────────────────

/**
 * 校验 / 预演时需要满足能力声明的部署配置：--config 给的值优先；没有默认值的必填项用占位值（并告知）。
 */
function configFor(def: CapabilityDef, given: Record<string, string>): { config: Record<string, ConfigValue>; placeholders: string[] } {
  const config: Record<string, ConfigValue> = { ...given };
  const placeholders: string[] = [];
  for (const [name, d] of Object.entries(def.config ?? {})) {
    if (name in config || d.default !== undefined || d.required === false) continue;
    let v: ConfigValue;
    if (d.enum?.length) v = d.enum[0]!;
    else if (d.type === "number") v = 0;
    else if (d.type === "boolean") v = false;
    else {
      const re = d.pattern ? safeRegex(d.pattern) : undefined;
      v = ["https://api.example.com", "example", "x", "0"].find((c) => !re || re.test(c)) ?? "placeholder";
    }
    config[name] = v;
    placeholders.push(`${name}=${String(v)}`);
  }
  return { config, placeholders };
}

function safeRegex(src: string): RegExp | undefined {
  try {
    return new RegExp(src);
  } catch {
    return undefined;
  }
}

const problemsOf = (e: unknown): string[] =>
  e instanceof CapabilityError ? (e.problems.length ? e.problems : [e.message]) : [(e as Error)?.message ?? String(e)];

// ───────────────────────── validate ─────────────────────────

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

export async function validateTarget(target: string, opts: { root: string; config: Record<string, string>; drivers?: Driver[]; skipEvidence?: boolean }): Promise<ValidateResult> {
  const drivers = opts.drivers ?? [];
  const r: ValidateResult = { file: target, ok: false, errors: [], warnings: [], suggestions: [], notes: [], scenarios: [], secrets: [], config: [] };
  let loaded: Loaded;
  try {
    loaded = await loadAt(target);
  } catch (e) {
    r.errors.push(...problemsOf(e));
    return r;
  }
  const { def } = loaded;
  r.file = loaded.file;
  r.id = def.id;

  // 1) 定义本身：元 Schema、模板、提取路径、场景、规则、错误目录
  try {
    const report = validateCapability(def, { drivers: registryWith(drivers) });
    r.warnings.push(...report.warnings);
    r.scenarios = report.scenarios;
    r.secrets = report.secrets;
    r.config = report.config;
    if (!report.portable) r.notes.push("用了代码钩子（hooks）：不可移植，JSON 里不会包含它们");
  } catch (e) {
    r.errors.push(...driverHint(problemsOf(e)));
    return r;
  }

  // 2) 部署配置与示例（示例按场景完整校验）
  const { config, placeholders } = configFor(def, opts.config);
  if (placeholders.length) r.notes.push(`校验示例时用了占位配置：${placeholders.join(", ")}（可用 --config NAME=value 提供）`);
  try {
    new Executor({ store: new MemoryStore(), config, drivers, logger: () => {} }).register(def);
  } catch (e) {
    r.errors.push(...problemsOf(e));
  }

  // 3) 证据路径（校验安装来的定义时，证据在发布方的仓库里，可以跳过）
  if (opts.skipEvidence) r.notes.push("跳过了证据路径检查（--skip-evidence）");
  else r.errors.push(...checkEvidence(def, opts.root));

  // 4) 建议（不影响退出码）：给 Agent 用的说明是否齐全
  const todos = findTodos(def);
  if (todos.length) r.warnings.push(`还有 ${todos.length} 处 TODO 没改（new 生成的占位内容会出现在说明卡和请求里）：${todos.slice(0, 8).join(", ")}${todos.length > 8 ? " …" : ""}`);
  if (!def.description) r.suggestions.push("缺少 description：一句话说明这个能力做什么、是否计费");
  for (const [name, sc] of Object.entries(def.scenarios ?? {})) {
    if (!sc.summary) r.suggestions.push(`scenarios.${name} 缺少 summary`);
    if (!sc.example) r.suggestions.push(`scenarios.${name} 缺少 example（Agent 和 dry-run 都依赖它）`);
  }
  if (!def.output) r.suggestions.push("缺少 output：结果不做结构校验");
  if (!def.verified) r.suggestions.push("缺少 verified：还没有记录真实调用的验证");
  if (def.policy?.idempotent === undefined) r.suggestions.push("policy.idempotent 未声明：缺省按不幂等处理（结果不明时不重发）；确认上游语义后显式写出");
  if (loaded.kind === "data") {
    const mod = MODULE_FILE_NAMES.map((f) => join(loaded.dir, f)).find((f) => existsSync(f));
    if (mod) r.notes.push(`同目录有 ${basename(mod)}：capability.json 应由它生成（async-exec build --check 检查是否同步）`);
  }

  r.ok = r.errors.length === 0;
  return r;
}

/** 定义里仍含 “TODO” 的字符串位置（模板占位没改） */
function findTodos(v: unknown, path = "", out: string[] = []): string[] {
  if (typeof v === "string") {
    if (/\bTODO\b/.test(v)) out.push(path || "(root)");
  } else if (Array.isArray(v)) v.forEach((x, i) => findTodos(x, `${path}[${i}]`, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (k !== "hooks") findTodos(x, path ? `${path}.${k}` : k, out);
  return out;
}

async function cmdValidate(a: Args, io: CliIO): Promise<number> {
  const root = resolve(io.cwd, str(a, "root") ?? ".");
  const drivers = await loadDrivers(a.drivers, io.cwd);
  const results: ValidateResult[] = [];
  for (const t of collectTargets(a._, io.cwd)) results.push(await validateTarget(t, { root, config: a.config, drivers, skipEvidence: a.flags["skip-evidence"] === true }));
  if (a.flags.json) {
    io.out(JSON.stringify(results, null, 2));
  } else {
    for (const r of results) {
      io.out(`${r.ok ? "✓" : "✗"} ${r.id ?? "(无法加载)"}  ${relative(io.cwd, r.file) || r.file}`);
      const meta = [r.scenarios.length ? `场景 ${r.scenarios.join(", ")}` : "", r.secrets.length ? `密钥 ${r.secrets.join(", ")}` : "", r.config.length ? `配置 ${r.config.join(", ")}` : ""].filter(Boolean);
      if (meta.length) io.out(`    ${meta.join(" · ")}`);
      for (const e of r.errors) io.out(`    ✗ ${e}`);
      for (const w of r.warnings) io.out(`    ⚠ ${w}`);
      for (const s of r.suggestions) io.out(`    · 建议：${s}`);
      for (const n of r.notes) io.out(`    ℹ ${n}`);
    }
    const bad = results.filter((r) => !r.ok).length;
    io.out("");
    io.out(bad ? `${bad} / ${results.length} 个能力有错误` : `${results.length} 个能力全部通过`);
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

// ───────────────────────── dry-run ─────────────────────────

function readJsonArg(v: string, cwd: string): unknown {
  const text = v.startsWith("@") ? readFileSync(resolve(cwd, v.slice(1)), "utf8") : v;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--input 不是合法 JSON：${(e as Error).message}`);
  }
}

function pickScenario(def: CapabilityDef, requested?: string): string | undefined {
  const names = Object.keys(def.scenarios ?? {});
  if (!names.length) {
    if (requested) throw new UsageError(`${def.id} 没有场景，不要传 --scenario`);
    return undefined;
  }
  if (requested) {
    if (!names.includes(requested)) throw new UsageError(`场景 "${requested}" 不存在，可选：${names.join(", ")}`);
    return requested;
  }
  if (names.length === 1) return names[0];
  throw new UsageError(`${def.id} 有多个场景，用 --scenario 指定：${names.join(", ")}`);
}

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

function bodyText(body: unknown): string {
  if (typeof body !== "string") return pretty(body);
  try {
    return pretty(JSON.parse(body));
  } catch {
    return body;
  }
}

async function cmdDryRun(a: Args, io: CliIO): Promise<number> {
  if (a._.length !== 1) throw new UsageError("用法：async-exec dry-run <能力目录或文件> [--scenario 名称] [--input JSON|@文件] [--config NAME=value]");
  const { def } = await loadAt(resolve(io.cwd, a._[0]!));
  const scenario = pickScenario(def, str(a, "scenario"));
  const input = str(a, "input") !== undefined ? readJsonArg(str(a, "input")!, io.cwd) : def.scenarios?.[scenario ?? ""]?.example;
  if (input === undefined) throw new UsageError(`没有 --input，且${scenario ? `场景 ${scenario}` : "能力"}没有 example 可用`);
  const driver = execOf(def).driver;
  const extra = await loadDrivers(a.drivers, io.cwd);
  const real = registryWith(extra).get(driver);
  if (!real) throw new UsageError(`这个能力用的是 driver "${driver}"，没有加载。用 --driver <包名或文件> 加载它`);

  const captured: unknown[] = [];
  const reply = { status: 400, body: '{"dryRun":true}' };
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    captured.push({ method: init?.method ?? "GET", url: String(url), headers: { ...(init?.headers as Record<string, string>) }, body: init?.body });
    return new Response(reply.body, { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  // 非 http 的 driver：不调用它的 submit（可能有副作用），只把 execution.submit 按模板渲染出来
  const preview: Driver[] =
    driver === "http"
      ? []
      : [
          {
            name: real.name,
            validate: (e, c) => real.validate(e, c),
            templates: (e, l) => real.templates(e, l),
            supportsCancel: () => false,
            submit: async (execution, ctx) => {
              captured.push(await render((execution as { submit?: unknown }).submit, ctx.template));
              return { kind: "rejected", error: taskError("UPSTREAM_REJECTED", "dry-run", false), retry: false };
            },
          },
        ];
  const { config, placeholders } = configFor(def, a.config);
  const ex = await createExecutor(
    {
      store: new MemoryStore(),
      fetch: fakeFetch,
      secrets: (name) => `<secret:${name}>`,
      config,
      drivers: [...extra.filter((d) => d.name !== driver), ...preview],
      logger: () => {},
    },
    [def],
  );
  try {
    const address = addressOf(def.id, scenario);
    const { taskId } = await ex.submit(address, input);
    let t = await ex.wait(taskId, { timeoutMs: 10_000 });
    for (let i = 0; i < 50 && t && !isTerminal(t.status) && !captured.length; i++) t = await ex.wait(taskId, { timeoutMs: 100 });
    io.out(`能力：${address}`);
    if (placeholders.length) io.out(`占位配置：${placeholders.join(", ")}（用 --config NAME=value 提供真实值）`);
    if (t?.status === "failed" && t.error?.code === "VALIDATION") {
      io.out("");
      io.out("✗ 入参没有通过校验，不会发出任何请求：");
      io.out(`  ${t.error.message}`);
      if (t.error.details) io.out(pretty(t.error.details).replace(/^/gm, "  "));
      return 1;
    }
    if (t?.status === "failed" && t.error?.code === "CONFIG") {
      io.out("");
      io.out(`✗ 渲染请求失败（CONFIG）：${t.error.message}`);
      return 1;
    }
    io.out("");
    io.out("入参（补全缺省值、合入固定值之后）：");
    io.out(pretty(t?.input).replace(/^/gm, "  "));
    io.out("");
    io.out("将要发出的请求（dry-run，未发送；密钥显示为 <secret:名称>）：");
    const first = captured[0] as Record<string, unknown> | undefined;
    if (!first) io.out("  （没有捕获到请求）");
    else if (driver === "http") {
      const req = first as { method: string; url: string; headers: Record<string, string>; body?: unknown };
      io.out(`  ${req.method} ${req.url}`);
      for (const [k, v] of Object.entries(req.headers)) io.out(`  ${k}: ${v}`);
      if (req.body !== undefined) io.out(bodyText(req.body).replace(/^/gm, "  "));
    } else {
      io.out(`  交给 driver ${driver} 的 execution.submit（模板已渲染；driver 自己怎么发送不在预演范围内）：`);
      io.out(pretty(first).replace(/^/gm, "  "));
    }
    if (def.completion.mode === "poll") io.out("\n轮询 / 取消请求要在拿到 remoteId 之后才会发出，这里不展示。");
    return 0;
  } finally {
    ex.stop();
  }
}

// ───────────────────────── describe ─────────────────────────

async function cmdDescribe(a: Args, io: CliIO): Promise<number> {
  if (a._.length !== 1) throw new UsageError("用法：async-exec describe <能力目录或文件> [--scenario 名称]");
  const { def } = await loadAt(resolve(io.cwd, a._[0]!));
  const ex = new Executor({ store: new MemoryStore(), config: configFor(def, a.config).config, drivers: await loadDrivers(a.drivers, io.cwd), logger: () => {} });
  ex.register(def);
  const sc = str(a, "scenario");
  if (sc && !def.scenarios?.[sc]) throw new UsageError(`场景 "${sc}" 不存在，可选：${Object.keys(def.scenarios ?? {}).join(", ") || "（无场景）"}`);
  const cards = sc ? [ex.describe(addressOf(def.id, sc))!] : ex.listCapabilities();
  io.out(pretty(cards.length === 1 ? cards[0] : cards));
  return 0;
}

// ───────────────────────── build ─────────────────────────

/**
 * 生成物：用 TS/JS 写定义时生成规范化的 capability.json；每个能力生成 CAPABILITY.md。
 * --check 只比对，不写入；有差异则退出码 1。
 */
export async function buildDir(dir: string, opts: { check: boolean; io: CliIO; drivers?: Driver[] }): Promise<{ drift: number; errors: number }> {
  const { io } = opts;
  const registry = registryWith(opts.drivers ?? []);
  let drift = 0;
  let errors = 0;
  const emit = (file: string, content: string) => {
    const shown = relative(io.cwd, file) || file;
    const cur = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (cur === content) return io.out(`  ok      ${shown}`);
    if (opts.check) {
      drift++;
      return io.out(`  DRIFT   ${shown}`);
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    io.out(`  wrote   ${shown}`);
  };
  for (const target of collectTargets([dir], io.cwd)) {
    const capDir = statSync(target).isDirectory() ? target : dirname(target);
    const mod = MODULE_FILE_NAMES.map((f) => join(capDir, f)).find((f) => existsSync(f));
    let def: CapabilityDef;
    try {
      def = mod ? await importModule(mod) : (await loadAt(capDir)).def;
      validateCapability(def, { drivers: registry });
    } catch (e) {
      errors++;
      io.out(`  ERROR   ${relative(io.cwd, capDir) || capDir}`);
      for (const p of driverHint(problemsOf(e))) io.out(`          ${p}`);
      continue;
    }
    if (mod) {
      const { json, droppedHooks } = exportCapability(def);
      if (droppedHooks.length) io.out(`  note    ${def.id}: 代码钩子不会导出到 JSON（${droppedHooks.join(", ")}）`);
      emit(join(capDir, "capability.json"), json);
    }
    emit(join(capDir, "CAPABILITY.md"), renderCapabilityMarkdown(def));
  }
  return { drift, errors };
}

async function cmdBuild(a: Args, io: CliIO): Promise<number> {
  if (a._.length > 1) throw new UsageError("用法：async-exec build [能力目录，缺省 capabilities] [--check] [--driver 模块]");
  const check = a.flags.check === true;
  const { drift, errors } = await buildDir(a._[0] ?? "capabilities", { check, io, drivers: await loadDrivers(a.drivers, io.cwd) });
  if (errors) io.err(`\n${errors} 个能力定义有错误，先运行 async-exec validate 查看详情`);
  if (check && drift) io.err(`\n${drift} 个生成文件过期了。运行：async-exec build`);
  return errors || (check && drift) ? 1 : 0;
}

// ───────────────────────── new ─────────────────────────

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function scaffold(id: string, opts: { mode: "sync" | "poll" }): Record<string, unknown> {
  const base: Record<string, unknown> = {
    $schema: CAPABILITY_SCHEMA_URL,
    schemaVersion: 1,
    id,
    version: "1",
    status: "experimental",
    tags: [],
    description: "TODO：一句话说明这个能力做什么、是否计费、结果多久有效。",
  };
  const input = {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string", minLength: 1, description: "TODO：字段说明（给人和 Agent 看）" } },
  };
  const auth = { Authorization: "Bearer {{secret.API_KEY}}" };
  const common = {
    ...base,
    config: {
      BASE_URL: { description: "上游 API 的 base URL（不带结尾斜杠）", default: "https://api.example.com", pattern: "^https?://[^\\s?#]*[^/\\s?#]$" },
    },
    secrets: { API_KEY: { description: "TODO：上游的 API Key 是什么、去哪里获取" } },
    input,
    output: { type: "object" },
  };
  if (opts.mode === "poll") {
    return {
      ...common,
      execution: {
        driver: "http",
        submit: { method: "POST", url: "{{config.BASE_URL}}/v1/TODO", headers: auth, body: "{{input}}" },
        poll: { method: "GET", url: "{{config.BASE_URL}}/v1/TODO/{{remoteId}}", headers: auth, intervalMs: 2000 },
      },
      completion: {
        mode: "poll",
        remoteId: "$.id",
        status: { path: "$.status", map: { queued: "running", running: "running", succeeded: "succeeded", failed: "failed" } },
        result: "$.output",
        error: "$.error",
      },
      policy: { idempotent: false, deadlineMs: 600000 },
    };
  }
  return {
    ...common,
    execution: { driver: "http", submit: { method: "POST", url: "{{config.BASE_URL}}/v1/TODO", headers: auth, body: "{{input}}" } },
    completion: { mode: "sync", result: "$" },
    policy: { idempotent: false },
  };
}

async function cmdNew(a: Args, io: CliIO): Promise<number> {
  const id = a._[0];
  if (!id || a._.length !== 1) throw new UsageError("用法：async-exec new <能力 id> [--dir capabilities] [--mode sync|poll] [--ts] [--force]");
  if (!ID_RE.test(id)) throw new UsageError(`能力 id "${id}" 不合法：字母或数字开头，只能包含字母、数字和 . _ : -，最长 128`);
  if (a.drivers.length) throw new UsageError("new 只生成 http 能力的模板；第三方 driver 的能力请参考该 driver 包的文档");
  const mode = (str(a, "mode") ?? "sync") as "sync" | "poll";
  if (!["sync", "poll"].includes(mode)) throw new UsageError(`--mode 只能是 sync 或 poll`);
  const dir = resolve(io.cwd, str(a, "dir") ?? "capabilities", id);
  if (existsSync(dir) && readdirSync(dir).length && !a.flags.force) throw new UsageError(`${relative(io.cwd, dir)} 已存在且不为空（--force 覆盖）`);
  mkdirSync(join(dir, "fixtures"), { recursive: true });
  writeFileSync(join(dir, "fixtures", ".gitkeep"), "");
  const def = scaffold(id, { mode });
  const shown = relative(io.cwd, dir);
  if (a.flags.ts) {
    const { $schema: _s, ...rest } = def;
    const body = JSON.stringify(rest, null, 2).replace(/"([A-Za-z_$][\w$]*)":/g, "$1:");
    writeFileSync(
      join(dir, "capability.ts"),
      `import { CAPABILITY_SCHEMA_URL, defineCapability } from "@miragari/async-exec";\n\n` +
        `export default defineCapability({\n  $schema: CAPABILITY_SCHEMA_URL,\n${body.slice(2, -2)}\n});\n`,
    );
    io.out(`已创建 ${shown}/capability.ts 与 ${shown}/fixtures/`);
  } else {
    writeFileSync(join(dir, "capability.json"), `${JSON.stringify(def, null, 2)}\n`);
    io.out(`已创建 ${shown}/capability.json 与 ${shown}/fixtures/`);
  }
  io.out("");
  io.out("下一步：");
  io.out(`  1. 按上游文档改写 TODO（字段、URL、结果路径），不确定的字段先不要加`);
  io.out(`  2. async-exec validate ${shown}`);
  io.out(`  3. async-exec dry-run ${shown} --input '{"text":"测试"}'   # 看实际会发出的请求，不发送`);
  io.out(`  4. 真实验证后补 rules / errors / verified，固件放 ${shown}/fixtures/（先脱敏）`);
  io.out(`  5. async-exec build ${dirname(shown) || "."}   # 生成 CAPABILITY.md${a.flags.ts ? " 和 capability.json" : ""}`);
  return 0;
}

// ───────────────────────── skill ─────────────────────────

export const skillSourceDir = (): string => join(PKG_ROOT, "skills", SKILL_NAME);

async function cmdSkill(a: Args, io: CliIO): Promise<number> {
  const sub = a._[0];
  const src = skillSourceDir();
  if (!existsSync(join(src, "SKILL.md"))) throw new Error(`包里缺少 skill：${src}`);
  if (sub === "path") {
    io.out(src);
    return 0;
  }
  if (sub === "install") {
    const to = resolve(io.cwd, str(a, "to") ?? join(".claude", "skills"));
    const dest = join(to, SKILL_NAME);
    if (existsSync(dest) && !a.flags.force) throw new UsageError(`${relative(io.cwd, dest)} 已存在（--force 覆盖为当前版本）`);
    mkdirSync(to, { recursive: true });
    cpSync(src, dest, { recursive: true, force: true });
    io.out(`已安装 skill 到 ${relative(io.cwd, dest) || dest}`);
    io.out("Claude Code 会自动发现 .claude/skills 下的 skill；其他 Agent 可用 --to 指定它们读取 skill 的目录。");
    return 0;
  }
  throw new UsageError("用法：async-exec skill install [--to .claude/skills] [--force] | async-exec skill path");
}

// ───────────────────────── 入口 ─────────────────────────

export const HELP = `async-exec —— 能力定义的命令行工具（不发网络请求，不读取真实密钥）

用法：async-exec <命令> [参数]

  new <id>                 新建能力目录（capability.json + fixtures/）
      --dir <目录>          缺省 capabilities
      --mode sync|poll   --ts（生成 capability.ts）   --force
  validate [路径...]        校验能力：元 Schema、模板、提取路径、场景、规则、错误目录、示例、证据路径
      --root <目录>         证据路径的基准目录，缺省当前目录
      --config NAME=value   部署配置（可重复）     --json   机器可读输出
      --driver <包名|文件>   加载第三方 driver（可重复；validate / dry-run / describe / build 都支持）
      --skip-evidence       不检查证据路径（校验从 npm 安装来的定义时用：证据文件在发布方的仓库里）
  dry-run <路径>            预演：显示补全后的入参和将要发出的请求（不发送；密钥显示为占位符）
      --scenario <名称>     --input <JSON|@文件>（缺省用场景 example）   --config NAME=value
  describe <路径>           输出能力说明卡（Agent 看到的扁平 Schema、示例、规则、错误目录）
      --scenario <名称>
  build [目录]              生成 CAPABILITY.md；TS/JS 写的定义同时生成规范化 capability.json
      --check               只检查生成物是否过期（CI 用），过期则退出码 1
  skill install             把维护能力的 Agent skill 安装到项目里（缺省 .claude/skills）
      --to <目录>  --force
  skill path                输出 skill 在包里的位置

路径可以是能力目录、定义文件，或包含多个能力目录的目录（缺省 ./capabilities）。
TypeScript 定义（capability.ts）需要 Node 能执行 .ts，否则用：npx tsx node_modules/.bin/async-exec <命令>
退出码：0 成功；1 校验 / 检查不通过；2 用法错误。`;

function pkgVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

export async function runCli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  try {
    const a = parseArgs(argv);
    const cmd = a._.shift();
    if (a.flags.version) {
      io.out(pkgVersion());
      return 0;
    }
    if (!cmd || a.flags.help || cmd === "help") {
      io.out(HELP);
      return cmd || a.flags.help ? 0 : 2;
    }
    switch (cmd) {
      case "new":
        return await cmdNew(a, io);
      case "validate":
        return await cmdValidate(a, io);
      case "dry-run":
        return await cmdDryRun(a, io);
      case "describe":
        return await cmdDescribe(a, io);
      case "build":
        return await cmdBuild(a, io);
      case "skill":
        return await cmdSkill(a, io);
      default:
        throw new UsageError(`未知命令 "${cmd}"。运行 async-exec --help 查看可用命令`);
    }
  } catch (e) {
    if (e instanceof UsageError || e instanceof ScenarioError) {
      io.err(`✗ ${e.message}`);
      return 2;
    }
    if (e instanceof CapabilityError) {
      io.err(`✗ ${e.message}`);
      return 1;
    }
    io.err(`✗ ${(e as Error)?.stack ?? String(e)}`);
    return 1;
  }
}
