// Child process for recovery-strategy-publication.test.ts: run one global index and
// terminate the process without cleanup at a chosen metadata write.
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";

import { parseConfig } from "../../src/config/schema.js";
import { Indexer } from "../../src/indexer/index.js";
import { Database } from "../../src/native/index.js";

const projectRoot = process.env.TEST_PROJECT_ROOT;
const indexPath = process.env.TEST_INDEX_PATH;
const model = process.env.TEST_MODEL;
const crashKey = process.env.TEST_CRASH_ON_SET;
if (!projectRoot || !indexPath || !model || !crashKey) throw new Error("recovery crash worker environment is incomplete");

globalThis.fetch = async (_url, init) => {
  const { input } = JSON.parse(String(init?.body)) as { input: string[] };
  return Response.json({
    data: input.map((text) => {
      const digest = createHash("sha256").update(text).digest();
      return { embedding: Array.from({ length: 8 }, (_, i) => (digest[i]! + 1) / 256) };
    }),
    usage: { total_tokens: input.length },
  });
};

// Terminate without cleanup just before the chosen metadata write: every earlier
// statement and commit is durable, the lease is left behind.
const originalSet = Database.prototype.setMetadata;
Database.prototype.setMetadata = function crashOnSet(this: Database, key: string, value: string): void {
  if (key === crashKey) {
    writeSync(1, "crashing-on-set\n");
    process.kill(process.pid, "SIGKILL");
    const until = Date.now() + 10_000;
    while (Date.now() < until) { /* wait for the kill */ }
  }
  originalSet.call(this, key, value);
};

const indexer = new Indexer(projectRoot, parseConfig({
  scope: "global",
  embeddingProvider: "custom",
  customProvider: { baseUrl: "http://localhost:11434/v1", model, dimensions: 8, concurrency: 1, requestIntervalMs: 0 },
  indexing: { watchFiles: false, requireProjectMarker: false, autoGc: false, retries: 0, gitBlame: { enabled: false } },
  include: ["**/*.ts"],
  exclude: [],
}), "jcode", { indexPath });

await indexer.index();
process.stdout.write("index-complete\n");
await indexer.close();
