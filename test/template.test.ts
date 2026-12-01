import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { render } from "../src/template.js";
import { buildRequest } from "../src/http.js";

const ctx = (vars: Record<string, unknown>) => ({ vars, secret: async (n: string) => `S-${n}` });

describe("template", () => {
  it("整串保留类型，插值转字符串", async () => {
    const out = await render({ a: "{{input.n}}", b: "x-{{input.n}}", c: "{{input.o}}" }, ctx({ input: { n: 5, o: { k: [1] } } }));
    assert.deepEqual(out, { a: 5, b: "x-5", c: { k: [1] } });
  });
  it("可选变量缺失则省略键/元素，必选缺失则报错", async () => {
    assert.deepEqual(await render({ a: 1, b: "{{input.x?}}", c: ["{{input.y?}}", 2] }, ctx({ input: {} })), { a: 1, c: [2] });
    await assert.rejects(render("{{input.x}}", ctx({ input: {} })), /Missing value/);
    await assert.rejects(render("{{nope.x}}", ctx({ input: {} })), /Unknown template variable/);
    await assert.rejects(render("{{remoteId}}", ctx({ input: {} })), /Unknown template variable/);
  });
  it("显式 null 是值，不算缺失", async () => {
    assert.deepEqual(await render({ a: "{{input.n}}" }, ctx({ input: { n: null } })), { a: null });
  });
  it("URL 插值自动编码；query 省略可选项；body 自动 JSON", async () => {
    const req = await buildRequest(
      { method: "POST", url: "https://h.example/jobs/{{remoteId}}/x", query: { q: "{{input.q}}", z: "{{input.z?}}", tags: ["a", "b"] }, body: { v: "{{input.q}}" } },
      ctx({ input: { q: "a b" }, remoteId: "id/with space" }),
    );
    assert.equal(req.url, "https://h.example/jobs/id%2Fwith%20space/x?q=a+b&tags=a&tags=b");
    assert.equal(req.body, '{"v":"a b"}');
    assert.equal(req.headers["Content-Type"], "application/json");
  });
  it("拒绝非 http(s) 与相对 URL", async () => {
    await assert.rejects(buildRequest({ method: "GET", url: "file:///etc/passwd" }, ctx({})), /protocol/);
    await assert.rejects(buildRequest({ method: "GET", url: "/relative" }, ctx({})), /absolute URL/);
  });
});
