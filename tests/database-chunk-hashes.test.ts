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

describe("Database.getChunksByIds", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chunks-by-ids-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("batches, deduplicates, omits missing IDs, keeps first-seen order, and returns full metadata", () => {
    const database = new Database(path.join(tempDir, "codebase.db"));
    try {
      const total = 905;
      const chunks = Array.from({ length: total }, (_, i) => ({
        chunkId: `c${i}`,
        contentHash: `hash${i}`,
        filePath: "docs/manual.pdf",
        startLine: 1,
        endLine: 2,
        language: "pdf",
        documentKind: "pdf",
        pageStart: i + 1,
        pageEnd: i + 2,
        sourceText: `text${i}`,
        blameSha: `sha${i}`,
        blameAuthor: `author${i}`,
        blameAuthorEmail: `author${i}@example.com`,
        blameCommittedAt: 1_700_000_000 + i,
        blameSummary: `summary${i}`,
      }));
      database.upsertChunksBatch(chunks);

      const rows = database.getChunksByIds([
        `c${total - 1}`,
        "missing",
        "c0",
        `c${total - 1}`,
        "c1",
      ]);
      expect(Array.from(rows.keys())).toEqual([`c${total - 1}`, "c0", "c1"]);
      const row = rows.get(`c${total - 1}`);
      expect(row?.chunkId).toBe(`c${total - 1}`);
      expect(row?.contentHash).toBe(`hash${total - 1}`);
      expect(row?.filePath).toBe("docs/manual.pdf");
      expect(row?.language).toBe("pdf");
      expect(row?.documentKind).toBe("pdf");
      expect(row?.pageStart).toBe(total);
      expect(row?.pageEnd).toBe(total + 1);
      expect(row?.sourceText).toBe(`text${total - 1}`);
      expect(row?.blameSha).toBe(`sha${total - 1}`);
      expect(row?.blameAuthor).toBe(`author${total - 1}`);
      expect(row?.blameAuthorEmail).toBe(`author${total - 1}@example.com`);
      expect(row?.blameCommittedAt).toBe(1_700_000_000 + total - 1);
      expect(row?.blameSummary).toBe(`summary${total - 1}`);

      const all = database.getChunksByIds(Array.from({ length: total }, (_, i) => `c${i}`));
      expect(all.size).toBe(total);
      expect(all.get("c0")?.sourceText).toBe("text0");
      expect(all.get(`c${total - 1}`)?.pageStart).toBe(total);

      expect(database.getChunksByIds([]).size).toBe(0);
      expect(database.getChunksByIds(["missing"]).size).toBe(0);
    } finally {
      database.close();
    }
  });
});
