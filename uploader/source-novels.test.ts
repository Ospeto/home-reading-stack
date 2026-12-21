import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DISCOVER_FEED_CACHE_VERSION,
  buildCompleteCatalogNovels,
  createDiscoverFeedMeta,
  fetchDiscoverFeed,
  getCachedFeed,
  getCachedSourceInventory,
  getDiscoverNovelById,
  getDiscoverNovels,
  resolveNovelSourceInventories,
  resolveSourceInventory,
  searchUniversalNovels,
  setCachedFeed,
  setCachedSourceInventory,
  resetDiscoverCacheForTest,
  enqueueDiscoverIngest,
  type DiscoveredNovel,
  type DiscoverDependencies,
  type VerifiedSourceInventory,
} from "./discover";
import {
  handleLnoriUrlMessage,
  runDirectLnoriFallback,
  getLocalLnoriQueue,
  resetLocalLnoriQueueForTest,
  setIngestLnoriSeriesRunnerForTest,
  setIngestElscioneSeriesRunnerForTest,
  setLocalUploaderUrlForTest,
  sendLnoriErrorCard,
} from "./bot";
import { enabledNovelSources, reloadSourceRegistry } from "./source-registry";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lighthouse-source-novels-"));

function writeAdapter(id: "elscione" | "lnori") {
  const label = id === "elscione" ? "Elsci.one" : "Lnori";
  const hosts = id === "elscione"
    ? ["elscione.com", "www.elscione.com", "server.elscione.com", "elsci.one", "www.elsci.one", "server.elsci.one"]
    : ["lnori.com", "www.lnori.com"];
  fs.writeFileSync(
    path.join(ROOT, "sources", `${id}.ts`),
    `export default { id: ${JSON.stringify(id)}, label: ${JSON.stringify(label)}, kind: "novels", hosts: ${JSON.stringify(hosts)} };\n`,
  );
}

fs.mkdirSync(path.join(ROOT, "sources"), { recursive: true });
writeAdapter("elscione");
writeAdapter("lnori");

async function enableSources(ids: Array<"elscione" | "lnori">) {
  fs.writeFileSync(
    path.join(ROOT, "sources.json"),
    JSON.stringify({ enabled: ids }),
    "utf8",
  );
  await reloadSourceRegistry(ROOT);
}

function elscioneUrl(slug: string): string {
  return `https://server.elscione.com/Officially%20Translated%20Light%20Novels/${encodeURIComponent(slug)}/`;
}

function lnoriUrl(id: number, slug: string): string {
  return `https://lnori.com/series/${id}/${slug}`;
}

const LONG_SYNOPSIS =
  "A measured, complete fixture synopsis long enough to avoid a fallback lookup. " +
  "It describes the people, the place, and the central choice without relying on an external metadata service. " +
  "Every sentence is deliberate and the final line closes the premise cleanly.";

function makeNovel(
  id: string,
  title: string,
  overrides: Partial<DiscoveredNovel> = {},
): DiscoveredNovel {
  const elscione = elscioneUrl(title.replace(/\s+/g, "-"));
  const lnori = lnoriUrl(100 + Math.abs([...title].reduce((n, c) => n + c.charCodeAt(0), 0)), title.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  return {
    id,
    title,
    author: "Fixture Author",
    coverUrl: "https://example.com/fixture-cover.jpg",
    synopsis: LONG_SYNOPSIS,
    genres: ["Fantasy"],
    score: 84,
    popularity: 1234,
    releaseDate: "2025-01-02",
    volumeCount: 2,
    source: "both",
    primarySource: "elscione",
    primaryUrl: elscione,
    sourceUrls: { elscione, lnori },
    inLibrary: false,
    existingVolumes: 0,
    ...overrides,
  };
}

function onlyElscione(novel: DiscoveredNovel): DiscoveredNovel {
  return {
    ...novel,
    source: "elscione",
    primarySource: "elscione",
    primaryUrl: novel.sourceUrls.elscione,
    sourceUrls: { elscione: novel.sourceUrls.elscione },
  };
}

function onlyLnori(novel: DiscoveredNovel): DiscoveredNovel {
  return {
    ...novel,
    source: "lnori",
    primarySource: "lnori",
    primaryUrl: novel.sourceUrls.lnori,
    sourceUrls: { lnori: novel.sourceUrls.lnori },
  };
}

function inventoryFor(
  source: "elscione" | "lnori",
  url: string,
  volumes: number[],
): VerifiedSourceInventory {
  return {
    source,
    url,
    status: "verified",
    volumeCount: volumes.length,
    volumes,
    verifiedAt: 1710000000000,
  };
}

let cacheDb: Database;

beforeEach(() => {
  cacheDb = new Database(":memory:");
  resetDiscoverCacheForTest({ cacheDb });
  resetLocalLnoriQueueForTest();
  setLocalUploaderUrlForTest(null);
});

afterEach(async () => {
  globalThis.fetch = fetch;
  setLocalUploaderUrlForTest(null);
  resetLocalLnoriQueueForTest();
  await reloadSourceRegistry();
  try {
    cacheDb.close();
  } catch {
    // ignore in-memory close
  }
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("source-aware novel discovery", () => {
  it("filters cached feed rows and stale inventories before synopsis work, rewiring both-source rows", async () => {
    const both = makeNovel("fixture-both", "Fixture Both Current", {
      sources: [
        inventoryFor("elscione", elscioneUrl("Fixture%20Both%20Current"), [1]),
        inventoryFor("lnori", lnoriUrl(4501, "fixture-both-current"), [2]),
      ],
      sourceInventories: {
        elscione: inventoryFor("elscione", elscioneUrl("Fixture%20Both%20Current"), [1]),
        lnori: inventoryFor("lnori", lnoriUrl(4501, "fixture-both-current"), [2]),
      },
      sourceStatus: "verified",
      verifiedVolumes: [1, 2],
      verifiedVolumeCount: 2,
      catalogVolumeCount: 2,
      volumeCount: 2,
    });
    const elscioneOnly = onlyElscione(makeNovel("fixture-elscione-only", "Fixture Elsci Only"));
    const lnoriOnly = onlyLnori(makeNovel("fixture-lnori-only", "Fixture Lnori Only"));
    setCachedFeed(
      `${DISCOVER_FEED_CACHE_VERSION}:feed:trending`,
      [both, elscioneOnly, lnoriOnly],
      { cacheDb },
    );

    await enableSources(["elscione"]);

    let fetches = 0;
    const meta = createDiscoverFeedMeta();
    const deps: DiscoverDependencies = {
      cacheDb,
      enableOnline: true,
      skipCrossCheck: true,
      fetch: async () => {
        fetches++;
        throw new Error("disabled source feed must not reach transport");
      },
    };
    const result = await fetchDiscoverFeed("trending", deps, meta);

    expect(fetches).toBe(0);
    expect(meta.feedSource).toBe("cache");
    expect(result.map((n) => n.id).sort()).toEqual(["fixture-both", "fixture-elscione-only"]);

    const rewired = result.find((n) => n.id === "fixture-both")!;
    expect(rewired.source).toBe("elscione");
    expect(rewired.primarySource).toBe("elscione");
    expect(rewired.sourceUrls).toEqual({ elscione: both.sourceUrls.elscione });
    expect(rewired.primaryUrl).toBe(both.sourceUrls.elscione);
    expect(rewired.sources?.map((s) => s.source)).toEqual(["elscione"]);
    expect(Object.keys(rewired.sourceInventories || {})).toEqual(["elscione"]);
    expect(rewired.verifiedVolumes).toEqual([1]);
    expect(rewired.verifiedVolumeCount).toBe(1);
    expect(rewired.volumeCount).toBe(1);
    expect(JSON.stringify(rewired)).not.toContain("lnori.com");
  });

  it("filters curated seed rows by the enabled subset and re-enables via fixture configuration", async () => {
    const both = makeNovel("seed-both", "Seed Fixture Both");
    const elscioneOnly = onlyElscione(makeNovel("seed-elscione", "Seed Fixture Elsci"));
    const lnoriOnly = onlyLnori(makeNovel("seed-lnori", "Seed Fixture Lnori"));

    await enableSources(["lnori"]);
    expect(enabledNovelSources()).toEqual(["lnori"]);

    const result = await fetchDiscoverFeed(
      "trending",
      {
        cacheDb,
        enableOnline: false,
        skipCrossCheck: true,
        seedTrendingNovels: [both, elscioneOnly, lnoriOnly],
      },
      createDiscoverFeedMeta(),
    );

    expect(result.map((n) => n.id).sort()).toEqual(["seed-both", "seed-lnori"]);
    const rewired = result.find((n) => n.id === "seed-both")!;
    expect(rewired.source).toBe("lnori");
    expect(rewired.primarySource).toBe("lnori");
    expect(rewired.sourceUrls).toEqual({ lnori: both.sourceUrls.lnori });
    expect(JSON.stringify(result)).not.toContain("server.elscione.com");

    await enableSources(["elscione"]);
    const restored = await fetchDiscoverFeed(
      "trending",
      {
        cacheDb,
        enableOnline: false,
        skipCrossCheck: true,
        seedTrendingNovels: [both, elscioneOnly, lnoriOnly],
      },
      createDiscoverFeedMeta(),
    );
    expect(restored.map((n) => n.id).sort()).toEqual(["seed-both", "seed-elscione"]);
    await enableSources(["elscione", "lnori"]);
    const full = await fetchDiscoverFeed("trending", {
      cacheDb, enableOnline: false, skipCrossCheck: true,
      seedTrendingNovels: [both, elscioneOnly, lnoriOnly],
    });
    expect(full.map(n => n.id).sort()).toEqual(["seed-both", "seed-elscione", "seed-lnori"]);
  });

  it("builds and searches only the enabled source catalogue after a config-only switch", async () => {
    await enableSources(["elscione"]);
    const title = "Fixture Cross Source Catalogue";
    const deps: DiscoverDependencies = {
      cacheDb,
      enableOnline: false,
      skipCrossCheck: true,
      customElscioneFolders: [title],
      customLnoriSeries: [{ id: 98765, slug: "fixture-cross-source-catalogue" }],
      seedTrendingNovels: [],
      seedNewNovels: [],
    };

    const catalog = await buildCompleteCatalogNovels(deps);
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.every((n) => !n.sourceUrls.lnori)).toBe(true);
    expect(catalog.some((n) => n.sourceUrls.elscione)).toBe(true);

    const search = await searchUniversalNovels(title, deps);
    expect(search.length).toBeGreaterThan(0);
    expect(search.every((n) => !n.sourceUrls.lnori && n.source !== "both")).toBe(true);
  });

  it("never calls a disabled source inventory cache or injected resolver for a both-source novel", async () => {
    const both = makeNovel("inventory-both", "Inventory Fixture Both");
    const lnoriInventory = inventoryFor("lnori", both.sourceUrls.lnori!, [2]);
    setCachedSourceInventory(both.sourceUrls.lnori!, lnoriInventory, { cacheDb });

    await enableSources(["elscione"]);
    expect(getCachedSourceInventory(both.sourceUrls.lnori!, { cacheDb })).toBeNull();

    const calls: Array<{ url: string; source: string }> = [];
    const deps: DiscoverDependencies = {
      cacheDb,
      resolveSourceVolumes: async (url, source) => {
        calls.push({ url, source });
        return inventoryFor(source, url, source === "elscione" ? [1] : [2]);
      },
    };
    const resolved = await resolveNovelSourceInventories(
      {
        ...both,
        sources: [
          inventoryFor("elscione", both.sourceUrls.elscione!, [1]),
          lnoriInventory,
        ],
      },
      deps,
    );

    expect(calls.map((c) => c.source)).toEqual(["elscione"]);
    expect(resolved.inventories.map((i) => i.source)).toEqual(["elscione"]);
    expect(resolved.verifiedVolumes).toEqual([1]);

    calls.length = 0;
    const single = await resolveSourceInventory(both.sourceUrls.lnori!, "lnori", deps);
    expect(calls).toEqual([]);
    expect(single.status).toBe("unverified");
    expect(single.error).toMatch(/disabled/i);
  });

  it("returns an explicit empty Discover result for disabled filters without calling transport", async () => {
    const seed = makeNovel("filter-both", "Fixture Filter Both");
    await enableSources(["lnori"]);
    let fetches = 0;
    const base: DiscoverDependencies = {
      cacheDb,
      enableOnline: true,
      getCalibreBooks: () => [],
      seedTrendingNovels: [seed],
      seedNewNovels: [],
      fetch: async () => {
        fetches++;
        throw new Error("disabled filter must not call transport");
      },
    };

    const filtered = await getDiscoverNovels(
      { tab: "trending", source: "lnori", pageSize: 10 },
      { ...base, enableOnline: false, fetch: undefined },
    );
    expect(filtered.novels.map((n) => n.id)).toEqual(["filter-both"]);
    expect(filtered.novels[0].source).toBe("lnori");
    expect(filtered.sources).toEqual(["all", "lnori"]);

    fetches = 0;
    const disabled = await getDiscoverNovels(
      { tab: "trending", source: "elscione" as any, pageSize: 10 },
      base,
    );
    expect(disabled.novels).toEqual([]);
    expect(disabled.count).toBe(0);
    expect(disabled.sources).toEqual(["all", "lnori"]);
    expect(fetches).toBe(0);

    const unknown = await getDiscoverNovels(
      { tab: "trending", source: "not-a-source" as any, pageSize: 10 },
      base,
    );
    expect(unknown.novels).toEqual([]);
    expect(unknown.count).toBe(0);
    expect(fetches).toBe(0);
  });

  it("blocks disabled Discover queue ingestion before a queue handler or numeric job exists; re-enable restores it", async () => {
    await enableSources(["elscione"]);
    let enqueued = 0;
    const queueHandlers = {
      enqueueLnoriJob: async (url: string) => {
        enqueued++;
        return { jobId: 4321, message: `queued ${url}` };
      },
    };

    await expect(
      enqueueDiscoverIngest(
        "https://lnori.com/series/4800/disabled-queue-fixture",
        "lnori",
        queueHandlers,
      ),
    ).rejects.toThrow(/disabled/i);
    expect(enqueued).toBe(0);

    await expect(
      enqueueDiscoverIngest(
        "https://lnori.com/series/4800/unknown-source-fixture",
        "new-unregistered-source" as any,
        queueHandlers,
      ),
    ).rejects.toThrow(/Invalid 'source'/i);
    expect(enqueued).toBe(0);

    await enableSources(["lnori"]);
    const queued = await enqueueDiscoverIngest(
      "https://lnori.com/series/4800/restored-queue-fixture",
      "lnori",
      queueHandlers,
    );
    expect(enqueued).toBe(1);
    expect(queued.jobId).toBe(4321);
    expect(queued.success).toBe(true);
  });

  it("filters direct detail lookup and resolves only the enabled source's inventory", async () => {
    const both = makeNovel("detail-both", "Detail Fixture Both");
    const missing = onlyLnori(makeNovel("detail-lnori", "Detail Fixture Lnori"));
    await enableSources(["elscione"]);

    const calls: string[] = [];
    const deps: DiscoverDependencies = {
      cacheDb,
      enableOnline: false,
      getCalibreBooks: () => [],
      customElscioneFolders: [],
      customLnoriSeries: [],
      seedTrendingNovels: [both, missing],
      seedNewNovels: [],
      resolveSourceVolumes: async (url, source) => {
        calls.push(source);
        return inventoryFor(source, url, source === "elscione" ? [1] : [2]);
      },
    };

    const found = await getDiscoverNovelById("detail-both", deps);
    expect(found).not.toBeNull();
    expect(found!.source).toBe("elscione");
    expect(found!.sourceUrls).toEqual({ elscione: both.sourceUrls.elscione });
    expect(found!.sources?.map((s) => s.source)).toEqual(["elscione"]);
    expect(calls).toEqual(["elscione"]);

    calls.length = 0;
    const unavailable = await getDiscoverNovelById("detail-lnori", deps);
    expect(unavailable).toBeNull();
    expect(calls).toEqual([]);
  });

  it("all disabled sources return empty feeds/search/detail/caches and make zero transports calls", async () => {
    const both = makeNovel("zero-both", "Zero Fixture Both");
    setCachedFeed(
      `${DISCOVER_FEED_CACHE_VERSION}:feed:trending`,
      [both],
      { cacheDb },
    );
    setCachedSourceInventory(both.sourceUrls.elscione!, inventoryFor("elscione", both.sourceUrls.elscione!, [1]), { cacheDb });

    await enableSources([]);
    expect(enabledNovelSources()).toEqual([]);

    let fetches = 0;
    let resolvers = 0;
    const deps: DiscoverDependencies = {
      cacheDb,
      enableOnline: true,
      getCalibreBooks: () => [],
      customElscioneFolders: [],
      customLnoriSeries: [],
      seedTrendingNovels: [both],
      seedNewNovels: [],
      fetch: async () => {
        fetches++;
        throw new Error("no source is enabled; transport must not run");
      },
      resolveSourceVolumes: async () => {
        resolvers++;
        throw new Error("no source is enabled; resolver must not run");
      },
    };

    expect(getCachedFeed(`${DISCOVER_FEED_CACHE_VERSION}:feed:trending`, { cacheDb })).toEqual([]);
    expect(getCachedSourceInventory(both.sourceUrls.elscione!, { cacheDb })).toBeNull();
    expect(await fetchDiscoverFeed("trending", deps, createDiscoverFeedMeta())).toEqual([]);
    expect(await searchUniversalNovels("Zero Fixture Both", deps)).toEqual([]);
    expect(await getDiscoverNovelById("zero-both", deps)).toBeNull();
    const result = await getDiscoverNovels({ tab: "trending" }, deps);
    expect(result.novels).toEqual([]);
    expect(result.count).toBe(0);
    expect(fetches).toBe(0);
    expect(resolvers).toBe(0);
  });

  it("blocks disabled Lnori Telegram dispatch and unknown links without any ingest transport or runner", async () => {
    await enableSources(["elscione"]);
    setLocalUploaderUrlForTest("http://127.0.0.1:8086");

    const requests: string[] = [];
    const telegramBodies: any[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url || String(input);
      requests.push(url);
      if (url.includes("api.telegram.org")) {
        telegramBodies.push(JSON.parse(init?.body || "{}"));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 8801 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected non-Telegram transport: ${url}`);
    }) as typeof fetch;

    let lnoriRunnerCalls = 0;
    let elscioneRunnerCalls = 0;
    setIngestLnoriSeriesRunnerForTest(async () => {
      lnoriRunnerCalls++;
      throw new Error("disabled Lnori runner must not execute");
    });
    setIngestElscioneSeriesRunnerForTest(async () => {
      elscioneRunnerCalls++;
      throw new Error("Elscione runner must not execute for a Lnori link");
    });

    try {
      const lnoriLink = "https://lnori.com/series/7781/disabled-bot-fixture";
      await handleLnoriUrlMessage(88001, lnoriLink, "tester");
      expect(requests.some((u) => u.includes("/api/lnori/ingest"))).toBe(false);
      expect(requests.every((u) => u.includes("api.telegram.org"))).toBe(true);
      expect(lnoriRunnerCalls).toBe(0);
      expect(elscioneRunnerCalls).toBe(0);
      expect(getLocalLnoriQueue()).toEqual([]);
      expect(telegramBodies.at(-1)?.text).toMatch(/Lnori Source Disabled/i);

      await runDirectLnoriFallback(88002, null, lnoriLink);
      expect(requests.some((u) => u.includes("/api/lnori/ingest"))).toBe(false);
      expect(lnoriRunnerCalls).toBe(0);
      expect(getLocalLnoriQueue()).toEqual([]);
      expect(telegramBodies.at(-1)?.text).toMatch(/Lnori Source Disabled/i);

      telegramBodies.length = 0;
      const unknownLink = "https://unknown.example/series/7781/not-a-source";
      await handleLnoriUrlMessage(88003, unknownLink, "tester");
      expect(requests.every((u) => u.includes("api.telegram.org"))).toBe(true);
      expect(lnoriRunnerCalls).toBe(0);
      expect(telegramBodies.at(-1)?.text).toMatch(/Unsupported Novel Source/i);
      expect(telegramBodies.at(-1)?.text).not.toMatch(/Lnori/);
    } finally {
      globalThis.fetch = originalFetch;
      setIngestLnoriSeriesRunnerForTest(null);
      setIngestElscioneSeriesRunnerForTest(null);
    }
  });

  it("labels unknown URLs neutrally instead of assigning them to Lnori", async () => {
    const originalFetch = globalThis.fetch;
    const bodies: any[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url || String(input);
      if (url.includes("api.telegram.org")) {
        bodies.push(JSON.parse(init?.body || "{}"));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 9901 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error("error card must only touch Telegram");
    }) as typeof fetch;

    try {
      await sendLnoriErrorCard(88101, null, "https://unknown.example/novel/12", "fixture failure");
      expect(bodies.at(-1)?.text).toContain("Light Novel Ingestion Failed");
      expect(bodies.at(-1)?.text).not.toContain("Lnori");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
