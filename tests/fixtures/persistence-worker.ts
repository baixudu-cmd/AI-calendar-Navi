// 并发测试子进程：仅操作父测试指定的临时文件，不加载生产配置或外部服务。

import { consolidateMemoryDream, createFileMemoryDreamStore } from "../../src/memory-dream/index.js";
import { createFileSeedLiteStore } from "../../src/seed-lite/index.js";

const [filePath, mode, prefix] = process.argv.slice(2);

// 等待父进程统一放行，再交叉执行多个读改写操作。
process.once("message", async () => {
  try {
    for (let index = 0; index < 3; index += 1) {
      if (mode === "seed") {
        await createFileSeedLiteStore(filePath).add({ title: `${prefix}_${index}` });
      } else {
        const store = createFileMemoryDreamStore(filePath);
        await store.addObservation({ observedAt: "2026-10-08T01:00:00.000Z", requestId: `${prefix}_${index}`, actionType: "create_event", ok: true, reply: "测试记录" });
        await consolidateMemoryDream({ store, now: `2026-10-08T04:0${index}:${prefix === "a" ? "00" : "30"}.000Z` });
      }
    }
    process.disconnect();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    process.disconnect();
  }
});
process.send!("ready");
