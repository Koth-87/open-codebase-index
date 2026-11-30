import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database } from "../src/native/index.js";

const subtree = { strategy: "subtrees", selectors: ["/Defs/*", "/Patch/Operation"], identityAttributes: ["id"], identityElements: ["key"], maxBytes: 256 };
const twin = '<Thing id="same"><key>test</key></Thing>';
const xml = `<!-- preamble -->\r\n<Defs>${twin}${twin}<Thing><key>large</key>${"abcdefghij".repeat(150)}</Thing></Defs>`;
let temp: string, project: string, storage: string, mode: "hybrid" | "structural", shared: string[], prompts: string[], cap: number;
let policy: typeof subtree | undefined, mapping: boolean;
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "xml-policy-"));
  project = path.join(temp, "project"); storage = path.join(temp, "index"); fs.mkdirSync(project);
  for (const file of ["admitted.xml", "mapped.DATA", "ignored.data"]) fs.writeFileSync(path.join(project, file), xml);
  fs.writeFileSync(path.join(project, "control.py"), "def control():\n    return 42\n");
  policy = undefined; mapping = false; mode = "hybrid"; shared = []; prompts = []; cap = 30;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    prompts.push(...input); return Response.json({ data: input.map(() => ({ embedding: [1, 0] })) });
  });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(temp, { recursive: true, force: true }); });
async function use<T>(fn: (i: Indexer) => Promise<T>) {
  const index = new Indexer(project, parseConfig({ scope: shared.length ? "global" : "project", embeddingProvider: "custom",
    customProvider: { baseUrl: "http://localhost:11434/v1", model: "fixture", dimensions: 2 },
    include: ["**/*.xml", "**/*.DATA", "**/*.py"], exclude: ["**/ignored.data"], knowledgeBases: shared,
    indexing: { mode, autoGc: false, requireProjectMarker: false, retries: 0, maxChunksPerFile: cap,
      chunking: policy ? { xml: policy } : undefined, languageOverrides: mapping ? { ".DATA": "xml" } : undefined },
  }), "opencode", { indexPath: storage });
  try { return await fn(index); } finally { await index.close(); }
}
const run = () => use(i => i.index(undefined, { diagnostics: true }));
const fresh = () => use(i => i.getIndexFreshness());
function rows() {
  const db = new Database(path.join(storage, mode === "structural" ? "structural" : "", "codebase.db"));
  try { return db.getAllBranches().sort().flatMap(branch => db.getBranchChunkIds(branch).sort().map(id => ({ branch, id, chunk: db.getChunk(id)! }))); }
  finally { db.close(); }
}

it.each([null, { strategy: "other" }, { ...subtree, selectors: [] }, { ...subtree, selectors: ["//Thing"] },
  { ...subtree, identityElements: ["x/y"] }, { ...subtree, maxBytes: 255 }])("rejects invalid XML policy %j", bad => {
  expect(() => parseConfig({ indexing: { chunking: { xml: bad } } })).toThrow(/indexing.chunking.xml/);
});
it("normalizes equivalent policies and rejects SVG overrides", () => {
  const normalize = (xml: unknown, languageOverrides: unknown) => parseConfig({ indexing: { chunking: { xml }, languageOverrides } }).indexing;
  expect(normalize({ ...subtree, selectors: ["/Patch/Operation", "/Defs/*", "/Defs/*"] }, { "data": "xml", ".a.DATA": "xml" }))
    .toEqual(normalize(subtree, { ".Data": "xml" }));
  expect(() => normalize({}, { ".svg": "xml" })).toThrow(/languageOverrides/);
});

it.each(["hybrid", "structural"] as const)("matches persisted cold %s output across strategy and mapping changes", async selected => {
  mode = selected;
  await run(); const baseline = rows();
  for (const [n, [nextPolicy, nextMapping]] of ([[subtree, false], [subtree, true], [undefined, true], [undefined, false]] as const).entries()) {
    policy = nextPolicy; mapping = nextMapping; prompts.length = 0;
    expect((await fresh()).current).toBe(false);
    await run(); const incremental = rows();
    expect(prompts.every(t => !t.includes("control.py") && !t.includes("ignored.data"))).toBe(true);
    expect(incremental.some(r => r.chunk.filePath.endsWith("ignored.data"))).toBe(false);
    const mapped = incremental.filter(r => r.chunk.filePath.endsWith("mapped.DATA"));
    expect(mapped.length).toBeGreaterThan(0);
    expect(mapped.every(r => r.chunk.language === "xml")).toBe(mapping);
    if (mapping && policy) {
      const twins = mapped.filter(r => r.chunk.name === "same");
      expect(twins).toHaveLength(2); expect(twins[0].id).not.toBe(twins[1].id);
      if (mode === "structural") expect(twins[0].chunk.sourceText).toBe(twin);
      expect(twins[0].chunk.startLine).toBe(2);
    }
    const previous = storage; storage = path.join(temp, `cold-${n}`);
    await run(); expect(rows()).toEqual(incremental); storage = previous;
  }
  expect(rows()).toEqual(baseline);
});

it("reports selected and omitted units identically in dry and writer and separates wire context", async () => {
  mapping = true; policy = subtree; cap = 3;
  const dry = await use(i => i.dryRunCost({ diagnostics: true }));
  const indexed = await run(); const counts = indexed.diagnostics!.preparation;
  expect(counts).toEqual(dry.diagnostics!.preparation);
  expect(counts).toMatchObject({ xmlMatchedBoundaries: 6, xmlSelectedUnits: 6, textFallbackFiles: 0 });
  expect(counts.xmlOmittedUnits).toBeGreaterThan(0); expect(counts.xmlSplitUnits).toBeGreaterThan(0);
  const mapped = prompts.filter(t => t.includes("in mapped.DATA")); expect(mapped).toHaveLength(cap);
  for (const text of mapped) {
    expect(text).toContain("Parent: /Defs/Thing");
    const body = text.slice(text.indexOf("\n\n") + 2); expect(xml).toContain(body); expect(Buffer.byteLength(body)).toBeLessThanOrEqual(256);
  }
});

it("reselects structural subtrees on cap change without a source edit", async () => {
  mapping = true; mode = "structural"; policy = subtree; await run();
  cap = 2; expect((await fresh()).current).toBe(false); await run();
  const incremental = rows(); expect(incremental.filter(r => r.chunk.language === "xml")).toHaveLength(4);
  storage = path.join(temp, "cold"); await run(); expect(rows()).toEqual(incremental);
});

it("uses elements on no match and reports malformed mapped input without line fallback", async () => {
  mapping = true; mode = "structural";
  fs.writeFileSync(path.join(project, "mapped.DATA"), "<Defs><Thing></Defs>");
  await run(); const legacy = rows().filter(r => r.chunk.filePath.endsWith("admitted.xml"));
  policy = { ...subtree, selectors: ["/Missing/*"] };
  const indexed = await run();
  expect(indexed.parseFailures.some(f => f.endsWith("mapped.DATA"))).toBe(true);
  expect(rows().some(r => r.chunk.filePath.endsWith("mapped.DATA"))).toBe(false);
  expect(rows().filter(r => r.chunk.filePath.endsWith("admitted.xml"))).toEqual(legacy);
});

it.each(["hybrid", "structural"] as const)("keeps shared KB %s policy proofs and rows catalog-local on rollback", async selected => {
  mode = selected; const kb = path.join(temp, "kb"); fs.mkdirSync(kb); shared = [kb];
  fs.writeFileSync(path.join(kb, "common.DATA"), xml);
  const first = project; await run(); const original = rows(); const firstBranch = original[0].branch;
  project = path.join(temp, "sibling"); fs.mkdirSync(project); policy = subtree; mapping = true;
  await run(); const second = rows().filter(r => r.branch !== firstBranch);
  expect(second.some(r => r.chunk.name === "same" && r.chunk.filePath.endsWith("common.DATA"))).toBe(true);
  project = first; mapping = false; policy = undefined;
  expect((await fresh()).current).toBe(true);
  mapping = true; policy = subtree; await run(); mapping = false; policy = undefined; await run();
  expect(rows().filter(r => r.branch === firstBranch)).toEqual(original);
  expect(rows().filter(r => r.branch !== firstBranch)).toEqual(second);
  await use(i => i.clearIndex()); await run();
  expect(rows().filter(r => r.branch === firstBranch)).toEqual(original);
  expect(rows().filter(r => r.branch !== firstBranch)).toEqual(second);
});

it("refuses stale mapped retries and replays current inputs", async () => {
  fs.unlinkSync(path.join(project, "admitted.xml")); fs.unlinkSync(path.join(project, "control.py"));
  policy = subtree; mapping = true;
  const fetch = vi.mocked(globalThis.fetch), success = fetch.getMockImplementation()!;
  fetch.mockResolvedValue(new Response("fixture", { status: 400 }));
  expect((await run()).failedChunks).toBeGreaterThan(0);
  fetch.mockImplementation(success); mapping = false;
  await expect(use(i => i.retryFailedBatches())).rejects.toThrow(/reindex|index_codebase|index again/i);
  expect(prompts).toEqual([]); mapping = true;
  expect((await use(i => i.retryFailedBatches())).succeeded).toBeGreaterThan(0);
  const replay = prompts.splice(0).sort(); storage = path.join(temp, "cold"); await run(); expect(prompts.sort()).toEqual(replay);
});
