/**
 * 测试用的第三方 driver：x-echo。把渲染后的 execution.submit 原样当作上游回复返回。
 * 演示独立 driver 包的写法：只依赖 SDK 的公开 API（Driver 类型、renderTemplate）。
 * 默认导出无参工厂，所以 CLI 能用 `--driver test/fixtures/x-echo-driver.ts` 加载它。
 */
import { renderTemplate, type Driver } from "../../src/core.js";

export default function echoDriver(opts: { onSubmit?: (rendered: unknown) => void } = {}): Driver {
  return {
    name: "x-echo",
    validate(execution, { label, mode }) {
      const p: string[] = [];
      const submit = execution.submit;
      if (!submit || typeof submit !== "object" || Array.isArray(submit)) p.push(`${label}.submit must be an object`);
      for (const k of Object.keys(execution)) if (k !== "driver" && k !== "submit") p.push(`${label}: unknown key "${k}" (x-echo supports: submit)`);
      if (mode === "poll") p.push(`${label}: x-echo only supports completion.mode "sync"`);
      return p;
    },
    templates: (execution, label) => [{ where: `${label}.submit`, value: execution.submit, phase: "submit" }],
    supportsCancel: () => false,
    async submit(execution, ctx) {
      const rendered = await renderTemplate(execution.submit, ctx.template);
      opts.onSubmit?.(rendered);
      const json = { echo: rendered };
      return { kind: "accepted", reply: { status: 200, text: JSON.stringify(json), json } };
    },
  };
}
