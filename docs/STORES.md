# 存储（Store）

任务存在哪里由 `Store` 决定。执行器只通过 `Store` 接口读写任务，换存储不需要改执行器或能力定义。

## 产品语义：只支持单实例

**一个存储同一时间只能由一个执行器使用。** 多个进程、多台机器连同一个库一起处理任务（横向扩展）**不支持**。

原因不在存储本身，而在执行器的工作方式：

- 启动时会接管存储里所有未完成的任务（崩溃恢复）。第二个执行器启动时，会把第一个正在提交的非幂等任务判成 `unknown`，进行中的任务会被两边同时轮询。
- 排队、并发上限、`wait()` 的完成通知、取消信号都在进程内存里，不跨实例。

因此每个内置存储都会在打开时**独占**，被占用时抛 `StoreInUseError`：

| 场景 | 由谁拦下 |
|---|---|
| 同一个 Store 对象交给两个运行中的执行器 | 执行器 `start()`（前一个 `stop()` 之后可以） |
| 两个进程打开同一个 SQLite 文件 | `SqliteStore` 的 `<db>.lock` 锁文件 |
| 两个进程 / 两台机器打开同一张 PG 表 | `PgStore` 的 advisory lock |

单实例仍然可以有**多个调用方**：同一进程内任意多处调用 `submit / get / wait`；需要给别的服务用，就在这个实例外面包一层 HTTP / RPC。
不同的执行器用不同的存储（不同的 SQLite 文件、不同的 PG 表）可以并存。

真需要横向扩展时，需要给任务加“认领 + 租约”、跨实例的并发计数和完成通知，相当于在执行器里内置一个分布式任务队列——这是执行器调度层的改动，不是实现一个新 Store 能解决的。

## 内置存储

| 存储 | 入口 | 持久化 | 适用 |
|---|---|---|---|
| `MemoryStore` | `@miragari/async-exec`（或 `/core`） | 否（进程结束即丢） | 测试、浏览器 / 插件沙箱 |
| `SqliteStore` | `@miragari/async-exec/sqlite`（需要 `better-sqlite3`） | 是（文件，WAL） | 默认；单机服务、桌面应用 |
| `PgStore` | `@miragari/async-exec/pg`（需要 `pg` 或兼容连接池） | 是 | 已经有 PostgreSQL、或需要和业务数据放在一起 |

注意：`MemoryStore` 下崩溃恢复和 `unknown` 对账都无从谈起——重启后任务记录已经没了。

### PgStore

```ts
import pg from "pg";
import { createExecutor, envSecrets } from "@miragari/async-exec";
import { PgStore } from "@miragari/async-exec/pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = await PgStore.open({ pool });            // 缺省表 public.async_exec_tasks，不存在则建表
const ex = await createExecutor({ store, secrets: envSecrets() }, caps);

// 退出时
ex.stop();
await store.close();   // 释放独占、归还专用连接；不关闭 pool
await pool.end();
```

- 不依赖 `pg` 包本身：`pool` 只要有 `query(text, values)` 和 `connect()`（返回带 `release()` 的连接），`pg.Pool` 直接满足。
- 打开时从池里取出**一个专用连接**持有 advisory lock，直到 `close()`。这个连接断开锁就会释放，所以池的 `max` 要比你的并发多留一个。
- 表结构：JSON 字段用 `json`（不是 `jsonb`，原样保存，不重排键）；时间戳用 `bigint` 毫秒；`id` 列使用 `COLLATE "C"`，排序与其他存储一致，不受数据库区域设置影响。
- 选项：`table`（缺省 `async_exec_tasks`）、`schema`（缺省 `public`），只允许小写字母、数字、下划线。

## 自己实现一个 Store

接口与逐条契约写在 `src/types.ts` 的 `Store` 注释里。最容易出错的三条：

1. **条件更新必须原子。** `update(id, patch, { onlyIfStatusIn })` 的“比较状态”和“写入”不能被并发打断；否则已取消 / 已完成的任务可能被后台流程改回去。SQL 用单条 `UPDATE … WHERE id = ? AND status IN (…)`；Redis 用 Lua 脚本或 WATCH/MULTI。
2. **去重键唯一，冲突抛 `ClientRequestConflictError`。** （能力 id, 场景, clientRequestId）在 clientRequestId 存在时唯一，检查与写入必须原子；冲突时抛这个错误（不是普通错误），执行器据此把并发的重复提交收敛到同一个任务，防止重复扣费。
3. **写入真的落盘。** `unknown` 任务是对账依据，丢了就无法确认是否扣过费。Redis 需要开启 AOF（`appendfsync` 至少 `everysec`）。

其余：读出的记录是副本；`undefined` 字段不出现；patch 里的 `undefined` 表示清空；JSON 字段（包括 `null` 与字符串等标量）原样往返；
`list` 按 createdAt 降序、同时间按 id 降序翻页不重不漏；`listByStatuses` 升序；`close()` 可重复调用；打开时独占。

### 一致性测试

```ts
// node:test
import { runStoreConformance } from "@miragari/async-exec/testing";
runStoreConformance("MyStore", {
  create: async () => MyStore.open(/* 一个空的库 / 表 */),
  destroy: async (s) => { await s.close(); /* 删表 */ },
});
```

其他测试框架：遍历 `storeConformanceCases()`，每个用例给一个新建的空存储调用 `run(store, { parallelism })`。
内置的三个存储都跑同一套用例（`test/store-conformance.test.ts`、`test/pg-store.test.ts`）。

本仓库测 PgStore：`npm run test:pg` 会在临时目录里起一个一次性的 PostgreSQL（只开 Unix socket，en_US 区域设置），跑完停掉并删除；
已有数据库时也可以 `ASYNC_EXEC_PG_URL=postgres://… node --import tsx --test test/pg-store.test.ts`。没有设置时 PG 测试自动跳过。
