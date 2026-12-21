import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  enabledNovelSources,
  getSource,
  listSources,
  reloadSourceRegistry,
  sourceForUrl,
} from "./source-registry";
import {
  handleRequest,
  ingestBookFile,
  setServerDependenciesForTest,
  resetServerDependenciesForTest,
  setServerJobQueueForTest,
  resetActiveLnoriStateForTest,
  recoverPersistedNovelQueue,
  getLnoriQueue,
} from "./server";
import {
  SOURCE_FEED_MAX_ITEMS,
  SOURCE_QUERY_MAX_LENGTH,
  downloadSourceEpub,
} from "./source-import";

const uploaderDir = path.dirname(fileURLToPath(import.meta.url));
const tempRoots: string[] = [];
const localServer = { requestIP: () => ({ address: "127.0.0.1" }) };
const G = globalThis as any;

function codeFixtureRoot(enabled: any[], modules: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lighthouse-source-route-"));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, "sources"));
  fs.writeFileSync(path.join(root, "sources.json"), JSON.stringify({ enabled }));
  for (const [id, code] of Object.entries(modules)) {
    fs.writeFileSync(path.join(root, "sources", id + ".ts"), code);
  }
  return root;
}

function feedSource(id: string, hosts: string[], feedBody: string): string {
  return "const calls = ((globalThis as any).__sourceFeedCalls ??= []);\n" +
    "export default { id: " + JSON.stringify(id) + ", label: " + JSON.stringify("Fixture " + id) +
    ", kind: 'discovery', hosts: " + JSON.stringify(hosts) +
    ", feed: async (query: string) => { calls.push(query); " + feedBody + " } };\n";
}

function sourceJson(id: string, kind: string, hosts: string[]): string {
  const base = JSON.stringify({ id, label: "Fixture " + id, kind, hosts });
  return "export default { ..." + base + ", resolve: async (key: string) => " +
    JSON.stringify("https://" + hosts[0] + "/book/") + " + encodeURIComponent(key) };\n";
}

function fixtureRoot(enabled: any[], modules: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lighthouse-source-registry-"));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, "sources"));
  fs.writeFileSync(path.join(root, "sources.json"), JSON.stringify({ enabled }));
  for (const [id, source] of Object.entries(modules)) {
    fs.writeFileSync(
      path.join(root, "sources", `${id}.ts`),
      `export default ${JSON.stringify(source)};\n`,
    );
  }
  return root;
}

function fixtureSource(id: string, kind: "novels" | "epub" | "discovery", hosts: string[]) {
  return { id, label: `Fixture ${id}`, kind, hosts };
}

let restoreCatalog: (() => void) | undefined;
afterEach(async () => {
  restoreCatalog?.();
  restoreCatalog = undefined;
  resetServerDependenciesForTest();
  resetActiveLnoriStateForTest();
  setServerJobQueueForTest(null);
  delete G.__sourceFeedCalls;
  delete G.__sourceImportCalls;
  await reloadSourceRegistry(uploaderDir);
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("source registry", () => {
  it("loads enabled fixture adapters in config order and ignores unavailable or unsafe IDs", async () => {
    const root = fixtureRoot(
      ["beta", "missing", "../alpha", "alpha", "alpha"],
      {
        alpha: fixtureSource("alpha", "epub", ["alpha.example"]),
        beta: fixtureSource("beta", "novels", ["beta.example"]),
      },
    );

    const loaded = await reloadSourceRegistry(root);
    expect(loaded.map((source) => source.id)).toEqual(["beta", "alpha"]);
    expect(getSource("alpha")?.label).toBe("Fixture alpha");
    expect(getSource("missing")).toBeUndefined();
    expect(enabledNovelSources()).toEqual(["beta"]);

    const snapshot = listSources();
    snapshot.pop();
    expect(listSources().map((source) => source.id)).toEqual(["beta", "alpha"]);
  });

  it("adds and removes fixture adapters by config without a central ID list", async () => {
    const alpha = fixtureSource("alpha", "epub", ["alpha.example"]);
    const delta = fixtureSource("delta", "discovery", ["delta.example"]);
    const root = fixtureRoot(["alpha"], { alpha, delta });

    expect((await reloadSourceRegistry(root)).map((source) => source.id)).toEqual(["alpha"]);
    fs.writeFileSync(
      path.join(root, "sources.json"),
      JSON.stringify({ enabled: ["delta", "alpha"] }),
    );
    expect((await reloadSourceRegistry(root)).map((source) => source.id)).toEqual(["delta", "alpha"]);
    fs.writeFileSync(path.join(root, "sources.json"), JSON.stringify({ enabled: ["delta"] }));
    expect((await reloadSourceRegistry(root)).map((source) => source.id)).toEqual(["delta"]);
  });

  it("empty enabled list disables all and malformed config fails closed", async () => {
    const root = fixtureRoot(["alpha"], {
      alpha: fixtureSource("alpha", "epub", ["alpha.example"]),
    });
    expect((await reloadSourceRegistry(root)).length).toBe(1);
    fs.writeFileSync(path.join(root, "sources.json"), JSON.stringify({ enabled: [] }));
    expect(await reloadSourceRegistry(root)).toEqual([]);
    fs.writeFileSync(path.join(root, "sources.json"), "{not json");
    expect(await reloadSourceRegistry(root)).toEqual([]);
  });

  it("maps URLs only by HTTPS and exact normalized trusted host", async () => {
    const root = fixtureRoot(["alpha", "beta"], {
      alpha: fixtureSource("alpha", "epub", ["alpha.example", "www.alpha.example"]),
      beta: fixtureSource("beta", "epub", ["beta.example"]),
    });
    await reloadSourceRegistry(root);

    expect(sourceForUrl("https://www.alpha.example/book/one")?.id).toBe("alpha");
    expect(sourceForUrl("https://ALPHA.EXAMPLE/book/one")?.id).toBe("alpha");
    expect(sourceForUrl("http://alpha.example/book/one")).toBeUndefined();
    expect(sourceForUrl("https://alpha.example.evil.test/book/one")).toBeUndefined();
    expect(sourceForUrl("https://user@alpha.example/book/one")).toBeUndefined();
    expect(sourceForUrl("https://alpha.example:444/book/one")).toBeUndefined();
    expect(sourceForUrl("not a url")).toBeUndefined();
  });

  it("keeps the committed default order and both existing novel sources available", async () => {
    const config = JSON.parse(
      fs.readFileSync(path.join(uploaderDir, "sources.json"), "utf8"),
    );
    expect(config.enabled).toEqual([
      "elscione",
      "lnori",
      "standardebooks",
      "gutenberg",
      "openlibrary",
      "archive",
    ]);

    const defaults = await reloadSourceRegistry(uploaderDir);
    expect(defaults.slice(0, 2).map((source) => source.id)).toEqual(["elscione", "lnori"]);
    expect(getSource("lnori")?.kind).toBe("novels");
    expect(getSource("elscione")?.kind).toBe("novels");
    expect(enabledNovelSources()).toEqual(["elscione", "lnori"]);
    expect(sourceForUrl("https://server.elscione.com/Novels/Volume%201/")?.id).toBe("elscione");
    expect(sourceForUrl("https://lnori.com/series/4557/classroom-of-the-elite")?.id).toBe("lnori");
  });
});
describe("source routes", () => {
  it("lists only enabled source metadata with no feed call", async () => {
    G.__sourceFeedCalls = [];
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], {
      alpha: feedSource("alpha", ["alpha.example"], "return [];"),
    }));
    const response = await handleRequest(new Request("http://127.0.0.1:8086/api/sources"), localServer);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sources: [{ id: "alpha", label: "Fixture alpha", kind: "discovery" }],
    });
    expect(G.__sourceFeedCalls).toEqual([]);
  });

  describe("catalog pagination", () => {
    const request = (params: string, id = "alpha") => handleRequest(
      new Request("http://127.0.0.1:8086/api/sources/" + id + "/feed?" + params), localServer,
    );

    async function setup() {
      G.__sourceFeedCalls = [];
      const adapter = (id: string) => `export default {
        ...${JSON.stringify(fixtureSource(id, "discovery", [id + ".example"]))}, feed: async () => { throw Error("wrong feed"); },
        feedPage: async (q, page) => {
          globalThis.__sourceFeedCalls.push(["${id}", q, page]);
          const url = "https://${id}.example/books/" + page;
          const book = { key: String(page), title: q || "Browse", author: "A", url, cover: url + ".jpg" };
          const items = [{ ...book, url: "https://foreign.example/" }, book, book];
          if (q === "oversized") return { items: Array.from({ length: 25 }, (_, i) => ({ ...book, key: String(i) })), nextPage: 2 };
          if (q === "bad") return { items, nextPage: "https://foreign.example/" };
          if (q === "jump") return { items, nextPage: page + 2 };
          return { items: page === 2 ? items.slice(0, 1) : items, nextPage: page === 3 ? null : page + 1 };
        },
      };`;
      await reloadSourceRegistry(codeFixtureRoot(["alpha", "beta", "legacy", "broken"], {
        alpha: adapter("alpha"), beta: adapter("beta"),
        legacy: feedSource("legacy", ["legacy.example"], "return [];"),
        broken: 'export default { id: "broken", label: "Bad", kind: "epub", hosts: ["broken.example"], feedPage: 42 };',
      }));
    }

    it("preserves normalized covers, short and empty pages, terminal results and independent caches", async () => {
      await setup();
      const first = await (await request("q=%20space%20")).json() as any;
      expect(first).toEqual({ items: [{ key: "1", title: "space", author: "A", url: "https://alpha.example/books/1", cover: "https://alpha.example/books/1.jpg" }], nextPage: 2 });
      expect(await (await request("q=space&page=2")).json()).toEqual({ items: [], nextPage: 3 });
      expect(await (await request("q=space&page=1")).json()).toEqual(first);
      expect(await (await request("page=2&q=space")).json()).toEqual({ items: [], nextPage: 3 });
      const last = await (await request("page=3&q=space")).json() as any;
      expect(last.items[0].key).toBe("3");
      expect(last.nextPage).toBeNull();
      await request("q=space", "beta");
      await request("page=1");
      expect(G.__sourceFeedCalls).toEqual([["alpha", "space", 1], ["alpha", "space", 2], ["alpha", "space", 3], ["beta", "space", 1], ["alpha", "", 1]]);
    });

    it("rejects invalid or repeated page parameters before upstream work", async () => {
      await setup();
      for (const page of ["", "0", "-1", "1.5", "1e2", "0x10", "%202", "%2B2", "10001", "1&page=2"]) {
        expect((await request("page=" + page)).status).toBe(400);
      }
      expect(G.__sourceFeedCalls).toEqual([]);
      const limit = await (await request("page=10000")).json() as any;
      expect(limit.items[0].key).toBe("10000");
      expect(limit.nextPage).toBeNull();
    });

    it("rejects oversized pages without silently skipping books and accepts synchronous legacy feeds", async () => {
      await setup();
      expect((await request("q=oversized")).status).toBe(502);
      await reloadSourceRegistry(codeFixtureRoot(["legacy"], {
        legacy: 'export default { id: "legacy", label: "Old", kind: "epub", hosts: ["legacy.example"], feed: () => [] };',
      }));
      expect(await (await request("page=1", "legacy")).json()).toEqual({ items: [] });
    });

    it("rejects invalid continuations and preserves legacy first-page shape", async () => {
      await setup();
      expect(getSource("broken")).toBeUndefined();
      expect((await request("q=jump")).status).toBe(502);
      expect((await request("q=bad")).status).toBe(502);
      expect(await (await request("", "legacy")).json()).toEqual({ items: [] });
      expect((await request("page=2", "legacy")).status).toBe(400);
    });
  });

  it("returns a bounded feed, validates item URLs, and serves repeated queries from cache", async () => {
    G.__sourceFeedCalls = [];
    const books = "Array.from({ length: 30 }, (_, i) => ({ key: 'k' + i, title: 'Book ' + i, author: 'Author', url: 'https://alpha.example/book/' + i, cover: 'https://alpha.example/cover/' + i + '.jpg' }))";
    await reloadSourceRegistry(codeFixtureRoot(["alpha", "beta"], {
      alpha: feedSource("alpha", ["alpha.example"], "return " + books + ";"),
      beta: feedSource("beta", ["beta.example"], "return [ { key: 'evil', title: 'Evil', author: 'A', url: 'https://evil.example/book' }, { key: 'good', title: 'Good', author: 'A', url: 'https://beta.example/book/good' }, { key: 'bad', title: 'Bad', author: 'A', url: 'http://beta.example/book/bad' }, { key: 7, title: 'Bad', author: 'A', url: 'https://beta.example/book/bad' } ];"),
    }));

    const request = () => new Request("http://127.0.0.1:8086/api/sources/alpha/feed?q=space");
    const first = await handleRequest(request(), localServer);
    expect(first.status).toBe(200);
    const payload = await first.json() as any;
    expect(payload.items.length).toBe(SOURCE_FEED_MAX_ITEMS);
    expect(payload.items[0].key).toBe("k0");
    await handleRequest(request(), localServer);
    expect(G.__sourceFeedCalls).toEqual(["space"]);

    const betaResponse = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/beta/feed?q=x"), localServer);
    expect(betaResponse.status).toBe(200);
    expect((await betaResponse.json() as any).items.map((item: any) => item.key)).toEqual(["good"]);
  });

  it("rejects an overlong query, timeout, and unsupported method before upstream work", async () => {
    G.__sourceFeedCalls = [];
    await reloadSourceRegistry(codeFixtureRoot(["alpha", "slow"], {
      alpha: feedSource("alpha", ["alpha.example"], "return [];"),
      slow: feedSource("slow", ["slow.example"], "return await new Promise(() => {});"),
    }));

    const tooLong = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/alpha/feed?q=" + "x".repeat(SOURCE_QUERY_MAX_LENGTH + 1)), localServer);
    expect(tooLong.status).toBe(400);
    expect(G.__sourceFeedCalls).toEqual([]);

    const method = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/alpha/feed", { method: "POST" }), localServer);
    expect(method.status).toBe(405);

    setServerDependenciesForTest({ sourceFeedTimeoutMs: 20 });
    const started = Date.now();
    const timedOut = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/slow/feed?q=wait"), localServer);
    expect(timedOut.status).toBe(504);
    expect((await timedOut.json() as any).error).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("returns 404 with zero upstream calls for disabled and unknown source IDs", async () => {
    G.__sourceFeedCalls = [];
    G.__sourceImportCalls = [];
    await reloadSourceRegistry(codeFixtureRoot(["active"], {
      alpha: feedSource("alpha", ["alpha.example"], "return [];"),
      active: feedSource("active", ["active.example"], "return [];"),
    }));
    setServerDependenciesForTest({
      sourceImporter: async (_source, key) => { G.__sourceImportCalls.push(key); return { success: true, bookId: 1 }; },
    });

    for (const id of ["alpha", "missing"]) {
      const feed = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/" + id + "/feed?q=x"), localServer);
      expect(feed.status).toBe(404);
      const imported = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/" + id + "/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "key-1" }),
      }), localServer);
      expect(imported.status).toBe(404);
    }
    expect(G.__sourceFeedCalls).toEqual([]);
    expect(G.__sourceImportCalls).toEqual([]);
  });

  function scratchCatalog() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "source-catalog-"));
    tempRoots.push(dir);
    const dbPath = path.join(dir, "metadata.db");
    const db = new Database(dbPath);
    db.run("CREATE TABLE books (id INTEGER PRIMARY KEY, uuid TEXT)");
    db.run("CREATE TABLE data (book INTEGER, format TEXT)");
    const writer = path.join(dir, "calibredb");
    fs.writeFileSync(writer, '#!/bin/sh\n[ "$1" = list ] || exit 1\ncat "$0.json"\n', { mode: 0o700 });
    const sync = () => fs.writeFileSync(writer + ".json", JSON.stringify(db.query("SELECT * FROM books").all()));
    sync();
    const env = { CALIBRE_DB_PATH: process.env.CALIBRE_DB_PATH, CALIBREDB_PATH: process.env.CALIBREDB_PATH };
    process.env.CALIBRE_DB_PATH = dbPath;
    process.env.CALIBREDB_PATH = writer;
    restoreCatalog = () => {
      db.close();
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    return { db, sync, dir, writer, add() {
      db.run("INSERT INTO books VALUES (42, 'local-uuid')");
      db.run("INSERT INTO data VALUES (42, 'EPUB')");
      sync();
    } };
  }

  const postImport = () => handleRequest(new Request("http://localhost/api/sources/alpha/import", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "private-key" }),
  }), localServer);

  it("verifies fresh duplicates and rejects stale, missing or ambiguous Calibre IDs", async () => {
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], { alpha: sourceJson("alpha", "epub", ["alpha.example"]) }));
    const catalog = scratchCatalog();
    catalog.add();
    let result: any = { success: true, duplicate: true, bookId: 42 };
    setServerDependenciesForTest({ sourceImporter: async () => result });
    expect(await (await postImport()).json()).toEqual({ ok: true, result });
    for (const bookId of [null, undefined, 0, -1, 1.5, "42", 777]) {
      result = { success: true, duplicate: false, bookId };
      const response = await postImport();
      expect(response.ok).toBe(false);
      expect(await response.json()).toMatchObject({ ok: false, stage: "Calibre" });
    }
    result = { success: true, duplicate: false, bookId: 42 };
    expect((await postImport()).ok).toBe(false);
    catalog.db.run("DELETE FROM data");
    result.duplicate = true;
    expect((await postImport()).ok).toBe(false);
  });

  it("blocks split catalogs before an add and checks the post-write catalog without repeating the add", async () => {
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], { alpha: sourceJson("alpha", "epub", ["alpha.example"]) }));
    const catalog = scratchCatalog();
    catalog.add();
    catalog.db.run("UPDATE books SET uuid='different'");
    let calls = 0;
    setServerDependenciesForTest({ sourceImporter: async () => {
      calls++;
      return { success: true, duplicate: false, bookId: 1863 };
    } });
    for (const expected of [0, 1]) {
      const response = await postImport();
      expect(response.ok).toBe(false);
      expect(await response.json()).toMatchObject({ ok: false, stage: "Calibre", error: expect.stringMatching(/catalog.*mismatch/i) });
      expect(calls).toBe(expected);
      catalog.sync();
    }
  });

  it("returns staged errors and fixed stderr without raw input or diagnostic details", async () => {
    const secret = "https://private.example/token /private/file private-key";
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], { alpha: "export default {id:'alpha',label:'Alpha',kind:'epub',hosts:['alpha.example'],resolve:async()=>{throw Error('" + secret + "')}}" }));
    scratchCatalog();
    const original = console.error;
    const logs: string[] = [];
    console.error = (...args) => { logs.push(args.join(" ")); };
    try {
      for (const stage of ["Download", "EPUB Validation", "Calibre"]) {
        if (stage !== "Download") setServerDependenciesForTest({ sourceImporter: async () => ({ success: false, rejected: stage === "EPUB Validation", error: secret }) });
        const response = await postImport();
        expect(response.ok).toBe(false);
        const payload = await response.json();
        expect(payload).toMatchObject({ ok: false, stage, error: expect.any(String) });
        expect(logs.at(-1)).toContain("source=alpha stage=" + stage + " status=" + response.status + " reason=");
        expect(JSON.stringify([payload, logs])).not.toMatch(/private|token|https:/);
      }
      expect(logs).toHaveLength(3);
    } finally { console.error = original; }
  });

  it("rejects ambiguous CLI output even when the first ID appears in the reader", async () => {
    const { db, dir, writer } = scratchCatalog();
    const book = path.join(dir, "Catalog Fixture.epub");
    fs.writeFileSync(path.join(dir, "mimetype"), "application/epub+zip");
    fs.mkdirSync(path.join(dir, "META-INF"));
    fs.writeFileSync(path.join(dir, "META-INF/container.xml"), '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>');
    fs.writeFileSync(path.join(dir, "book.opf"), '<package><metadata><dc:title>Catalog Fixture</dc:title></metadata></package>');
    expect(spawnSync("zip", ["-q", "-0", book, "mimetype", "META-INF/container.xml", "book.opf"], { cwd: dir }).status).toBe(0);
    fs.writeFileSync(writer, '#!/bin/sh\necho "Added book ids: 42, 43"\necho "Added book ids: 44"\n');
    db.run("INSERT INTO books VALUES (42, 'uuid')");
    db.run("INSERT INTO data VALUES (42, 'EPUB')");
    setServerDependenciesForTest({ getCalibreBooks: () => [] });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    try {
      const result = await ingestBookFile(book, path.basename(book), new Map());
      expect(result).toMatchObject({ success: false, missingId: true });
    } finally { globalThis.fetch = originalFetch; }
  });

  it("accepts only a JSON key for an enabled EPUB source and returns the importer result", async () => {
    G.__sourceImportCalls = [];
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], {
      alpha: sourceJson("alpha", "epub", ["alpha.example"]),
    }));
    const catalog = scratchCatalog();
    setServerDependenciesForTest({
      sourceImporter: async (source, key) => {
        catalog.add();
        G.__sourceImportCalls.push([source.id, key]);
        return { success: true, bookId: 42, duplicate: false, message: "Added" };
      },
    });

    const result = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/alpha/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "book-42" }),
    }), { ...localServer, timeout: (_req: Request, seconds: number) => { expect(seconds).toBe(255); } });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      ok: true,
      result: { success: true, bookId: 42, duplicate: false },
    });
    expect(G.__sourceImportCalls).toEqual([["alpha", "book-42"]]);

    for (const body of [
      { key: "book-42", url: "https://alpha.example/book.epub" },
      { key: 42 }, { key: "" }, { key: "x".repeat(1000) },
    ]) {
      const bad = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/alpha/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }), localServer);
      expect(bad.status).toBe(400);
      expect((await bad.json() as any).error).toBeString();
    }
    expect(G.__sourceImportCalls.length).toBe(1);
  });

  it("keeps existing mutation auth and CSRF before the source importer", async () => {
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], {
      alpha: sourceJson("alpha", "epub", ["alpha.example"]),
    }));
    let calls = 0;
    setServerDependenciesForTest({ sourceImporter: async () => { calls++; return { success: true }; } });
    const body = JSON.stringify({ key: "book-1" });
    const wan = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/alpha/import", {
      method: "POST",
      headers: { host: "reading.wavypremium.xyz", "content-type": "application/json" },
      body,
    }));
    expect(wan.status).toBe(401);
    const crossSite = await handleRequest(new Request("http://127.0.0.1:8086/api/sources/alpha/import", {
      method: "POST",
      headers: { host: "reading.wavypremium.xyz", origin: "https://attacker.example", "content-type": "application/json" },
      body,
    }));
    expect(crossSite.status).toBe(403);
    expect(calls).toBe(0);
  });

  it("rejects disabled novel direct and discovery ingestion before enqueue or download", async () => {
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], {
      alpha: sourceJson("alpha", "epub", ["alpha.example"]),
    }));
    let enqueueCalls = 0;
    let ingestCalls = 0;
    setServerDependenciesForTest({
      enqueueLnoriJob: () => { enqueueCalls++; return { jobId: 1, runId: "test" }; },
      ingestLnoriSeries: async () => { ingestCalls++; return { success: true }; },
    });
    const direct = await handleRequest(new Request("http://127.0.0.1:8086/api/lnori/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://lnori.com/series/4557/classroom-of-the-elite" }),
    }), localServer);
    expect(direct.status).toBe(404);
    const discovery = await handleRequest(new Request("http://127.0.0.1:8086/api/discover/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://lnori.com/series/4557/classroom-of-the-elite", source: "lnori" }),
    }), localServer);
    expect(discovery.status).toBe(404);
    expect(enqueueCalls).toBe(0);
    expect(ingestCalls).toBe(0);
  });

  it("holds disabled or unknown persisted novel jobs and recovers them after re-enable", async () => {
    const rows = [
      { id: "novel_run-1", status: "pending", payload: { runId: "run-1", targetUrl: "https://lnori.com/series/1/test", source: "lnori", queuedAt: new Date().toISOString() } },
      { id: "novel_run-2", status: "pending", payload: { runId: "run-2", targetUrl: "https://example.invalid/unknown", source: "mystery", queuedAt: new Date().toISOString() } },
    ];
    const fakeQueue = {
      getJobsByType: (type: string) => type === "novel_ingest" ? rows : [],
      registerHandler: () => {},
    };
    setServerJobQueueForTest(fakeQueue as any);
    await reloadSourceRegistry(codeFixtureRoot(["alpha"], {
      alpha: sourceJson("alpha", "epub", ["alpha.example"]),
    }));
    expect(recoverPersistedNovelQueue({ schedule: false })).toBe(0);
    expect(getLnoriQueue()).toEqual([]);
    expect(rows.map((row) => row.status)).toEqual(["pending", "pending"]);

    await reloadSourceRegistry(codeFixtureRoot(["lnori"], {
      lnori: sourceJson("lnori", "novels", ["lnori.com"]),
    }));
    expect(recoverPersistedNovelQueue({ schedule: false })).toBe(1);
    expect(getLnoriQueue().map((item) => ({ id: item.id, source: item.source }))).toEqual([
      { id: "run-1", source: "lnori" },
    ]);
  });
});

describe("source import download boundary", () => {
  const source = (resolve: () => Promise<string>): any => ({
    id: "alpha", label: "Fixture alpha", kind: "epub", hosts: ["alpha.example"], resolve,
  });

  it("rejects untrusted resolved URLs before fetch", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return new Response(new Uint8Array([1])); };
    for (const url of ["http://alpha.example/book.epub", "https://evil.example/book.epub", "https://user@alpha.example/book.epub"]) {
      await expect(downloadSourceEpub(source(async () => url), "key-1", { fetchImpl })).rejects.toThrow();
    }
    expect(calls).toBe(0);
  });

  const initial = "https://archive.org/download/book-id/Book%20One.epub";
  const node = "https://dn721603.ca.archive.org/0/items/book-id/Book%20One.epub";
  const archive = () => ({ ...getSource("archive")!, resolve: async () => initial });

  it("allows Archive storage redirects for the resolved item and filename only", async () => {
    const calls: string[] = [];
    const prepared = await downloadSourceEpub(archive(), "book-id", {
      fetchImpl: async (url, init) => {
        expect(init?.redirect).toBe("manual");
        calls.push(url);
        return url === initial ? new Response(null, { status: 302, headers: { location: node } }) : new Response("PK");
      },
    });
    prepared.cleanup();
    expect(calls).toEqual([initial, node]);
  });

  it("blocks mismatched Archive hops, direct storage URLs and other sources before fetching them", async () => {
    for (const location of [node.replace("book-id", "other"), node.replace("One", "Two"),
      node.replace(".org", ".org.example"), node.replace("dn721603", "other"), node.replace("/items/", "/files/"),
      node.replace("https:", "http:"), node.replace("//", "//user@"), node.replace(".org", ".org:444"),
      initial.replace("book-id", "other"), node + "?file=other"]) {
      const calls: string[] = [];
      await expect(downloadSourceEpub(archive(), "book-id", { fetchImpl: async url => {
        calls.push(url);
        return new Response(null, { status: 302, headers: { location } });
      } })).rejects.toThrow();
      expect(calls).toEqual([initial]);
    }
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(url);
      return new Response(null, { status: 302, headers: { location: node } });
    };
    await expect(downloadSourceEpub({ ...archive(), resolve: async () => node }, "book-id", { fetchImpl })).rejects.toThrow();
    expect(calls).toEqual([]);
    await expect(downloadSourceEpub(source(async () => "https://alpha.example/book.epub"), "book-id", { fetchImpl })).rejects.toThrow();
    expect(calls).toEqual(["https://alpha.example/book.epub"]);
  });

  it("follows an approved redirect, writes private scratch bytes, and cleans up", async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(String(url));
      if (calls.length === 1) return new Response(null, { status: 302, headers: { location: "/real/book.epub" } });
      return new Response(new Uint8Array([0x50, 0x4b, 1, 2, 3]), { status: 200 });
    };
    const prepared = await downloadSourceEpub(source(async () => "https://alpha.example/book.epub"), "key-1", { fetchImpl });
    expect(calls).toEqual(["https://alpha.example/book.epub", "https://alpha.example/real/book.epub"]);
    expect(fs.readFileSync(prepared.filePath)).toEqual(Buffer.from([0x50, 0x4b, 1, 2, 3]));
    const scratchDir = path.dirname(prepared.filePath);
    expect(fs.statSync(prepared.filePath).mode & 0o777).toBe(0o600);
    prepared.cleanup();
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  it("rejects off-host redirects, oversize bodies, and timeout", async () => {
    const offHost = await downloadSourceEpub(source(async () => "https://alpha.example/book.epub"), "key-1", {
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/book.epub" } }),
    }).catch((error) => error);
    expect(String(offHost)).toContain("host");

    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lighthouse-source-scratch-"));
    tempRoots.push(scratchRoot);
    const oversize = await downloadSourceEpub(source(async () => "https://alpha.example/book.epub"), "key-1", {
      fetchImpl: async () => new Response(new Uint8Array(12), { status: 200 }), maxBytes: 8, scratchRoot,
    }).catch((error) => error);
    expect(String(oversize)).toContain("size");
    expect(fs.readdirSync(scratchRoot)).toEqual([]);

    const started = Date.now();
    const timeoutError = await downloadSourceEpub(source(async () => "https://alpha.example/book.epub"), "key-1", {
      fetchImpl: (_url, init) => new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
      timeoutMs: 20,
    }).catch((error) => error);
    expect(String(timeoutError)).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});