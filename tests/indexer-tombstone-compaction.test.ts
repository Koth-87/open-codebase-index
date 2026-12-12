import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { VectorStore } from "../src/native/index.js";

const DIMENSIONS = 8;
const queryVector = [1, 0, 0, 0, 0, 0, 0, 0];

type LoadedState = { store: VectorStore };

function loadedStore(indexer: Indexer): VectorStore {
  return (indexer as unknown as { requireLoadedIndexState(): LoadedState })
    .requireLoadedIndexState().store;
}

function seedStore(store: VectorStore, retiredCount: number, activeFiller = 0): void {
  const activeBefore = store.count();
  const total = retiredCount + activeFiller;
  const ids: string[] = [];
  const batchSize = 256;
  for (let offset = 0; offset < total; offset += batchSize) {
    const items = [];
    for (let i = offset; i < Math.min(total, offset + batchSize); i++) {
      const id = `filler-${i}`;
      ids.push(id);
      items.push({
        id,
        vector: [1, (i % 7) / 10, 0, 0, 0, 0, 0, 0],
        metadata: {
          filePath: "filler.ts",
          startLine: 1,
          endLine: 1,
          language: "typescript",
          chunkType: "other" as const,
          hash: `hash-${i}`,
        },
      });
    }
    store.addBatch(items);
  }
  const retiredIds = ids.slice(activeFiller);
  store.retireBatch(retiredIds);
  expect(store.count()).toBe(activeBefore + activeFiller);
  expect(store.retiredCount()).toBe(retiredCount);
}

describe("manual tombstone compaction", () => {
  let fixtureRoot: string;
  let projectRoot: string;
  let indexPath: string;
  let sourceFile: string;
  let indexers: Indexer[];

  const config = () => parseConfig({
    scope: "project",
    embeddingProvider: "custom",
    customProvider: {
      baseUrl: "http://localhost:11434/v1",
      model: "tombstone-compaction-fixture",
      dimensions: DIMENSIONS,
    },
    indexing: {
      autoIndex: false,
      watchFiles: false,
      autoGc: false,
      retries: 0,
    },
    debug: {
      enabled: false,
      logLevel: "error",
      logSearch: false,
      logEmbedding: false,
      logCache: false,
      logGc: false,
      logBranch: false,
      metrics: false,
    },
  });

  function openIndexer(): Indexer {
    const indexer = new Indexer(projectRoot, config(), "opencode", { indexPath });
    indexers.push(indexer);
    return indexer;
  }

  function addSourceFile(): void {
    fs.writeFileSync(
      path.join(projectRoot, "src", "added.ts"),
      "export function added(): number {\n  return 2;\n}\n",
    );
  }

  beforeEach(() => {
    indexers = [];
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tombstone-compaction-"));
    projectRoot = path.join(fixtureRoot, "project");
    indexPath = path.join(fixtureRoot, "index");
    fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
    sourceFile = path.join(projectRoot, "src", "index.ts");
    fs.writeFileSync(sourceFile, "export function alpha(): number {\n  return 1;\n}\n");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      data: [{ embedding: queryVector }],
      usage: { total_tokens: 1 },
    }));
  });

  afterEach(async () => {
    for (const indexer of indexers) {
      await indexer.close().catch(() => undefined);
    }
    vi.restoreAllMocks();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it("persists retired status and compacts during explicit manual indexing", async () => {
    const writer = openIndexer();
    await writer.index();
    const store = loadedStore(writer);
    seedStore(store, 256);
    store.save();
    const activeBefore = store.count();
    expect(store.retiredRatio()).toBeGreaterThanOrEqual(0.25);
    await writer.close();

    const reader = openIndexer();
    const persisted = await reader.getStatus();
    expect(persisted.retiredVectorCount).toBe(256);
    expect(persisted.vectorCount).toBe(activeBefore);
    expect(persisted.tombstoneRatio).toBeGreaterThanOrEqual(0.25);
    await reader.close();

    addSourceFile();
    const manual = openIndexer();
    const originalCompact = VectorStore.prototype.compact;
    let activeAtCompaction = -1;
    const compactSpy = vi.spyOn(VectorStore.prototype, "compact").mockImplementation(function (this: VectorStore) {
      activeAtCompaction = this.count();
      return originalCompact.call(this);
    });

    await manual.index(undefined, { compactTombstones: true });

    expect(compactSpy).toHaveBeenCalledOnce();
    const after = await manual.getStatus();
    expect(after.retiredVectorCount).toBe(0);
    expect(after.vectorCount).toBe(activeAtCompaction);
    await manual.close();

    const reloaded = openIndexer();
    const compacted = await reloaded.getStatus();
    expect(compacted.retiredVectorCount).toBe(0);
    expect(compacted.vectorCount).toBe(after.vectorCount);
  });

  it("compacts a no-change manual run and publishes only the compacted pair", async () => {
    const writer = openIndexer();
    await writer.index();
    const store = loadedStore(writer);
    seedStore(store, 256);
    store.save();
    const activeBefore = store.count();
    await writer.close();

    const manual = openIndexer();
    const publishSpy = vi.spyOn(
      Indexer.prototype as unknown as { publishVectors(store: VectorStore): void },
      "publishVectors",
    );
    const compactSpy = vi.spyOn(VectorStore.prototype, "compact");

    await manual.index(undefined, { compactTombstones: true });

    expect(compactSpy).toHaveBeenCalledOnce();
    expect(publishSpy).toHaveBeenCalledOnce();
    const after = await manual.getStatus();
    expect(after.retiredVectorCount).toBe(0);
    expect(after.vectorCount).toBe(activeBefore);
    await manual.close();

    const reloaded = openIndexer();
    const persisted = await reloaded.getStatus();
    expect(persisted.retiredVectorCount).toBe(0);
    expect(persisted.vectorCount).toBe(activeBefore);
  });

  it("does not publish a no-change manual run below the retired-count threshold", async () => {
    const writer = openIndexer();
    await writer.index();
    const store = loadedStore(writer);
    seedStore(store, 255);
    store.save();
    await writer.close();

    const manual = openIndexer();
    const publishSpy = vi.spyOn(
      Indexer.prototype as unknown as { publishVectors(store: VectorStore): void },
      "publishVectors",
    );
    const compactSpy = vi.spyOn(VectorStore.prototype, "compact");

    await manual.index(undefined, { compactTombstones: true });

    expect(compactSpy).not.toHaveBeenCalled();
    expect(publishSpy).not.toHaveBeenCalled();
    expect((await manual.getStatus()).retiredVectorCount).toBe(255);
  });

  it("does not publish a no-change manual run when compaction fails", async () => {
    const writer = openIndexer();
    await writer.index();
    const store = loadedStore(writer);
    seedStore(store, 256);
    store.save();
    const activeBefore = store.count();
    await writer.close();

    const manual = openIndexer();
    const publishSpy = vi.spyOn(
      Indexer.prototype as unknown as { publishVectors(store: VectorStore): void },
      "publishVectors",
    );
    vi.spyOn(VectorStore.prototype, "compact").mockImplementation(() => {
      throw new Error("compaction failed");
    });

    await expect(manual.index(undefined, { compactTombstones: true })).rejects.toThrow("compaction failed");

    expect(publishSpy).not.toHaveBeenCalled();
    const after = await manual.getStatus();
    expect(after.retiredVectorCount).toBe(256);
    expect(after.vectorCount).toBe(activeBefore);
  });

  it("does not compact below the retired-count threshold", async () => {
    const writer = openIndexer();
    await writer.index();
    const store = loadedStore(writer);
    seedStore(store, 255);
    store.save();
    await writer.close();

    addSourceFile();
    const manual = openIndexer();
    const compactSpy = vi.spyOn(VectorStore.prototype, "compact");

    await manual.index(undefined, { compactTombstones: true });

    expect(compactSpy).not.toHaveBeenCalled();
    const status = await manual.getStatus();
    expect(status.retiredVectorCount).toBe(255);
    await manual.close();

    const reloaded = openIndexer();
    expect((await reloaded.getStatus()).retiredVectorCount).toBe(255);
  });

  it("does not compact during automatic indexing", async () => {
    const writer = openIndexer();
    await writer.index();
    const store = loadedStore(writer);
    seedStore(store, 256);
    store.save();
    await writer.close();

    addSourceFile();
    const automatic = openIndexer();
    const compactSpy = vi.spyOn(VectorStore.prototype, "compact");

    await automatic.index();

    expect(compactSpy).not.toHaveBeenCalled();
    const status = await automatic.getStatus();
    expect(status.retiredVectorCount).toBe(256);
    expect(status.tombstoneRatio).toBeGreaterThanOrEqual(0.25);
  });

  it("does not compact when the retired ratio is below the threshold", async () => {
    const writer = openIndexer();
    await writer.index();
    const store = loadedStore(writer);
    seedStore(store, 256, 1024);
    store.save();
    expect(store.retiredCount()).toBe(256);
    expect(store.retiredRatio()).toBeLessThan(0.25);
    await writer.close();

    addSourceFile();
    const manual = openIndexer();
    const compactSpy = vi.spyOn(VectorStore.prototype, "compact");

    await manual.index(undefined, { compactTombstones: true });

    expect(compactSpy).not.toHaveBeenCalled();
    const status = await manual.getStatus();
    expect(status.retiredVectorCount).toBe(256);
    expect(status.tombstoneRatio).toBeLessThan(0.25);
  });
});
