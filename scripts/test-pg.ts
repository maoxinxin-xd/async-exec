/**
 * 在一次性的临时 PostgreSQL 实例上跑 PgStore 测试，结束后停掉并删除。不碰本机已有的数据库。
 *   npm run test:pg
 * 已有可用的数据库时也可以直接：ASYNC_EXEC_PG_URL=postgres://... node --import tsx --test test/pg-store.test.ts
 *
 * - 只开 Unix socket（listen_addresses 为空），不监听网络端口；
 * - 用 en_US.UTF-8 区域设置初始化（可用时），确保排序不依赖 C collation；
 * - 需要 PATH 里有 initdb / pg_ctl（如 Homebrew 的 postgresql）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// macOS 上 postmaster 需要有效的 LC_ALL，否则启动时报 "postmaster became multithreaded during startup"
let lcAll = "en_US.UTF-8";
const run = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: lcAll } }).toString();

try {
  run("initdb", ["--version"]);
} catch {
  console.error("initdb not found on PATH; install PostgreSQL (e.g. brew install postgresql) or set ASYNC_EXEC_PG_URL and run test/pg-store.test.ts directly.");
  process.exit(1);
}

const data = mkdtempSync(join(tmpdir(), "async-exec-pgdata-"));
// Unix socket 路径有长度上限（macOS 约 103 字节），socket 放在短路径下
const sock = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "aepg-") : "/tmp/aepg-");
const port = String(15432 + Math.floor(Math.random() * 1000));
let started = false;
let code = 1;
try {
  let initArgs = ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=en_US.UTF-8"];
  try {
    run("initdb", initArgs);
  } catch {
    rmSync(data, { recursive: true, force: true });
    lcAll = "C";
    initArgs = ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C"];
    run("initdb", initArgs);
  }
  try {
    run("pg_ctl", ["-D", data, "-l", join(data, "server.log"), "-w", "-o", `-p ${port} -k ${sock} -c listen_addresses=''`, "start"]);
  } catch (e) {
    const log = join(data, "server.log");
    console.error("PostgreSQL failed to start:\n" + (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-20).join("\n") : (e as Error).message));
    throw e;
  }
  started = true;
  console.log(`temporary PostgreSQL on ${sock} port ${port} (locale ${lcAll})`);
  const url = `postgresql://postgres@/postgres?host=${encodeURIComponent(sock)}&port=${port}`;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "test/pg-store.test.ts"], {
    stdio: "inherit",
    env: { ...process.env, ASYNC_EXEC_PG_URL: url },
    timeout: 180_000, // 测试挂住时强制结束，照常清理临时实例
    killSignal: "SIGKILL",
  });
  if (r.error || r.signal) console.error(`test run aborted: ${r.error?.message ?? r.signal}`);
  code = r.status ?? 1;
} finally {
  if (started) {
    try {
      run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    } catch (e) {
      console.error("pg_ctl stop failed:", (e as Error).message);
    }
  }
  rmSync(data, { recursive: true, force: true });
  rmSync(sock, { recursive: true, force: true });
}
process.exit(code);
