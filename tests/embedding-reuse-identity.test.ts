import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, VectorStore } from "../src/native/index.js";

const source = "def identity_probe():\n    return 42\n";
const alpha = "one/shared/alpha/probe.py";
const beta = "one/shared/beta/probe.py";
const twin = "two/shared/alpha/probe.py";

describe("persisted embedding reuse identity", () => {
  let temp: string;
  let project: string;
  let indexPath: string;
  let inputs: string[];
  let rejectRequests: boolean;
  let baseUrl: string;
  let maxBatchSize: number;
  let purposeHints: boolean | undefined;

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "embedding-identity-"));
    project = path.join(temp, "project");
    indexPath = path.join(project, ".opencode", "index");
    inputs = [];
    rejectRequests = false;
    baseUrl = "http://localhost:11434/v1";
    maxBatchSize = 8;
    purposeHints = undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      inputs.push(...input);
      if (rejectRequests) return new Response("fixture failure", { status: 400 });
      return Response.json({
        data: input.map((text) => ({ embedding: /shared\/beta\/probe\.py|password handling|React hooks/.test(text) ? [0, 1] : [1, 0] })),
        usage: { total_tokens: input.length },
      });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  function writeSource(relative: string, content = source) {
    const file = path.join(project, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  async function withIndexer<T>(run: (indexer: Indexer) => Promise<T>) {
    const config = parseConfig({
      scope: "project",
      additionalInclude: ["**/*.svg", "**/*.xml"],
      embeddingProvider: "custom",
      ...(purposeHints === undefined ? {} : { embedding: { enrichment: { purposeHints } } }),
      customProvider: { baseUrl, maxBatchSize, model: "identity-test", dimensions: 2 },
      indexing: { watchFiles: false, retries: 0, retryDelayMs: 1 },
    });
    const indexer = new Indexer(project, config, "opencode", { indexPath });
    try {
      return await run(indexer);
    } finally {
      await indexer.close();
    }
  }

  async function index() {
    inputs.length = 0;
    expect((await withIndexer((i) => i.index())).failedChunks).toBe(0);
    return [...inputs];
  }

  // Check direction in the published native index, not the SQLite cache or an addBatch spy.
  function expectVectors(entries: Array<[string, number[]]>) {
    const store = new VectorStore(path.join(indexPath, "vectors"), 2);
    store.loadStrict();
    const metadata = store.getAllMetadata();
    expect(metadata.map((m) => m.metadata.filePath).sort()).toEqual(entries.map(([p]) => p).sort());
    for (const [file, vector] of entries) {
      const id = metadata.find((m) => m.metadata.filePath === file)!.key;
      const [hit] = store.search(vector, 1, [id]);
      expect(hit?.id).toBe(id);
      expect(hit.score, file).toBeCloseTo(1);
    }
  }

  it("registers a global catalog when its primary sources were already indexed as a sibling's KB", async () => {
    const sibling = path.join(temp, "sibling");
    const newProject = path.join(temp, "new-project");
    const sharedPath = path.join(newProject, "probe.py");
    const storePath = path.join(temp, "global-store");
    fs.mkdirSync(sibling);
    fs.mkdirSync(newProject);
    fs.writeFileSync(path.join(sibling, "private.py"), "def sibling_private():\n    return 42\n");
    fs.writeFileSync(sharedPath, source);
    const globalIndexer = (root: string, knowledgeBases: string[]) => new Indexer(root, parseConfig({
      scope: "global",
      knowledgeBases,
      embeddingProvider: "custom",
      customProvider: { baseUrl, model: "identity-test", dimensions: 2 },
      indexing: { watchFiles: false, autoGc: false, retries: 0, retryDelayMs: 1 },
    }), "opencode", { indexPath: storePath });
    const a = globalIndexer(sibling, [newProject]);
    const b = globalIndexer(newProject, []);
    const catalog = () => {
      const db = Database.openReadOnly(path.join(storePath, "codebase.db"));
      try {
        return {
          shared: db.getChunksByFile(fs.realpathSync.native(sharedPath)).map(chunk => chunk.chunkId),
          members: Object.fromEntries(db.getAllBranches().map(key => [key, db.getBranchChunkIds(key).sort()])),
        };
      } finally {
        db.close();
      }
    };
    try {
      expect((await a.index()).failedChunks).toBe(0);
      const before = catalog();
      expect(before.shared).toHaveLength(1);
      const [aKey] = Object.keys(before.members);
      expect(Object.keys(before.members)).toEqual([aKey]);
      expect(before.members[aKey]).toHaveLength(2);
      const status = await b.getStatus();
      expect(status.branchReadiness?.state).toBe("missing");
      expect(status.compatibility?.compatible).toBe(true);

      inputs.length = 0;
      expect((await b.index()).failedChunks).toBe(0);
      expect(inputs).toEqual([]);
      expect((await b.getStatus()).retiredVectorCount).toBe(status.retiredVectorCount);
      const after = catalog();
      expect(after.shared).toEqual(before.shared);
      expect(after.members[aKey]).toEqual(before.members[aKey]);
      const foreignToA = Object.entries(after.members).filter(([key]) => key !== aKey);
      expect(foreignToA.map(([, ids]) => ids)).toEqual([before.shared]);
      expect((await b.getStatus()).branchReadiness?.state).toBe("ready");
      expect((await b.getIndexFreshness()).current).toBe(true);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  describe("purpose hints", () => {
    const mixed = "def hash_value(value: int) -> int:\n    return value";
    const fixtures = {
      "Shape.cs": "class Shape { public int GetHashSet(int effect) { return effect; } }",
      "mixed.py": mixed,
      "plain.py": "def double(value: int) -> int:\n    return value * 2",
      "point.cs": "class Point { public int X; }",
      "data.xml": "<entry>hash effect</entry>",
      "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"><text>hash effect</text></svg>',
    };

    it("reopens incrementally and replaces only vectors whose provider input changed", async () => {
      for (const [file, text] of Object.entries(fixtures)) writeSource(file, text);
      const original = await index();
      const published = () => {
        const store = new VectorStore(path.join(indexPath, "vectors"), 2);
        store.loadStrict();
        return store.getAllMetadata().map(({ key, metadata }) => {
          const { embeddingKey, ...source } = metadata;
          const scores = [[1, 0], [0, 1]].map(axis => {
            const [hit] = store.search(axis, 1, [key]);
            expect(hit?.id).toBe(key);
            return hit.score;
          });
          return { key, source, embeddingKey, scores };
        }).sort((a, b) => a.key.localeCompare(b.key));
      };
      const before = published();
      for (const file of Object.keys(fixtures)) {
        expect(original.some(text => text.includes(`in ${file}\n`)), file).toBe(true);
        expect(before.some(row => row.source.filePath === file), file).toBe(true);
      }
      expect(original.find(text => text.includes("in Shape.cs"))).toMatch(/Purpose: .*password handling.*React hooks/);
      expect(original.find(text => text.includes("in mixed.py"))).toContain("Purpose: hash_value(value) -> int, password handling");
      expect(original.find(text => text.includes("in plain.py"))).toContain("Purpose: double(value) -> int\n");
      for (const text of original.filter(text => /in (point.cs|data.xml|icon.svg)\n/.test(text))) expect(text).not.toContain("Purpose:");

      purposeHints = true;
      expect(await index()).toEqual([]);
      purposeHints = false;
      const changed = original.filter(text => /password handling|React hooks/.test(text));
      const replacement = await index();
      expect(replacement.sort()).toEqual(changed.map(text => text
        .replace(/^Purpose: password handling, React hooks\n/m, "")
        .replace(", password handling\n", "\n")).sort());
      const after = published();
      expect(after).toHaveLength(before.length);
      const changedRows = before.filter(row => ["Shape.cs", "mixed.py"].includes(row.source.filePath));
      expect(changedRows).toHaveLength(changed.length);
      for (const row of before) {
        if (!changedRows.includes(row)) {
          expect(after).toContainEqual(row); // Same ID, raw source metadata and vector.
          continue;
        }
        expect(after.some(current => current.key === row.key)).toBe(false);
        const matches = after.filter(current => current.source.filePath === row.source.filePath);
        expect(matches).toHaveLength(1);
        expect(matches[0].source).toEqual(row.source);
        expect(row.scores[1]).toBeCloseTo(1);
        expect(matches[0].scores[0]).toBeCloseTo(1);
      }
      expect(await index()).toEqual([]);
      expect(published()).toEqual(after);

      // A cold writer must send the exact same bytes for all the skipped controls.
      indexPath = path.join(temp, "cold-disabled");
      expect((await index()).sort()).toEqual([...original.filter(text => !changed.includes(text)), ...replacement].sort());
      expect(published()).toEqual(after);
    });

    it.each([undefined, false])("dry run counts actual provider input with purposeHints=%s", async flag => {
      writeSource("mixed.py", mixed);
      purposeHints = flag;
      const dry = await withIndexer(i => i.dryRunCost());
      expect(inputs).toEqual([]);
      const texts = await index();
      expect(texts).toHaveLength(1);
      expect(dry.tokensToEmbed).toBe(Math.ceil(texts[0].length / 4));
      expect(texts[0].includes("password handling")).toBe(flag !== false);
    });

    it("does not replay pending enriched input after a toggle", async () => {
      writeSource("mixed.py", mixed);
      rejectRequests = true;
      expect((await withIndexer(i => i.index())).failedChunks).toBe(1);
      const [obsolete] = inputs.splice(0);
      expect(obsolete).toContain(", password handling\n");
      purposeHints = false;
      rejectRequests = false;
      try {
        await withIndexer(i => i.retryFailedBatches());
      } catch (error) {
        expect(String(error)).toMatch(/reindex|index_codebase|index again/i);
      }
      expect(inputs).not.toContain(obsolete);
      expect((await withIndexer(i => i.index())).failedChunks).toBe(0);
      expect(inputs).toEqual([obsolete.replace(", password handling\n", "\n")]);
      expectVectors([["mixed.py", [1, 0]]]);
    });
  });

  it("embeds identical source again when its effective header changes", async () => {
    writeSource(alpha);
    const first = await index();
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("shared/alpha/probe.py");
    expectVectors([[alpha, [1, 0]]]);

    writeSource(beta);
    const next = await index();
    // Check the published result even if the regression suppressed the provider request.
    expectVectors([[alpha, [1, 0]], [beta, [0, 1]]]);
    expect(next).toEqual([first[0].replace("shared/alpha/", "shared/beta/")]);
  });

  it("reuses an identical effective prompt across distinct paths after restart", async () => {
    writeSource(alpha);
    const first = await index();
    expect(first).toHaveLength(1);

    writeSource(twin);
    expect(await index()).toEqual([]);
    expectVectors([[alpha, [1, 0]], [twin, [1, 0]]]);

    // Independent cold index proves the skipped twin really has the same provider input.
    indexPath = path.join(temp, "control");
    fs.unlinkSync(path.join(project, alpha));
    expect(await index()).toEqual(first);
    expectVectors([[twin, [1, 0]]]);
  });

  it("reuses a recovered embedding for a new chunk and skips unchanged files", async () => {
    writeSource(alpha);
    rejectRequests = true;
    expect((await withIndexer((i) => i.index())).failedChunks).toBe(1);
    const failedInput = [...inputs];
    expect(failedInput).toHaveLength(1);

    rejectRequests = false;
    inputs.length = 0;
    const recovered = await withIndexer((i) => i.retryFailedBatches());
    expect(recovered).toMatchObject({ succeeded: 1, remaining: 0, failed: 0 });
    expect(inputs).toEqual(failedInput);
    expectVectors([[alpha, [1, 0]]]);

    writeSource(twin);
    expect(await index()).toEqual([]);
    expect(await index()).toEqual([]); // Unchanged file hashes.
    expectVectors([[alpha, [1, 0]], [twin, [1, 0]]]);
  });

  it("allows a new batch size but requires a rebuild for a new provider endpoint", async () => {
    writeSource(alpha);
    const original = await index();
    maxBatchSize = 1;
    writeSource(twin);
    expect(await index()).toEqual([]);
    expectVectors([[alpha, [1, 0]], [twin, [1, 0]]]);

    baseUrl = "http://localhost:11435/v1";
    await expect(withIndexer((i) => i.index())).rejects.toThrow(/force=true/);
    expect(inputs).toEqual([]);
    expect((await withIndexer((i) => i.forceIndex())).failedChunks).toBe(0);
    expect(inputs).toContain(original[0]);
  });

  it("requires a fresh provider request when rebuilding a legacy v2 index", async () => {
    writeSource(alpha);
    const original = await index();
    const store = new VectorStore(path.join(indexPath, "vectors"), 2);
    store.loadStrict();
    const [{ key, metadata }] = store.getAllMetadata();
    const db = new Database(path.join(indexPath, "codebase.db"));
    try {
      const chunk = db.getChunk(key)!;
      db.upsertEmbedding(metadata.hash, Buffer.from(new Float32Array([0, 1]).buffer), original[0], "identity-test");
      db.upsertChunk({ ...chunk, contentHash: metadata.hash });
      db.setMetadata("index.embeddingStrategyVersion", "2");
      db.deleteMetadata("index.embeddingContract");
    } finally {
      db.close();
    }
    inputs.length = 0;
    await expect(withIndexer((i) => i.index())).rejects.toThrow(/force=true/);
    expect(inputs).toEqual([]);
    expect((await withIndexer((i) => i.forceIndex())).failedChunks).toBe(0);
    expect(inputs).toEqual(original);
    expectVectors([[alpha, [1, 0]]]);
  });

  it("rejects a saved retry whose prompt no longer matches its recorded identity", async () => {
    writeSource(alpha);
    rejectRequests = true;
    expect((await withIndexer((i) => i.index())).failedChunks).toBe(1);
    const file = path.join(indexPath, "failed-batches.json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    record.chunks[0].texts[0].text += "\nstale retry prompt";
    fs.writeFileSync(file, JSON.stringify(record) + "\n");
    rejectRequests = false;
    inputs.length = 0;
    await expect(withIndexer((i) => i.retryFailedBatches())).rejects.toThrow(/force=true/);
    expect(inputs).toEqual([]);
    expect((await withIndexer((i) => i.forceIndex())).failedChunks).toBe(0);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).not.toContain("stale retry prompt");
    expectVectors([[alpha, [1, 0]]]);
  });

  it("does not replay an obsolete provider input after the source changes on disk", async () => {
    writeSource(alpha);
    rejectRequests = true;
    expect((await withIndexer((i) => i.index())).failedChunks).toBe(1);
    const [obsolete] = inputs;
    expect(obsolete).toContain("return 42");

    writeSource(alpha, source.replace("42", "43"));
    rejectRequests = false;
    inputs.length = 0;
    // A stale record may be discarded or explicitly refused with reindex guidance.
    try {
      await withIndexer((i) => i.retryFailedBatches());
    } catch (error) {
      expect(String(error)).toMatch(/reindex|force=true|index_codebase/i);
    }
    expect(inputs).not.toContain(obsolete);
    expect((await withIndexer((i) => i.index())).failedChunks).toBe(0);
    expect(inputs).not.toContain(obsolete);
    expect(inputs.some((text) => text.includes("return 43"))).toBe(true);
    expectVectors([[alpha, [1, 0]]]);
  });
});
