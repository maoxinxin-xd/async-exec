import { Executor, SqliteStore } from "../src/index.js";
import { seedream5Pro } from "../capabilities/image.seedream-5-pro/capability.js";
const ex = new Executor({ store: new SqliteStore(":memory:"), logger: (e) => console.log(`[${e.level}] ${e.msg}`, e.warning ?? "") });
console.log(seedream5Pro.id, JSON.stringify(ex.register(seedream5Pro)));
for (const c of ex.listCapabilities()) console.log(" ", c.address);
