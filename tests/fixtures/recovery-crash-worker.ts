// Child process for recovery interruption tests: run one index and terminate the
// process without cleanup at a chosen metadata write.
//   TEST_CRASH_ON_SET         exact metadata key
//   TEST_CRASH_ON_SET_PREFIX  metadata key prefix (alternative to the exact key)
//   TEST_SCOPE                "global" (default) or "project"
//   TEST_MODE                 "hybrid" (default) or "structural"
//   TEST_CRASH_ON_VECTOR_SAVE "1": terminate before the first vector-store save
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";

import { parseConfig } from "../../src/config/schema.js";
import { Indexer } from "../../src/indexer/index.js";
import { Database, VectorStore } from "../../src/native/index.js";

const projectRoot = process.env.TEST_PROJECT_ROOT;
const indexPath = process.env.TEST_INDEX_PATH;
const model = process.env.TEST_MODEL;
const crashKey = process.env.TEST_CRASH_ON_SET || undefined;
const crashPrefix = process.env.TEST_CRASH_ON_SET_PREFIX || undefined;
const scope = process.env.TEST_SCOPE === "project" ? "project" : "global";
const mode = process.env.TEST_MODE === "structural" ? "structural" : "hybrid";
if (!projectRoot || !indexPath || !model || (!crashKey && !crashPrefix && process.env.TEST_CRASH_ON_VECTOR_SAVE !== "1")) {
  throw new Error("recovery crash worker environment is incomplete");
}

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
// statement and commit is durable, the lease is left behind. With
// TEST_CRASH_AFTER_VECTOR_SAVE=1 only a write after a vector-store save matches,
// that is, after artifacts were saved and before the catalog commit.
const afterVectorSave = process.env.TEST_CRASH_AFTER_VECTOR_SAVE === "1";
let vectorsSaved = false;
const originalSave = VectorStore.prototype.saveTo;
VectorStore.prototype.saveTo = function trackSave(this: VectorStore, indexPath: string, metadataPath: string): void {
  if (process.env.TEST_CRASH_ON_VECTOR_SAVE === "1") {
    writeSync(1, "crashing-on-vector-save\n");
    process.kill(process.pid, "SIGKILL");
    const until = Date.now() + 10_000;
    while (Date.now() < until) { /* wait for the kill */ }
  }
  originalSave.call(this, indexPath, metadataPath);
  vectorsSaved = true;
};
const originalSet = Database.prototype.setMetadata;
Database.prototype.setMetadata = function crashOnSet(this: Database, key: string, value: string): void {
  const matches = key === crashKey || (crashPrefix !== undefined && key.startsWith(crashPrefix));
  if (matches && (!afterVectorSave || vectorsSaved)) {
    writeSync(1, `crashing-on-set ${key}\n`);
    process.kill(process.pid, "SIGKILL");
    const until = Date.now() + 10_000;
    while (Date.now() < until) { /* wait for the kill */ }
  }
  originalSet.call(this, key, value);
};

const indexer = new Indexer(projectRoot, parseConfig({
  scope,
  embeddingProvider: "custom",
  customProvider: { baseUrl: "http://localhost:11434/v1", model, dimensions: 8, concurrency: 1, requestIntervalMs: 0 },
  indexing: { mode, watchFiles: false, requireProjectMarker: false, autoGc: false, retries: 0, gitBlame: { enabled: false } },
  include: ["**/*.ts"],
  exclude: [],
}), "jcode", { indexPath });

await indexer.index();
process.stdout.write("index-complete\n");
await indexer.close();
