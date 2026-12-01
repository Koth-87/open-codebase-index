import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/schema.js";
import { Indexer, type IndexStats } from "../src/indexer/index.js";
import { Database } from "../src/native/index.js";
import { implementationLookupForIndexer } from "../src/tools/operations.js";
import { RecoveryHarness } from "./fixtures/recovery-harness.js";

const accepted = {
  "plain.py": "plain_marker",
  "bom8.py": "bom8_marker",
  "utf16le.py": "utf16le_marker",
  "utf16be.py": "utf16be_marker",
} as const;
const acceptedFiles = Object.keys(accepted);
const unsupportedFiles = ["broken-utf8.py", "broken-utf16.py", "utf32le.py", "utf32be.py", "nul.py"];
const xmlPolicy = {
  strategy: "subtrees" as const,
  selectors: ["/Defs/Thing"],
  identityAttributes: ["id"],
  identityElements: ["key"],
  maxBytes: 4096,
};

let temp: string;
let project: string;
let storage: string;
let csharp: boolean;
let mappedXml: boolean;
let mode: "hybrid" | "structural";

function pySource(name: string): string {
  return `def ${name}():\r\n    return "café 😀"\r\n`;
}

function utf8Bom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
}

function utf16Bom(text: string, endian: "le" | "be"): Buffer {
  const little = Buffer.from(text, "utf16le");
  if (endian === "le") return Buffer.concat([Buffer.from([0xff, 0xfe]), little]);
  const big = Buffer.alloc(little.length);
  for (let index = 0; index < little.length; index += 2) {
    big[index] = little[index + 1];
    big[index + 1] = little[index];
  }
  return Buffer.concat([Buffer.from([0xfe, 0xff]), big]);
}

function utf32Body(text: string, endian: "le" | "be"): Buffer {
  const body = Buffer.alloc(text.length * 4);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (endian === "le") body.writeUInt32LE(code, index * 4);
    else body.writeUInt32BE(code, index * 4);
  }
  return body;
}

function writeFixtures(): void {
  fs.writeFileSync(path.join(project, "plain.py"), Buffer.from(pySource(accepted["plain.py"]), "utf8"));
  fs.writeFileSync(path.join(project, "bom8.py"), utf8Bom(pySource(accepted["bom8.py"])));
  fs.writeFileSync(path.join(project, "utf16le.py"), utf16Bom(pySource(accepted["utf16le.py"]), "le"));
  fs.writeFileSync(path.join(project, "utf16be.py"), utf16Bom(pySource(accepted["utf16be.py"]), "be"));
  fs.writeFileSync(path.join(project, "broken-utf8.py"), Buffer.concat([
    Buffer.from('def broken_utf8():\r\n    return "'),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('"\r\n'),
  ]));
  fs.writeFileSync(path.join(project, "broken-utf16.py"), Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from("def broken_utf16():\r\n", "utf16le"),
    Buffer.from([0x00, 0xd8, 0x41, 0x00]),
  ]));
  fs.writeFileSync(path.join(project, "utf32le.py"), Buffer.concat([
    Buffer.from([0xff, 0xfe, 0x00, 0x00]),
    utf32Body("def utf32le_marker():\r\n    pass\r\n", "le"),
  ]));
  fs.writeFileSync(path.join(project, "utf32be.py"), Buffer.concat([
    Buffer.from([0x00, 0x00, 0xfe, 0xff]),
    utf32Body("def utf32be_marker():\r\n    pass\r\n", "be"),
  ]));
  fs.writeFileSync(path.join(project, "nul.py"), Buffer.from('def nul_marker():\r\n    return "a\0b"\r\n', "utf8"));
}

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "source-encoding-"));
  project = path.join(temp, "project");
  storage = path.join(temp, "index");
  fs.mkdirSync(project);
  csharp = false;
  mappedXml = false;
  mode = "hybrid";
  writeFixtures();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map(() => ({ embedding: [1, 0] })) });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(temp, { recursive: true, force: true });
});

async function use<T>(fn: (index: Indexer) => Promise<T>): Promise<T> {
  const chunking = csharp || mappedXml
    ? {
        ...(csharp ? { csharp: { strategy: "declarations" as const, maxBytes: 4096 } } : {}),
        ...(mappedXml ? { xml: xmlPolicy } : {}),
      }
    : undefined;
  const index = new Indexer(project, parseConfig({
    scope: "project",
    embeddingProvider: "custom",
    customProvider: { baseUrl: "http://localhost:11434/v1", model: "fixture", dimensions: 2 },
    include: ["**/*.py", "**/*.cs", "**/*.DATA"],
    exclude: [],
    search: { includeContext: true, contextLines: 0 },
    indexing: {
      mode,
      autoGc: false,
      requireProjectMarker: false,
      retries: 0,
      maxChunksPerFile: 50,
      ...(chunking ? { chunking } : {}),
      ...(mappedXml ? { languageOverrides: { ".DATA": "xml" as const } } : {}),
    },
  }), "opencode", { indexPath: storage });
  try {
    return await fn(index);
  } finally {
    await index.close();
  }
}

const run = () => use(index => index.index(undefined, { diagnostics: true }));
const fresh = () => use(index => index.getIndexFreshness());

function rows() {
  const db = new Database(path.join(storage, mode === "structural" ? "structural" : "", "codebase.db"));
  try {
    return db.getAllBranches().sort().flatMap(branch => db.getBranchChunkIds(branch).sort().map(id => ({
      branch,
      id,
      chunk: db.getChunk(id)!,
    })));
  } finally {
    db.close();
  }
}

function preparation(stats: IndexStats) {
  return stats.diagnostics!.preparation;
}

it("rejects saved embedding inputs after a raw-byte recoding and regenerates them on refresh", async () => {
  const recovery = new RecoveryHarness();
  const { projectA, projectB } = recovery;
  const file = "src/alpha.ts";
  const text = 'export function pendingEncodingCanary() { return "same decoded text"; }\r\n';
  try {
    await recovery.index(projectB, "global");
    const sibling = recovery.catalogChunkFiles(projectB, "global");
    recovery.write(projectA, file, utf16Bom(text, "le"));
    recovery.failEmbedding = input => input.includes("pendingEncodingCanary");
    expect((await recovery.index(projectA, "global")).failedChunks).toBe(1);
    recovery.failEmbedding = null;
    recovery.write(projectA, file, utf8Bom(text));

    const providerCalls = vi.mocked(fetch).mock.calls.length;
    await recovery.run(projectA, "global", async (indexer) => {
      await expect(indexer.retryFailedBatches()).rejects.toThrow(/source or catalog changed/);
    });
    expect(vi.mocked(fetch).mock.calls).toHaveLength(providerCalls);
    expect(recovery.catalogChunkFiles(projectA, "global")).toEqual([]);

    const refresh = await recovery.attempt(projectA, "global");
    expect(refresh.error).toBeUndefined();
    expect(refresh.stats?.failedChunks).toBe(0);
    expect(refresh.embedded).toBe(1);
    expect(recovery.catalogChunkFiles(projectA, "global")).toEqual(["alpha.ts"]);
    expect(recovery.catalogChunkFiles(projectB, "global")).toEqual(sibling);
  } finally {
    recovery.dispose();
  }
});

it("omits unsupported source encodings consistently in dry runs and indexes", async () => {
  const dry = await use(index => index.dryRunCost({ diagnostics: true }));
  const indexed = await run();
  expect(preparation(indexed).unsupportedEncodingFiles).toBe(unsupportedFiles.length);
  expect(preparation(indexed)).toMatchObject({ unsupportedEncodingFiles: unsupportedFiles.length });
  expect(dry.diagnostics!.preparation).toEqual(preparation(indexed));
  if (dry.unsupportedEncodingFiles !== undefined) {
    expect(dry.unsupportedEncodingFiles).toBe(unsupportedFiles.length);
  }
  for (const file of unsupportedFiles) {
    expect(indexed.parseFailures.some(failure =>
      failure.includes(file) && failure.includes("[unsupported_source_encoding]"))).toBe(true);
  }
  for (const file of acceptedFiles) {
    expect(indexed.parseFailures.some(failure => failure.includes(file))).toBe(false);
  }
  const catalog = rows();
  for (const file of unsupportedFiles) {
    expect(catalog.some(row => row.chunk.filePath.endsWith(file))).toBe(false);
  }
  for (const file of acceptedFiles) {
    expect(catalog.some(row => row.chunk.filePath.endsWith(file))).toBe(true);
  }
});

it("reindexes a raw-byte-only recode and removes then restores stale chunks", async () => {
  for (const file of unsupportedFiles) fs.unlinkSync(path.join(project, file));
  const initial = await run();
  const original = rows().filter(row => row.chunk.filePath.endsWith("plain.py"));
  expect(original.length).toBeGreaterThan(0);
  expect(preparation(initial).unsupportedEncodingFiles).toBe(0);
  expect((await fresh()).current).toBe(true);
  fs.writeFileSync(path.join(project, "plain.py"), utf16Bom(pySource(accepted["plain.py"]), "le"));
  expect((await fresh()).current).toBe(false);
  const dry = await use(index => index.dryRunCost({ diagnostics: true }));
  expect(dry.diagnostics!.preparation).toEqual(preparation(initial));
  const recoded = await run();
  expect(preparation(recoded).unsupportedEncodingFiles).toBe(0);
  expect((await fresh()).current).toBe(true);
  expect(rows().filter(row => row.chunk.filePath.endsWith("plain.py"))).toEqual(original);
  fs.writeFileSync(path.join(project, "plain.py"), Buffer.from([0xc3, 0x28]));
  const omitted = await run();
  expect(omitted.parseFailures.some(failure =>
    failure.includes("plain.py") && failure.includes("[unsupported_source_encoding]"))).toBe(true);
  expect(preparation(omitted).unsupportedEncodingFiles).toBe(1);
  expect((await fresh()).current).toBe(true);
  expect(rows().some(row => row.chunk.filePath.endsWith("plain.py"))).toBe(false);
  fs.writeFileSync(path.join(project, "plain.py"), Buffer.from(pySource(accepted["plain.py"]), "utf8"));
  expect((await fresh()).current).toBe(false);
  const restored = await run();
  expect(preparation(restored).unsupportedEncodingFiles).toBe(0);
  expect(rows().filter(row => row.chunk.filePath.endsWith("plain.py"))).toEqual(original);
  expect((await fresh()).current).toBe(true);
});

it("returns decoded excerpts with BOM removed and CRLF and non-ASCII preserved", async () => {
  await run();
  const hits = await use(async (index) => {
    const found: Record<string, { content: string; startLine: number; endLine: number } | undefined> = {};
    for (const [file, symbol] of Object.entries(accepted)) {
      found[file] = (await index.search(symbol, 5, { definitionIntent: true, contextLines: 0 }))
        .find(result => result.filePath.endsWith(file));
    }
    return found;
  });
  for (const file of acceptedFiles) {
    const hit = hits[file];
    expect(hit, file).toBeDefined();
    expect(hit!.content).not.toContain("\uFEFF");
    expect(hit!.content).toContain("café 😀");
    expect(hit!.content).toContain("\r\n");
  }
  const exact = await use(index => implementationLookupForIndexer(
    index,
    project,
    accepted["utf16le.py"],
    { exactSymbol: true, fileType: "py", limit: 5 },
  ));
  const exactHit = exact.find(result => result.filePath.endsWith("utf16le.py"));
  expect(exactHit).toBeDefined();
  expect(exactHit!.content).not.toContain("\uFEFF");
  expect(exactHit!.content).toContain("café 😀");
  expect(exactHit!.content).toContain("\r\n");
});

it("returns decoded C# declarations and mapped XML excerpts with coordinates", async () => {
  csharp = true;
  mappedXml = true;
  mode = "structural";
  const csSource = 'namespace EncodedFixture;\r\n\r\n'
    + 'public static class EncodedSource\r\n{\r\n'
    + '    public static string EncodedMarker()\r\n    {\r\n'
    + '        return "café 😀";\r\n    }\r\n}\r\n';
  const xmlSource = '<Defs>\r\n  <Thing id="mapped">\r\n'
    + '    <key>MappedKey</key>\r\n    <value>café</value>\r\n'
    + '  </Thing>\r\n</Defs>\r\n';
  fs.writeFileSync(path.join(project, "declaration.cs"), utf16Bom(csSource, "le"));
  fs.writeFileSync(path.join(project, "mapped.DATA"), utf16Bom(xmlSource, "be"));
  await run();
  const mappedRow = rows().find(row => row.chunk.filePath.endsWith("mapped.DATA") && row.chunk.name === "mapped");
  expect(mappedRow).toBeDefined();
  expect(mappedRow!.chunk.language).toBe("xml");
  expect(mappedRow!.chunk.startLine).toBe(2);
  expect(mappedRow!.chunk.endLine).toBe(5);
  expect(mappedRow!.chunk.sourceText).not.toContain("\uFEFF");
  expect(mappedRow!.chunk.sourceText).toContain("<Thing id=\"mapped\">");
  expect(mappedRow!.chunk.sourceText).toContain("MappedKey");
  expect(mappedRow!.chunk.sourceText).toContain("café");
  const declarationRow = rows().find(row => row.chunk.filePath.endsWith("declaration.cs") && row.chunk.name === "EncodedMarker");
  expect(declarationRow).toBeDefined();
  expect(declarationRow!.chunk.sourceText).not.toContain("\uFEFF");
  expect(declarationRow!.chunk.sourceText).toContain("café 😀");
  expect(declarationRow!.chunk.sourceText).toContain("\r\n");
  const exact = await use(index => implementationLookupForIndexer(
    index,
    project,
    "EncodedMarker",
    { exactSymbol: true, fileType: "cs", limit: 5 },
  ));
  const exactHit = exact.find(result => result.filePath.endsWith("declaration.cs"));
  expect(exactHit).toBeDefined();
  expect(exactHit!.content).not.toContain("\uFEFF");
  expect(exactHit!.content).toContain("café 😀");
  expect(exactHit!.content).toContain("\r\n");
});
