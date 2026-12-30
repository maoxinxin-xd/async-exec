/**
 * 模板微语言（规范见 docs/TEMPLATE.md）。
 *
 *   tag      = "{{" WS? ref "?"? WS? "}}"
 *   ref      = "secret." NAME | "config." NAME | ROOT ("." SEG)*
 *   ROOT     = "input" | "taskId" | "remoteId"
 *   SEG      = [A-Za-z0-9_-]+          （对象键或数组下标）
 *   NAME     = [A-Za-z_][A-Za-z0-9_]*
 *
 * 只有“引用”。没有表达式、过滤器、条件、循环、转义。`{{` 永远开始一个标签，
 * 必须是合法标签，否则就是语法错误。字面量 `}}` 允许出现在文本里。
 */
export type Root = "input" | "taskId" | "remoteId";
export type Ref = {
    kind: "var";
    root: Root;
    path: string[];
    optional: boolean;
} | {
    kind: "secret";
    name: string;
    optional: boolean;
} | {
    kind: "config";
    name: string;
    optional: boolean;
};
export type Segment = {
    type: "text";
    text: string;
} | {
    type: "tag";
    source: string;
    ref: Ref;
};
export declare function parseRef(content: string): Ref;
/** 解析一个字符串模板。失败抛 TemplateSyntaxError。结果会缓存。 */
export declare function parseTemplateString(s: string): Segment[];
/** 整串只有一个标签（保留原始类型，不转字符串） */
export declare const exactTag: (segs: Segment[]) => Extract<Segment, {
    type: "tag";
}> | undefined;
export declare const refToString: (r: Ref) => string;
/** 还原成作者写的标签形式（含可选标记），用于报错信息 */
export declare const tagText: (r: Ref) => string;
export interface RefUse {
    ref: Ref;
    /** 出现位置，如 http.submit.body.prompt */
    where: string;
    /** 整串就是这一个标签 */
    exact: boolean;
}
/** 遍历模板树收集所有引用；语法错误累积到 errors（带位置） */
export declare function collectRefs(tpl: unknown, where: string, uses: RefUse[], errors: string[]): void;
