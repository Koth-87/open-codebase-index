import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Database } from "../src/native/index.js";

describe("Database.getChunkHashes", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chunk-hashes-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("batches, deduplicates, omits missing IDs, and keeps first-seen order", () => {
    const database = new Database(path.join(tempDir, "codebase.db"));
    try {
      const total = 905;
      const chunks = Array.from({ length: total }, (_, i) => ({
        chunkId: `c${i}`,
        contentHash: `hash${i}`,
        filePath: "src/main.ts",
        startLine: 1,
        endLine: 2,
        language: "typescript",
      }));
      database.upsertChunksBatch(chunks);

      const hashes = database.getChunkHashes([
        `c${total - 1}`,
        "missing",
        "c0",
        `c${total - 1}`,
        "c1",
      ]);
      expect(Array.from(hashes.entries())).toEqual([
        [`c${total - 1}`, `hash${total - 1}`],
        ["c0", "hash0"],
        ["c1", "hash1"],
      ]);

      const all = database.getChunkHashes(Array.from({ length: total }, (_, i) => `c${i}`));
      expect(all.size).toBe(total);
      expect(all.get("c0")).toBe("hash0");
      expect(all.get(`c${total - 1}`)).toBe(`hash${total - 1}`);

      expect(database.getChunkHashes([]).size).toBe(0);
      expect(database.getChunkHashes(["missing"]).size).toBe(0);
    } finally {
      database.close();
    }
  });
});
