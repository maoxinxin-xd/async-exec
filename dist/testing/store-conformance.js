/**
 * Store 一致性测试：任何 Store 实现（内置或第三方）都应通过这里的全部用例。
 * 用例逐条对应 `Store` 接口注释里的契约（见 src/types.ts）。
 *
 * node:test：
 *   import { runStoreConformance } from "@miragari/async-exec/testing";
 *   runStoreConformance("MyStore", { create: () => new MyStore(...), destroy: (s) => s.close() });
 *
 * 其他测试框架：遍历 `storeConformanceCases()`，每个用例给一个新建的空存储调用 `run(store)`。
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
const BASE = 1_796_192_000_000; // 2026-12 附近的毫秒时间戳：超过 32 位整数，检查实现没有截断
/** 一个字段齐全的任务记录；over 里写 undefined 表示去掉该字段 */
export function sampleRecord(id, over = {}) {
    const rec = {
        id,
        capabilityId: "cap.a",
        scenario: "s1",
        capabilityVersion: "1",
        capabilitySnapshot: { id: "cap.a", version: "1", input: { type: "object", properties: { prompt: { type: "string" } } } },
        status: "pending",
        submitting: false,
        input: { prompt: "一只橘猫 🐱", n: 1 },
        submitAttempts: 0,
        pollCount: 0,
        pollFailures: 0,
        createdAt: BASE,
        updatedAt: BASE,
    };
    for (const [k, v] of Object.entries(over)) {
        if (v === undefined)
            delete rec[k];
        else
            rec[k] = v;
    }
    return rec;
}
const isConflict = (e) => e?.name === "ClientRequestConflictError";
const ids = (rs) => rs.map((r) => r.id);
/** 并发执行一组操作。包成 async 函数：同步实现的 Store 直接 throw 也会变成 rejected，而不是打断整个用例 */
async function settleAll(ops) {
    const rs = await Promise.allSettled(ops.map(async (op) => op()));
    return {
        ok: rs.filter((r) => r.status === "fulfilled").map((r) => r.value),
        errors: rs.filter((r) => r.status === "rejected").map((r) => r.reason),
    };
}
export function storeConformanceCases() {
    return [
        {
            name: "insert / get：所有字段原样往返（含 JSON 标量、Unicode、false、超过 32 位的时间戳）",
            async run(s) {
                const full = sampleRecord("t-full", {
                    status: "unknown",
                    submitting: true,
                    scope: { tenantId: "u_1", channelId: "ch_a", "a.b": "dot" },
                    clientRequestId: "req-1",
                    remoteId: "remote-1",
                    progress: 0.5,
                    result: { data: [{ url: "https://x.example/a.png", size: "1248x832", b64_json: null }], usage: { total_tokens: 4056 } },
                    error: { code: "OUTCOME_UNKNOWN", message: "可能已扣费", retryable: false, acceptedByUpstream: "unknown", nextAction: "ask_user", details: { hostErrorCode: "TIMEOUT" } },
                    remoteCancelled: false,
                    resolution: { outcome: "track", note: "接上远端", by: "ops", at: BASE + 9 },
                    debug: { status: 502, body: "bad gateway" },
                    submitAttempts: 2,
                    pollCount: 7,
                    pollFailures: 1,
                    nextPollAt: BASE + 5_000,
                    deadlineAt: BASE + 600_000,
                    startedAt: BASE + 1,
                    updatedAt: BASE + 2,
                    finishedAt: BASE + 3,
                });
                await s.insert(full);
                assert.deepEqual(await s.get("t-full"), full);
                // 校验失败的任务存的是原始入参，可能是任意 JSON 值
                for (const [i, input] of ["raw string", 42, null, [1, "二", { k: true }], { nested: { deep: ["x"] } }].entries()) {
                    const r = sampleRecord(`t-json-${i}`, { input, status: "failed", finishedAt: BASE });
                    await s.insert(r);
                    assert.deepEqual((await s.get(r.id)).input, input, `input ${JSON.stringify(input)}`);
                }
            },
        },
        {
            name: "get：不存在返回 undefined；未设置的可选字段不出现在记录里",
            async run(s) {
                assert.equal(await s.get("nope"), undefined);
                await s.insert(sampleRecord("t-min", { scenario: undefined }));
                const got = (await s.get("t-min"));
                for (const k of ["scenario", "scope", "clientRequestId", "remoteId", "progress", "result", "error", "remoteCancelled", "resolution", "debug", "nextPollAt", "deadlineAt", "startedAt", "finishedAt"]) {
                    assert.ok(!(k in got), `${k} should be absent, got ${JSON.stringify(got[k])}`);
                }
                assert.equal(got.submitting, false);
            },
        },
        {
            name: "读出的是副本：改读出的对象、或 insert 之后改传入的对象，都不影响存储",
            async run(s) {
                const rec = sampleRecord("t-copy");
                await s.insert(rec);
                rec.input.prompt = "mutated-after-insert";
                rec.status = "failed";
                const a = (await s.get("t-copy"));
                assert.equal(a.input.prompt, "一只橘猫 🐱");
                assert.equal(a.status, "pending");
                a.input.prompt = "mutated-after-get";
                a.capabilitySnapshot.id = "mutated";
                const b = (await s.get("t-copy"));
                assert.equal(b.input.prompt, "一只橘猫 🐱");
                assert.equal(b.capabilitySnapshot.id, "cap.a");
                const listed = (await s.list({})).items[0];
                listed.input.prompt = "mutated-after-list";
                assert.equal((await s.get("t-copy")).input.prompt, "一只橘猫 🐱");
            },
        },
        {
            name: "insert：id 重复时抛错（且不是去重冲突），原记录不变",
            async run(s) {
                await s.insert(sampleRecord("t-dup", { input: { v: 1 } }));
                await assert.rejects(async () => s.insert(sampleRecord("t-dup", { input: { v: 2 } })), (e) => !isConflict(e));
                assert.deepEqual((await s.get("t-dup")).input, { v: 1 });
            },
        },
        {
            name: "update：合并 patch、返回完整新记录；值为 undefined 的字段被清空，未提到的字段不变",
            async run(s) {
                await s.insert(sampleRecord("t-up", { error: { code: "NETWORK", message: "x", retryable: true, acceptedByUpstream: false }, finishedAt: BASE + 1, remoteId: "r-1" }));
                const r = (await s.update("t-up", { status: "running", error: undefined, finishedAt: undefined, pollCount: 3, result: { ok: true } }));
                assert.equal(r.status, "running");
                assert.equal(r.pollCount, 3);
                assert.deepEqual(r.result, { ok: true });
                assert.ok(!("error" in r) && !("finishedAt" in r), "cleared fields must be absent");
                assert.equal(r.remoteId, "r-1");
                assert.deepEqual(r.input, { prompt: "一只橘猫 🐱", n: 1 });
                assert.deepEqual(await s.get("t-up"), r);
            },
        },
        {
            name: "update：条件不满足或任务不存在时返回 undefined，且不写入",
            async run(s) {
                await s.insert(sampleRecord("t-cond", { status: "cancelled", finishedAt: BASE }));
                assert.equal(await s.update("t-cond", { status: "succeeded", result: { x: 1 } }, { onlyIfStatusIn: ["pending", "running"] }), undefined);
                const cur = (await s.get("t-cond"));
                assert.equal(cur.status, "cancelled");
                assert.ok(!("result" in cur));
                assert.equal(await s.update("missing", { status: "running" }), undefined);
                assert.equal(await s.update("missing", { status: "running" }, { onlyIfStatusIn: ["pending"] }), undefined);
                assert.equal((await s.update("t-cond", { pollCount: 1 }, { onlyIfStatusIn: ["cancelled"] })).pollCount, 1);
            },
        },
        {
            name: "update：条件更新是原子的——并发把同一个任务从 pending 改走，只能成功一个",
            async run(s, { parallelism }) {
                await s.insert(sampleRecord("t-race"));
                const { ok, errors } = await settleAll(Array.from({ length: parallelism }, (_, i) => () => s.update("t-race", { status: "running", submitAttempts: i + 1 }, { onlyIfStatusIn: ["pending"] })));
                assert.deepEqual(errors, []);
                const winners = ok.filter((r) => r !== undefined);
                assert.equal(winners.length, 1, `exactly one update should win, got ${winners.length}`);
                assert.equal((await s.get("t-race")).submitAttempts, winners[0].submitAttempts);
            },
        },
        {
            name: "insert：去重键（能力, 场景, clientRequestId）冲突时抛 ClientRequestConflictError",
            async run(s) {
                await s.insert(sampleRecord("t-k1", { clientRequestId: "k" }));
                await assert.rejects(async () => s.insert(sampleRecord("t-k2", { clientRequestId: "k" })), isConflict);
                assert.equal(await s.get("t-k2"), undefined);
                // 不同场景 / 不同能力 / 没有 clientRequestId：都不冲突
                await s.insert(sampleRecord("t-k3", { clientRequestId: "k", scenario: "s2" }));
                await s.insert(sampleRecord("t-k4", { clientRequestId: "k", capabilityId: "cap.b" }));
                await s.insert(sampleRecord("t-k5"));
                await s.insert(sampleRecord("t-k6"));
                // 没有场景的能力：缺省场景之间同样去重
                await s.insert(sampleRecord("t-k7", { clientRequestId: "k", scenario: undefined }));
                await assert.rejects(async () => s.insert(sampleRecord("t-k8", { clientRequestId: "k", scenario: undefined })), isConflict);
            },
        },
        {
            name: "insert：并发插入同一个去重键，只能成功一个，其余都是 ClientRequestConflictError",
            async run(s, { parallelism }) {
                const { ok, errors } = await settleAll(Array.from({ length: parallelism }, (_, i) => () => s.insert(sampleRecord(`t-cc-${i}`, { clientRequestId: "same" }))));
                assert.equal(ok.length, 1, `exactly one insert should win, got ${ok.length}`);
                assert.ok(errors.every(isConflict), `losers must throw ClientRequestConflictError: ${errors.map((e) => e?.name).join(",")}`);
                assert.equal((await s.list({ limit: 500 })).items.length, 1);
            },
        },
        {
            name: "findByClientRequestId：按能力 + 场景 + 键精确匹配；场景缺省与缺省匹配",
            async run(s) {
                await s.insert(sampleRecord("f-1", { clientRequestId: "k", scenario: "s1" }));
                await s.insert(sampleRecord("f-2", { clientRequestId: "k", scenario: "s2" }));
                await s.insert(sampleRecord("f-3", { clientRequestId: "k", scenario: undefined }));
                assert.equal((await s.findByClientRequestId("cap.a", "k", "s1"))?.id, "f-1");
                assert.equal((await s.findByClientRequestId("cap.a", "k", "s2"))?.id, "f-2");
                assert.equal((await s.findByClientRequestId("cap.a", "k"))?.id, "f-3");
                assert.equal(await s.findByClientRequestId("cap.a", "k", "s3"), undefined);
                assert.equal(await s.findByClientRequestId("cap.b", "k", "s1"), undefined);
                assert.equal(await s.findByClientRequestId("cap.a", "other", "s1"), undefined);
            },
        },
        {
            name: "list：createdAt 降序、同时间按 id 降序；按状态 / 能力 / 场景过滤",
            async run(s) {
                const rows = [
                    ["a", 1, "pending", "cap.a", "s1"],
                    ["b", 2, "running", "cap.a", "s2"],
                    ["c", 2, "succeeded", "cap.b", "s1"],
                    ["d", 3, "failed", "cap.a", "s1"],
                    ["e", 2, "pending", "cap.b", "s2"],
                ];
                for (const [id, t, status, cap, sc] of rows)
                    await s.insert(sampleRecord(id, { createdAt: BASE + t, status: status, capabilityId: cap, scenario: sc }));
                assert.deepEqual(ids((await s.list({})).items), ["d", "e", "c", "b", "a"]);
                assert.deepEqual(ids((await s.list({ status: "pending" })).items), ["e", "a"]);
                assert.deepEqual(ids((await s.list({ status: ["running", "failed"] })).items), ["d", "b"]);
                assert.deepEqual(ids((await s.list({ capabilityId: "cap.b" })).items), ["e", "c"]);
                assert.deepEqual(ids((await s.list({ scenario: "s2" })).items), ["e", "b"]);
                assert.deepEqual(ids((await s.list({ capabilityId: "cap.a", scenario: "s1", status: ["pending", "failed"] })).items), ["d", "a"]);
                assert.deepEqual((await s.list({ status: "cancelled" })).items, []);
            },
        },
        {
            name: "list：游标翻页不重不漏（含相同 createdAt）；最后一页没有 nextCursor；无效游标抛错",
            async run(s) {
                const times = [5, 5, 5, 4, 4, 3, 2, 2, 1];
                for (const [i, t] of times.entries())
                    await s.insert(sampleRecord(`p-${String(i).padStart(2, "0")}`, { createdAt: BASE + t }));
                const all = ids((await s.list({ limit: 100 })).items);
                assert.equal(all.length, times.length);
                for (const size of [1, 2, 4]) {
                    const seen = [];
                    let cursor;
                    let pages = 0;
                    do {
                        const page = await s.list({ limit: size, cursor });
                        assert.ok(page.items.length <= size);
                        seen.push(...ids(page.items));
                        cursor = page.nextCursor;
                        if (++pages > 50)
                            assert.fail("paging does not terminate");
                    } while (cursor);
                    assert.deepEqual(seen, all, `page size ${size}`);
                }
                const exact = await s.list({ limit: times.length });
                assert.equal(exact.nextCursor, undefined, "no nextCursor when nothing is left");
                await assert.rejects(async () => s.list({ cursor: "garbage" }));
            },
        },
        {
            name: "list：limit 缺省 50，限制在 1–500",
            async run(s) {
                for (let i = 0; i < 501; i++)
                    await s.insert(sampleRecord(`l-${String(i).padStart(3, "0")}`, { createdAt: BASE + i }));
                assert.equal((await s.list({})).items.length, 50);
                assert.equal((await s.list({ limit: 0 })).items.length, 1);
                assert.equal((await s.list({ limit: -5 })).items.length, 1);
                const big = await s.list({ limit: 10_000 });
                assert.equal(big.items.length, 500);
                assert.ok(big.nextCursor);
            },
        },
        {
            name: "listByStatuses：只取给定状态，createdAt 升序、同时间按 id 升序；空列表返回空",
            async run(s) {
                await s.insert(sampleRecord("r-c", { createdAt: BASE + 2, status: "running" }));
                await s.insert(sampleRecord("r-a", { createdAt: BASE + 2, status: "pending" }));
                await s.insert(sampleRecord("r-b", { createdAt: BASE + 1, status: "running" }));
                await s.insert(sampleRecord("r-d", { createdAt: BASE + 3, status: "succeeded", finishedAt: BASE + 3 }));
                assert.deepEqual(ids(await s.listByStatuses(["running", "pending"])), ["r-b", "r-a", "r-c"]);
                assert.deepEqual(ids(await s.listByStatuses(["running"])), ["r-b", "r-c"]);
                assert.deepEqual(await s.listByStatuses([]), []);
            },
        },
        {
            name: "deleteFinishedBefore：只删 finishedAt 早于 ts 的任务，返回删除数；unknown 任务不删（等待对账）",
            async run(s) {
                await s.insert(sampleRecord("d-old", { status: "succeeded", finishedAt: BASE + 1 }));
                await s.insert(sampleRecord("d-edge", { status: "failed", finishedAt: BASE + 10 }));
                await s.insert(sampleRecord("d-new", { status: "cancelled", finishedAt: BASE + 20 }));
                await s.insert(sampleRecord("d-open", { status: "running" }));
                await s.insert(sampleRecord("d-unknown", { status: "unknown", finishedAt: BASE + 1 }));
                assert.equal(await s.deleteFinishedBefore(BASE + 10), 1);
                assert.deepEqual(ids(await s.listByStatuses(["succeeded", "failed", "cancelled", "running", "unknown"])).sort(), ["d-edge", "d-new", "d-open", "d-unknown"]);
                assert.equal(await s.deleteFinishedBefore(BASE + 10), 0);
            },
        },
        {
            name: "list：按 scope 子集精确过滤（空对象不过滤，支持特殊字符键）",
            async run(s) {
                await s.insert(sampleRecord("sc-1", { createdAt: BASE + 1, scope: { tenantId: "t1", channelId: "c1" } }));
                await s.insert(sampleRecord("sc-2", { createdAt: BASE + 2, scope: { tenantId: "t1", channelId: "c2", "x.y": "v" } }));
                await s.insert(sampleRecord("sc-3", { createdAt: BASE + 3, scope: { tenantId: "t2", channelId: "c1" } }));
                await s.insert(sampleRecord("sc-4", { createdAt: BASE + 4 }));
                assert.deepEqual(ids((await s.list({ scope: { tenantId: "t1" } })).items), ["sc-2", "sc-1"]);
                assert.deepEqual(ids((await s.list({ scope: { tenantId: "t1", channelId: "c2" } })).items), ["sc-2"]);
                assert.deepEqual(ids((await s.list({ scope: { "x.y": "v" } })).items), ["sc-2"]);
                assert.deepEqual(ids((await s.list({ scope: { tenantId: "t3" } })).items), []);
                assert.deepEqual(ids((await s.list({ scope: {} })).items), ["sc-4", "sc-3", "sc-2", "sc-1"]);
            },
        },
        {
            name: "update：onlyIfSubmitting 与 onlyIfNextPollAtLte 原子条件（含并发抢占）",
            async run(s, { parallelism }) {
                await s.insert(sampleRecord("cas-sub", { status: "pending", submitting: false }));
                const subRace = await settleAll(Array.from({ length: parallelism }, () => () => s.update("cas-sub", { submitting: true }, { onlyIfStatusIn: ["pending"], onlyIfSubmitting: false })));
                assert.equal(subRace.errors.length, 0);
                assert.equal(subRace.ok.filter(Boolean).length, 1, "exactly one submit claim must win");
                await s.insert(sampleRecord("cas-poll", { status: "running", nextPollAt: BASE + 1000 }));
                assert.equal(await s.update("cas-poll", { nextPollAt: BASE + 30_000 }, { onlyIfStatusIn: ["running"], onlyIfNextPollAtLte: BASE + 999 }), undefined);
                const pollRace = await settleAll(Array.from({ length: parallelism }, () => () => s.update("cas-poll", { nextPollAt: BASE + 30_000 }, { onlyIfStatusIn: ["running"], onlyIfNextPollAtLte: BASE + 1000 })));
                assert.equal(pollRace.errors.length, 0);
                assert.equal(pollRace.ok.filter(Boolean).length, 1, "exactly one poll lease must win");
                // nextPollAt 为 undefined 时也应满足 onlyIfNextPollAtLte
                await s.insert(sampleRecord("cas-null", { status: "running", nextPollAt: undefined }));
                const won = await s.update("cas-null", { nextPollAt: BASE + 5000 }, { onlyIfStatusIn: ["running"], onlyIfNextPollAtLte: BASE });
                assert.equal(won?.nextPollAt, BASE + 5000);
            },
        },
        {
            name: "listDue：若实现，则只返回到期 running 任务并按 nextPollAt 升序",
            async run(s) {
                if (!s.listDue)
                    return;
                await s.insert(sampleRecord("due-1", { status: "running", nextPollAt: BASE + 200, createdAt: BASE + 1 }));
                await s.insert(sampleRecord("due-2", { status: "running", nextPollAt: BASE + 100, createdAt: BASE + 2 }));
                await s.insert(sampleRecord("due-3", { status: "running", nextPollAt: undefined, createdAt: BASE + 3 }));
                await s.insert(sampleRecord("due-future", { status: "running", nextPollAt: BASE + 900, createdAt: BASE + 4 }));
                await s.insert(sampleRecord("due-done", { status: "succeeded", nextPollAt: BASE + 10, finishedAt: BASE + 10 }));
                assert.deepEqual(ids(await s.listDue(BASE + 500, 10)), ["due-3", "due-2", "due-1"]);
                assert.deepEqual(ids(await s.listDue(BASE + 500, 2)), ["due-3", "due-2"]);
            },
        },
        {
            name: "close：重复调用无害",
            async run(s) {
                await s.close();
                await s.close();
            },
        },
    ];
}
/** 在 node:test 里跑全部用例：每个用例一个新的空存储 */
export function runStoreConformance(name, opts) {
    const parallelism = opts.parallelism ?? 16;
    describe(`Store 一致性：${name}`, () => {
        if (opts.teardown)
            after(() => opts.teardown());
        for (const c of storeConformanceCases()) {
            it(c.name, async () => {
                const store = await opts.create();
                try {
                    await c.run(store, { parallelism });
                }
                finally {
                    await (opts.destroy ? opts.destroy(store) : store.close());
                }
            });
        }
    });
}
