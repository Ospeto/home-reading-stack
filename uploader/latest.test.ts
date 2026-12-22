import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createTracker, alertConfig } from "./latest";
import { handleRequest, setServerDependenciesForTest, resetServerDependenciesForTest } from "./server";

const catalog = {
  elscioneFolders: ["DanMachi"],
  lnoriSeries: [{ id: 2643, slug: "is-it-wrong-to-try-to-pick-up-girls-in-a-dungeon" }],
};
const config = { token: "fixture", chat: "123" };
function fixture() {
  const db = new Database(":memory:");
  const state = {
    now: 1_700_000_000_000,
    books: [{ title: "DanMachi Volume 1", series: "DanMachi" }],
    calls: [] as string[],
    sent: [] as string[],
    down: "",
    enabled: ["elscione", "lnori"],
    uncertain: false,
    labels: ["Volume 1", "Volume 3"],
    other: [] as string[],
    aside: "",
  };
  const fetch = async (url: string, init?: RequestInit) => {
    if (url === "https://api.telegram.org/botfixture/sendMessage") {
      const body = JSON.parse(String(init?.body));
      expect(body.chat_id).toBe("123");
      state.sent.push(body.text);
      if (state.uncertain) throw Error("uncertain");
      return Response.json({ ok: true });
    }
    state.calls.push(url);
    if (state.down && url.includes(state.down)) return new Response("offline", { status: 503 });
    if (url.startsWith("https://server.elscione.com/"))
      return Response.json({
        items: state.labels.map((label) => ({
          href: encodeURIComponent("DanMachi " + label + ".epub"),
        })),
      });
    if (!url.startsWith("https://lnori.com/series/")) throw Error("unexpected");
    const hasPart = (state.other.length ? state.other : state.labels).map((label, i) => ({
      url: "/book/" + (100 + i) + "/danmachi-" + label.toLowerCase().replaceAll(" ", "-"),
    }));
    return new Response(
      '<script type="application/ld+json">' +
        JSON.stringify({ name: "DanMachi", hasPart }) +
        "</script>" + state.aside,
    );
  };
  const options = {
    db,
    catalog,
    fetch,
    now: () => state.now,
    enabled: () => state.enabled,
    books: () => state.books,
    config,
  };
  return { state, options, tracker: createTracker(options) };
}

test("Lnori ignores suggested books outside the series inventory", async () => {
  const { state: s, tracker: t } = fixture();
  s.enabled = ["lnori"];
  await t.tick();
  s.aside = '<aside><a href="/book/880/volume-9">Unrelated Series Volume 9</a></aside>';
  await t.tick();
  expect(s.sent).toEqual([]);
  const r = await t.read(true);
  expect(r.staleSources).toEqual([]);
  expect(r.tracked[0].missing).toEqual([3]);
});

test("opaque Lnori replacement preserves verified gaps and delays alerts until recovery", async () => {
  const { state: s, tracker: t } = fixture();
  s.enabled = ["lnori"];
  await t.tick();
  s.other = ["Volume 1", "Unknown", "Volume 4"];
  await t.tick();
  expect(s.sent).toEqual([]);
  const r = await t.read(true);
  expect(r.staleSources).toEqual(["lnori"]);
  expect(r.tracked[0].missing).toEqual([3]);
  s.other = ["Volume 1", "Volume 3", "Volume 4", "Bonus", "Fanbook Volume 7"];
  await t.tick();
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0]).toContain("Volume 4");
});

test("both fresh inventories, shared refresh, TTL, stale retention and disabled source", async () => {
  const { state: s, tracker: t } = fixture();
  const first = await t.read();
  expect(first.tracked.map((r) => r.missing)).toEqual([[3], [3]]);
  expect(first.tracked.every((r) => !r.newVolumes.length && r.updatedAt === null)).toBe(true);
  expect(first.checkedAt).toBe(s.now);
  s.labels.push("Volume 4.5");
  s.now += 899999;
  await t.read();
  expect(s.calls).toHaveLength(2);
  const [next] = await Promise.all([t.read(true), t.read(true)]);
  expect(s.calls).toHaveLength(4);
  expect(next.items.map((r) => r.newVolumes)).toEqual([[4.5], [4.5]]);
  s.now += 900000;
  s.down = "lnori";
  const stale = await t.read();
  expect(stale.staleSources).toEqual(["lnori"]);
  expect(stale.tracked.map((r) => r.missing)).toEqual([
    [3, 4.5],
    [3, 4.5],
  ]);
  s.enabled = ["elscione"];
  expect((await t.read()).tracked.map((r) => r.source)).toEqual(["elscione"]);
  expect(s.sent).toEqual([]);
});

test("silent baseline, web refresh does not consume alerts, alias dedup survives overlap, disappearance and restart", async () => {
  const { state: s, tracker: t, options } = fixture();
  await t.tick();
  expect(s.sent).toEqual([]);
  s.labels.push("Volume 4", "Volume 4", "Volume 5");
  s.books.push({ title: "DanMachi Volume 5", series: "DanMachi" });
  await t.read(true);
  expect(s.sent).toEqual([]);
  s.uncertain = true;
  await Promise.all([t.tick(), createTracker(options).tick()]);
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0]).toContain("Volume 4");
  expect(s.sent[0]).toContain("https://");
  s.labels = ["Volume 1"];
  await t.tick();
  s.labels.push("Volume 3", "Volume 4");
  await createTracker(options).tick();
  expect(s.sent).toHaveLength(1);
});

test("new source baseline, different parts and decimals, reject synthetic and mismatched slugs", async () => {
  const { state: s, tracker: t } = fixture();
  s.enabled = ["elscione"];
  await t.tick();
  s.enabled.push("lnori");
  s.other = ["Volume 1", "Volume 7"];
  await t.tick();
  expect(s.sent).toEqual([]);
  s.labels.push("Volume 7", "Part 2 Volume 1", "Part 2 Volume 1.5", "Bonus", "Sword Oratoria Volume 9");
  await t.tick();
  expect(s.sent).toHaveLength(2);
  expect(s.sent.join(" ")).toContain("Part 2");
  expect(s.sent.join(" ")).toContain("1.5");
  s.books = [];
  s.labels.push("Volume 8");
  await t.tick();
  expect(s.sent).toHaveLength(2);
});

test("unowned changes visible, no alerts for a newly owned backlog or disabled configuration", async () => {
  const { state: s, tracker: t, options } = fixture();
  s.books = [];
  await t.read();
  s.labels.push("Volume 5");
  const result = await t.read(true);
  expect(result.items).toHaveLength(2);
  expect(result.tracked).toEqual([]);
  s.books.push({ series: "DanMachi", title: "DanMachi Volume 1" });
  await t.tick();
  expect(s.sent).toEqual([]);
  s.calls = [];
  await createTracker({ ...options, config: null }).tick();
  expect(s.calls).toEqual([]);
  const env = { NOVEL_ALERT_CHAT_ID: "123", TELEGRAM_BOT_TOKEN: "fixture" };
  expect(alertConfig(env)).toBeNull();
  expect(alertConfig({ ...env, NOVEL_ALERTS_ENABLED: "1", NOVEL_ALERT_CHAT_ID: "" })).toBeNull();
  expect(alertConfig({ ...env, NOVEL_ALERTS_ENABLED: "1" })).toEqual(config);
});

test("latest HTTP routes expose only data and enforce mutation protection", async () => {
  const { tracker, state } = fixture();
  setServerDependenciesForTest({ latestTracker: tracker });
  const request = (refresh = false, origin = "http://localhost") =>
    handleRequest(
      new Request("http://localhost/api/discover/latest" + (refresh ? "/refresh" : ""), {
        method: refresh ? "POST" : "GET",
        headers: { origin },
      }),
      { requestIP: () => ({ address: "127.0.0.1" }) },
    );
  try {
    const initial = await request();
    expect(initial.status).toBe(200);
    expect(await initial.text()).not.toContain("fixture");
    expect((await request(true, "https://evil.invalid")).status).toBe(403);
    expect((await request(true)).status).toBe(200);
    expect(state.calls).toHaveLength(4);
    expect(state.sent).toEqual([]);
  } finally {
    resetServerDependenciesForTest();
  }
});
test("Lnori rejects incomplete and foreign parts and retains the previous verified inventory", async () => {
  const { state: s, options } = fixture();
  s.enabled = ["lnori"];
  let extra: any[] = [];
  const t = createTracker({
    ...options,
    fetch: async (url, init) => {
      if (url.includes("telegram.org")) return options.fetch(url, init);
      return new Response(
        '<script type="application/ld+json">' +
          JSON.stringify({
            name: "DanMachi",
            hasPart: [
              { url: "/book/1/danmachi-volume-1" },
              { url: "/book/3/danmachi-volume-3" },
              ...extra,
            ],
          }) +
          "</script>",
      );
    },
  });
  await t.tick();
  for (const entry of [
    { name: "Unknown" },
    { url: "https://invalid.example/book/5/danmachi-volume-5" },
  ]) {
    extra = [entry, { url: "/book/4/danmachi-volume-4" }];
    await t.tick();
    const data = await t.read(true);
    expect(data.staleSources).toEqual(["lnori"]);
    expect(data.tracked[0].missing).toEqual([3]);
    expect(s.sent).toEqual([]);
  }
});

test("explicit Year 2 mapped to generic files stays distinct without repeating the namespace", async () => {
  const { options, state: s } = fixture();
  s.enabled = ["elscione"];
  s.books = [{ series: "DanMachi Year 2", title: "DanMachi Year 2 Volume 1" }];
  const t = createTracker({
    ...options,
    catalog: { elscioneFolders: ["DanMachi Year 2"], lnoriSeries: [] },
    fetch: async () =>
      Response.json({
        items: [{ href: "Volume%201.epub" }, { href: "DanMachi%20Year%202%20Volume%202.epub" }],
      }),
  });
  const data = await t.read();
  expect(data.tracked.map((r) => [r.title, r.missing])).toEqual([["DanMachi Year 2", [2]]]);
});

test("timer rotates all mapped owned rows across restarts independent of the public batch", async () => {
  const { options, state: s } = fixture();
  s.enabled = ["elscione"];
  const folders = Array.from({ length: 17 }, (_, i) => "Saga " + String.fromCharCode(65 + i));
  s.books = folders.map((series) => ({ series, title: series + " Volume 1" }));
  const urls = new Set<string>();
  const input = {
    ...options,
    catalog: { elscioneFolders: folders, lnoriSeries: [] },
    fetch: async (url: string) => {
      urls.add(url);
      return Response.json({ items: [{ href: "Volume%201.epub" }] });
    },
  };
  await createTracker(input).tick();
  expect(urls.size).toBeLessThan(17);
  await createTracker(input).tick();
  expect(urls.size).toBe(17);
});
test("trusted Lnori book publication dates may seed latest, never dateModified or future dates", async () => {
  const { options, state: s } = fixture();
  s.enabled = ["lnori"];
  s.books = [];
  const hasPart = [
    { url: "/book/1/danmachi-volume-1", datePublished: "2023-11-13" },
    { url: "/book/3/danmachi-volume-3", dateModified: "2023-11-14" },
    { url: "/book/4/danmachi-volume-4", datePublished: "2099-11-14" },
  ];
  const t = createTracker({
    ...options,
    fetch: async () =>
      new Response(
        '<script type="application/ld+json">' +
          JSON.stringify({ name: "DanMachi", hasPart }) +
          "</script>",
      ),
  });
  expect((await t.read()).items.map((r) => [r.volume, r.updatedAt, r.newVolumes])).toEqual([
    [1, Date.parse("2023-11-13"), []],
  ]);
});
test("unrelated unnumbered or part-only content never counts as a verified release", async () => {
  const { tracker: t, state: s } = fixture();
  await t.tick();
  s.labels.push("Part 8", "Bonus 99", "Year 6", "Extras 11", "Volume 3 [v2.0]");
  await t.tick();
  expect(s.sent).toEqual([]);
  expect((await t.read(true)).items.map((row) => [row.volume, row.newVolumes])).toEqual([
    [3, []],
    [3, []],
  ]);
});

test("source failures on initial alert scan leave its own baseline silent and other sources usable", async () => {
  const { state: s, tracker: t } = fixture();
  s.down = "lnori";
  await t.tick();
  s.down = "";
  s.other = ["Volume 1", "Volume 7"];
  await t.tick();
  expect(s.sent).toEqual([]);
  s.other.push("Volume 8");
  await t.tick();
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0]).toContain("Lnori");
});

test("no stale API gaps after Calibre changes while a refresh is in flight", async () => {
  const { state: s, options } = fixture();
  const t = createTracker({
    ...options,
    fetch: async (url, init) => {
      s.books.push({ series: "DanMachi", title: "DanMachi Volume 3" });
      return options.fetch(url, init);
    },
  });
  expect((await t.read()).tracked).toEqual([]);
});
test("public scanning revisits previously sampled non-owned listings on refresh alongside rotating coverage", async () => {
  const { state: s, options } = fixture();
  s.books = [];
  s.enabled = ["elscione"];
  const folders = Array.from({ length: 15 }, (_, i) => "Saga " + String.fromCharCode(65 + i));
  let added = false;
  const seen = new Set<string>();
  const t = createTracker({
    ...options,
    catalog: { elscioneFolders: folders, lnoriSeries: [] },
    fetch: async (url) => {
      seen.add(url);
      return Response.json({
        items: (added ? [1, 2] : [1]).map((n) => ({ href: "Volume%20" + n + ".epub" })),
      });
    },
  });
  await t.read();
  added = true;
  const second = await t.read(true);
  expect(second.items.some((row) => row.newVolumes.includes(2))).toBe(true);
  expect(seen.size).toBeGreaterThan(4);
});
test("both undated catalogs show verified highs, refresh all visible URLs and rotate fairly", async () => {
  const { options, state: s } = fixture();
  s.books = [];
  const folders = Array.from({ length: 15 }, (_, i) => "Saga " + String.fromCharCode(65 + i));
  const catalog = {
    elscioneFolders: folders,
    lnoriSeries: folders.map((f, i) => ({ id: i + 1, slug: f.toLowerCase().replace(" ", "-") })),
  };
  const changed = new Set<string>(),
    calls = new Set<string>(),
    seen = new Set<string>();
  const t = createTracker({
    ...options,
    catalog,
    fetch: async (url) => {
      calls.add(url);
      seen.add(url);
      const volumes = changed.has(url) ? [1, 3, 4] : [1, 3];
      if (url.includes("elscione.com"))
        return Response.json({ items: volumes.map((n) => ({ href: "Volume%20" + n + ".epub" })) });
      const name = url.split("/").at(-1)!.replace("-", " ");
      return new Response(
        '<script type="application/ld+json">' +
          JSON.stringify({
            name,
            hasPart: volumes.map((n) => ({ url: "/book/" + n + "/volume-" + n })),
          }) +
          "</script>",
      );
    },
  });
  let data = await t.read();
  expect(data.items).toHaveLength(8);
  expect(data.items.every((r) => r.volume === 3 && r.updatedAt === null && !r.newVolumes.length)).toBe(
    true,
  );
  for (const source of s.enabled) changed.add(data.items.find((r) => r.source === source)!.url);
  for (let i = 0; i < 8; i++) {
    const previous = data.items.map((r) => r.url);
    calls.clear();
    data = await t.read(true);
    expect(previous.every((url) => calls.has(url))).toBe(true);
    expect(calls.size).toBeLessThanOrEqual(28);
    expect(data.items.length).toBeLessThanOrEqual(12);
    expect(data.items.slice(0, 2).map((r) => [r.volume, r.newVolumes])).toEqual([
      [4, [4]],
      [4, [4]],
    ]);
  }
  expect(seen.size).toBe(30);
  expect(s.sent).toEqual([]);
});

test("fast onboarding cannot swallow a verified addition at an existing provider", async () => {
  const { options, state: s } = fixture();
  s.enabled = ["elscione"];
  const t = createTracker({
    ...options,
    fetch: async (url, init) => {
      if (url.includes("elscione.com")) await new Promise((resolve) => setTimeout(resolve, 10));
      return options.fetch(url, init);
    },
  });
  await t.tick();
  s.enabled.push("lnori");
  s.labels.push("Volume 6");
  s.other = ["Volume 1", "Volume 6", "Volume 9"];
  await t.tick();
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0]).toContain("Volume 6");
  expect(s.sent[0]).toContain("Elsci.one");
});
test("real catalog maps both providers and claims survive closing and reopening SQLite", async () => {
  const { state: s, options } = fixture();
  const path = process.env.TMPDIR || "/tmp";
  const filename = path + "/alerts-" + crypto.randomUUID() + ".sqlite";
  const { unlinkSync } = await import("node:fs");
  const run = async () => {
    const db = new Database(filename);
    try {
      await createTracker({ ...options, db, catalog: undefined }).tick();
    } finally {
      db.close();
    }
  };
  try {
    await run();
    expect(s.calls.some((url) => url.includes("elscione.com/"))).toBe(true);
    expect(s.calls.some((url) => url.includes("lnori.com/series/"))).toBe(true);
    expect(s.sent).toHaveLength(0);
    s.labels.push("Volume 8");
    await run();
    await run();
    expect(s.sent).toHaveLength(1);
  } finally {
    unlinkSync(filename);
  }
});
for (const unit of ["Year", "Season", "Part"])
  test(
    unit + " canonical claims and ownership span parent and dedicated listings without merging siblings",
    async () => {
      const { state: s, options } = fixture();
      const title = "Classroom of the Elite";
      const dedicated = title + " - " + unit + " 2";
      const sibling = title + " - " + unit + " 3";
      s.books = [{ title: title + " " + unit + " 2 Volume 1", series: dedicated }];
      const volumes = [1];
      const inputs = {
        ...options,
        catalog: {
          elscioneFolders: [title, dedicated, sibling],
          lnoriSeries: [{ id: 4557, slug: "classroom-of-the-elite" }],
        },
        fetch: async (url: string, init?: RequestInit) => {
          if (url.includes("telegram")) return options.fetch(url, init);
          s.calls.push(url);
          if (url.includes("lnori")) {
            const hasPart = ["", unit + " 2 ", unit + " 3 "].flatMap((prefix, index) =>
              volumes.map((n) => ({
                url:
                  "/book/" +
                  (100 * index + n) +
                  "/classroom-of-the-elite-" +
                  prefix.toLowerCase().replaceAll(" ", "-") +
                  "volume-" +
                  n,
              })),
            );
            return new Response(
              '<script type="application/ld+json">' +
                JSON.stringify({ name: title, hasPart }) +
                "</script>",
            );
          }
          return Response.json({ items: volumes.map((n) => ({ href: "Volume%20" + n + ".epub" })) });
        },
      };
      const tracker = createTracker(inputs);
      await tracker.tick();
      expect(s.sent).toHaveLength(0);
      expect(s.calls.some((url) => url.includes("lnori.com"))).toBe(true);
      volumes.push(2);
      await tracker.tick();
      expect(s.sent).toHaveLength(1);
      expect(s.sent[0]).toContain(unit + " 2");
      expect((await tracker.read(true)).tracked.map((r) => r.missing)).toEqual([[2], [2]]);
      s.books.push(
        { series: title, title: title + " " + unit + " 2 Volume 2" },
        { series: title, title: title + " Volume 1" },
        { series: sibling, title: title + " " + unit + " 3 Volume 1" },
      );
      await createTracker(inputs).tick();
      expect(s.sent).toHaveLength(1);
      s.books.push({ series: dedicated, title: "Volume 3" });
      volumes.push(3);
      const restarted = createTracker(inputs);
      await restarted.tick();
      expect(s.sent).toHaveLength(3);
      expect(s.sent.filter((text) => text.includes(unit + " 3"))).toHaveLength(1);
      expect((await restarted.read(true)).tracked.filter((r) => r.title.includes(unit + " 2"))).toEqual(
        [],
      );
      await createTracker(inputs).tick();
      expect(s.sent).toHaveLength(3);
    },
  );
test("review Year 2 shared series vs dedicated folder", async () => {
  const { state: s, options } = fixture();
  const title = "Classroom of the Elite";
  s.books = [
    { title: title + " Volume 1", series: title },
    { title: title + " Year 2 Volume 1", series: title + " - Year 2" },
  ];
  let n = 1;
  const t = createTracker({
    ...options,
    catalog: undefined,
    fetch: async (url, init) => {
      if (url.includes("telegram")) return options.fetch(url, init);
      if (url.includes("lnori"))
        return new Response(
          '<script type="application/ld+json">' +
            JSON.stringify({
              name: title,
              hasPart: Array.from({ length: n }, (_, i) => ({
                url: `/book/${101 + i}/classroom-of-the-elite-year-2-volume-${i + 1}`,
              })),
            }) +
            "</script>",
        );
      return Response.json({
        items: Array.from({ length: url.includes("Year") ? n : 1 }, (_, i) => ({
          href: `Volume%20${i + 1}.epub`,
        })),
      });
    },
  });
  await t.tick();
  n = 2;
  await t.tick();
  expect(s.sent[0]).toContain("Year 2");
  expect(s.sent).toHaveLength(1);
});
test("known Lnori long series title accepts short Bookworm links and rejects spin-offs", async () => {
  const { state: s, options } = fixture();
  s.enabled = ["lnori"];
  s.books = [{ title: "Ascendance of a Bookworm Volume 1", series: "Ascendance of a Bookworm" }];
  const html =
    '        <!DOCTYPE html>\n        <html>\n        <head>\n          <title>Ascendance of a Bookworm | Lnori</title>\n          <script type="application/ld+json">\n          {\n            "@context": "https://schema.org",\n            "@type": "Book",\n            "name": "Ascendance of a Bookworm: I’ll Do Anything to Become a Librarian!",\n            "author": {\n              "@type": "Person",\n              "name": "Kazuki Miya"\n            },\n            "genre": "comedy, fantasy, isekai",\n            "hasPart": [\n              {\n                "@type": "Book",\n                "name": "Volume 1",\n                "position": "1",\n                "url": "https://lnori.com/book/14185/ascendance-of-a-bookworm-volume-1"\n              },\n              {\n                "@type": "Book",\n                "name": "Volume 2",\n                "position": "2",\n                "url": "https://lnori.com/book/14359/ascendance-of-a-bookworm-volume-2"\n              }\n            ]\n          }\n          </script>\n        </head>\n        <body>\n          <a href="/book/14185/ascendance-of-a-bookworm-volume-1">Vol 1</a>\n          <a href="/book/14359/ascendance-of-a-bookworm-volume-2">Vol 2</a>\n        </body>\n        </html>' +
    '<a href="/book/999/ascendance-of-a-bookworm-fanbook-volume-7">No</a>';
  const t = createTracker({
    ...options,
    catalog: undefined,
    fetch: async (url) => {
      if (!url.includes("/4239/")) return new Response("offline", { status: 503 });
      return new Response(html);
    },
  });
  expect((await t.read()).tracked.map((r) => r.missing)).toEqual([[2]]);
});
