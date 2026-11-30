import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import * as documents from "../src/documents/prepare.js";
import { Indexer } from "../src/indexer/index.js";
import { CustomEmbeddingProvider } from "../src/embeddings/providers/custom.js";

let temp: string, project: string, indexPath: string;
const source = "def private_probe():\n    return 42\n";
const first = "one/shared/alpha/private.py";
const options = { diagnostics: true };
let inputs: string[];
let fail: boolean;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-diagnostics-"));
  project = path.join(temp, "private-project");
  indexPath = path.join(temp, "private-index");
  inputs = [];
  fail = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as {input: string[]};
    inputs.push(...input);
    return fail ? new Response("private-error", { status: 400 }) : Response.json({
      data: input.map(() => ({ embedding: [1, 0] })), usage: { total_tokens: 77 },
    });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(temp, {recursive: true, force: true});
});

function write(file: string, text: string, root = project) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

async function withIndexer<T>(fn: (i: Indexer) => Promise<T>, settings = {}, knowledgeBases: string[] = []) {
  const config = parseConfig({ scope: "project", embeddingProvider: "custom", knowledgeBases,
    additionalInclude: ["**/*.privateext", "**/*.svg", "**/*.pdf"],
    customProvider: { baseUrl: "http://localhost:11434/v1", model: "private-model", dimensions: 2 },
    indexing: { retries: 0, watchFiles: false, ...settings },
  });
  const i = new Indexer(project, config, "opencode", {indexPath});
  try { return await fn(i); } finally { await i.close(); }
}
const index = () => withIndexer(i => i.index(undefined, options));

it("separates clean preparation, unchanged files, compatible cached embeddings, and edits", async () => {
  write(first, source);
  const dry = await withIndexer(i => i.dryRunCost(options));
  expect(fs.existsSync(indexPath)).toBe(false);
  expect(inputs).toEqual([]);
  expect(dry.diagnostics?.scope).toBe("clean-corpus");
  expect(dry.diagnostics).not.toHaveProperty("run");
  const cold = await index();
  expect(cold.diagnostics?.preparation).toEqual(dry.diagnostics?.preparation);
  expect(cold.diagnostics?.run).toMatchObject({ unchangedFiles: 0, durableCacheChunks: 0, providerCompletedChunks: 1,
    providerReportedTokens: 77, locallyEstimatedTokens: 0, unknownOriginTokens: 0, requestAttempts: 1, requestRetries: 0, failedChunks: 0 });
  expect(cold.tokensUsed).toBe(77);
  expect(inputs).toHaveLength(1);
  expect(dry.diagnostics?.preparation.estimatedInputTokens).toBe(Math.ceil(inputs[0].length / 4));
  expect(dry.diagnostics?.byLanguage.python.preparedUnits).toBe(1);
  inputs.length = 0;
  const unchanged = await index();
  expect(unchanged.diagnostics?.run).toMatchObject({unchangedFiles: 1, unchangedFileChunks: 1, requestAttempts: 0});
  expect(unchanged.diagnostics?.preparation.preparedFiles).toBe(0);
  write("two/shared/alpha/private.py", source);
  const reused = await index();
  expect(reused.diagnostics?.run).toMatchObject({durableCacheChunks: 1, providerCompletedChunks: 0});
  // A graph dependency refresh may reparse the original file, without re-embedding it.
  const reuseRun = reused.diagnostics!.run!;
  expect(reuseRun.unchangedFileChunks + reuseRun.unchangedPreparedChunks).toBe(1);
  expect(inputs).toEqual([]);
  write(first, source.replace("42", "908"));
  const edit = await index();
  const editRun = edit.diagnostics!.run!;
  expect(editRun).toMatchObject({ providerCompletedChunks: 1, durableCacheChunks: 0 });
  expect(editRun.unchangedFileChunks + editRun.unchangedPreparedChunks).toBe(1);
  expect(inputs).toHaveLength(1);
  expect(JSON.stringify(edit.diagnostics)).not.toMatch(/private|shared|alpha|localhost|return 908/);
  expect(await withIndexer(i => i.index())).not.toHaveProperty("diagnostics");
});

it("counts a custom wire response without usage as a local estimate", async () => {
  write(first, source);
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({ data: [{ embedding: [1, 0] }] }));
  const stats = await index();
  expect(stats.tokensUsed).toBeGreaterThan(0);
  expect(stats.diagnostics?.run).toMatchObject({ providerReportedTokens: 0, locallyEstimatedTokens: stats.tokensUsed, unknownOriginTokens: 0 });
});

it("keeps legacy batch totals without inferring their origin from the provider", async () => {
  write(first, source);
  vi.spyOn(CustomEmbeddingProvider.prototype, "embedBatch").mockResolvedValue({ embeddings: [[1, 0]], totalTokensUsed: 23 });
  const stats = await index();
  expect(stats.tokensUsed).toBe(23);
  expect(stats.diagnostics?.run).toMatchObject({ providerReportedTokens: 0, locallyEstimatedTokens: 0, unknownOriginTokens: 23 });
});

it("reports unknown extensions and knowledge bases without revealing their names", async () => {
  write(first, source);
  const kb = path.join(temp, "private-kb");
  write("private.privateext", "private contents\n", kb);
  write("private.svg", "<svg/>", kb);
  write("private.pdf", "invalid pdf", kb);
  const dry = await withIndexer(i => i.dryRunCost(options), {semanticOnly: false}, [kb]);
  expect(dry.diagnostics?.preparation).toMatchObject({parseFailures: 1, markupFilesWithNativeCap: 1});
  expect(dry.diagnostics?.byFileType.other.preparedFiles).toBe(1);
  expect(dry.diagnostics?.bySourceRoot["kb-1"].preparedFiles).toBe(2);
  expect(JSON.stringify(dry.diagnostics)).not.toMatch(/private|contents|shared|invalid pdf|localhost/);
  expect(inputs).toEqual([]);
  expect(fs.existsSync(indexPath)).toBe(false);
});

it("counts failed chunks and replayed recovery work without exposing the error", async () => {
  write(first, source);
  fail = true;
  const failed = await index();
  expect(failed.diagnostics?.run).toMatchObject({failedChunks: 1, providerCompletedChunks: 0, providerReportedTokens: 0});
  expect(JSON.stringify(failed.diagnostics)).not.toContain("private");
  fail = false;
  const replay = await index();
  expect(replay.diagnostics?.run).toMatchObject({recoveryChunks: 1, failedChunks: 0, providerCompletedChunks: 1});
});

it("counts a transient request retry separately from journal recovery", async () => {
  write(first, source);
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("temporarily unavailable", {status: 503}));
  const stats = await withIndexer(i => i.index(undefined, options), {retries: 1, retryDelayMs: 1});
  expect(stats.diagnostics?.run).toMatchObject({requestAttempts: 2, requestRetries: 1, recoveryChunks: 0,
    providerCompletedChunks: 1, providerReportedTokens: 77, failedChunks: 0});
});

it("counts post-fallback selection losses and zero parser output without guessing pre-cap markup totals", async () => {
  write("big.ts", Array.from({length: 8}, (_, i) => `export function f${i}() { return ${i}; }`).join("\n"));
  write("empty.ts", "");
  write("discard.privateext", "a\nb\nc");
  const settings = {semanticOnly: true, fallbackToTextOnMaxChunks: false, linesPerChunk: 1, maxChunksPerFile: 2};
  const dry = await withIndexer(i => i.dryRunCost(options), settings);
  expect(dry.diagnostics?.preparation).toMatchObject({ sampledOutChunks: 7, zeroParserOutputFiles: 1,
    zeroPreparedFiles: 1, semanticFilteredChunks: 0, preparedUnits: 4 });
  const fallback = await withIndexer(i => i.dryRunCost(options), {...settings, fallbackToTextOnMaxChunks: true, semanticOnly: false});
  expect(fallback.diagnostics?.preparation).toMatchObject({textFallbackFiles: 2, fallbackInputChunks: 11, fallbackOutputChunks: 11,
    sampledOutChunks: 7, semanticFilteredChunks: 0, preparedUnits: 4});
});

it("measures semantic filtering and duplicate source IDs before counting prepared inputs", async () => {
  write(first, source);
  const parse = documents.prepareDocuments;
  vi.spyOn(documents, "prepareDocuments").mockImplementation(async (...args) => (await parse(...args)).map(file => ({
    ...file, chunks: file.chunks.flatMap(chunk => [{...chunk, chunkType: "other"}, chunk, chunk]),
  })));
  const dry = await withIndexer(i => i.dryRunCost(options), {semanticOnly: true});
  expect(dry.diagnostics?.preparation).toMatchObject({parserOutputChunks: 3, preparedUnits: 1,
    duplicateChunks: 1, semanticFilteredChunks: 1});
});
