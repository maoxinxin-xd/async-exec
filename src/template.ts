import { SecretNotFoundError, TemplateError } from "./errors.js";
import { exactTag, parseTemplateString, refToString, type Ref } from "./template-lang.js";
import { isPlainObject } from "./util.js";

/**
 * 渲染器。语法与语义见 docs/TEMPLATE.md；解析由 template-lang 负责（与注册时静态检查共用）。
 *  - 整串只有一个标签 → 保留原始类型
 *  - 否则 → 字符串插值
 *  - `{{config.X}}` 在 URL 插值里不做编码（可信的部署配置）
 *  - 标签末尾 `?` → 值缺失时省略该键/数组元素（插值里则为空串）
 */
export interface TemplateContext {
  vars: Record<string, unknown>;
  secret: (name: string) => Promise<string>;
  /** 部署期配置（已按声明解析、转型）。未声明/未提供的名字返回 undefined；支持同步或异步返回。 */
  config?: (name: string) => unknown | Promise<unknown>;
  /** 插值时对值做 encodeURIComponent（用于 URL） */
  encode?: boolean;
}

const OMIT = Symbol("omit");

async function resolveRef(ref: Ref, ctx: TemplateContext): Promise<unknown> {
  if (ref.kind === "config") {
    const v = await ctx.config?.(ref.name);
    if (v === undefined) {
      if (ref.optional) return OMIT;
      throw new TemplateError(`Missing value for {{config.${ref.name}}} (not provided and no default)`);
    }
    return v;
  }
  if (ref.kind === "secret") {
    try {
      return await ctx.secret(ref.name);
    } catch (e) {
      if (ref.optional && e instanceof SecretNotFoundError) return OMIT;
      throw e;
    }
  }
  if (!(ref.root in ctx.vars)) {
    throw new TemplateError(`Unknown template variable "${ref.root}" in {{${refToString(ref)}}} (not available in this request)`);
  }
  let cur: unknown = ctx.vars[ref.root];
  for (const seg of ref.path) {
    if (cur === null || typeof cur !== "object") {
      cur = undefined;
      break;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  if (cur === undefined) {
    if (ref.optional) return OMIT;
    throw new TemplateError(`Missing value for {{${refToString(ref)}}}`);
  }
  return cur;
}

async function renderInner(tpl: unknown, ctx: TemplateContext): Promise<unknown> {
  if (typeof tpl === "string") {
    const segs = parseTemplateString(tpl);
    const only = exactTag(segs);
    if (only) return resolveRef(only.ref, ctx);
    let out = "";
    for (const seg of segs) {
      if (seg.type === "text") {
        out += seg.text;
        continue;
      }
      const v = await resolveRef(seg.ref, ctx);
      const s = v === OMIT ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
      // 配置值由部署方提供、可信（常是完整的 base URL），原样插入；其余（入参、密钥…）在 URL 里编码
      out += ctx.encode && seg.ref.kind !== "config" ? encodeURIComponent(s) : s;
    }
    return out;
  }
  if (Array.isArray(tpl)) {
    const out: unknown[] = [];
    for (const item of tpl) {
      const r = await renderInner(item, ctx);
      if (r !== OMIT) out.push(r);
    }
    return out;
  }
  if (isPlainObject(tpl)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tpl)) {
      const r = await renderInner(v, ctx);
      if (r !== OMIT) out[k] = r;
    }
    return out;
  }
  return tpl;
}

export async function render(tpl: unknown, ctx: TemplateContext): Promise<unknown> {
  const r = await renderInner(tpl, ctx);
  return r === OMIT ? undefined : r;
}
