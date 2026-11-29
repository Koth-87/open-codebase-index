import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
let root: string, project: string, config: string, hostConfig: string, store: string, hostStore: string;
let client: Client | undefined;
let stderr: string;
let hostBytes: string;
const indexing = { mode: "structural", autoIndex: false, watchFiles: false };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "explicit-mcp-"));
  project = path.join(root, "project");
  config = path.join(root, "settings", "standalone.json");
  store = path.join(root, "explicit-store");
  hostStore = path.join(root, "host-store");
  hostConfig = path.join(project, ".codebase-index", "config.json");
  for (const dir of [path.dirname(hostConfig), path.dirname(config), hostStore, path.join(root, "home"), path.join(root, "host-kb")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  hostBytes = JSON.stringify({ indexing, indexPath: hostStore, knowledgeBases: [path.join(root, "host-kb")] });
  fs.writeFileSync(hostConfig, hostBytes);
  fs.writeFileSync(path.join(hostStore, "sentinel"), "untouched");
});

afterEach(async () => {
  try {
    await client?.close();
    expect.soft(fs.readFileSync(hostConfig, "utf8")).toBe(hostBytes);
    expect.soft(fs.readdirSync(hostStore)).toEqual(["sentinel"]);
    expect.soft(fs.readFileSync(path.join(hostStore, "sentinel"), "utf8")).toBe("untouched");
  } finally {
    client = undefined;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function connect() {
  const home = path.join(root, "home");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "--project", project, "--host", "codex", "--config", path.relative(root, config), "--mcp-idle-timeout", "0"],
    cwd: root,
    env: {
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      TEMP: root, TMP: root, TMPDIR: root, XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, "cache"), XDG_DATA_HOME: path.join(home, "data"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    },
    stderr: "pipe",
  });
  stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  client = new Client({ name: "explicit-config-regression", version: "1" });
  try {
    await client.connect(transport);
  } catch (cause) {
    throw new Error(stderr, { cause });
  }
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const response = await client!.callTool({ name, arguments: args });
  expect(response.isError, `${name}: ${JSON.stringify(response.content)}\n${stderr}`).not.toBe(true);
  return (response.content as Array<{ text: string }>).map(({ text }) => text).join("\n");
}

it("retains the explicit KB file and structural store through mutation, indexing and restart", async () => {
  const initial = path.join(project, "initial");
  const added = path.join(root, "external-kb");
  for (const dir of [initial, added]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(added, "pendulum.ts"), "export function quartzPendulumSignal() { return 718; }\n");
  fs.writeFileSync(path.join(project, "local.ts"), "export const unrelated = 0;\n");
  const original = { indexing, indexPath: store, knowledgeBases: ["initial"] };
  fs.writeFileSync(config, JSON.stringify(original));
  const assertPersisted = (expected: string[]) => {
    const { knowledgeBases, ...rest } = JSON.parse(fs.readFileSync(config, "utf8")) as typeof original;
    expect.soft(rest).toEqual({ indexing, indexPath: store });
    expect.soft(knowledgeBases.map(kb => path.resolve(project, kb))).toEqual(expected);
  };
  await connect();
  const listed = await call("list_knowledge_bases");
  expect.soft(listed).toContain(initial);
  expect.soft(listed).not.toContain("host-kb");
  // Unlike --config itself, relative KB paths use the project as their base.
  await call("add_knowledge_base", { path: path.relative(project, added) });
  assertPersisted([initial, added]);
  await call("index_codebase");
  const assertCatalog = async () => {
    expect.soft(await call("index_status")).toContain(path.join(store, "structural"));
    expect.soft(fs.existsSync(path.join(store, "structural", "codebase.db"))).toBe(true);
    expect.soft(await call("codebase_search", { query: "quartzPendulumSignal" })).toContain("pendulum.ts");
  };
  await assertCatalog();
  await client!.close();
  await connect();
  expect.soft(await call("list_knowledge_bases")).toContain(added);
  await assertCatalog();
  expect.soft(await call("remove_knowledge_base", { path: added })).toContain("Removed");
  assertPersisted([initial]);
  const remaining = await call("list_knowledge_bases");
  expect.soft(remaining).toContain(initial);
  expect.soft(remaining).not.toContain(added);
  expect.soft(await call("index_status")).toContain(path.join(store, "structural"));
});

it.each(["missing", "malformed"])("rejects a %s explicit config at startup instead of using host defaults", async (kind) => {
  if (kind === "malformed") fs.writeFileSync(config, "{broken");
  await expect(connect()).rejects.toThrow(/config/i);
  if (kind === "missing") expect(fs.existsSync(config)).toBe(false);
  else expect(fs.readFileSync(config, "utf8")).toBe("{broken");
});
