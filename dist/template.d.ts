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
export declare function render(tpl: unknown, ctx: TemplateContext): Promise<unknown>;
