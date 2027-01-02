# async-exec

[![npm](https://img.shields.io/npm/v/@miragari/async-exec.svg)](https://www.npmjs.com/package/@miragari/async-exec)
[![license](https://img.shields.io/npm/l/@miragari/async-exec.svg)](https://github.com/maoxinxin-xd/async-exec/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/@miragari/async-exec.svg)](https://nodejs.org)

**A schema-driven, unified async task executor.** Describe an API capability with JSON Schema; callers pass parameters and
**get a taskId back immediately**. Whether the upstream is a synchronous endpoint or a submit-then-poll job API, the executor
drives the task to a final state in the background — query it, wait for it, or cancel it at any time.

[中文](https://github.com/maoxinxin-xd/async-exec/blob/main/README.md)

```ts
const { taskId } = await executor.submit("report.export", { report_id: "sales-2026-11" }); // returns immediately
const task = await executor.wait(taskId);                                                  // succeeded / failed / unknown …
```

## Why

Integrating long-running, asynchronous or pay-per-call APIs (report exports, transcoding, batch jobs, payment reconciliation, AI generation…) means every caller rewrites the same machinery: input validation,
submission, polling, timeouts, retries, de-duplication, recovery after a restart — and deciding what to do when a request
went out but you cannot tell whether it succeeded. async-exec packages all of that into an embeddable TypeScript library:

- **Capabilities are data.** Input and output are JSON Schema, requests are templates, completion is `sync` or `poll`.
  Definitions can be JSON, YAML or TypeScript.
- **One task model.** Every capability becomes the same kind of async task with six states, and every error says what to do next.
- **No double charging.** Requests with an unknown outcome are **never resent automatically**; they become `unknown` and wait
  for reconciliation. `clientRequestId` collapses duplicate submits into a single task.

## Features

- Submit returns a UUID v7 taskId; background execution, persistence and crash recovery
- Strict input validation (undeclared fields are rejected), defaults, and scenarios (several uses of one capability, each with its own flat schema)
- A reference-only template language — `{{input.x}}`, `{{secret.KEY}}`, `{{config.BASE_URL}}`, `{{remoteId}}` — checked statically at registration
- Retries only when the request certainly did not go out, or when the endpoint is declared idempotent; 429 honours `Retry-After`
- Error classification plus a per-capability error catalog (hints for humans and agents); `nextAction` tells the caller what to do next
- Reconciliation: `resolve()` gives an `unknown` task an audited conclusion
- Pluggable storage: SQLite (default), PostgreSQL, in-memory — with a conformance suite to verify your own
- Pluggable execution: built-in `http`; other channels (host bridges, gRPC, CLI…) plug in as separate packages through the `Driver` interface
- Portable core that runs in browsers and plugin sandboxes, including environments that forbid `eval` (validators precompiled at build time)
- Agent-friendly: `describe()` returns a flat schema ready to use as LLM tool parameters, plus examples, rules and the error catalog

## Install

```bash
npm install @miragari/async-exec better-sqlite3   # persist with SQLite (most common)
npm install @miragari/async-exec pg               # persist with PostgreSQL
npm install @miragari/async-exec                  # browser / plugin sandbox / in-memory only
```

### GitHub builds

```bash
pnpm add "@miragari/async-exec@github:maoxinxin-xd/async-exec#dist"
```

After each push to `main`, GitHub Actions runs the release checks and publishes the compiled package to [`dist`](https://github.com/maoxinxin-xd/async-exec/tree/dist). Failed checks leave the previous build in place. Install peer dependencies as described above. Update the dependency explicitly and commit the lockfile to pick up a newer build. The package’s `gitHead` identifies its source commit. Stable npm releases remain independent.

Requires Node.js ≥ 20. ESM only. `better-sqlite3` and `pg` are optional — install the one you use.

## Quick start

Integrating a submit-then-poll API:

```ts
import { createExecutor, defineCapability, envSecrets } from "@miragari/async-exec";
import { SqliteStore } from "@miragari/async-exec/sqlite";

const exportReport = defineCapability({
  id: "report.export",
  input: {
    type: "object",
    required: ["report_id"],
    properties: {
      report_id: { type: "string", minLength: 1 },
      format: { enum: ["xlsx", "pdf"], default: "xlsx" }, // defaults are filled in
    },
  },
  output: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
  secrets: { EXAMPLE_KEY: { description: "API key for example.com" } },
  execution: {
    driver: "http",
    submit: {
      method: "POST",
      url: "https://api.example.com/v1/exports",
      headers: { Authorization: "Bearer {{secret.EXAMPLE_KEY}}" },
      body: "{{input}}",
    },
    poll: {
      method: "GET",
      url: "https://api.example.com/v1/exports/{{remoteId}}",
      headers: { Authorization: "Bearer {{secret.EXAMPLE_KEY}}" },
      intervalMs: 2000,
    },
  },
  completion: {
    mode: "poll",
    remoteId: "$.id",
    status: { path: "$.state", map: { queued: "running", running: "running", done: "succeeded", error: "failed" } },
    result: "$.output",
    error: "$.message",
  },
  policy: { idempotent: false, deadlineMs: 600_000, concurrency: 4 },
});

const executor = await createExecutor(
  { store: new SqliteStore("./tasks.db"), secrets: envSecrets() }, // reads EXAMPLE_KEY from the environment
  [exportReport],
);

const { taskId } = await executor.submit("report.export", { report_id: "sales-2026-11" });
const task = await executor.wait(taskId, { timeoutMs: 60_000 });

if (task?.status === "succeeded") console.log(task.result);           // { url: "…" }
else if (task?.error) console.log(task.error.code, task.error.nextAction, task.error.hint);
```

For a synchronous upstream, drop `poll` and use `completion: { mode: "sync", result: "$" }` — callers do not change.

## Concepts

### Capabilities and scenarios

A capability = input schema + output schema + execution + completion + policy. Definitions are **plain data maintained by you**:
which result fields to keep, how to annotate billing (`x-*` fields such as `x-billing` are preserved as-is), the rules and the
error hints are your call. The SDK guards the boundary: execution and validation.

A capability often has several uses ("export as a table / as a PDF", or an image API's "generate / decompose into layers") with different required, optional
and forbidden fields. Instead of `allOf / if / then`, each use gets its **own flat schema** (a scenario), addressed as `capabilityId#scenario`:

```ts
await executor.submit("report.export#pdf", { report_id: "sales-2026-11", page_size: "A4" });
```

### Task lifecycle

```
pending ──► running ──► succeeded
   │           ├──────► failed
   │           └──────► cancelled
   ├──────────────────► succeeded / failed / cancelled   (sync APIs, validation failures, cancel)
   └──────────────────► unknown ──resolve()──► succeeded / failed / running
```

| Status | Meaning |
|---|---|
| `pending` | Queued, or a sync request is in flight and waiting for the upstream (`task.submitting === true`) |
| `running` | Accepted upstream, being polled |
| `succeeded` / `failed` / `cancelled` | Final |
| `unknown` | **The upstream may have accepted the request, but the outcome is unknown** (timeout, 5xx from a non-idempotent endpoint, process exit mid-request). Never resent automatically |

### Errors

Every failed task carries `task.error`:

| Field | Meaning |
|---|---|
| `code` | `VALIDATION` `CONFIG` `AUTH` `RATE_LIMIT` `UPSTREAM_REJECTED` `UPSTREAM_ERROR` `REMOTE_TASK_FAILED` `RESULT_INVALID` `NETWORK` `TIMEOUT` `OUTCOME_UNKNOWN` … |
| `nextAction` | `fix_input` / `retry` / `wait` / `ask_user` / `abort` — what the caller (human or agent) should do next |
| `hint` / `rule` | Explanation from the capability's error catalog (annotation only; never changes the code or retry behaviour) |
| `acceptedByUpstream` | `true` / `false` / `"unknown"` — whether the upstream may have taken the job (i.e. may have charged) |

Invalid parameters still return a taskId; the task is immediately `failed / VALIDATION` and no request is sent.

### Reconciliation: `resolve()`

An `unknown` task needs a human or an external system to check the upstream and record a conclusion, with an audit trail:

```ts
await executor.resolve(taskId, { outcome: "succeeded", result: { url: "…" }, by: "ops", note: "confirmed in the console" });
await executor.resolve(taskId, { outcome: "failed", note: "upstream has no such request; safe to resubmit" });
await executor.resolve(taskId, { outcome: "track", remoteId: "job_123" }); // attach to the remote job and keep polling
```

`unknown` tasks are never removed by retention cleanup until they are resolved.

## Storage

| Store | Entry point | Persistent | Use for |
|---|---|---|---|
| `SqliteStore` | `@miragari/async-exec/sqlite` | File (WAL) | Default; single-host services, desktop apps |
| `PgStore` | `@miragari/async-exec/pg` | PostgreSQL | You already run PG, or want tasks next to business data |
| `IndexedDBStore` | `@miragari/async-exec/indexeddb` | IndexedDB | Browser pages and workers |
| `MemoryStore` | `@miragari/async-exec` | No | Tests, plugin sandboxes |

```ts
import pg from "pg";
import { PgStore } from "@miragari/async-exec/pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = await PgStore.open({ pool }); // default table public.async_exec_tasks, created if missing
```

**Single instance only**: a store can be used by one executor at a time (it is locked on open; a second user gets
`StoreInUseError`). Sharing one database across processes or hosts for horizontal scaling is not supported. When you write
your own store (MySQL, Redis…), verify it with `runStoreConformance()` from `@miragari/async-exec/testing`.
See the [storage guide](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/STORES.md) (Chinese).

## Drivers

`execution.driver` decides how a request goes out:

- `http` (default): plain HTTP, with `sync` / `poll`, cancellation and an idempotency-key header
- Anything else: implement the `Driver` interface, name it `x-…`, ship it as its own package and register it via `createExecutor({ drivers: [myDriver] })`; the CLI loads it with `--driver <package>`.
  Example: [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) provides `x-cindy-media` (calling models through the media channel of the Cindy plugin host)

A driver only sends, receives and classifies. The task state machine, retries, reconciliation and error annotation stay in the SDK.

## Browsers and plugin sandboxes

```ts
import { createExecutor, setValidatorEngine, precompiledEngine } from "@miragari/async-exec/core";
import { IndexedDBStore } from "@miragari/async-exec/indexeddb";
import { validators } from "./validators.generated.cjs"; // generated at build time with generateStandaloneValidators()

setValidatorEngine(precompiledEngine(validators)); // needed where CSP forbids eval; optional otherwise
const store = await IndexedDBStore.open("my-app-tasks"); // works in pages and workers; dedicate this database name to it
const executor = await createExecutor({ store }, [capability]);

// on shutdown
executor.stop();
await store.close();
```

Reopen the same name after a reload and `running` tasks resume polling. A task whose submit was in flight when the page closed becomes `unknown` and is never resent. In sandboxes without IndexedDB use `new MemoryStore()`; its tasks are lost when the page ends.

The generated validators reference small Ajv runtime modules, so a project that bundles them should list `ajv` (^8) as a direct dependency. The `/core` entry depends on no Node modules. The Cindy plugin in [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) is a complete, real example.

### In-memory secrets: wait for the user after a reload

Secrets are never persisted, so they are often missing right after a reload. With `onCredentialFailure: "wait"`, tasks that cannot poll for lack of a secret stay `running` but pause. They send no requests and hold no concurrency slot:

```ts
const keys = new Map<string, string>(); // account → key, in memory only
const executor = await createExecutor({
  store,
  secrets: (_name, ctx) => keys.get(ctx?.scope?.account ?? ""), // return undefined when missing; do not throw
  onCredentialFailure: "wait",
}, [capability]);

const { items } = await executor.list({ status: "running" });
const waiting = items.filter((t) => t.waitingForCredentials); // { reason, secret?, message }: ask the user for the key

keys.set("work", userInput);
await executor.resumeWaiting({ scope: { account: "work" } }); // same taskId, polling only, never resubmits
```

A 401/403 while polling also pauses the task (`reason: "auth_rejected"`) without automatic retries; each `resumeWaiting()` call tries once more. Paused time and time with the page closed do not count toward `deadlineMs`. A missing secret at submit time still fails right away, because nothing was sent.

## For AI agents

```ts
const card = executor.describe("report.export");
// card.inputSchema: a flat, strict JSON Schema usable directly as LLM tool parameters
// card.example / card.rules / card.errors / card.verified: example, rules (who enforces them, evidence), error catalog, verification
```

On failure, `error.nextAction` and `error.hint` tell an agent whether to fix the input, wait, retry or ask a human; `unknown` tells it plainly not to resubmit.

## CLI and agent skill

The package ships an `async-exec` CLI for maintaining capability definitions (none of the commands touch the network or real secrets):

```bash
npx async-exec new report.export             # scaffold a capability (the template passes validation; add --mode poll for job APIs)
npx async-exec validate                      # validate everything under ./capabilities: typos, templates, scenarios, examples, evidence…
npx async-exec dry-run capabilities/report.export --input '{"text":"test"}'   # show the exact request, without sending it
npx async-exec describe capabilities/report.export   # the capability card an agent sees
npx async-exec build --check                 # are generated files (CAPABILITY.md…) up to date? good for CI
```

When a capability uses a third-party driver, add `--driver <package>` to these commands (e.g. `--driver @miragari/async-exec-cindy`).

It also ships an agent skill that teaches an agent how to add and maintain capabilities: what every field means, when to split
scenarios, how to verify an upstream without spending money or leaking secrets, and what to check before committing (written in Chinese).
Install it into a project (Claude Code discovers `.claude/skills` automatically; use `--to` for other agents):

```bash
npx async-exec skill install                 # → .claude/skills/async-exec-capability/
```

See [skills/async-exec-capability](https://github.com/maoxinxin-xd/async-exec/tree/main/skills/async-exec-capability).

## API overview

| Method | Description |
|---|---|
| `createExecutor(options, capabilities)` | Create, register and start (including crash recovery) |
| `executor.register(def)` | Register a capability; returns the static-check report (warnings, secrets and config used) |
| `executor.submit(address, params, { clientRequestId })` | Submit; returns `{ taskId }` immediately |
| `executor.get(taskId)` / `executor.list(filter)` | Query |
| `executor.wait(taskId, { timeoutMs })` | Wait for a final state or the timeout |
| `executor.cancel(taskId)` | Cancel (notifies the upstream when the capability defines cancel) |
| `executor.resolve(taskId, input)` | Reconcile an `unknown` task |
| `executor.resumeWaiting({ taskIds, scope })` | Resume tasks paused for missing credentials; returns the resumed taskIds |
| `executor.describe(address)` / `executor.listCapabilities()` | Capability cards |
| `executor.verifySecrets()` | Check that declared secrets are available (names only, never values) |
| `executor.on("update", fn)` | Task state changes |
| `executor.stop()` | Stop background work (task states untouched; the next start recovers them) |

Common `createExecutor` options: `store` (required), `secrets`, `onCredentialFailure`, `config`, `defaults`, `drivers`, `fetch`, `maxConcurrency`, `retentionMs`, `logger`.

### Entry points

| Entry | Contents |
|---|---|
| `@miragari/async-exec` | Node main entry: core API + loading capabilities from files (`registerDir` / `loadCapability`) + validator precompilation |
| `@miragari/async-exec/core` | Portable core (browsers, plugin sandboxes) |
| `@miragari/async-exec/sqlite` | `SqliteStore` (needs `better-sqlite3`) |
| `@miragari/async-exec/pg` | `PgStore` (needs `pg` or a compatible pool) |
| `@miragari/async-exec/indexeddb` | `IndexedDBStore` (browser pages and workers) |
| `@miragari/async-exec/testing` | Store conformance suite (Node, `node:test`) |
| `@miragari/async-exec/capability.schema.json` | Meta-schema for capability definitions (editor completion) |

## Documentation

The detailed docs are written in Chinese:

- [Capability definition spec](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/SCHEMA.md): fields, rules, error catalog, secrets, drivers, reconciliation
- [Scenarios](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/SCENARIOS.md) · [Template language](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/TEMPLATE.md) · [Storage](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/STORES.md) · [Architecture](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/ARCHITECTURE.md)
- [Changelog](https://github.com/maoxinxin-xd/async-exec/blob/main/CHANGELOG.md)

## Related repositories

The SDK ships no domain-specific capabilities. Each application area is maintained and released on its own:

| Repository | npm package | Contents |
|---|---|---|
| [aigc-capabilities](https://github.com/maoxinxin-xd/aigc-capabilities) | `@miragari/aigc-capabilities` | AIGC capability definitions calling each vendor's official API directly (Volcengine Ark Seedream, Seedance…), with rules, error catalogs and verification records |
| [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) | `@miragari/async-exec-cindy` | The `x-cindy-media` driver for the Cindy plugin host, capabilities over that channel, and a Cindy plugin built on them |

## Limits

- **Single instance**: see Storage above.
- Completion is `sync` or `poll`; webhook callbacks are not supported yet.
- Code hooks (result / validate hooks) are a last resort: not portable and not part of JSON definitions.
- 0.x: the public API may change in minor versions; changes are recorded in the changelog.

## Security

- Secrets are fetched through a `SecretProvider` (e.g. `envSecrets()`) only when a request is sent and are **never persisted**;
  secret values appearing in responses, debug snapshots or results are redacted.
- Never put secrets in capability definitions, tests or config files; a capability only declares a secret's name and description.

## Development

```bash
npm test                 # unit and integration tests (local mock upstream)
npm run test:pg          # PgStore tests on a throwaway PostgreSQL (requires PostgreSQL installed locally)
npm run test:browser     # IndexedDBStore tests in a real Chrome (requires Chrome installed locally)
npm run check:portable   # the portable core must not pull in Node-only modules
npm run schema:check     # is the meta-schema in sync with src/meta-schema.ts?
npm run cli -- --help    # run the CLI inside this repo
npm run build
```

Layout: `src/` the SDK · `skills/` agent skill · `docs/` docs · `schema/` meta-schema · `test/` tests (`test/fixtures/` holds neutral sample capabilities and a sample third-party driver).
Agents working in this repository should read [AGENTS.md](https://github.com/maoxinxin-xd/async-exec/blob/main/AGENTS.md) first.

## License

[MIT](https://github.com/maoxinxin-xd/async-exec/blob/main/LICENSE) © maoxinxin-xd
