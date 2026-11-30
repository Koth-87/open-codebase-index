import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import * as documents from "../src/documents/prepare.js";

// dryRunCost() is the parse-only counterpart of index()/forceIndex(): it parses
// the real file set with the same chunking path (parseFiles + fallback-to-text
// + maxChunksPerFile cap + selectIndexableChunks + createEmbeddingTexts) and
// sums estimateTokens over the embedding text of every indexable chunk WITHOUT
// calling the embedding provider or writing to the index. These tests pin the
// three guarantees the feature relies on: no embedding provider call and no
// indexed result; the parse path mirrors forceIndex exactly so the token total
// matches a real force index for an estimate-based provider (ollama counts
// ceil(len/4) for every embedded text, the same basis dryRunCost sums); and the
// fallback-to-text + maxChunksPerFile cap path is exercised.
describe("indexer dryRunCost", () => {
  let tempDir: string;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let embeddingCalls: string[] = [];
  let _indexers: Indexer[] = [];

  beforeEach(() => {
    embeddingCalls = [];
    fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "nomic-embed-text" }] }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string; input?: string[] };
      // ollama single-text /api/embeddings path (legacy / single-text request).
      if (body.prompt !== undefined) {
        embeddingCalls.push(body.prompt);
        return new Response(JSON.stringify({ embedding: Array.from({ length: 768 }, () => 0.1) }), { status: 200 });
      }
      // ollama batched /api/embed path (PR #300): input is an array of texts.
      // Record each text so the force-index call count is observable, and return
      // one embedding vector per input text.
      if (Array.isArray(body.input)) {
        for (const text of body.input) embeddingCalls.push(text);
        const embeddings = body.input.map(() => Array.from({ length: 768 }, () => 0.1));
        return new Response(JSON.stringify({ embeddings }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "unexpected request" }), { status: 400 });
    });

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dryrun-indexer-"));
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    // AST-parsed file: one function chunk.
    fs.writeFileSync(path.join(tempDir, "src", "alpha.ts"), "export function alpha() { return 1; }\n", "utf-8");
    // More AST chunks than maxChunksPerFile so the fallback-to-text path runs
    // (parseFileAsText -> chunk_by_lines) and selectIndexableChunks caps it.
    fs.writeFileSync(
      path.join(tempDir, "src", "big.ts"),
      [
        "export function a() { return 1; }",
        "export function b() { return 2; }",
        "export function c() { return 3; }",
        "export function d() { return 4; }",
        "",
      ].join("\n"),
      "utf-8",
    );
  });

  afterEach(async () => {
    await Promise.all(_indexers.map((i) => i.close()));
    _indexers = [];
    fetchSpy.mockRestore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function createIndexer(projectRoot = tempDir, options: { knowledgeBases?: string[]; exclude?: string[]; include?: string[] } = {}): Indexer {
    const config = parseConfig({
      ...options,
      embeddingProvider: "ollama",
      embeddingModel: "nomic-embed-text",
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
        maxChunksPerFile: 2,
        fallbackToTextOnMaxChunks: true,
        linesPerChunk: 3,
      },
    });
    const indexer = new Indexer(projectRoot, config, "opencode");
    _indexers.push(indexer);
    return indexer;
  }

  it("does not call the embedding provider and leaves the index unindexed", async () => {
    const indexer = createIndexer();
    const dryRun = await indexer.dryRunCost();

    expect(embeddingCalls.length).toBe(0);
    expect(dryRun.filesCount).toBeGreaterThanOrEqual(2);
    expect(dryRun.chunksCount).toBeGreaterThan(0);
    expect(dryRun.tokensToEmbed).toBeGreaterThan(0);

    const status = await indexer.getStatus();
    expect(status.indexed).toBe(false);
  });

  it("matches a force-index token total for an estimate-based provider (ollama)", async () => {
    const indexer = createIndexer();
    const dryRun = await indexer.dryRunCost();

    const stats = await indexer.forceIndex();

    expect(embeddingCalls.length).toBeGreaterThan(0);
    // ollama reports ceil(len/4) per embedded text, the same basis dryRunCost
    // sums, so a force index (cache cleared) climbs to exactly this total.
    expect(stats.tokensUsed).toBe(dryRun.tokensToEmbed);
    expect(stats.indexedChunks).toBe(dryRun.chunksCount);
  });

  it("is idempotent and writes no embeddings across repeated calls", async () => {
    const indexer = createIndexer();
    const first = await indexer.dryRunCost();
    const second = await indexer.dryRunCost();

    expect(second).toEqual(first);
    expect(embeddingCalls.length).toBe(0);

    const status = await indexer.getStatus();
    expect(status.indexed).toBe(false);
  });

  it("counts a source chunk once even when it splits into multiple embedding texts", async () => {
    // One exported function whose body is a >6100-char string: a single source
    // chunk whose embedding text exceeds nomic-embed-text's maxChunkTokens
    // (1536 -> maxContentChars ~6100), so createEmbeddingTexts splits it into
    // multiple embedding texts.
    fs.writeFileSync(
      path.join(tempDir, "src", "huge.ts"),
      `export function huge() { return "${"x".repeat(7000)}"; }\n`,
      "utf-8",
    );
    const indexer = createIndexer();
    const dryRun = await indexer.dryRunCost();

    const stats = await indexer.forceIndex();

    // chunksCount counts source chunks (like indexedChunks), not embedding texts,
    // so it still matches after a chunk splits.
    expect(stats.indexedChunks).toBe(dryRun.chunksCount);
    // tokens are summed per embedding text, so the token totals still match.
    expect(stats.tokensUsed).toBe(dryRun.tokensToEmbed);
    // The oversized chunk split: more embedding requests than source chunks.
    expect(embeddingCalls.length).toBeGreaterThan(dryRun.chunksCount);
  });

  it("prepares only the last prompt for a duplicate source ID, matching the provider and catalog", async () => {
    const indexer = createIndexer(tempDir, { include: ["**/alpha.ts"] });
    const parse = documents.prepareDocuments;
    // Vary just the parser label: same file, span and bytes, different prompt and token estimate.
    const parser = vi.spyOn(documents, "prepareDocuments").mockImplementation(async (...args) => (await parse(...args)).map(file => ({
      ...file,
      chunks: file.chunks.flatMap(chunk => ["discardedLabelWithMuchLongerEmbeddingHeader", "alpha"].map(name => ({ ...chunk, name }))),
    })));
    const prepare = indexer["prepareIndexChunks"].bind(indexer);
    const observed: { id: string; contentHash: string; texts: { text: string; tokenCount: number }[] }[] = [];
    const preparation = vi.spyOn(indexer as unknown as { prepareIndexChunks: typeof prepare }, "prepareIndexChunks")
      .mockImplementation(function* (...args) {
        for (const chunk of prepare(...args)) {
          observed.push(chunk);
          yield chunk;
        }
      });
    try {
      const dry = await indexer.dryRunCost();
      preparation.mockRestore(); // Observe only the dry run. Use the real writer as the oracle.
      expect(embeddingCalls).toEqual([]);
      expect((await indexer.getStatus()).indexed).toBe(false);

      const writer = await indexer.forceIndex();
      const db = indexer["database"]!;
      const ids = db.getBranchChunkIds(indexer.getCurrentBranch());
      expect(ids).toHaveLength(1);
      const row = db.getChunk(ids[0])!;
      expect(row).toMatchObject({ name: "alpha", filePath: "src/alpha.ts" });
      expect(embeddingCalls).toHaveLength(1);
      expect(embeddingCalls[0]).toContain('"alpha"');
      expect(embeddingCalls[0]).not.toContain("discardedLabel");
      expect(observed.flatMap(chunk => chunk.texts.map(input => input.text))).toEqual(embeddingCalls);
      expect(observed.map(({ id, contentHash }) => [id, contentHash])).toEqual([[ids[0], row.contentHash]]);
      expect(dry.chunksCount).toBe(writer.indexedChunks);
      expect(dry.tokensToEmbed).toBe(Math.ceil(embeddingCalls[0].length / 4));
    } finally {
      preparation.mockRestore();
      parser.mockRestore();
    }
  });

  it("excludes historical version ranges relative to each primary and KB root", async () => {
    const root = path.join(tempDir, "project");
    const kb = path.join(tempDir, "versions-kb");
    const keep = [
      [root, "current.ts"], [root, "v1.5/keep.ts"], [root, "nested/v1.40/keep.ts"],
      [kb, "v1.5/keep.ts"], [kb, "nested/v1.[0-4]/literal.ts"],
    ];
    const omit = [
      [root, "v1.0/old.ts"], [root, "nested/v1.4/old.ts"], [kb, "v1.4/old.ts"],
      [kb, "nested/v1.2/old.ts"], [kb, "v1.5/no.txt"],
    ];
    for (const [i, [dir, name]] of [...keep, ...omit].entries()) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Distinct file sizes expose a swapped path even in the byte-only estimate.
      fs.writeFileSync(file, `export function version${i}() { return ${i}; }\n${" ".repeat(2 ** i)}`);
    }
    const indexer = createIndexer(root, { knowledgeBases: [kb], include: ["**/*.ts"], exclude: ["**/v1.[0-4]/**"] });
    const estimate = await indexer.estimateCost();
    expect(estimate.filesCount).toBe(keep.length);
    expect(estimate.totalSizeBytes).toBe(keep.reduce((sum, [dir, name]) => sum + fs.statSync(path.join(dir, name)).size, 0));
    const dry = await indexer.dryRunCost();
    expect(dry.filesCount).toBe(keep.length);
    expect(embeddingCalls).toEqual([]);
    const writer = await indexer.index();
    expect(writer.totalFiles).toBe(keep.length);
    expect(writer.indexedChunks).toBe(dry.chunksCount);
    expect(writer.tokensUsed).toBe(dry.tokensToEmbed);
    const db = indexer["database"]!;
    const indexedPaths = db.getBranchChunkIds(indexer.getCurrentBranch()).map(id => db.getChunk(id)?.filePath);
    expect(indexedPaths.sort()).toEqual(keep.map(([dir, name]) => dir === root ? name : path.join(kb, name)).sort());
  });

  it("counts each admitted file once across overlapping and external KB roots, including files with no chunks", async () => {
    const root = path.join(tempDir, "project");
    const overlap = path.join(root, "docs");
    const external = path.join(tempDir, "external");
    fs.mkdirSync(overlap, { recursive: true });
    fs.mkdirSync(external);
    for (const [dir, name] of [[root, "primary"], [overlap, "shared"], [external, "remote"], [overlap, "excluded"], [external, "excluded"]]) {
      fs.writeFileSync(path.join(dir, `${name}.ts`), `export function ${name}() { return 1; }`);
    }
    fs.writeFileSync(path.join(root, "empty.ts"), "");
    const indexer = createIndexer(root, { knowledgeBases: [overlap, external], exclude: ["**/excluded.ts"], include: ["**/*.ts"] });
    const dry = await indexer.dryRunCost();
    expect(embeddingCalls).toEqual([]);
    const writer = await indexer.forceIndex();
    const db = indexer["database"]!;
    const rows = () => db.getBranchChunkIds(indexer.getCurrentBranch()).sort().map(id => db.getChunk(id));
    const before = rows();
    expect(before.map(row => row?.filePath).sort()).toEqual(["primary.ts", "docs/shared.ts", path.join(external, "remote.ts")].sort());
    expect(dry.filesCount).toBe(4);
    expect(writer.totalFiles).toBe(dry.filesCount);
    expect(dry.chunksCount).toBe(before.length);
    expect(dry.tokensToEmbed).toBe(writer.tokensUsed);

    // Change an indexed file: a subsequent estimate must see it without publishing it.
    fs.writeFileSync(path.join(root, "primary.ts"), `export function changed() { return "${"x".repeat(100)}"; }`);
    const requests = [...embeddingCalls];
    expect((await indexer.dryRunCost()).tokensToEmbed).toBeGreaterThan(dry.tokensToEmbed);
    expect(embeddingCalls).toEqual(requests);
    expect(rows()).toEqual(before);
  });
});
