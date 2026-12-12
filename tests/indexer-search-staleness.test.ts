import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, hashContent, InvertedIndex, VectorStore } from "../src/native/index.js";

const query = "routing latency";
const queryVector = [1, 0, 0, 0, 0, 0, 0, 0];
const committedAt = Date.parse("2026-01-15T00:00:00Z") / 1000;

type FixtureHit = {
  filePath: string;
  branch?: string;
  vectorOffset: number;
  databaseHash: string;
  vectorEmbeddingKey: string;
};

function seedIndex(indexPath: string, hits: FixtureHit[]): void {
  fs.mkdirSync(indexPath, { recursive: true });
  const vectors = new VectorStore(path.join(indexPath, "vectors"), queryVector.length);
  const keywords = new InvertedIndex(path.join(indexPath, "inverted-index.json"));
  const database = new Database(path.join(indexPath, "codebase.db"));
  try {
    database.setMetadata("index.pathStorageVersion", "2");
    for (const { filePath, branch, vectorOffset, databaseHash, vectorEmbeddingKey } of hits) {
      const id = hashContent(filePath);
      const location = {
        filePath, startLine: 1, endLine: 1, language: "typescript", blameCommittedAt: committedAt,
      };
      database.upsertChunk({ ...location, chunkId: id, contentHash: databaseHash });
      if (branch !== undefined) database.addChunksToBranchBatch(branch, [id]);
      vectors.add(id, [1, vectorOffset, ...queryVector.slice(2)], {
        ...location,
        chunkType: "other",
        hash: vectorEmbeddingKey.split(":")[1] ?? vectorEmbeddingKey,
        embeddingKey: vectorEmbeddingKey,
      });
      keywords.addChunk(id, `source text for ${filePath}`);
    }
    vectors.save();
    keywords.save();
  } finally {
    database.close();
  }
}

describe("Indexer search staleness refill", () => {
  let fixtureRoot: string;
  let projectRoot: string;
  let indexPath: string;
  let reader: Indexer | undefined;

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "search-staleness-"));
    projectRoot = path.join(fixtureRoot, "project");
    indexPath = path.join(fixtureRoot, "index");
    fs.mkdirSync(projectRoot);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      data: [{ embedding: queryVector }],
      usage: { total_tokens: 1 },
    }));
  });

  afterEach(async () => {
    try {
      await reader?.close();
    } finally {
      reader = undefined;
      vi.restoreAllMocks();
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  function openIndex(hits: FixtureHit[]): Indexer {
    seedIndex(indexPath, hits);
    reader = new Indexer(projectRoot, parseConfig({
      scope: "project",
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "search-staleness-fixture",
        dimensions: queryVector.length,
      },
      search: { minScore: 0, includeContext: false, communityBoost: 0 },
    }), "opencode", { indexPath });
    return reader;
  }

  async function searchFiles(indexer: Indexer): Promise<string[]> {
    const results = await indexer.search(query, 1, { metadataOnly: true });
    return results.map(({ filePath }) => filePath);
  }

  function staleHits(branch?: string): FixtureHit[] {
    return Array.from({ length: 5 }, (_, i) => ({
      filePath: `stale-${i}.ts`,
      branch,
      vectorOffset: 0.01 + i * 0.01,
      databaseHash: `emb3:current-${i}`,
      vectorEmbeddingKey: `emb3:old-${i}`,
    }));
  }

  const currentHit = (branch?: string): FixtureHit => ({
    filePath: "current.ts",
    branch,
    vectorOffset: 0.2,
    databaseHash: "emb3:current-current",
    vectorEmbeddingKey: "emb3:current-current",
  });

  it("refills past stale candidates without a branch prefilter using one batched hash lookup per expansion", async () => {
    const getChunk = vi.spyOn(Database.prototype, "getChunk");
    const getChunkHashes = vi.spyOn(Database.prototype, "getChunkHashes");
    const indexer = openIndex([...staleHits(), currentHit()]);

    expect(await searchFiles(indexer)).toEqual([path.join(projectRoot, "current.ts")]);
    const fetchedIds = getChunkHashes.mock.calls.flatMap(([ids]) => ids);
    expect(getChunkHashes.mock.calls.length).toBeLessThan(6);
    expect(fetchedIds).toHaveLength(6);
    expect(new Set(fetchedIds).size).toBe(6);
    expect(getChunk).not.toHaveBeenCalled();
  });

  it("refills past stale candidates that pass an active branch prefilter", async () => {
    const gitDir = path.join(projectRoot, ".git");
    fs.mkdirSync(gitDir);
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/active\n");
    const getChunk = vi.spyOn(Database.prototype, "getChunk");
    const getChunkHashes = vi.spyOn(Database.prototype, "getChunkHashes");
    const indexer = openIndex([...staleHits("active"), currentHit("active")]);

    expect(await searchFiles(indexer)).toEqual([path.join(projectRoot, "current.ts")]);
    expect(getChunkHashes).toHaveBeenCalled();
    expect(getChunk).not.toHaveBeenCalled();
  });
});
