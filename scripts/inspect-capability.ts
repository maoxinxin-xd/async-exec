import { Executor, SqliteStore } from "../src/index.js";
import { seedream5Pro } from "../capabilities/seedream-5-pro.js";
import { seedream55 } from "../capabilities/seedream-5-5.js";
const ex = new Executor({ store: new SqliteStore(":memory:"), logger: (e) => console.log(`[${e.level}] ${e.msg}`, e.warning ?? "") });
for (const c of [seedream5Pro, seedream55]) console.log(c.id, JSON.stringify(ex.register(c)));
