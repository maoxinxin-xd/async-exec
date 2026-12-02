/**
 * 沙箱入口（打包为 plugin/main.js）：只做宿主对接，工具逻辑在 app.ts。
 *
 * 沙箱禁止动态代码（CSP 无 'unsafe-eval'），所以先换成构建期预编译的校验器，再创建执行器。
 */
import { precompiledEngine, setValidatorEngine } from "@miragari/async-exec/core";
// @ts-ignore 构建期生成的 CommonJS 模块（scripts/build.ts）
import { validators } from "./validators.generated.cjs";
import { createApp, ToolError } from "./app.js";

declare const cindy: {
  send(message: Record<string, unknown>): Promise<any>;
  onHostMessage(fn: (msg: any) => void): void;
};
declare const __APP_BUILD__: string;

setValidatorEngine(precompiledEngine(validators));

const app = createApp({
  send: (m) => cindy.send(m),
  build: typeof __APP_BUILD__ === "string" ? __APP_BUILD__ : "dev",
  logger: (e) => console.log(`[async-exec] ${e.level} ${e.msg}`, e.taskId ?? "", e.warning ?? e.error ?? ""),
});

cindy.onHostMessage(async (msg) => {
  if (msg?.type !== "tool-call") return;
  try {
    const result = await app.handle(String(msg.tool), (msg.args ?? {}) as Record<string, unknown>);
    await cindy.send({ type: "tool-result", callId: msg.callId, ok: true, result });
  } catch (e) {
    const err = e as { message?: string; name?: string };
    const known = e instanceof ToolError;
    await cindy.send({
      type: "tool-result",
      callId: msg.callId,
      ok: false,
      errorCode: known ? (e as ToolError).code : "PLUGIN_ERROR",
      message: `${err.name && !known ? `${err.name}: ` : ""}${err.message ?? String(e)}`,
    });
  }
});
