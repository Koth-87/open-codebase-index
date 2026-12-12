import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Database, VectorStore } from "../src/native/index.js";
import { RecoveryHarness, source } from "./fixtures/recovery-harness.js";

describe("standalone hybrid rollback", () => {
  let h: RecoveryHarness;

  beforeEach(() => { h = new RecoveryHarness(); });
  afterEach(() => h.dispose());

  it.each(["project", "global"] as const)("preserves the %s catalog, vector and retry files on failed clear", async (scope) => {
    if (scope === "project") h.useProjectOwnedIndex();
    await h.index(h.projectA, scope);
    h.write(h.projectA, "src/pending.ts", source(["pendingSymbol"]));
    h.failEmbedding = (text) => text.includes("pendingSymbol");
    await h.index(h.projectA, scope);
    h.failEmbedding = null;
    const paths = ["vectors", "vectors.meta.json", "inverted-index.json", "file-hashes.json", "failed-batches.json"]
      .map(name => join(h.indexPath, name));
    const saved = paths.map(file => readFileSync(file));
    const catalog = h.catalogChunkFiles(h.projectA, scope);
    const store = new VectorStore(paths[0]!, 8);
    store.loadStrict();
    expect(store.count()).toBeGreaterThan(0);
    const fault = vi.spyOn(Database.prototype, "commitWriteTransaction").mockImplementationOnce(() => {
      throw new Error("fixture-clear-commit");
    });
    try {
      await expect(h.run(h.projectA, scope, (writer) => writer.clearIndex())).rejects.toThrow("fixture-clear-commit");
    } finally {
      fault.mockRestore();
    }
    expect(h.catalogChunkFiles(h.projectA, scope)).toEqual(catalog);
    for (const [i, file] of paths.entries()) {
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file), file).toEqual(saved[i]);
    }
    expect(await h.searchNames(h.projectA, scope, "alphaOne")).toContain("alphaOne");
  });

  it("reports an unreadable publication without trusting the live files or deleting evidence", async () => {
    await h.index(h.projectA, "global");
    await h.run(h.projectA, "global", async (warm) => {
      expect((await warm.getStatus()).indexed).toBe(true);
      const backup = join(h.indexPath, "vectors-publish-backup");
      mkdirSync(backup);
      const marker = join(backup, "publication.json");
      writeFileSync(marker, "{");
      const cold = await h.run(h.projectA, "global", (reader) => reader.getStatus());
      for (const status of [cold, await warm.getStatus()]) {
        expect(status.indexed).toBe(false);
        expect(status.warning).toMatch(/vector/i);
      }
      await expect(h.index(h.projectA, "global")).rejects.toThrow();
      expect(readFileSync(marker, "utf8")).toBe("{");
    });
  });
});
