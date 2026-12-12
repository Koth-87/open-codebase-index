import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer, type SearchTrace } from "../src/indexer/index.js";
import { Database, hashContent, InvertedIndex, VectorStore, type ChunkMetadata } from "../src/native/index.js";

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

type FixtureVector = {
  offset: number;
  hash?: string;
  embeddingKey?: string;
  filePath?: string;
};

type FixtureChunk = {
  filePath: string;
  branch?: string;
  contentHash?: string;
  keywordText?: string;
  vector?: FixtureVector;
};

function seedCommittedAndVectorRows(
  indexPath: string,
  chunks: FixtureChunk[],
  options: { publishVectors?: boolean } = {},
): void {
  fs.mkdirSync(indexPath, { recursive: true });
  const publishVectors = options.publishVectors ?? true;
  const vectors = publishVectors
    ? new VectorStore(path.join(indexPath, "vectors"), queryVector.length)
    : undefined;
  const keywords = new InvertedIndex(path.join(indexPath, "inverted-index.json"));
  const database = new Database(path.join(indexPath, "codebase.db"));
  try {
    database.setMetadata("index.pathStorageVersion", "2");
    for (const { filePath, branch, contentHash, keywordText, vector } of chunks) {
      const id = hashContent(filePath);
      const location = {
        filePath, startLine: 1, endLine: 1, language: "typescript", blameCommittedAt: committedAt,
      };
      if (contentHash !== undefined) {
        database.upsertChunk({ ...location, chunkId: id, contentHash });
        if (branch !== undefined) database.addChunksToBranchBatch(branch, [id]);
      }
      if (keywordText !== undefined) keywords.addChunk(id, keywordText);
      if (vectors && vector) {
        const metadata: Record<string, unknown> = {
          ...location,
          chunkType: "other",
          ...(vector.filePath !== undefined && { filePath: vector.filePath }),
          ...(vector.hash !== undefined && { hash: vector.hash }),
          ...(vector.embeddingKey !== undefined && { embeddingKey: vector.embeddingKey }),
        };
        vectors.add(
          id,
          [1, vector.offset, ...queryVector.slice(2)],
          metadata as unknown as ChunkMetadata,
        );
      }
    }
    vectors?.save();
    keywords.save();
  } finally {
    database.close();
  }
}

function persistedHashes(indexPath: string, filePaths: string[]): Map<string, string | undefined> {
  const database = new Database(path.join(indexPath, "codebase.db"));
  try {
    const ids = filePaths.map((filePath) => hashContent(filePath));
    const hashes = database.getChunkHashes(ids);
    const entries: Array<[string, string | undefined]> = filePaths.map((filePath, index) => [
      filePath,
      hashes.get(ids[index]),
    ]);
    return new Map(entries);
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

  function createReader(): Indexer {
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

  function openIndex(hits: FixtureHit[]): Indexer {
    seedIndex(indexPath, hits);
    return createReader();
  }

  function openFixture(
    chunks: FixtureChunk[],
    options?: { publishVectors?: boolean },
  ): Indexer {
    seedCommittedAndVectorRows(indexPath, chunks, options);
    return createReader();
  }

  async function searchFiles(indexer: Indexer): Promise<string[]> {
    const results = await indexer.search(query, 1, { metadataOnly: true });
    return results.map(({ filePath }) => filePath);
  }

  async function searchWithTrace(
    indexer: Indexer,
    limit = 1,
  ): Promise<{ files: string[]; trace: SearchTrace | undefined }> {
    let trace: SearchTrace | undefined;
    const results = await indexer.search(query, limit, {
      metadataOnly: true,
      trace: (value) => { trace = value; },
    });
    return { files: results.map(({ filePath }) => filePath), trace };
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

  it("refills keyword postings without committed rows when the vector artifact is absent", async () => {
    const stalePostings: FixtureChunk[] = Array.from({ length: 5 }, (_, index) => ({
      filePath: `keyword-stale-${index}.ts`,
      keywordText: "routing latency",
    }));
    const indexer = openFixture([
      ...stalePostings,
      {
        filePath: "keyword-current.ts",
        contentHash: "emb3:keyword-current",
        keywordText: "routing index",
      },
    ], { publishVectors: false });

    const persisted = persistedHashes(indexPath, ["keyword-current.ts", "keyword-stale-0.ts"]);
    expect(persisted.get("keyword-current.ts")).toBe("emb3:keyword-current");
    expect(persisted.get("keyword-stale-0.ts")).toBeUndefined();

    const { files, trace } = await searchWithTrace(indexer);

    expect(files).toEqual([path.join(projectRoot, "keyword-current.ts")]);
    expect(trace?.semanticCandidates).toEqual([]);
    expect(trace?.keywordCandidates.map(({ filePath }) => filePath)).toEqual(["keyword-current.ts"]);
    expect(trace?.finalCandidates.map(({ filePath }) => filePath)).toEqual(["keyword-current.ts"]);
  });

  it("refills keyword postings past an active branch prefilter when stale matches rank first", async () => {
    const gitDir = path.join(projectRoot, ".git");
    fs.mkdirSync(gitDir);
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/active\n");
    const stalePostings: FixtureChunk[] = Array.from({ length: 5 }, (_, index) => ({
      filePath: `branch-stale-${index}.ts`,
      keywordText: "routing latency",
    }));
    const indexer = openFixture([
      ...stalePostings,
      {
        filePath: "other-branch.ts",
        branch: "other",
        contentHash: "emb3:other-branch",
        keywordText: "routing latency routing latency",
      },
      {
        filePath: "active-branch.ts",
        branch: "active",
        contentHash: "emb3:active-branch",
        keywordText: "latency",
      },
    ], { publishVectors: false });

    const persisted = persistedHashes(indexPath, [
      "active-branch.ts",
      "other-branch.ts",
      "branch-stale-0.ts",
    ]);
    expect(persisted.get("active-branch.ts")).toBe("emb3:active-branch");
    expect(persisted.get("other-branch.ts")).toBe("emb3:other-branch");
    expect(persisted.get("branch-stale-0.ts")).toBeUndefined();

    const { files, trace } = await searchWithTrace(indexer);

    expect(files).toEqual([path.join(projectRoot, "active-branch.ts")]);
    expect(trace?.keywordCandidates.map(({ filePath }) => filePath)).toEqual(["active-branch.ts"]);
    expect(trace?.finalCandidates.map(({ filePath }) => filePath)).toEqual(["active-branch.ts"]);
  });

  it("serves keyword hits from committed rows when vector metadata is absent or lags the catalog", async () => {
    const indexer = openFixture([
      {
        filePath: "lagging-vector.ts",
        contentHash: "emb3:lagging-current",
        keywordText: "routing latency",
        vector: {
          offset: 0.01,
          hash: "lagging-old",
          embeddingKey: "emb3:lagging-old",
          filePath: "vector-only-lagging.ts",
        },
      },
      {
        filePath: "absent-vector.ts",
        contentHash: "emb3:absent-current",
        keywordText: "latency",
      },
    ]);

    const persisted = persistedHashes(indexPath, ["lagging-vector.ts", "absent-vector.ts"]);
    expect(persisted.get("lagging-vector.ts")).toBe("emb3:lagging-current");
    expect(persisted.get("absent-vector.ts")).toBe("emb3:absent-current");

    const { files, trace } = await searchWithTrace(indexer, 2);
    const keywordFiles = trace?.keywordCandidates.map(({ filePath }) => filePath) ?? [];

    expect(files).toEqual([
      path.join(projectRoot, "lagging-vector.ts"),
      path.join(projectRoot, "absent-vector.ts"),
    ]);
    expect(trace?.semanticCandidates).toEqual([]);
    expect(keywordFiles).toEqual(["lagging-vector.ts", "absent-vector.ts"]);
    expect(keywordFiles).not.toContain("vector-only-lagging.ts");
  });

  it("refills keyword hits from committed rows while stale vectors remain published", async () => {
    const stalePostings: FixtureChunk[] = Array.from({ length: 5 }, (_, index) => ({
      filePath: `mixed-stale-${index}.ts`,
      keywordText: "routing latency",
      vector: {
        offset: 0.01 + index * 0.01,
        hash: `mixed-old-${index}`,
        embeddingKey: `emb3:mixed-old-${index}`,
      },
    }));
    const indexer = openFixture([
      ...stalePostings,
      {
        filePath: "mixed-current.ts",
        contentHash: "emb3:mixed-current",
        keywordText: "routing index",
      },
    ]);

    const { files, trace } = await searchWithTrace(indexer);

    expect(files).toEqual([path.join(projectRoot, "mixed-current.ts")]);
    expect(trace?.semanticCandidates).toEqual([]);
    expect(trace?.keywordCandidates.map(({ filePath }) => filePath)).toEqual(["mixed-current.ts"]);
    expect(trace?.finalCandidates.map(({ filePath }) => filePath)).toEqual(["mixed-current.ts"]);
  });

  it("accepts only legacy semantic vectors whose hash matches the committed row", async () => {
    const staleLegacy: FixtureChunk[] = Array.from({ length: 5 }, (_, index) => ({
      filePath: `legacy-stale-${index}.ts`,
      contentHash: `legacy-current-${index}`,
      vector: {
        offset: 0.01 + index * 0.01,
        hash: `legacy-old-${index}`,
      },
    }));
    const indexer = openFixture([
      {
        filePath: "legacy-exact.ts",
        contentHash: "legacy-current-exact",
        keywordText: "unrelated filler",
        vector: { offset: 0.4, hash: "legacy-current-exact" },
      },
      {
        filePath: "legacy-no-hash.ts",
        contentHash: "legacy-current-no-hash",
        vector: { offset: 0.003 },
      },
      {
        filePath: "legacy-orphan.ts",
        vector: { offset: 0.002, hash: "legacy-orphan-hash" },
      },
      {
        filePath: "legacy-source-part.ts",
        contentHash: "emb3:legacy-source-current",
        vector: { offset: 0.004, hash: "legacy-source-current" },
      },
      {
        filePath: "modern-stale-key.ts",
        contentHash: "emb3:modern-current",
        vector: {
          offset: 0.005,
          hash: "modern-current",
          embeddingKey: "emb3:modern-old",
        },
      },
      {
        filePath: "vector-without-row.ts",
        vector: { offset: 0.001, hash: "orphan", embeddingKey: "emb3:orphan" },
      },
      ...staleLegacy,
    ]);

    const persisted = persistedHashes(indexPath, ["legacy-exact.ts"]);
    expect(persisted.get("legacy-exact.ts")).toBe("legacy-current-exact");

    const { files, trace } = await searchWithTrace(indexer);

    expect(files).toEqual([path.join(projectRoot, "legacy-exact.ts")]);
    expect(trace?.semanticCandidates.map(({ filePath }) => filePath)).toEqual(["legacy-exact.ts"]);
    expect(trace?.keywordCandidates).toEqual([]);
    expect(trace?.finalCandidates.map(({ filePath }) => filePath)).toEqual(["legacy-exact.ts"]);
  });
});
