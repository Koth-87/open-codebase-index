import * as fs from "node:fs";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CRASH, MODEL, RecoveryHarness, type Mode, type Scope } from "./fixtures/recovery-harness.js";

// Interruption of the compatibility record (index.version, path storage, provider,
// model, dimensions, contract) relative to the hybrid catalog commit. A committed
// catalog without its record reads as path-storage v1 or 0D vectors on a fresh or
// just-cleared store, which only a forced rebuild can clear.

// The first metadata write after the ordinary catalog commit: a branch freshness proof.
const FIRST_POST_COMMIT = "index.parser.%";

describe("compatibility record publication recovery", () => {
  let h: RecoveryHarness;

  beforeEach(() => {
    h = new RecoveryHarness();
  });

  afterEach(() => {
    h.dispose();
  });

  async function expectResumesWithoutRebuild(scope: Scope, label: string, mode: Mode = "hybrid"): Promise<void> {
    const interrupted = h.meta();
    // The catalog commit preceded the interruption: assert it before any replay.
    expect(h.catalogChunkFiles(h.projectA, scope)).toEqual(["alpha.ts"]);
    if (mode === "structural") expect(interrupted["index.structuralGeneration"]).toBeDefined();
    const next = await h.attempt(h.projectA, scope, { mode });
    console.info(`[compat ${label}] persisted`, JSON.stringify({
      version: interrupted["index.version"] ?? null,
      pathStorage: interrupted["index.pathStorageVersion"] ?? null,
      dimensions: interrupted["index.embeddingDimensions"] ?? null,
      model: interrupted["index.embeddingModel"] ?? null,
    }), "next", next.error ?? "ok", "embedded", next.embedded);
    expect(next.error).toBeUndefined();
    expect(next.embedded).toBe(0);
    expect(h.catalogChunkFiles(h.projectA, scope)).toEqual(["alpha.ts"]);
    if (mode === "hybrid") {
      expect(interrupted).toMatchObject({
        "index.version": "1",
        "index.pathStorageVersion": scope === "project" ? "2" : "1",
        "index.embeddingDimensions": "8",
        "index.embeddingModel": MODEL,
      });
      expect(await h.searchNames(h.projectA, scope, "alphaOne")).toContain("alphaOne");
    }
  }

  it("just-cleared project store interrupted after its catalog commit", async () => {
    h.useProjectOwnedIndex();
    await h.index(h.projectA, "project");
    await h.run(h.projectA, "project", (indexer) => indexer.clearIndex());
    expect(h.meta()["index.version"]).toBeUndefined();
    h.crashOnInsert(FIRST_POST_COMMIT);
    await expect(h.index(h.projectA, "project")).rejects.toThrow(CRASH);
    h.resume();
    await expectResumesWithoutRebuild("project", "project-cleared");
  });

  it("fully cleared global store interrupted after its catalog commit", async () => {
    await h.index(h.projectA, "global");
    await h.run(h.projectA, "global", (indexer) => indexer.clearIndex());
    expect(h.meta()["index.version"]).toBeUndefined();
    h.crashOnInsert(FIRST_POST_COMMIT);
    await expect(h.index(h.projectA, "global")).rejects.toThrow(CRASH);
    h.resume();
    await expectResumesWithoutRebuild("global", "global-cleared");
  });

  it.each<[Scope]>([["project"], ["global"]])(
    "%s scope: real process kill after the artifact save, before the first catalog commit",
    async (scope) => {
      if (scope === "project") h.useProjectOwnedIndex();
      // The first write after the vector store was saved: the in-transaction strategy.
      const exit = await h.killWorker(h.projectA, scope, "index.embeddingStrategyVersion", "hybrid", true);
      expect(exit.output).toContain("crashing-on-set index.embeddingStrategyVersion");
      expect(exit.code).not.toBe(0);
      const interrupted = h.meta();
      expect(h.catalogChunkFiles(h.projectA, scope)).toEqual([]);
      const next = await h.attempt(h.projectA, scope);
      console.info(`[compat ${scope}-pre-commit-kill] persisted`, JSON.stringify({
        version: interrupted["index.version"] ?? null, pathStorage: interrupted["index.pathStorageVersion"] ?? null,
        dimensions: interrupted["index.embeddingDimensions"] ?? null,
      }), "next", next.error ?? "ok", "embedded", next.embedded);
      // The embedding and its catalog row rolled back together. Never promote
      // a speculative vector without a committed ownership and input record.
      expect(next.error).toBeUndefined();
      expect(next.embedded).toBe(1);
      expect(h.catalogChunkFiles(h.projectA, scope)).toEqual(["alpha.ts"]);
      expect(await h.searchNames(h.projectA, scope, "alphaOne")).toContain("alphaOne");
      const unchanged = await h.attempt(h.projectA, scope);
      expect(unchanged.error).toBeUndefined();
      expect(unchanged.embedded).toBe(0);
    },
    60_000,
  );
  it.each<[Scope]>([["project"], ["global"]])(
    "%s scope: a declaration-only store adopts a changed embedding model without a rebuild",
    async (scope) => {
      if (scope === "project") h.useProjectOwnedIndex();
      // Killed after the empty-store declaration committed, before any artifact.
      const exit = await h.killWorker(h.projectA, scope, "", "hybrid", false, true);
      expect(exit.output).toContain("crashing-on-vector-save");
      expect(exit.code).not.toBe(0);
      const interrupted = h.meta();
      expect(interrupted).toMatchObject({ "index.version": "1", "index.embeddingModel": MODEL });
      expect(h.catalogChunkFiles(h.projectA, scope)).toEqual([]);

      const next = await h.attempt(h.projectA, scope, { model: "recovery-fixture-model-2" });
      console.info(`[compat ${scope}-declaration-model-change]`, next.error ?? "ok", "embedded", next.embedded);
      expect(next.error).toBeUndefined();
      expect(next.embedded).toBe(1);
      expect(h.meta()["index.embeddingModel"]).toBe("recovery-fixture-model-2");
      expect(await h.searchNames(h.projectA, scope, "alphaOne", { model: "recovery-fixture-model-2" })).toContain("alphaOne");
    },
    60_000,
  );

  it("a store holding data still rejects a changed embedding model", async () => {
    h.useProjectOwnedIndex();
    await h.index(h.projectA, "project");
    const next = await h.attempt(h.projectA, "project", { model: "recovery-fixture-model-2" });
    expect(next.error).toContain("Model mismatch");
    expect(next.embedded).toBe(0);
  });
  async function killFresh(scope: Scope, mode: Mode = "hybrid"): Promise<void> {
    const exit = await h.killWorker(h.projectA, scope, "index.parser.", mode);
    expect(exit.output).toContain("crashing-on-set index.parser.");
    expect(exit.output).not.toContain("index-complete");
    expect(exit.code).not.toBe(0);
    // The killed process left its lease behind; the next run recovers it.
    expect(fs.readdirSync(h.storeDir).some((name) => name.startsWith("indexing.lock"))).toBe(true);
  }

  it("real process kill after a fresh project store's first catalog commit", async () => {
    h.useProjectOwnedIndex();
    await killFresh("project");
    await expectResumesWithoutRebuild("project", "project-fresh-kill");
  }, 60_000);

  it("real process kill after a fresh global store's first catalog commit", async () => {
    await killFresh("global");
    await expectResumesWithoutRebuild("global", "global-fresh-kill");
    const b = await h.attempt(h.projectB, "global");
    expect(b.error).toBeUndefined();
    expect(b.embedded).toBe(1);
  }, 60_000);

  it("real process kill after a fresh structural store's first catalog commit", async () => {
    h.useProjectOwnedIndex();
    h.structuralStore = true;
    await killFresh("project", "structural");
    await expectResumesWithoutRebuild("project", "structural-fresh-kill", "structural");
  }, 60_000);
});
