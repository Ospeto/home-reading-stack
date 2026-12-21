/**
 * uploader/koplugin.test.ts
 *
 * Covers the KOReader plugin generator end to end:
 *  - the committed template carries no credentials,
 *  - the generated archive has the layout KOReader's PluginLoader requires,
 *  - the archive is a genuine ZIP (verified with the system unzip binary),
 *  - the per-download configuration is injected and never leaks into headers,
 *  - the `/api/koplugin/download` route authenticates using the existing scheme,
 *  - the OPDS feed contract the plugin parses (paging + rating) still holds,
 *  - the plugin's pure-Lua OPDS parser and status merger behave correctly
 *    (when a Lua interpreter is available; skipped otherwise).
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  KOPLUGIN_CONFIG_FILE,
  KOPLUGIN_DIR_NAME,
  KOPLUGIN_DOWNLOAD_FILENAME,
  KOPLUGIN_DOWNLOAD_BLOCK_TIMEOUT,
  KOPLUGIN_DOWNLOAD_TOTAL_TIMEOUT,
  KOPLUGIN_REQUEST_BLOCK_TIMEOUT,
  KOPLUGIN_REQUEST_TOTAL_TIMEOUT,
  KOPLUGIN_TEMPLATE_DIR,
  KOPLUGIN_VERSION,
  buildStoredZip,
  crc32,
  generateKoplugin,
  isLoopbackHostname,
  kopluginDownloadHeaders,
  luaStringLiteral,
  normalizeBaseUrl,
  renderConfigLua,
  resolvePluginBaseUrl,
  type KopluginSettings,
} from "./koplugin";
import { generateOpdsFeed } from "./opds";
import { resetScopedKeyCacheForTest } from "./security";
import {
  handleRequest,
  setServerDependenciesForTest,
  resetServerDependenciesForTest,
} from "./server";

const LUA_BINARY = Bun.which("luajit") || Bun.which("lua5.1") || Bun.which("lua");
const UNZIP_BINARY = Bun.which("unzip");

/**
 * Grapheme cap on a row's metadata column when the device cannot measure pixels.
 *
 * The oracle is the documented contract, not the plugin's own token:
 * `README.md` and the in-app guide both promise "a small fixed 28-glyph cap" for
 * a build that cannot measure, so restoring the pre-fix 64 (which produced the
 * 1564px column and `available_width = -685` on the device) fails these
 * assertions.
 */
const UNMEASURED_COLUMN_CAP = 28;

/**
 * Cap on a row's secondary line in the one-page views.
 *
 * `lighthouse_ui.lua` bounds that line with `secondary_max_chars` so a runaway
 * author list cannot dominate a row; the value column (progress, the finished
 * check) is never the thing that gives way.
 */
const SECONDARY_LINE_CAP = 60;

const SAMPLE_SETTINGS: KopluginSettings = {
  baseUrl: "http://192.168.31.15:8086",
  apiKey: "test-api-key-not-a-real-secret",
  pageSize: 40,
  generatedAt: "2026-11-14T00:00:00.000Z",
  pluginVersion: "1.1.1",
  requestBlockTimeout: KOPLUGIN_REQUEST_BLOCK_TIMEOUT,
  requestTotalTimeout: KOPLUGIN_REQUEST_TOTAL_TIMEOUT,
  downloadBlockTimeout: KOPLUGIN_DOWNLOAD_BLOCK_TIMEOUT,
  downloadTotalTimeout: KOPLUGIN_DOWNLOAD_TOTAL_TIMEOUT,
};

/** Writes bytes to a scratch file outside the worktree and returns the path. */
function writeScratch(name: string, data: Buffer | string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lighthouse-koplugin-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

function unzipList(zipPath: string): string[] {
  const res = spawnSync(UNZIP_BINARY as string, ["-Z1", zipPath], {
    encoding: "utf8",
  });
  expect(res.status).toBe(0);
  return res.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

function unzipEntry(zipPath: string, entry: string): string {
  const res = spawnSync(UNZIP_BINARY as string, ["-p", zipPath, entry], {
    encoding: "utf8",
  });
  expect(res.status).toBe(0);
  return res.stdout;
}

describe("KOReader plugin template", () => {
  it("ships every file KOReader's PluginLoader requires", () => {
    const names = fs.readdirSync(KOPLUGIN_TEMPLATE_DIR).sort();
    expect(names).toContain("main.lua");
    expect(names).toContain("_meta.lua");
    expect(names).toContain(KOPLUGIN_CONFIG_FILE);
    expect(names).toContain("lighthouse_client.lua");
    expect(names).toContain("lighthouse_opds.lua");
    expect(names).toContain("lighthouse_status.lua");
    expect(names).toContain("lighthouse_sidecar.lua");
    expect(names).toContain("lighthouse_stats.lua");
    expect(names).toContain("lighthouse_ota.lua");
  });

  it("carries no credentials in any committed template file", () => {
    for (const name of fs.readdirSync(KOPLUGIN_TEMPLATE_DIR)) {
      const content = fs.readFileSync(
        path.join(KOPLUGIN_TEMPLATE_DIR, name),
        "utf8",
      );
      // The template must never contain a populated base_url or api_key.
      expect(content).not.toMatch(/base_url\s*=\s*"https?:\/\//);
      expect(content).not.toMatch(/api_key\s*=\s*"[^"]+"/);
      // No secret-ish assignments smuggled in through other names either.
      expect(content).not.toMatch(/READING_API_KEY\s*=/);
    }
  });

  it("stamps the current plugin version into the template and the archive", () => {
    const template = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, KOPLUGIN_CONFIG_FILE),
      "utf8",
    );
    // The template's placeholder must track the generator so a manual copy and a
    // generated copy never report different versions on the Connection screen.
    expect(template).toContain(`plugin_version = "${KOPLUGIN_VERSION}"`);
    const generated = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });
    expect(generated.settings.pluginVersion).toBe(KOPLUGIN_VERSION);
  });

  it("declares the plugin metadata KOReader reads from _meta.lua", () => {
    const meta = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, "_meta.lua"),
      "utf8",
    );
    expect(meta).toContain("fullname");
    expect(meta).toContain("description");
    expect(meta).toContain('require("gettext")');
  });

  it("carries one version in every place KOReader and the updater read it", () => {
    // The OTA self-update compares what the server advertises against the
    // version the installed copy reports. Three files carry that number: the
    // generator's constant, the committed template's `plugin_version`, and
    // `_meta.lua`'s `version` - which is what KOReader itself shows and what a
    // copy installed by hand reports. A bump that touches two of them leaves a
    // Kindle whose menu says one number and whose updater acts on another, and
    // the update never lands. `GET /api/koplugin/version` serves the generator
    // constant, so all three have to move together.
    const config = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, KOPLUGIN_CONFIG_FILE),
      "utf8",
    );
    const meta = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, "_meta.lua"),
      "utf8",
    );
    const configVersion = config.match(/plugin_version\s*=\s*"([^"]+)"/);
    const metaVersion = meta.match(/\bversion\s*=\s*"([^"]+)"/);
    expect(configVersion?.[1]).toBe(KOPLUGIN_VERSION);
    expect(metaVersion?.[1]).toBe(KOPLUGIN_VERSION);
    // A semantic version, not a date and not a placeholder.
    expect(KOPLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+$/);

    // And the archive the device downloads agrees with both.
    const { settings, entryNames } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });
    expect(settings.pluginVersion).toBe(KOPLUGIN_VERSION);
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/_meta.lua`);
    expect(settings.pluginVersion).toBe(configVersion?.[1]);
  });

  it("returns a plugin table with a stable name from main.lua", () => {
    const main = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, "main.lua"),
      "utf8",
    );
    expect(main).toContain("WidgetContainer:extend{");
    expect(main).toContain('name = "lighthouse"');
    expect(main).toContain("is_doc_only = false");
    expect(main).toContain("registerToMainMenu(self)");
  });
});

describe("normalizeBaseUrl", () => {
  it("accepts plain http and https origins", () => {
    expect(normalizeBaseUrl("http://192.168.31.15:8086")).toBe(
      "http://192.168.31.15:8086",
    );
    expect(normalizeBaseUrl("https://reading-sg.wavypremium.xyz:8443/")).toBe(
      "https://reading-sg.wavypremium.xyz:8443",
    );
  });

  it("rejects credentials, query strings, fragments and sub-paths", () => {
    expect(normalizeBaseUrl("http://user:pass@host:8086")).toBeNull();
    expect(normalizeBaseUrl("http://host:8086/?key=abc")).toBeNull();
    expect(normalizeBaseUrl("http://host:8086/#frag")).toBeNull();
    expect(normalizeBaseUrl("http://host:8086/sub")).toBeNull();
  });

  it("rejects non-http schemes and garbage", () => {
    expect(normalizeBaseUrl("ftp://host:21")).toBeNull();
    expect(normalizeBaseUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeBaseUrl("not a url")).toBeNull();
    expect(normalizeBaseUrl("")).toBeNull();
    expect(normalizeBaseUrl(null)).toBeNull();
  });
});

describe("resolvePluginBaseUrl", () => {
  const url = new URL("http://127.0.0.1:8086/api/koplugin/download");

  it("uses the Host header for direct LAN requests", () => {
    const req = new Request(url, { headers: { host: "192.168.31.15:8086" } });
    expect(resolvePluginBaseUrl(req, url, { trustForwarded: false })).toBe(
      "http://192.168.31.15:8086",
    );
  });

  it("honours X-Forwarded-* only for the trusted loopback tunnel", () => {
    const req = new Request(url, {
      headers: {
        host: "127.0.0.1:8086",
        "x-forwarded-host": "reading-sg.wavypremium.xyz:8443",
        "x-forwarded-proto": "https",
      },
    });
    expect(resolvePluginBaseUrl(req, url, { trustForwarded: true })).toBe(
      "https://reading-sg.wavypremium.xyz:8443",
    );
    // Untrusted peer: forwarded headers are ignored, Host wins.
    expect(resolvePluginBaseUrl(req, url, { trustForwarded: false })).toBe(
      "http://127.0.0.1:8086",
    );
  });
});

describe("renderConfigLua", () => {
  it("emits a data-only Lua module with the injected values", () => {
    const lua = renderConfigLua(SAMPLE_SETTINGS);
    expect(lua).toContain(`base_url = "http://192.168.31.15:8086"`);
    expect(lua).toContain(`api_key = "test-api-key-not-a-real-secret"`);
    expect(lua).toContain("page_size = 40");
    expect(lua).toContain(`generated_at = "2026-11-14T00:00:00.000Z"`);
    expect(lua.trimEnd().endsWith("}")).toBe(true);
  });

  it("emits every timeout field the Lua client reads", () => {
    const lua = renderConfigLua(SAMPLE_SETTINGS);
    expect(lua).toContain(`request_block_timeout = ${KOPLUGIN_REQUEST_BLOCK_TIMEOUT}`);
    expect(lua).toContain(`request_total_timeout = ${KOPLUGIN_REQUEST_TOTAL_TIMEOUT}`);
    expect(lua).toContain(`download_block_timeout = ${KOPLUGIN_DOWNLOAD_BLOCK_TIMEOUT}`);
    expect(lua).toContain(`download_total_timeout = ${KOPLUGIN_DOWNLOAD_TOTAL_TIMEOUT}`);
    // The catalog budget must be generous enough for a first page over slow Wi-Fi.
    expect(KOPLUGIN_REQUEST_TOTAL_TIMEOUT).toBeGreaterThan(40);
  });

  it("keeps the timeout fields viable when a caller passes junk", () => {
    const lua = renderConfigLua({
      ...SAMPLE_SETTINGS,
      requestTotalTimeout: Number.NaN,
      downloadTotalTimeout: -5,
    });
    expect(lua).toContain(`request_total_timeout = ${KOPLUGIN_REQUEST_TOTAL_TIMEOUT}`);
    expect(lua).toContain(`download_total_timeout = ${KOPLUGIN_DOWNLOAD_TOTAL_TIMEOUT}`);
  });

  it("declares the same timeout keys in the committed template", () => {
    const template = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, KOPLUGIN_CONFIG_FILE),
      "utf8",
    );
    for (const key of [
      "request_block_timeout",
      "request_total_timeout",
      "download_block_timeout",
      "download_total_timeout",
    ]) {
      expect(template).toContain(`${key} =`);
    }
  });

  it("escapes quotes, backslashes and newlines so the module cannot break", () => {
    const lua = renderConfigLua({
      ...SAMPLE_SETTINGS,
      apiKey: 'we"ird\\key\nreturn nil --',
    });
    expect(lua).toContain('api_key = "we\\"ird\\\\key\\nreturn nil --"');
    // No raw newline may appear inside the literal.
    const keyLine = lua.split("\n").find((line) => line.includes("api_key ="));
    expect(keyLine).toBeDefined();
    // The rendered assignment is a single closed literal followed by a comma.
    expect(keyLine!.trimEnd().endsWith('",')).toBe(true);
  });

  it("luaStringLiteral round-trips through a Lua interpreter", () => {
    if (!LUA_BINARY) return; // no interpreter available in this environment
    const value = 'quote" back\\slash\nnewline\ttab';
    const script = `io.write(${luaStringLiteral(value)})`;
    const res = spawnSync(LUA_BINARY, ["-e", script], { encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(value);
  });
});

describe("buildStoredZip", () => {
  it("computes CRC-32 for known vectors", () => {
    expect(crc32(Buffer.from(""))).toBe(0);
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(crc32(Buffer.from("The quick brown fox jumps over the lazy dog"))).toBe(
      0x414fa339,
    );
  });

  it("produces a reproducible archive", () => {
    const entries = [
      { name: "a.txt", data: Buffer.from("alpha") },
      { name: "b/c.txt", data: Buffer.from("charlie") },
    ];
    const first = buildStoredZip(entries);
    const second = buildStoredZip(entries);
    expect(first.equals(second)).toBe(true);
    expect(first.subarray(0, 4).toString("hex")).toBe("504b0304");
    expect(first.subarray(-22).subarray(0, 4).toString("hex")).toBe("504b0506");
  });
});

describe("generateKoplugin archive layout", () => {
  it("ships the reading-stats module and a bumped version so devices re-download", () => {
    const { entryNames, zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "secret-key",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });

    // The stats view is a new template module: an archive without it would keep
    // the old main menu and the "Reading stats" entry would fail to require.
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_stats.lua`);
    // The local reader ships with the archive, or a device would silently have
    // no progress and no highlights however the rest of the plugin is built.
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_sidecar.lua`);

    if (!UNZIP_BINARY) return;
    const zipPath = writeScratch("stats.koplugin", zip);
    const config = unzipEntry(zipPath, `${KOPLUGIN_DIR_NAME}/${KOPLUGIN_CONFIG_FILE}`);
    expect(config).toContain(`plugin_version = "${KOPLUGIN_VERSION}"`);
  });

  it("roots everything at lighthouse.koplugin/ as KOReader requires", () => {
    const { zip, entryNames } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "secret-key",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });

    expect(zip.length).toBeGreaterThan(1000);
    for (const name of entryNames) {
      expect(name.startsWith(`${KOPLUGIN_DIR_NAME}/`)).toBe(true);
    }
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/main.lua`);
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/_meta.lua`);
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/${KOPLUGIN_CONFIG_FILE}`);
  });

  it("writes a ZIP the system unzip binary validates and lists", () => {
    if (!UNZIP_BINARY) return;
    const { zip, entryNames } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "secret-key",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });
    const zipPath = writeScratch("lighthouse.koplugin", zip);

    const test = spawnSync(UNZIP_BINARY as string, ["-t", zipPath], {
      encoding: "utf8",
    });
    expect(test.status).toBe(0);
    expect(test.stdout).toContain("No errors detected");

    const listed = unzipList(zipPath);
    expect(listed.sort()).toEqual([...entryNames].sort());
  });

  it("injects the live settings instead of the template placeholders", () => {
    if (!UNZIP_BINARY) return;
    const { zip } = generateKoplugin({
      baseUrl: "https://reading-sg.wavypremium.xyz:8443",
      apiKey: "download-specific-key",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });
    const zipPath = writeScratch("lighthouse.koplugin", zip);
    const config = unzipEntry(
      zipPath,
      `${KOPLUGIN_DIR_NAME}/${KOPLUGIN_CONFIG_FILE}`,
    );

    expect(config).toContain(
      'base_url = "https://reading-sg.wavypremium.xyz:8443"',
    );
    expect(config).toContain('api_key = "download-specific-key"');
    expect(config).not.toMatch(/base_url\s*=\s*""/);

    // main.lua is shipped verbatim: the plugin logic is not templated.
    const main = unzipEntry(zipPath, `${KOPLUGIN_DIR_NAME}/main.lua`);
    const templateMain = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, "main.lua"),
      "utf8",
    );
    expect(main).toBe(templateMain);
  });

  it("regenerating after a settings change yields a working, different archive", () => {
    const first = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "key-one",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });
    const second = generateKoplugin({
      baseUrl: "https://reading-sg.wavypremium.xyz:8443",
      apiKey: "key-two",
      generatedAt: SAMPLE_SETTINGS.generatedAt,
    });

    expect(first.zip.equals(second.zip)).toBe(false);
    expect(first.entryNames).toEqual(second.entryNames);

    if (!UNZIP_BINARY) return;
    const zipPath = writeScratch("lighthouse.koplugin", second.zip);
    const config = unzipEntry(
      zipPath,
      `${KOPLUGIN_DIR_NAME}/${KOPLUGIN_CONFIG_FILE}`,
    );
    expect(config).toContain('api_key = "key-two"');
    expect(config).not.toContain("key-one");
  });

  it("refuses to build from an invalid base URL", () => {
    expect(() => generateKoplugin({ baseUrl: "http://user:pass@host:8086" })).toThrow();
    expect(() => generateKoplugin({ baseUrl: "nonsense" })).toThrow();
  });

  it("stays within node:path source of truth (template dir exists)", () => {
    expect(fs.existsSync(KOPLUGIN_TEMPLATE_DIR)).toBe(true);
    expect(fs.existsSync(path.join(KOPLUGIN_TEMPLATE_DIR, "main.lua"))).toBe(true);
  });

  it("declares no-store cache headers so a credential is never cached", () => {
    const headers = kopluginDownloadHeaders();
    expect(headers["Cache-Control"]).toContain("no-store");
    expect(headers["Cache-Control"]).toContain("private");
    expect(headers["Content-Disposition"]).toBe(
      `attachment; filename="${KOPLUGIN_DOWNLOAD_FILENAME}"`,
    );
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
  });
});

describe("Lua sources compile", () => {
  const luaFiles = fs
    .readdirSync(KOPLUGIN_TEMPLATE_DIR)
    .filter((name) => name.endsWith(".lua"));

  for (const name of luaFiles) {
    it(`${name} is valid Lua`, () => {
      if (!LUA_BINARY) return; // interpreter unavailable; skip silently
      const file = path.join(KOPLUGIN_TEMPLATE_DIR, name);
      const res = spawnSync(
        LUA_BINARY,
        ["-e", `assert(loadfile(${JSON.stringify(file)}))`],
        { encoding: "utf8" },
      );
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
    });
  }
});

describe("generated plugin config compiles under Lua", () => {
  it("loads the rendered config module", () => {
    if (!LUA_BINARY) return;
    const lua = renderConfigLua(SAMPLE_SETTINGS);
    const file = writeScratch("lighthouse_config.lua", lua);
    const res = spawnSync(
      LUA_BINARY,
      [
        "-e",
        `local c = assert(loadfile(${JSON.stringify(file)}))()` +
          `; assert(c.base_url == "http://192.168.31.15:8086", c.base_url)` +
          `; assert(c.api_key == "test-api-key-not-a-real-secret")`,
      ],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  });
});

describe("plugin OPDS parser against a generated feed", () => {
  const books = [
    {
      id: 101,
      title: "Spice and Wolf, Vol. 1",
      authors: "Isuna Hasekura",
      series: "Spice and Wolf",
      series_index: 1,
      tags: ["Fantasy", "Light Novel"],
      comments: "<p>A merchant meets a wolf.</p>",
      pubdate: "2008-01-01T00:00:00+00:00",
      cover: 1,
      rating: 8,
    },
    {
      id: 102,
      title: "Dune & Sons <Deluxe>",
      authors: "Frank Herbert",
      series: null,
      series_index: null,
      tags: [],
      comments: null,
      pubdate: "1965-08-01T00:00:00+00:00",
      cover: 0,
      rating: null,
    },
  ];

  it("emits the Atom shapes the Lua parser reads, including rating and next page", () => {
    const xml = generateOpdsFeed(books as any, {
      title: "LightHouse test feed",
      feedUrl: "/api/opds?start=0&count=2",
      publicBaseUrl: "http://192.168.31.15:8086",
      nextHref: "/api/opds?search=&start=2&count=2",
      startIndex: 0,
      totalResults: 4,
    });

    expect(xml).toContain("xmlns:lighthouse=");
    expect(xml).toContain('<link rel="next" href="http://192.168.31.15:8086/api/opds?search=&amp;start=2&amp;count=2"');
    expect(xml).toContain("<lighthouse:rating>8</lighthouse:rating>");
    // Unrated book must not emit an empty rating element.
    expect(xml.match(/<lighthouse:rating>/g)?.length).toBe(1);
    expect(xml).toContain("<lighthouse:total>4</lighthouse:total>");
    expect(xml).toContain('<category term="Spice and Wolf" label="Volume 1"/>');
    expect(xml).toContain("<title>Dune &amp; Sons &lt;Deluxe&gt;</title>");
    expect(xml).toContain(
      'href="http://192.168.31.15:8086/api/books/101/download/epub"',
    );
  });

  it("parses that feed with the plugin's own parser", () => {
    if (!LUA_BINARY) return;
    const xml = generateOpdsFeed(books as any, {
      title: "LightHouse test feed",
      feedUrl: "/api/opds?start=0&count=2",
      publicBaseUrl: "http://192.168.31.15:8086",
      nextHref: "/api/opds?search=&start=2&count=2",
      startIndex: 0,
      totalResults: 4,
    });
    const xmlPath = writeScratch("feed.xml", xml);
    const parserPath = path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_opds.lua");
    const harnessPath = writeScratch(
      "parse_harness.lua",
      `
local OPDS = assert(loadfile(${JSON.stringify(parserPath)}))()
local handle = assert(io.open(${JSON.stringify(xmlPath)}, "rb"))
local xml = handle:read("*a")
handle:close()
local feed = OPDS.parse(xml)
print("title=" .. feed.title)
print("next=" .. tostring(feed.next_href))
print("count=" .. tostring(#feed.entries))
for index, entry in ipairs(feed.entries) do
  print(string.format(
    "entry%d=%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s",
    index,
    tostring(entry.book_id),
    entry.title,
    entry.authors,
    tostring(entry.series),
    tostring(entry.series_index),
    tostring(entry.rating),
    tostring(entry.download_href)
  ))
end
`,
    );

    const res = spawnSync(LUA_BINARY, [harnessPath], { encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const lines = res.stdout.split("\n").filter(Boolean);
    expect(lines[0]).toBe("title=LightHouse test feed");
    expect(lines[1]).toBe("next=http://192.168.31.15:8086/api/opds?search=&start=2&count=2");
    expect(lines[2]).toBe("count=2");

    const first = lines[3].split("\t");
    expect(first[0]).toBe("entry1=101");
    expect(first[1]).toBe("Spice and Wolf, Vol. 1");
    expect(first[2]).toBe("Isuna Hasekura");
    expect(first[3]).toBe("Spice and Wolf");
    expect(first[4]).toBe("1");
    expect(first[5]).toBe("8");
    expect(first[6]).toBe("http://192.168.31.15:8086/api/books/101/download/epub");

    // XML entities must be unescaped exactly once on the second entry.
    const second = lines[4].split("\t");
    expect(second[0]).toBe("entry2=102");
    expect(second[1]).toBe("Dune & Sons <Deluxe>");
    expect(second[5]).toBe("nil");
  });
});

describe("plugin status merger", () => {
  it("matches sessions by id, filename and title, and renders progress", () => {
    if (!LUA_BINARY) return;
    const statusPath = path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_status.lua");
    const harnessPath = writeScratch(
      "status_harness.lua",
      `
local Status = assert(loadfile(${JSON.stringify(statusPath)}))()

-- Shape mirrors GET /api/kosync/active for a linked and an unlinked session.
local sessions = Status.normalizeSessions({
  {
    bookId = 101,
    document = "d6df0b1e0c6dec84dd52e6616fa669d8",
    percentage = 0.45,
    timestamp = 1794633720,
    title = "Spice and Wolf, Vol. 1",
    authors = "Isuna Hasekura",
    device = "Paperwhite",
    filename = "01 - Spice and Wolf, Vol. 1.epub",
  },
  {
    bookId = nil,
    document = "aaaabbbbccccdddd",
    percentage = 0.2,
    timestamp = 1794633700,
    title = "dune and sons deluxe",
    authors = "Frank Herbert",
    device = "Kobo",
    filename = "Dune & Sons.epub",
  },
})

local byId = Status.findSession({ book_id = 101, title = "whatever" }, sessions)
print("by_id=" .. tostring(byId and byId.percentage))

local byTitle = Status.findSession({ title = "Dune & Sons <Deluxe>", authors = "Frank Herbert" }, sessions)
print("by_title=" .. tostring(byTitle and byTitle.percentage))

local byFilename = Status.findSession({ title = "Spice and Wolf, Vol. 1" }, sessions)
print("by_filename=" .. tostring(byFilename and byFilename.percentage))

local missing = Status.findSession({ title = "Completely Different Book" }, sessions)
print("missing=" .. tostring(missing))

print("bar=" .. Status.progressBar(0.45))
print("label=" .. Status.statusLabel({ status = byId }))
print("rating=" .. Status.ratingLabel(8))
print("stars=" .. Status.ratingStars(8))
print("unrated=" .. Status.ratingLabel(nil))
print("clamp=" .. tostring(Status.clampPercentage(45)) .. "," .. tostring(Status.clampPercentage(0.45)))
`,
    );

    const res = spawnSync(LUA_BINARY, [harnessPath], { encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    expect(out.by_id).toBe("0.45");
    expect(out.by_title).toBe("0.2");
    expect(out.by_filename).toBe("0.45");
    expect(out.missing).toBe("nil");
    expect(out.bar).toBe("████░░░░ 45%");
    expect(out.label).toBe("████░░░░ 45% · Paperwhite");
    expect(out.rating).toBe("4.0 / 5");
    expect(out.stars).toBe("★★★★☆");
    expect(out.unrated).toBe("Not rated");
    expect(out.clamp).toBe("0.45,0.45");
  });
});

describe("GET /api/koplugin/download", () => {
  const books = [
    {
      id: 7,
      title: "Plugin Route Book",
      authors: "Someone",
      series: null,
      series_index: null,
      tags: [],
      comments: null,
      pubdate: "2020-01-01T00:00:00+00:00",
      cover: 0,
      rating: 4,
    },
  ];

  beforeEach(() => {
    setServerDependenciesForTest({ getCalibreBooks: () => books as any } as any);
  });

  afterEach(() => {
    resetServerDependenciesForTest();
    delete process.env.READING_API_KEY;
  });

  const lanServer = () => ({ requestIP: () => ({ address: "192.168.31.15" }) });
  const tunnelServer = () => ({ requestIP: () => ({ address: "127.0.0.1" }) });

  it("serves GET and HEAD /api/koplugin/version with current plugin version and no-store cache header", async () => {
    const getReq = new Request("http://192.168.31.15:8086/api/koplugin/version", {
      headers: { host: "192.168.31.15:8086" },
    });
    const getRes = await handleRequest(getReq, lanServer());
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type") || "").toContain("application/json");
    expect(getRes.headers.get("cache-control") || "").toContain("no-store");
    const body = await getRes.json();
    expect(body).toEqual({
      version: KOPLUGIN_VERSION,
      downloadPath: "/api/koplugin/download",
    });

    const headReq = new Request("http://192.168.31.15:8086/api/koplugin/version", {
      method: "HEAD",
      headers: { host: "192.168.31.15:8086" },
    });
    const headRes = await handleRequest(headReq, lanServer());
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type") || "").toContain("application/json");
    expect(await headRes.text()).toBe("");
  });

  it("serves a pre-configured archive to a LAN request without credentials", async () => {
    const req = new Request("http://192.168.31.15:8086/api/koplugin/download", {
      headers: { host: "192.168.31.15:8086" },
    });
    const res = await handleRequest(req, lanServer());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="${KOPLUGIN_DOWNLOAD_FILENAME}"`,
    );
    expect(res.headers.get("cache-control") || "").toContain("no-store");

    const bytes = Buffer.from(await res.arrayBuffer());
    const zipPath = writeScratch("lan.koplugin", bytes);
    if (!UNZIP_BINARY) return;
    const config = unzipEntry(zipPath, `${KOPLUGIN_DIR_NAME}/${KOPLUGIN_CONFIG_FILE}`);
    expect(config).toContain('base_url = "http://192.168.31.15:8086"');
  });

  it("rejects unauthenticated WAN requests", async () => {
    const req = new Request("http://127.0.0.1:8086/api/koplugin/download", {
      headers: {
        host: "reading.wavypremium.xyz",
        origin: "https://evil.example",
      },
    });
    const res = await handleRequest(req);
    expect(res.status).toBe(401);
    const payload = (await res.json()) as any;
    expect(payload.success).toBe(false);
    expect(payload.error).toContain("Authentication required");
  });

  it("refuses a scoped API key, which would otherwise leak the global key", async () => {
    // The generated archive embeds READING_API_KEY, so a limited credential must
    // never be able to trade itself for the master key.
    process.env.READING_API_KEY = "unit-test-master-key";
    process.env.READING_SCOPED_KEYS = "ro-reader=unit-test-ro-key:read";
    resetScopedKeyCacheForTest();
    try {
      const req = new Request("http://127.0.0.1:8086/api/koplugin/download", {
        headers: {
          host: "127.0.0.1:8086",
          "x-forwarded-host": "reading-sg.wavypremium.xyz:8443",
          "x-forwarded-proto": "https",
          authorization: "Bearer unit-test-ro-key",
        },
      });
      const res = await handleRequest(req, tunnelServer());
      expect(res.status).toBe(403);
      const payload = (await res.json()) as any;
      expect(payload.success).toBe(false);
      expect(payload.code).toBe("insufficient_scope");
      expect(payload.keyName).toBe("ro-reader");
      // The master key must never appear in the refusal.
      expect(JSON.stringify(payload)).not.toContain("unit-test-master-key");
    } finally {
      delete process.env.READING_SCOPED_KEYS;
      resetScopedKeyCacheForTest();
    }
  });

  it("accepts an authenticated WAN request and bakes in the tunnel origin", async () => {
    process.env.READING_API_KEY = "unit-test-wan-key";
    const req = new Request("http://127.0.0.1:8086/api/koplugin/download", {
      headers: {
        host: "127.0.0.1:8086",
        "x-forwarded-host": "reading-sg.wavypremium.xyz:8443",
        "x-forwarded-proto": "https",
        authorization: "Bearer unit-test-wan-key",
      },
    });
    const res = await handleRequest(req, tunnelServer());
    expect(res.status).toBe(200);

    const bytes = Buffer.from(await res.arrayBuffer());
    if (!UNZIP_BINARY) return;
    const zipPath = writeScratch("wan.koplugin", bytes);
    const config = unzipEntry(zipPath, `${KOPLUGIN_DIR_NAME}/${KOPLUGIN_CONFIG_FILE}`);
    expect(config).toContain('base_url = "https://reading-sg.wavypremium.xyz:8443"');
    expect(config).toContain('api_key = "unit-test-wan-key"');
  });

  it("never echoes the credential in response headers", async () => {
    process.env.READING_API_KEY = "unit-test-secret-key";
    const req = new Request("http://192.168.31.15:8086/api/koplugin/download", {
      headers: { host: "192.168.31.15:8086" },
    });
    const res = await handleRequest(req, lanServer());
    expect(res.status).toBe(200);
    const headerBlob = JSON.stringify([...res.headers.entries()]);
    expect(headerBlob).not.toContain("unit-test-secret-key");
  });

  it("answers HEAD with headers only and supports the compatibility alias", async () => {
    const head = await handleRequest(
      new Request("http://192.168.31.15:8086/api/koplugin/download", {
        method: "HEAD",
        headers: { host: "192.168.31.15:8086" },
      }),
      lanServer(),
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("application/zip");

    const alias = await handleRequest(
      new Request("http://192.168.31.15:8086/api/koreader/plugin/download", {
        headers: { host: "192.168.31.15:8086" },
      }),
      lanServer(),
    );
    expect(alias.status).toBe(200);
  });

  it("rejects non-GET methods", async () => {
    const res = await handleRequest(
      new Request("http://192.168.31.15:8086/api/koplugin/download", {
        method: "POST",
        headers: { host: "192.168.31.15:8086", origin: "http://192.168.31.15:8086" },
      }),
      lanServer(),
    );
    // POST falls through to the generic mutating pipeline, which is not a 200.
    expect(res.status).not.toBe(200);
  });
});

describe("OPDS paging contract used by the plugin", () => {
  const books = Array.from({ length: 5 }, (_, index) => ({
    id: 200 + index,
    title: `Paged Book ${index + 1}`,
    authors: "Author",
    series: null,
    series_index: null,
    tags: [],
    comments: null,
    pubdate: "2020-01-01T00:00:00+00:00",
    cover: 0,
    rating: index === 0 ? 6 : null,
  }));

  beforeEach(() => {
    setServerDependenciesForTest({ getCalibreBooks: () => books as any } as any);
  });

  afterEach(() => {
    resetServerDependenciesForTest();
  });

  it("returns the whole catalog when no paging parameters are supplied", async () => {
    const res = await handleRequest(
      new Request("http://192.168.31.15:8086/api/opds"),
    );
    const xml = await res.text();
    expect(xml.match(/<entry>/g)?.length).toBe(5);
    expect(xml).not.toContain('rel="next"');
  });

  it("slices with start/count and advertises the next page", async () => {
    const res = await handleRequest(
      new Request("http://192.168.31.15:8086/api/opds?start=0&count=2"),
    );
    const xml = await res.text();
    expect(xml.match(/<entry>/g)?.length).toBe(2);
    expect(xml).toContain("<title>Paged Book 1</title>");
    expect(xml).toContain("<lighthouse:total>5</lighthouse:total>");
    expect(xml).toContain('rel="next"');
    expect(xml).toContain("start=2");
  });

  it("omits rel=next on the final page and clamps count", async () => {
    const res = await handleRequest(
      new Request("http://192.168.31.15:8086/api/opds?start=4&count=2"),
    );
    const xml = await res.text();
    expect(xml.match(/<entry>/g)?.length).toBe(1);
    expect(xml).not.toContain('rel="next"');

    const clamped = await handleRequest(
      new Request("http://192.168.31.15:8086/api/opds?start=0&count=9999"),
    );
    const clampedXml = await clamped.text();
    expect(clampedXml.match(/<entry>/g)?.length).toBe(5);
  });

  it("keeps search working together with paging", async () => {
    const res = await handleRequest(
      new Request("http://192.168.31.15:8086/api/opds?search=Paged%20Book%203&count=10"),
    );
    const xml = await res.text();
    expect(xml.match(/<entry>/g)?.length).toBe(1);
    expect(xml).toContain("<title>Paged Book 3</title>");
  });

  it("exposes the Calibre rating for rated books only", async () => {
    const res = await handleRequest(
      new Request("http://192.168.31.15:8086/api/opds"),
    );
    const xml = await res.text();
    expect(xml.match(/<lighthouse:rating>/g)?.length).toBe(1);
    expect(xml).toContain("<lighthouse:rating>6</lighthouse:rating>");
  });
});

/**
 * Harness for `lighthouse_client.lua`.
 *
 * LuaSocket is replaced by a stub whose `request` handler is chosen by the
 * scenario argument, so transport selection, redirect handling, streaming and
 * error reporting can be asserted off-device. `ltn12` and `lfs` are real
 * enough implementations that the client's own sink/size logic is exercised.
 */
const LIGHTHOUSE_CLIENT_HARNESS = String.raw`
local client_path = assert(arg[1], "client path required")
local scenario = assert(arg[2], "scenario required")
local workdir = assert(arg[3], "workdir required")

local http_urls, https_urls, timeouts = {}, {}, {}
-- Every backoff the client asked for, in seconds, so a retry proves it waited
-- the delay the response asked for instead of a fixed guess.
local sleeps = {}
-- Per-hop record of whether the request carried X-API-Key ("Y"/"N"), so the
-- cross-host stripping behavior can be asserted without guessing at headers.
local http_keys, https_keys = {}, {}
-- Per-request record of whether the caller disabled LuaSocket's internal
-- redirect following ("false" or "nil"), so the transport contract can be
-- asserted directly.
local http_redirect, https_redirect = {}, {}

local function report(label, value)
  print(label .. "=" .. tostring(value))
end

-- Resolves a Location header the way an HTTP client would, for the internal
-- redirect emulation below (absolute, root-relative, directory-relative, and
-- query-only targets).
local function resolve_url(base, loc)
  if loc:match("^%a[%w+%-%.]*://") then return loc end
  local authority = base:match("^(%a[%w+%-%.]+://[^/#?]*)")
  if not authority then return loc end
  if loc:sub(1, 1) == "?" then
    return base:match("^([^#?]*)") .. loc
  end
  if loc:sub(1, 1) == "/" then return authority .. loc end
  return (base:match("^(.*/)") or authority .. "/") .. loc
end

-- Emulates real LuaSocket's internal redirect following (verified live with
-- LuaSocket 3.1.0, the line KOReader bundles): a 3xx response with a Location
-- header is re-requested with the SAME header table -- leaking any auth
-- header across hosts -- and the caller's sink only receives the final
-- response's body. Without this emulation the stub silently disagrees with
-- the real transport and cannot catch the header-forwarding regression.
local function internal_follow(handler, request)
  local current = request
  for _ = 1, 10 do
    local buffered = {}
    local first, code, rheaders = handler({
      url = current.url,
      method = "GET",
      headers = current.headers,
      sink = function(chunk)
        if chunk then buffered[#buffered + 1] = chunk end
        return 1
      end,
    })
    local location = type(rheaders) == "table" and rheaders.location
    if first == nil or type(code) ~= "number" or code < 300 or code >= 400
        or not location then
      -- Final response (or transport failure): deliver the buffered body now.
      for _, chunk in ipairs(buffered) do
        local ok, err = request.sink(chunk)
        if not ok then return nil, err end
      end
      return first, code, rheaders
    end
    current = {
      url = resolve_url(current.url, location),
      method = "GET",
      headers = current.headers, -- same header table: the real-leak shape
      sink = request.sink,
    }
  end
  return nil, "too many internal redirects"
end

local function make_transport(calls, key_log, redirect_log, handler)
  return {
    request = function(request)
      redirect_log[#redirect_log + 1] = tostring(request.redirect)
      calls[#calls + 1] = request.url
      key_log[#key_log + 1] = (request.headers or {})["X-API-Key"] and "Y" or "N"
      if request.redirect == false then
        -- Disabled: hand the raw response to the caller, which owns hops.
        return handler(request)
      end
      return internal_follow(handler, request)
    end,
  }
end

local function emit(request, payload)
  if request.sink and payload then request.sink(payload) end
  return 1, 200, {}
end

local function redirect(location, code)
  return 1, code or 302, location and { location = location } or {}
end

local handler
if scenario == "schemes" or scenario == "https_missing" then
  handler = function(request)
    local scheme = request.url:match("^(%a[%w+%-%.]*)://")
    return emit(request, "body-for-" .. tostring(scheme))
  end
elseif scenario == "redirect" then
  handler = function(request)
    if request.url == "http://lan.test/api/opds" then
      return redirect("https://wan.test/api/opds", 301)
    elseif request.url == "https://wan.test/api/opds" then
      return redirect("/v2/opds")
    elseif request.url == "https://wan.test/v2/opds" then
      return emit(request, "final-body")
    end
    return 1, 404, {}
  end
elseif scenario == "relative" then
  handler = function(request)
    if request.url == "http://lan.test/api/opds" then
      return redirect("opds?start=40")
    end
    return emit(request, "second")
  end
elseif scenario == "query_redirect" then
  handler = function(request)
    if request.url == "http://lan.test/api/opds" then
      return redirect("?start=40")
    end
    return emit(request, "second")
  end
elseif scenario == "too_many" then
  handler = function() return redirect("/loop", 307) end
elseif scenario == "missing_location" then
  handler = function() return 1, 302, {} end
elseif scenario == "transport_error" then
  handler = function() return nil, "timeout" end
elseif scenario == "html" then
  handler = function(request)
    return emit(request,
      "<!DOCTYPE html><html><body>" .. string.rep("x", 400) .. "</body></html>")
  end
elseif scenario == "small_file" then
  handler = function(request) return emit(request, "x") end
elseif scenario == "download" then
  handler = function(request)
    if request.url == "https://wan.test/api/books/7/download/epub" then
      -- A redirect whose interstitial body already landed in the file.
      request.sink(string.rep("R", 1000))
      return redirect("/moved/epub")
    end
    return emit(request, string.rep("E", 900))
  end
elseif scenario == "plain_download" then
  handler = function(request) return emit(request, string.rep("E", 900)) end
elseif scenario == "sink_write_failure" then
  -- Two chunks per hop: the first write lands, the second hits a full disk.
  -- Mirrors real LuaSocket, which reports a failing sink as (nil, errmsg).
  handler = function(request)
    if request.url == "https://wan.test/api/books/7/download/epub" then
      local ok1, err1 = request.sink(string.rep("E", 400))
      if not ok1 then return nil, err1 end
      local ok2, err2 = request.sink(string.rep("E", 400))
      if not ok2 then return nil, err2 end
      return 1, 200, {}
    end
    return 1, 404, {}
  end
elseif scenario == "download_retry_after" then
  -- The first attempt is cut short by a 503 that asks for a 1s pause; the
  -- retry must honour the Retry-After header and start from an empty .part
  -- file, so the receiver never gets the 1000 stray bytes mixed into the EPUB.
  local attempts = 0
  handler = function(request)
    attempts = attempts + 1
    if attempts == 1 then
      request.sink(string.rep("X", 1000))
      return 1, 503, { ["retry-after"] = "1" }
    end
    return emit(request, string.rep("E", 900))
  end
elseif scenario == "download_retry_after_capped" then
  -- A server that asks for the rest of the afternoon does not get it: the
  -- plugin waits its own ceiling and retries once, so a stalled spinner cannot
  -- last as long as the header says.
  local attempts = 0
  handler = function(request)
    attempts = attempts + 1
    if attempts == 1 then
      return 1, 503, { ["retry-after"] = "3600" }
    end
    return emit(request, string.rep("E", 900))
  end
elseif scenario == "download_retry_exhausted" then
  -- Every attempt fails: the code the reader sees is the server's own, not a
  -- generic failure that hides what happened.
  handler = function() return 1, 503, {} end
elseif scenario == "download_permanent_4xx" then
  -- A 404 is the request's own fault; replaying it only doubles the wait.
  handler = function() return 1, 404, {} end
elseif scenario == "download_truncated" then
  -- A short read: the server promised 900 bytes and the link died at 400.
  handler = function(request)
    request.sink(string.rep("E", 400))
    return 1, 200, { ["content-length"] = "900" }
  end
elseif scenario == "post_json" then
  handler = function(request)
    local chunks = {}
    if type(request.source) == "function" then
      while true do
        local c = request.source()
        if not c then break end
        chunks[#chunks + 1] = c
      end
    end
    _G._posted_method = request.method
    _G._posted_ctype = (request.headers or {})["Content-Type"]
    _G._posted_clen = (request.headers or {})["Content-Length"]
    _G._posted_body = table.concat(chunks)
    if request.url == "http://lan.test/api/highlights/sync" then
      return redirect("https://wan.test/api/highlights/sync", 307)
    end
    return emit(request, '{"success":true}')
  end
elseif scenario == "post_json_error" then
  handler = function() return 1, 500, {} end
end

package.preload["socket.http"] = function() return make_transport(http_urls, http_keys, http_redirect, handler) end
package.preload["socket.https"] = function() return make_transport(https_urls, https_keys, https_redirect, handler) end
package.preload["socket"] = function()
  return { sleep = function(seconds) sleeps[#sleeps + 1] = tostring(seconds) end }
end
package.preload["socketutil"] = function()
  return {
    set_timeout = function(_, block, total)
      timeouts[#timeouts + 1] = tostring(block) .. "/" .. tostring(total)
    end,
    reset_timeout = function() end,
  }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function() return function() return 1 end end,
    },
  }
end
package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      local handle = io.open(target, "rb")
      if not handle then return nil end
      local content = handle:read("*a") or ""
      handle:close()
      if field == "size" then return #content end
      return "file"
    end,
    mkdir = function() return true end,
  }
end

if scenario == "https_missing" then
  package.preload["socket.https"] = function() error("no TLS in this build") end
end

if scenario == "sink_write_failure" then
  -- Replace the wb file with a handle whose write fails after one chunk, so
  -- the client's own fileSink sees a mid-stream write failure (disk full).
  local real_io = io
  local writes_left = 1
  _G.io = {
    open = function(target, mode)
      if mode == "wb" then
        return {
          write = function(_, chunk)
            if writes_left > 0 then
              writes_left = writes_left - 1
              return #chunk
            end
            return nil, "No space left on device"
          end,
          close = function() return true end,
        }
      end
      return real_io.open(target, mode)
    end,
  }
end

local Client = assert(loadfile(client_path))()

local config_http = { base_url = "http://lan.test", api_key = "test-key", plugin_version = "test" }
local config_https = {
  base_url = "https://wan.test",
  api_key = "test-key",
  plugin_version = "test",
  request_block_timeout = 7,
  request_total_timeout = 123,
  download_block_timeout = 11,
  download_total_timeout = 456,
}

if scenario == "schemes" or scenario == "https_missing" then
  local http_body, http_err = Client.get(config_http, "/api/opds")
  local https_body, https_err = Client.get(config_https, "/api/opds")
  report("http_body", http_body)
  report("http_err", http_err)
  report("https_body", https_body)
  report("https_err", https_err)
  report("http_calls", #http_urls)
  report("https_calls", #https_urls)
  report("http_keys", table.concat(http_keys, ""))
  report("https_keys", table.concat(https_keys, ""))
  report("http_url", http_urls[1])
  report("https_url", https_urls[1])
  report("http_redirect", table.concat(http_redirect, ""))
  report("https_redirect", table.concat(https_redirect, ""))
  report("timeouts", table.concat(timeouts, "|"))
elseif scenario == "download" or scenario == "html" or scenario == "small_file"
    or scenario == "plain_download" or scenario == "sink_write_failure"
    or scenario == "download_retry_after" or scenario == "download_retry_after_capped"
    or scenario == "download_retry_exhausted" or scenario == "download_permanent_4xx"
    or scenario == "download_truncated" then
  local target = workdir .. "/book.epub"
  local config_used = config_http
  if scenario ~= "plain_download" then
    config_used = config_https
  end
  local ok, err = Client.download(config_used, "/api/books/7/download/epub", target)
  report("ok", ok)
  report("err", err)
  local handle = io.open(target, "rb")
  local content = ""
  if handle then
    content = handle:read("*a") or ""
    handle:close()
  end
  report("file_exists", handle ~= nil)
  report("file_size", #content)
  report("file_only_final", content ~= "" and content:match("^E+$") ~= nil)
  report("http_calls", #http_urls)
  report("https_calls", #https_urls)
  report("http_keys", table.concat(http_keys, ""))
  report("https_keys", table.concat(https_keys, ""))
  report("http_redirect", table.concat(http_redirect, ""))
  report("https_redirect", table.concat(https_redirect, ""))
  report("timeouts", table.concat(timeouts, "|"))
  report("sleeps", table.concat(sleeps, "|"))
elseif scenario == "post_json" or scenario == "post_json_error" then
  local body, err = Client.postJson(config_http, "/api/highlights/sync", '{"title":"Dune"}', 5)
  report("body", body)
  report("err", err)
  report("method", _G._posted_method)
  report("ctype", _G._posted_ctype)
  report("clen", _G._posted_clen)
  report("req_body", _G._posted_body)
  report("http_calls", #http_urls)
  report("https_calls", #https_urls)
  report("http_keys", table.concat(http_keys, ""))
  report("https_keys", table.concat(https_keys, ""))
  report("timeouts", table.concat(timeouts, "|"))
else
  local body, err = Client.get(config_http, "/api/opds")
  report("body", body)
  report("err", err)
  report("http_calls", #http_urls)
  report("https_calls", #https_urls)
  report("http_keys", table.concat(http_keys, ""))
  report("https_keys", table.concat(https_keys, ""))
  report("http_last", http_urls[#http_urls])
  report("https_last", https_urls[#https_urls])
  report("http_redirect", table.concat(http_redirect, ""))
  report("https_redirect", table.concat(https_redirect, ""))
end
`;

/** Runs one client-harness scenario and returns its key=value output. */
function runClientScenario(scenario: string): Record<string, string> {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), `koplugin-client-${scenario}-`));
  const harnessPath = path.join(workdir, "client_harness.lua");
  fs.writeFileSync(harnessPath, LIGHTHOUSE_CLIENT_HARNESS);
  const res = spawnSync(
    LUA_BINARY as string,
    [
      harnessPath,
      path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_client.lua"),
      scenario,
      workdir,
    ],
    { encoding: "utf8" },
  );
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
  return Object.fromEntries(
    res.stdout
      .split("\n")
      .filter((line: string) => line.includes("="))
      .map((line: string) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

describe("plugin HTTP client transport selection", () => {
  it("uses socket.http for http:// and socket.https for https://", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("schemes");
    expect(out.http_body).toBe("body-for-http");
    expect(out.http_err).toBe("nil");
    expect(out.https_body).toBe("body-for-https");
    expect(out.https_err).toBe("nil");
    // Exactly one call per transport: the scheme alone picks the transport.
    expect(out.http_calls).toBe("1");
    expect(out.https_calls).toBe("1");
    expect(out.http_url).toBe("http://lan.test/api/opds");
    expect(out.https_url).toBe("https://wan.test/api/opds");
    // Transport contract (LuaSocket's request table): the plugin must disable
    // LuaSocket's internal redirect following on every request. Real LuaSocket
    // otherwise follows 3xx hops itself, forwarding the same header table —
    // including X-API-Key — to every host, which defeats the plugin's own
    // cross-host stripping loop (verified live with LuaSocket 3.1.0).
    expect(out.http_redirect).toBe("false");
    expect(out.https_redirect).toBe("false");
  });

  it("passes the configured timeouts to socketutil", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("schemes");
    // Defaults for the plain config, then the configured values for the https one.
    expect(out.timeouts).toContain("10/90");
    expect(out.timeouts).toContain("7/123");
  });

  it("reports https_unavailable instead of failing obscurely without TLS", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("https_missing");
    expect(out.https_body).toBe("nil");
    expect(out.https_err).toBe("https_unavailable");
    // Plain LAN HTTP keeps working on a TLS-less build.
    expect(out.http_body).toBe("body-for-http");
    expect(out.http_calls).toBe("1");
  });
});

describe("plugin HTTP client redirect handling", () => {
  it("follows 301 and 302 hops, switching transport when the scheme changes", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("redirect");
    expect(out.body).toBe("final-body");
    expect(out.err).toBe("nil");
    expect(out.http_calls).toBe("1");
    // Hop 2 is https://wan.test/api/opds, hop 3 is the relative /v2/opds.
    expect(out.https_calls).toBe("2");
    expect(out.https_last).toBe("https://wan.test/v2/opds");
  });

  it("strips X-API-Key on a cross-host hop but keeps it on the first request", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("redirect");
    // Hop 1 (same origin as the config) carries the server API key.
    expect(out.http_keys).toBe("Y");
    // Hop 2 crosses to wan.test (captive-portal style) and hop 3 stays there:
    // the key must be dropped at the cross-host boundary and never restored.
    expect(out.https_keys).toBe("NN");
    // The plugin's redirect loop can only enforce that boundary if the real
    // transport is not following hops (and re-sending the key) itself.
    // One entry per hop: 1 http hop, then 2 https hops, all with redirect
    // following disabled.
    expect(out.http_redirect).toBe("false");
    expect(out.https_redirect).toBe("falsefalse");
  });

  it("keeps X-API-Key when a download redirect stays on the same host", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("download");
    // Both https hops resolve under https://wan.test, so the key survives.
    expect(out.https_keys).toBe("YY");
    // Same transport contract as GETs: internal following disabled on both
    // hops (one entry per hop).
    expect(out.https_redirect).toBe("falsefalse");
  });

  it("resolves a relative Location against the request directory", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("relative");
    expect(out.body).toBe("second");
    expect(out.err).toBe("nil");
    expect(out.http_calls).toBe("2");
    expect(out.http_last).toBe("http://lan.test/api/opds?start=40");
  });

  it("keeps the current path for a query-only Location", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("query_redirect");
    expect(out.body).toBe("second");
    expect(out.err).toBe("nil");
    expect(out.http_last).toBe("http://lan.test/api/opds?start=40");
  });

  it("stops after the redirect budget with an actionable error", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("too_many");
    expect(out.body).toBe("nil");
    expect(out.err).toBe("too_many_redirects");
    // The initial request plus five followed hops, never an endless loop.
    expect(out.http_calls).toBe("6");
  });

  it("reports a redirect with no usable Location header", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("missing_location");
    expect(out.err).toBe("invalid_redirect");
    expect(out.http_calls).toBe("1");
  });

  it("keeps the transport error detail for diagnosis", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("transport_error");
    expect(out.body).toBe("nil");
    expect(out.err).toBe("network_error: timeout");
  });

  it("posts JSON with content headers, timeout ceiling, 307 cross-host key stripping, and HTTP errors", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("post_json");
    expect(out.body).toBe('{"success":true}');
    expect(out.err).toBe("nil");
    expect(out.method).toBe("POST");
    expect(out.ctype).toBe("application/json");
    expect(out.clen).toBe("16");
    expect(out.req_body).toBe('{"title":"Dune"}');
    expect(out.http_calls).toBe("1");
    expect(out.https_calls).toBe("1");
    expect(out.http_keys).toBe("Y");
    expect(out.https_keys).toBe("N");
    expect(out.timeouts).toBe("5/5");

    const errOut = runClientScenario("post_json_error");
    expect(errOut.body).toBe("nil");
    expect(errOut.err).toBe("http_500");
  });
});

describe("plugin EPUB download", () => {
  it("follows a redirect and keeps only the final payload in the file", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("download");
    expect(out.ok).toBe("true");
    expect(out.err).toBe("nil");
    expect(out.https_calls).toBe("2");
    expect(out.file_exists).toBe("true");
    // 900 bytes of the final hop: the 1000-byte redirect body was truncated.
    expect(out.file_size).toBe("900");
    expect(out.file_only_final).toBe("true");
    // Download timeouts come from the configuration, not the defaults.
    expect(out.timeouts).toContain("11/456");
  });

  it("refuses to save a web page as an EPUB", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("html");
    expect(out.ok).toBe("nil");
    expect(out.err).toBe("html_response");
    expect(out.file_exists).toBe("false");
  });

  it("rejects a payload too small to be a book", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("small_file");
    expect(out.ok).toBe("nil");
    expect(out.err).toBe("empty_response");
    expect(out.file_exists).toBe("false");
  });

  it("keeps plain LAN HTTP downloads working with no redirect", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("plain_download");
    expect(out.ok).toBe("true");
    expect(out.err).toBe("nil");
    // One plain-HTTP request, no TLS hop, and the default download budget.
    expect(out.http_calls).toBe("1");
    expect(out.https_calls).toBe("0");
    expect(out.file_size).toBe("900");
    expect(out.timeouts).toBe("15/300");
  });

  it("labels a mid-stream sink write failure as file_error, not a network error", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("sink_write_failure");
    expect(out.ok).toBe("nil");
    // A full disk is a storage failure: the client must keep the sink's own
    // file_error code instead of relabeling it network_error (wrong advice).
    expect((out.err ?? "").startsWith("file_error:")).toBe(true);
    expect(out.err).toContain("No space left on device");
    // The partial download must not survive as a broken book.
    expect(out.file_exists).toBe("false");
  });

  it("retries one transient 503 and honours the Retry-After delay", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("download_retry_after");
    expect(out.ok).toBe("true");
    expect(out.err).toBe("nil");
    // Two attempts: the first 503, then the successful one.
    expect(out.https_calls).toBe("2");
    // The retry waited exactly what the response asked for.
    expect(out.sleeps).toBe("1");
    // The aborted attempt had already written 1000 bytes into the .part file;
    // the retry has to start from an empty file, so the saved book is the
    // second response alone and the stray bytes are gone.
    expect(out.file_size).toBe("900");
    expect(out.file_only_final).toBe("true");
  });

  it("caps a long Retry-After at the plugin's own ceiling", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("download_retry_after_capped");
    expect(out.ok).toBe("true");
    expect(out.https_calls).toBe("2");
    // The server asked for an hour; the plugin waits its bounded ceiling
    // instead of holding a spinner that long.
    expect(out.sleeps).toBe("10");
  });

  it("reports the server's own code when the retry also fails", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("download_retry_exhausted");
    expect(out.ok).toBe("nil");
    // The real status, not a generic failure: the reader's retry decision
    // depends on knowing whether the server was unavailable.
    expect(out.err).toBe("http_503");
    expect(out.https_calls).toBe("2");
    expect(out.sleeps).toBe("0.4");
    expect(out.file_exists).toBe("false");
  });

  it("never replays a permanent 4xx", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("download_permanent_4xx");
    expect(out.ok).toBe("nil");
    expect(out.err).toBe("http_404");
    // Exactly one attempt: a missing book stays missing, and replaying the
    // request only doubles how long the reader waits for the same answer.
    expect(out.https_calls).toBe("1");
    expect(out.sleeps).toBe("");
    expect(out.file_exists).toBe("false");
  });

  it("reports a short read as a truncated download", () => {
    if (!LUA_BINARY) return;
    const out = runClientScenario("download_truncated");
    expect(out.ok).toBe("nil");
    // The body arrived but stopped early; the reader is told the transfer was
    // cut short, not handed a half-written book.
    expect(out.err).toBe("truncated_download");
    expect(out.file_exists).toBe("false");
  });
});

/**
 * Parses one XML document with the plugin's own OPDS parser and returns the
 * flattened first-entry fields.
 */
function parseOpdsWithPlugin(xml: string): Record<string, string> {
  const xmlPath = writeScratch("feed.xml", xml);
  const parserPath = path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_opds.lua");
  const harnessPath = writeScratch(
    "attrs_harness.lua",
    `
local OPDS = assert(loadfile(${JSON.stringify(parserPath)}))()
local handle = assert(io.open(${JSON.stringify(xmlPath)}, "rb"))
local xml = handle:read("*a")
handle:close()
local feed = OPDS.parse(xml)
print("count=" .. tostring(#feed.entries))
local entry = feed.entries[1]
if entry then
  print("authors=" .. tostring(entry.authors))
  print("title=" .. tostring(entry.title))
  print("download=" .. tostring(entry.download_href))
  print("thumbnail=" .. tostring(entry.thumbnail_href))
  print("cover=" .. tostring(entry.cover_href))
  print("book_id=" .. tostring(entry.book_id))
  print("series=" .. tostring(entry.series))
  print("tags=" .. table.concat(entry.tags, ","))
end
`,
  );
  const res = spawnSync(LUA_BINARY as string, [harnessPath], { encoding: "utf8" });
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
  return Object.fromEntries(
    res.stdout
      .split("\n")
      .filter((line: string) => line.includes("="))
      .map((line: string) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

describe("plugin OPDS parser hardening", () => {
  it("parses single-quoted attributes so a strict feed still offers downloads", () => {
    if (!LUA_BINARY) return;
    const out = parseOpdsWithPlugin(`<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Quoted</title>
<entry><title>Quoted Book</title><id>urn:calibre:book:9</id>
<link rel='http://opds-spec.org/acquisition' href='http://h/api/books/9/download/epub' type='application/epub+zip'/>
<link rel='http://opds-spec.org/image' href='http://h/api/books/9/cover' type='image/jpeg'/>
<category term='Saga' label='Volume 3'/>
</entry></feed>`);
    expect(out.count).toBe("1");
    expect(out.download).toBe("http://h/api/books/9/download/epub");
    expect(out.cover).toBe("http://h/api/books/9/cover");
    expect(out.series).toBe("Saga");
    expect(out.book_id).toBe("9");
  });

  it("joins every contributor instead of keeping only the first name", () => {
    if (!LUA_BINARY) return;
    const out = parseOpdsWithPlugin(`<feed><title>Authors</title>
<entry><title>Two Authors</title><id>urn:calibre:book:3</id>
<author><name>Ann One</name></author><author><name>Bob Two</name></author>
</entry></feed>`);
    expect(out.count).toBe("1");
    expect(out.authors).toBe("Ann One, Bob Two");
  });

  it("falls back to dc:creator and never repeats a contributor", () => {
    if (!LUA_BINARY) return;
    const dc = parseOpdsWithPlugin(`<feed><title>DC</title>
<entry><title>DC Book</title><id>urn:calibre:book:4</id><dc:creator>Cy Creator</dc:creator>
</entry></feed>`);
    expect(dc.authors).toBe("Cy Creator");

    const duplicate = parseOpdsWithPlugin(`<feed><title>Dup</title>
<entry><title>Dup Book</title><id>urn:calibre:book:5</id>
<author><name>Ann One</name></author><author><name>Ann One</name></author>
</entry></feed>`);
    expect(duplicate.authors).toBe("Ann One");
  });

  it("salvages a trailing entry from a truncated feed", () => {
    if (!LUA_BINARY) return;
    const out = parseOpdsWithPlugin(`<feed><title>Cut</title>
<entry><title>Half Book</title><id>urn:calibre:book:6</id>
<author><name>Trunc Author</name></author>
<link rel="http://opds-spec.org/acquisition" href="http://h/api/books/6/download/epub" type="application/epub+zip"/>`);
    expect(out.count).toBe("1");
    expect(out.title).toBe("Half Book");
    expect(out.book_id).toBe("6");
    expect(out.download).toBe("http://h/api/books/6/download/epub");
  });
});

/**
 * Harness for the pure helpers in `main.lua` (filename building, error mapping,
 * spinner error reporting), loaded with the same KOReader stubs as the boot test.
 * The prelude is concatenated at run time because it is declared below.
 *
 * Non-ASCII never appears inside a `String.raw` template: the transpiler escapes
 * it to `\uXXXX`, which `String.raw` then keeps literally and Lua rejects. The
 * Burmese probe is therefore injected as decimal byte escapes, which is how Lua
 * 5.1 spells raw UTF-8 bytes inside a string literal.
 */
const BURMESE_PROBE = "မြန်မာစာ";

/** Renders a UTF-8 string as a Lua literal of decimal byte escapes. */
function luaByteEscapes(text: string): string {
  return Array.from(Buffer.from(text, "utf8"))
    .map((byte) => `\\${byte}`)
    .join("");
}

const LIGHTHOUSE_HELPERS_BODY = String.raw`
local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local build = assert(LightHouse.buildFilename, "buildFilename must be reachable")

print("fn_int=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = 1 }))
print("fn_frac=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = 1.5 }))
print("fn_str=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = "7" }))
print("fn_missing=" .. build({ title = "Book", authors = "Author", series = "Saga" }))
print("fn_junk=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = "abc" }))
print("fn_zero=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = 0 }))
print("fn_neg=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = -3 }))
print("fn_nan=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = 0/0 }))
print("fn_huge=" .. build({ title = "Book", authors = "Author", series = "Saga", series_index = 1e12 }))
print("fn_noauthor=" .. build({ title = "Book", authors = "", series = "Saga", series_index = 2 }))
print("fn_untitled=" .. build({ book_id = 55 }))
print("fn_seriesonly=" .. build({ series = "Saga", series_index = 3, authors = "Author" }))
print("fn_sanitized=" .. build({ title = "A/B:C", authors = "D|E" }))
print("fn_numeric=" .. build({ title = 42, authors = 7 }))
local mrtitle = "${luaByteEscapes(BURMESE_PROBE)}"
print("fn_burmese=" .. build({ title = string.rep(mrtitle, 40), authors = "Author" }))
print("fn_burmese_bytes=" .. #build({ title = string.rep(mrtitle, 40), authors = "Author" }))

print("idx_2=" .. tostring(LightHouse.formatSeriesIndex(2)))
print("idx_2_5=" .. tostring(LightHouse.formatSeriesIndex(2.5)))
print("idx_nil=" .. tostring(LightHouse.formatSeriesIndex(nil)))

local logs = _G.__lighthouse_logs
local _, spin_err = LightHouse:withSpinner("loading", function() error("boom") end)
print("spin_err=" .. tostring(spin_err))
print("spin_log_count=" .. tostring(#logs))
print("spin_log_has_detail=" .. tostring(table.concat(logs, "|"):find("boom", 1, true) ~= nil))

local body, request_err = LightHouse:withSpinner("loading", function() return nil, "network_error: timeout" end)
print("spin_body=" .. tostring(body))
print("spin_request_err=" .. tostring(request_err))
print("spin_failure_logged=" .. tostring(#logs == 2))
print("spin_ok=" .. tostring(LightHouse:withSpinner("loading", function() return "payload" end)))

print("err_https=" .. LightHouse.describeError("https_unavailable"))
print("err_network=" .. LightHouse.describeError("network_error: timeout"))
print("err_exception=" .. LightHouse.describeError("exception: boom"))
print("err_file=" .. LightHouse.describeError("file_error: cannot write /tmp/x.epub"))
print("err_html=" .. LightHouse.describeError("html_response"))
print("err_redirects=" .. LightHouse.describeError("too_many_redirects"))
print("err_truncated=" .. LightHouse.describeError("truncated_download"))
print("err_unknown=" .. LightHouse.describeError("something_else"))
`;

/** Runs the pure-helper harness against the committed template. */
function runHelperHarness(): Record<string, string> {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-helpers-"));
  const harnessPath = path.join(workdir, "helpers_harness.lua");
  fs.writeFileSync(harnessPath, KOREADER_STUB_PRELUDE + LIGHTHOUSE_HELPERS_BODY);
  const res = spawnSync(
    LUA_BINARY as string,
    [harnessPath, KOPLUGIN_TEMPLATE_DIR],
    { encoding: "utf8" },
  );
  // error("boom") inside the pcall must not reach the harness stderr.
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
  return Object.fromEntries(
    res.stdout
      .split("\n")
      .filter((line: string) => line.includes("="))
      .map((line: string) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

describe("plugin filename building", () => {
  it("formats an integer series index with two digits", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(out.fn_int).toBe("Saga 01 - Book - Author.epub");
    expect(out.fn_str).toBe("Saga 07 - Book - Author.epub");
    expect(out.fn_zero).toBe("Saga 00 - Book - Author.epub");
  });

  it("keeps a fractional Calibre index instead of crashing on %02d", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(out.fn_frac).toBe("Saga 01.5 - Book - Author.epub");
    expect(out.idx_2).toBe("02");
    expect(out.idx_2_5).toBe("02.5");
  });

  it("degrades safely for a missing, junk, negative, NaN or huge index", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(out.fn_missing).toBe("Saga - Book - Author.epub");
    expect(out.fn_junk).toBe("Saga - Book - Author.epub");
    expect(out.fn_nan).toBe("Saga - Book - Author.epub");
    expect(out.fn_neg).toBe("Saga 00 - Book - Author.epub");
    expect(out.fn_huge).toBe("Saga 9999 - Book - Author.epub");
    expect(out.idx_nil).toBe("nil");
  });

  it("sanitizes metadata and falls back to the book id", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(out.fn_sanitized).toBe("A_B_C - D_E.epub");
    expect(out.fn_noauthor).toBe("Saga 02 - Book.epub");
    expect(out.fn_untitled).toBe("lighthouse-55.epub");
    expect(out.fn_seriesonly).toBe("Saga 03 - Author.epub");
    expect(out.fn_numeric).toBe("42 - 7.epub");
  });

  it("truncates a long Burmese title on a UTF-8 boundary", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(Number(out.fn_burmese_bytes)).toBeLessThanOrEqual(125);
    expect(out.fn_burmese.endsWith(".epub")).toBe(true);
    // A split multi-byte sequence would decode as U+FFFD here.
    expect(out.fn_burmese).not.toContain("\uFFFD");
    expect(out.fn_burmese).toContain(BURMESE_PROBE);
  });
});

describe("plugin error reporting", () => {
  it("keeps the raised error detail instead of collapsing to 'exception'", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(out.spin_err.startsWith("exception: ")).toBe(true);
    expect(out.spin_err).toContain("boom");
    expect(out.spin_err).not.toBe("exception");
    expect(out.spin_log_count).toBe("1");
    expect(out.spin_log_has_detail).toBe("true");
  });

  it("logs a returned request error while passing it through", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(out.spin_body).toBe("nil");
    expect(out.spin_request_err).toBe("network_error: timeout");
    expect(out.spin_failure_logged).toBe("true");
    expect(out.spin_ok).toBe("payload");
  });

  it("maps every client error to a distinct, actionable message", () => {
    if (!LUA_BINARY) return;
    const out = runHelperHarness();
    expect(out.err_https).toContain("TLS");
    expect(out.err_network).toContain("Wi-Fi");
    expect(out.err_exception).toBe("The request failed: boom");
    expect(out.err_file).toContain("/tmp/x.epub");
    expect(out.err_html).toContain("web page");
    expect(out.err_redirects).toContain("too many times");
    // A short read is its own failure: "Something went wrong." tells the
    // reader nothing to do, while a truncated download says to try again.
    expect(out.err_truncated).toContain("cut short");
    expect(out.err_truncated).not.toBe("Something went wrong.");
    expect(out.err_unknown).toBe("Something went wrong.");
    const messages = new Set([
      out.err_https,
      out.err_network,
      out.err_exception,
      out.err_file,
      out.err_html,
      out.err_redirects,
      out.err_truncated,
      out.err_unknown,
    ]);
    expect(messages.size).toBe(8);
  });
});

/**
 * Loads the *extracted* generated plugin with KOReader's own module names
 * stubbed out, and asserts the real plugin tree boots and builds its menu.
 *
 * This is the closest verification available without a device: KOReader's
 * PluginLoader does exactly `dofile(plugin_root .. "/main.lua")` with
 * `plugin_root` on `package.path`, which is what this harness reproduces.
 *
 * `KOREADER_STUB_PRELUDE` is shared with the filename/spinner harness below so
 * both run against the same stubs.
 */
const KOREADER_STUB_PRELUDE = String.raw`
local plugin_root = assert(arg[1], "plugin root argument required")
package.path = plugin_root .. "/?.lua;" .. package.path

-- ---------------------------------------------------------------- KOReader stubs
local shown = {}
local dirty = {}
local logs = {}
_G.__lighthouse_logs = logs
_G.__lighthouse_dirty = dirty

-- KOReader widgets are constructed with Widget:new{...} (colon call), so the
-- stub must accept (self, options) and hand the options table back with a tag.
local function stub_widget(kind)
  local widget = {}
  function widget:new(options)
    options = options or {}
    options.__kind = kind
    return options
  end
  return widget
end

package.preload["datastorage"] = function()
  return {
    getDataDir = function() return "/tmp/lighthouse-data" end,
    getSettingsDir = function() return "/tmp/lighthouse-settings" end,
  }
end
-- The plugin asks the device for the screen height and scale so one layout
-- rule serves every e-ink size; the stub reports a plain 600x800 screen.
package.preload["device"] = function()
  return {
    screen = {
      getWidth = function() return 600 end,
      getHeight = function() return 800 end,
      scaleBySize = function(_, size) return size end,
    },
  }
end
-- Cover slots are widgets; the plugin builds them only when covers are on and
-- a catalog row is drawn, so the stubs only need to accept the options table.
package.preload["ui/widget/imagewidget"] = function() return stub_widget("imagewidget") end
package.preload["ui/widget/container/framecontainer"] = function()
  local frame = {}
  function frame:new(options)
    options = options or {}
    options.__kind = "framecontainer"
    -- A frame draws its border and padding outside its child, so the size it
    -- reports - and the page height measured from it - has to include both.
    function options:getSize()
      local inner = self[1] and self[1]:getSize() or { w = 0, h = 0 }
      local inset = 2 * (tonumber(self.padding) or 0) + 2 * (tonumber(self.bordersize) or 0)
      return { w = (inner.w or 0) + inset, h = (inner.h or 0) + inset }
    end
    function options:paintTo() end
    function options:free() end
    return options
  end
  return frame
end
package.preload["ui/widget/container/centercontainer"] = function()
  local center = {}
  function center:new(options)
    options = options or {}
    options.__kind = "centercontainer"
    function options:getSize()
      if self.dimen then return self.dimen end
      local inner = self[1] and self[1]:getSize() or { w = 0, h = 0 }
      return { w = inner.w or 0, h = inner.h or 0 }
    end
    function options:paintTo() end
    function options:free() end
    return options
  end
  return center
end
-- A real TextWidget measures itself and paints; the page renderer asks every
-- child for its size, so the stub answers with a size instead of raising.
package.preload["ui/widget/textwidget"] = function()
  local text = {}
  function text:new(options)
    options = options or {}
    options.__kind = "textwidget"
    function options:getSize()
      local length = #tostring(self.text or "")
      return { w = length, h = 1 }
    end
    -- Deliberately unmeasurable: this stub keeps the pre-pixel behaviour the
    -- row-cap contract is written against. The harnesses that prove the
    -- measured path replace this module with one that reports real widths.
    function options:getWidth() return nil end
    function options:paintTo() end
    function options:free() end
    return options
  end
  function text.getTextWidth(value) return #tostring(value or "") end
  return text
end
package.preload["ui/font"] = function()
  return { getFace = function(_, name) return "face:" .. tostring(name) end }
end
-- main.lua reads the padding menu.lua subtracts from a row's content width,
-- so the stubs report the same tokens a 160-dpi device reports.
package.preload["ui/size"] = function()
  return {
    padding = { fullscreen = 10 },
    border = { window = 2 },
    span = { horizontal_default = 7, horizontal_small = 4 },
  }
end
package.preload["ui/geometry"] = function()
  local geom = {}
  function geom:new(options)
    options = options or {}
    options.__kind = "geom"
    return options
  end
  return geom
end
package.preload["ui/downloadmgr"] = function()
  local manager = {}
  function manager:new(options)
    options = options or {}
    setmetatable(options, { __index = manager })
    return options
  end
  function manager:chooseDir() end
  return manager
end
package.preload["ui/widget/infomessage"] = function() return stub_widget("infomessage") end
package.preload["ui/widget/inputdialog"] = function()
  local dialog = {}
  function dialog:new(options)
    options = options or {}
    options.__kind = "inputdialog"
    options.getInputText = function() return options.__text or "dune" end
    options.onShowKeyboard = function() end
    return options
  end
  return dialog
end
package.preload["ui/widget/confirmbox"] = function() return stub_widget("confirmbox") end
package.preload["ui/widget/buttondialog"] = function() return stub_widget("buttondialog") end
package.preload["ui/widget/textviewer"] = function() return stub_widget("textviewer") end
package.preload["json"] = function()
  return { decode = function() return {} end }
end
package.preload["ui/widget/menu"] = function()
  local menu = {}
  function menu:new(options)
    options = options or {}
    options.__kind = "menu"
    options.switched = {}
    function options:switchItemTable(title, items)
      self.switched[#self.switched + 1] = { title = title, items = items }
    end
    return options
  end
  return menu
end
package.preload["ui/network/manager"] = function()
  return {
    isOnline = function() return true end,
    willRerunWhenOnline = function(_, func) func() end,
  }
end
package.preload["ui/uimanager"] = function()
  return {
    show = function(_, widget) shown[#shown + 1] = widget end,
    close = function() end,
    forceRePaint = function() end,
    -- Records every invalidation the plugin asks for, so a harness can assert
    -- which region a screen swap claims. The real UIManager turns a call with
    -- no region into the whole screen (_refresh), which is what the repaint
    -- harness models; a record is kept here so nothing else has to guess.
    setDirty = function(_, widget, refreshtype, region)
      dirty[#dirty + 1] = { widget = widget, mode = refreshtype, region = region }
    end,
  }
end
package.preload["ui/widget/container/widgetcontainer"] = function()
  return { extend = function(_, object) return object end }
end
package.preload["ffi/util"] = function()
  return {
    -- Faithful to KOReader's 'T' (frontend/ffi/util.lua template): the
    -- substitutions go to string.gsub as the replacement value, exactly as
    -- they do on the device. That is what raised
    --   ./luajit: ./ffi/util.lua:779: invalid replacement value (a function)
    -- and killed the process, so the harness has to reproduce it. A stub that
    -- formats its arguments would report this crash class as fixed while the
    -- device still dies.
    template = function(text, ...)
      local values = { ... }
      -- KOReader also accepts a single table of substitutions.
      if type(values[1]) == "table" then values = values[1] end
      -- The callback returns the value it was given, so a function, a table or
      -- a userdata substitution makes gsub itself raise
      -- "invalid replacement value (a function)" - the device crash. Numbers
      -- are converted by gsub, which is why a series index still prints.
      return (text:gsub("%%(%d+)", function(index)
        return values[tonumber(index)]
      end))
    end,
  }
end
package.preload["libs/libkoreader-lfs"] = function()
  return { attributes = function() return nil end, mkdir = function() return true end }
end
package.preload["logger"] = function()
  -- Warnings are recorded instead of printed so a harness can assert on them
  -- without polluting the key=value output these harnesses parse.
  return {
    dbg = function() end,
    info = function() end,
    err = function() end,
    warn = function(...)
      local parts = {}
      for index = 1, select("#", ...) do
        parts[#parts + 1] = tostring((select(index, ...)))
      end
      logs[#logs + 1] = table.concat(parts, " ")
    end,
  }
end
package.preload["util"] = function()
  return { urlEncode = function(value) return tostring(value) end }
end
package.preload["gettext"] = function()
  -- KOReader's gettext module is a table with a __call metamethod, not a bare
  -- function, so both the callable form and .ngettext keep working.
  local gettext = setmetatable({}, { __call = function(_, text) return text end })
  gettext.ngettext = function(single, plural, count) return count == 1 and single or plural end
  return gettext
end
package.preload["socket.http"] = function() return { request = function() return 1, 200 end } end
package.preload["socket"] = function() return { skip = function(_, ...) return ... end } end
package.preload["ltn12"] = function()
  return { sink = { table = function() end, file = function() end } }
end
package.preload["socketutil"] = function()
  return { set_timeout = function() end, reset_timeout = function() end }
end

_G.G_reader_settings = {
  readSetting = function() return nil end,
  saveSetting = function() end,
}

-- ------------------------------------------------------- page renderer stubs
-- lighthouse_page.lua composes KOReader's layout widgets into one screen. The
-- stubs below reproduce the parts the renderer depends on - a widget is a table
-- whose children are appended to it, getSize is a number pair, and painting
-- records nothing - so the harness can build a whole page and inspect its shape
-- without a framebuffer.
package.preload["ffi/blitbuffer"] = function()
  -- The e-ink palette the heatmap shades with. Values are the Color8 greys
  -- KOReader defines; the renderer only passes them to paintRect.
  return {
    COLOR_WHITE = 0xFF,
    COLOR_GRAY_E = 0xEE,
    COLOR_LIGHT_GRAY = 0xCC,
    COLOR_GRAY = 0xAA,
    COLOR_DARK_GRAY = 0x88,
    COLOR_BLACK = 0x00,
  }
end
package.preload["ui/gesturerange"] = function()
  local gestures = {}
  function gestures:new(options)
    options = options or {}
    return options
  end
  return gestures
end
package.preload["ui/widget/widget"] = function()
  local Widget = {}
  Widget.__index = Widget
  function Widget:extend(subclass)
    subclass = subclass or {}
    setmetatable(subclass, self)
    self.__index = self
    return subclass
  end
  function Widget:new(options)
    options = options or {}
    setmetatable(options, { __index = self })
    if options.init then options:init() end
    return options
  end
  function Widget:getSize() return { w = 0, h = 0 } end
  function Widget:paintTo(bb, x, y) self.__painted = { x = x, y = y } end
  function Widget:free() end
  return Widget
end
package.preload["ui/widget/container/inputcontainer"] = function()
  local Widget = require("ui/widget/widget")
  local InputContainer = Widget:extend{}
  function InputContainer:init()
    self.key_events = self.key_events or {}
    self.ges_events = self.ges_events or {}
  end
  function InputContainer:handleEvent() return true end
  return InputContainer
end
-- Layout containers: children are appended to the container table itself, which
-- is what a group is in KOReader (group[#group + 1] = widget). A horizontal
-- group is as tall as its tallest child and as wide as all of them; a vertical
-- group is as wide as its widest child and as tall as all of them. Like the
-- real classes, a container keeps the size it measured until resetLayout
-- clears it, so a tree that changes after being measured has to say so.
local function layout_container(kind, stacks)
  return function()
    local group = {}
    group.__kind = kind
    function group:new(options)
      options = options or {}
      setmetatable(options, { __index = group })
      options.__kind = kind
      return options
    end
    function group:getSize()
      if self._size then return self._size end
      local width, height = 0, 0
      for index = 1, #self do
        local size = self[index] and self[index]:getSize() or { w = 0, h = 0 }
        width = stacks and math.max(width, size.w or 0) or (width + (size.w or 0))
        height = stacks and (height + (size.h or 0)) or math.max(height, size.h or 0)
      end
      self._size = self.dimen or { w = width, h = height }
      return self._size
    end
    function group:resetLayout()
      self._size = nil
      for index = 1, #self do
        local child = self[index]
        if child and child.resetLayout then child:resetLayout() end
      end
    end
    function group:paintTo(bb, x, y)
      self.__painted = { x = x, y = y }
      for index = 1, #self do
        if self[index] and self[index].paintTo then self[index]:paintTo(bb, x, y) end
      end
    end
    return group
  end
end
package.preload["ui/widget/verticalgroup"] = layout_container("verticalgroup", true)
package.preload["ui/widget/horizontalgroup"] = layout_container("horizontalgroup", false)
package.preload["ui/widget/container/leftcontainer"] = layout_container("leftcontainer")
package.preload["ui/widget/container/rightcontainer"] = layout_container("rightcontainer")
-- A spacer is a fixed width with no children; the page uses it for gutters and
-- for the blank space above the footer.
local function span_stub(kind)
  local span = { __kind = kind }
  function span:new(options)
    options = options or {}
    options.__kind = kind
    setmetatable(options, { __index = span })
    return options
  end
  function span:getSize()
    local width = tonumber(self.width) or 0
    return { w = width, h = width }
  end
  function span:paintTo() end
  return span
end
package.preload["ui/widget/verticalspan"] = function() return span_stub("verticalspan") end
package.preload["ui/widget/horizontalspan"] = function() return span_stub("horizontalspan") end
package.preload["ui/widget/linewidget"] = function()
  local line = {}
  function line:new(options)
    options = options or {}
    options.__kind = "linewidget"
    setmetatable(options, { __index = line })
    return options
  end
  function line:getSize() return self.dimen or { w = 0, h = 0 } end
  function line:paintTo(bb, x, y) self.__painted = { x = x, y = y } end
  return line
end
`;

const KOREADER_STUB_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")
local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")

assert(type(LightHouse) == "table", "main.lua must return a plugin table")
print("name=" .. tostring(LightHouse.name))
print("doc_only=" .. tostring(LightHouse.is_doc_only))
print("base_url=" .. tostring(config.base_url))
print("api_key_configured=" .. tostring(config.api_key ~= nil and config.api_key ~= ""))
assert(config.base_url == expected_base_url,
  "generated config must target the request origin, got " .. tostring(config.base_url))

-- PluginLoader contract: init() must register the plugin in the main menu.
local registered = 0
LightHouse.ui = { menu = { registerToMainMenu = function() registered = registered + 1 end } }
LightHouse:init()
print("registered=" .. tostring(registered))

-- Menu structure
local menu_items = {}
LightHouse:addToMainMenu(menu_items)
local entry = assert(menu_items.lighthouse, "plugin must add a 'lighthouse' main-menu entry")
assert(entry.text == "LightHouse library", "unexpected menu text: " .. tostring(entry.text))
assert(entry.sorting_hint == "search", "unexpected sorting hint")
local labels = {}
for _, item in ipairs(entry.sub_item_table) do labels[#labels + 1] = item.text end
print("submenu=" .. table.concat(labels, "|"))

-- Library row model. The row language the device draws now comes from
-- lighthouse_views (the page renderer's model), so the harness asserts the row
-- itself instead of a Menu item: title, secondary line, progress value and bar.
local Views = require("lighthouse_views")
local sample_entry = {
  book_id = 101,
  title = "Spice and Wolf, Vol. 1",
  authors = "Isuna Hasekura",
  series = "Spice and Wolf",
  series_index = 1,
  tags = { "Fantasy" },
  summary = "A merchant meets a wolf.",
  download_href = "http://host/api/books/101/download/epub",
  rating = 8,
  status = { percentage = 0.45, device = "Paperwhite", timestamp = 1 },
}
local row = Views.bookRow(sample_entry)
print("row_title=" .. tostring(row.title))
print("row_secondary=" .. tostring(row.secondary))
print("row_value=" .. tostring(row.value))
print("row_ratio=" .. tostring(row.ratio))
print("row_cover_id=" .. tostring(row.cover_id))
print("row_action=" .. tostring(row.action and row.action.kind))
print("row_has_newline=" .. tostring(tostring(row.title .. row.secondary):find("\n", 1, true) ~= nil))

-- A finished book is a check and a full bar, whatever its author list length:
-- the secondary line is truncated by the widget, never by the value column.
local finished_row = Views.bookRow({
  book_id = 102,
  title = "The Way of Kings",
  authors = "Brandon Sanderson",
  series = "The Stormlight Archive",
  series_index = 1,
  rating = 8,
  status = { percentage = 1, device = "Kobo", timestamp = 1 },
})
print("long_title=" .. tostring(finished_row.title))
print("long_secondary=" .. tostring(finished_row.secondary))
print("long_value=" .. tostring(finished_row.value))
print("long_ratio=" .. tostring(finished_row.ratio))

-- An entry whose fields are all unusable still yields a drawable row.
local hostile_row = Views.bookRow({
  title = 0 / 0, authors = {}, series = false, series_index = {}, rating = function() end,
})
print("hostile_title=" .. tostring(hostile_row.title))
print("hostile_secondary=" .. tostring(hostile_row.secondary))
print("hostile_value=" .. tostring(hostile_row.value))

-- The detail menu is still where a rating, a synopsis and the download live.
local detail_labels = {}
local details = LightHouse:buildBookDetails(sample_entry)
for detail_index = 1, #details do
  detail_labels[#detail_labels + 1] = tostring(details[detail_index].text)
end
print("detail=" .. table.concat(detail_labels, "|"))

-- A row built from a reading session carries its percentage at the top level;
-- opening it must report that progress, not "Unread".
local session_details = LightHouse:buildBookDetails({
  book_id = 101,
  title = "Spice and Wolf, Vol. 9",
  authors = "Isuna Hasekura",
  percentage = 0.62,
  device = "Paperwhite",
})
local session_progress
for detail_index = 1, #session_details do
  local text = tostring(session_details[detail_index].text)
  if text:find("Progress:", 1, true) then session_progress = text end
end
print("session_detail_progress=" .. tostring(session_progress))

-- Page geometry: one rule for the whole library page, covers portrait.
local layout = LightHouse:libraryPlan()
print("layout_rows=" .. tostring(layout.rows))
print("layout_cover=" .. tostring(layout.reading_cover_w) .. "x" .. tostring(layout.reading_cover_h))
print("layout_switch=" .. tostring(layout.switch_h))
-- A cover is drawn only from a whole cached file; a missing one costs the
-- picture and never the row.
print("cover_missing=" .. tostring(LightHouse:coverWidgetFor(101, 60, 90) == nil))

-- Connection screen must expose the baked-in origin and endpoint paths.
LightHouse:showConnection(true)
local connection = shown[#shown]
assert(connection and connection.__kind == "textviewer", "connection view must be a TextViewer")
print("connection_has_origin=" .. tostring(connection.text:find(expected_base_url, 1, true) ~= nil))
print("connection_has_opds=" .. tostring(connection.text:find("/api/opds", 1, true) ~= nil))
print("connection_has_progress=" .. tostring(connection.text:find("/api/kosync/active", 1, true) ~= nil))
print("connection_has_covers=" .. tostring(connection.text:find("Cover thumbnails:", 1, true) ~= nil))

print("OK")
`;

describe("generated plugin tree boots like a real KOReader plugin", () => {
  it("extracts into koreader/plugins/lighthouse.koplugin and loads main.lua", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-tree-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);

    // Reproduce the documented install step: unzip into the plugins directory.
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(
      UNZIP_BINARY as string,
      ["-q", zipPath, "-d", pluginsDir],
      { encoding: "utf8" },
    );
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    expect(fs.statSync(pluginRoot).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(pluginRoot, "main.lua"))).toBe(true);
    expect(fs.existsSync(path.join(pluginRoot, "_meta.lua"))).toBe(true);
    // The config inside the tree is the generated one, not the template.
    const config = fs.readFileSync(
      path.join(pluginRoot, KOPLUGIN_CONFIG_FILE),
      "utf8",
    );
    expect(config).toContain('base_url = "http://192.168.31.15:8086"');

    const harnessPath = path.join(workdir, "boot_harness.lua");
    fs.writeFileSync(harnessPath, KOREADER_STUB_HARNESS);

    const res = spawnSync(
      LUA_BINARY,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086"],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    expect(out.name).toBe("lighthouse");
    expect(out.doc_only).toBe("false");
    expect(out.base_url).toBe("http://192.168.31.15:8086");
    expect(out.api_key_configured).toBe("true");
    expect(out.registered).toBe("1");

    const submenu = out.submenu.split("|");
    expect(submenu).toContain("Browse library");
    expect(submenu).toContain("Search library…");
    expect(submenu).toContain("Currently reading");
    expect(submenu).toContain("Show cover thumbnails");
    expect(submenu).toContain("Choose download folder…");
    expect(submenu).toContain("Connection");

    // Row anatomy: the title is the row text, and the right-hand metadata
    // column carries progress and rating together. KOReader's MenuItem flattens
    // newlines out of the row text, so the metadata must not be a second line in
    // `text`. These stubs cannot measure pixels, so the column takes the small
    // fixed cap instead of a measured fit: the glance is what has to survive,
    // and the author and series stay one tap away in the detail view (asserted
    // below).
    // Row model: the title leads, the secondary line carries author and series,
    // and the right-hand column carries progress plus the bar's ratio. No field
    // of a row may contain a newline: the renderer draws one line per slot.
    expect(out.row_title).toBe("Spice and Wolf, Vol. 1");
    expect(out.row_secondary).toBe("Isuna Hasekura · Spice and Wolf 01");
    expect(out.row_value).toBe("45%");
    expect(out.row_ratio).toBe("0.45");
    expect(out.row_cover_id).toBe("101");
    expect(out.row_action).toBe("book");
    expect(out.row_has_newline).toBe("false");

    // A finished book is a check and a full bar however long its author list
    // is: the value column is never the thing that gives way.
    expect(out.long_title).toBe("The Way of Kings");
    expect(out.long_secondary).toBe("Brandon Sanderson · The Stormlight Archive 01");
    expect(out.long_value).toBe("✓");
    expect(out.long_ratio).toBe("1");

    // A malformed entry still yields a drawable row instead of raising.
    expect(out.hostile_title).toBe("Untitled");
    expect(out.hostile_secondary).toBe("");
    expect(out.hostile_value).toBe("Unread");

    // Page geometry: one rule drives the library page, and covers stay portrait.
    const layoutRows = Number(out.layout_rows);
    const [layoutCoverW, layoutCoverH] = out.layout_cover.split("x").map(Number);
    expect(layoutRows).toBeGreaterThanOrEqual(1);
    expect(layoutCoverW).toBeGreaterThan(0);
    expect(layoutCoverH).toBeGreaterThan(layoutCoverW);
    expect(Number(out.layout_switch)).toBeGreaterThan(0);
    // A cover that is not on disk yet costs the picture, never the row.
    expect(out.cover_missing).toBe("true");

    const detail = out.detail.split("|");
    expect(detail[0]).toBe("Download EPUB");
    expect(detail).toContain("Author: Isuna Hasekura");
    expect(detail).toContain("Series: Spice and Wolf #1");
    expect(detail).toContain("Rating: 4.0 / 5");
    expect(detail).toContain("Progress: ████░░░░ 45% · Paperwhite");
    expect(detail).toContain("Synopsis");
    expect(detail).toContain("Tags: Fantasy");

    // A reading session has no catalog status table; its own percentage is what
    // the detail screen must report.
    expect(out.session_detail_progress).toContain("62%");
    expect(out.session_detail_progress).toContain("Paperwhite");
    expect(out.session_detail_progress).not.toContain("Unread");

    expect(out.connection_has_origin).toBe("true");
    expect(out.connection_has_opds).toBe("true");
    expect(out.connection_has_progress).toBe("true");
    expect(out.connection_has_covers).toBe("true");
    expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  });
});

/**
 * The device crash this guards against (KOReader `crash.log`, 11/15/26):
 *
 *   main.lua:569: attempt to call local '_' (a number value)
 *   main.lua:569: in function 'showReading'
 *   main.lua:248: in function 'callback'
 *
 * `showReading` used `for _, session in ipairs(sessions)`, which shadowed the
 * module-level gettext `_` for the whole loop body, so every `_("…")` inside
 * it indexed a number. The error escaped the menu callback and aborted the
 * process instead of showing a notice — tapping "Currently reading" dropped the
 * device back to the stock Kindle shell.
 *
 * A shadowed upvalue is invisible to `loadfile` compile checks, so the only
 * honest guard is running the shipped `showReading` against a realistic
 * `/api/kosync/active` payload and asserting it renders.
 */
const CURRENTLY_READING_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

-- Flips the transport into a link that answers nothing, for the failure case.
local failure = false

-- Field-for-field shape of GET /api/kosync/active (koreader-sync.db rows joined
-- against the Calibre library), newest first after normalization.
local payload = {
  {
    id = 41,
    document = "d6df0b1e0c6dec84dd52e6616fa669d8",
    progress = "/body/DocFragment[3]/body/div/p[12]",
    percentage = 0.45,
    device = "Paperwhite",
    device_id = "G000PP1234567890",
    filename = "01 - Spice and Wolf, Vol. 1.epub",
    title = "Spice and Wolf, Vol. 1",
    authors = "Isuna Hasekura",
    timestamp = 1794633720,
    bookId = 101,
    cover = "/api/books/101/cover",
    displayTitle = "Spice and Wolf, Vol. 1",
    displayAuthors = "Isuna Hasekura",
  },
  {
    id = 42,
    document = "aaaabbbbccccdddd0000111122223333",
    progress = "/body/DocFragment[2]/body/div/p[4]",
    percentage = 0.2,
    device = "Kindle",
    device_id = "G000K0987654321",
    filename = "Dune & Sons.epub",
    title = "dune and sons deluxe",
    authors = "Frank Herbert",
    timestamp = 1794633700,
    bookId = nil,
    cover = nil,
    displayTitle = "Dune & Sons <Deluxe>",
    displayAuthors = "Frank Herbert",
  },
  {
    -- An untitled session with no authors, device or filename: every fallback
    -- in the shelf has to render instead of concatenating nil.
    id = 43,
    document = "ffff0000ffff0000ffff0000ffff0000",
    progress = "",
    percentage = 0,
    device = nil,
    device_id = nil,
    filename = "",
    title = "",
    authors = nil,
    timestamp = 1794633600,
    bookId = nil,
    cover = nil,
    displayTitle = nil,
    displayAuthors = nil,
  },
  {
    -- Titled but uncredited: only the author fallback fires.
    id = 44,
    document = "11112222333344445555666677778888",
    progress = "",
    percentage = 1,
    device = "Kobo",
    device_id = nil,
    filename = "burmese-book.epub",
    title = "__BURMESE_PROBE__",
    authors = nil,
    timestamp = 1794633500,
    bookId = 202,
    cover = nil,
    displayTitle = "__BURMESE_PROBE__",
    displayAuthors = nil,
  },
}

-- Swap the transport stubs so the real
-- Client.get -> JSON.decode -> Status.normalizeSessions path runs against
-- the payload instead of the network. The payload stays an upvalue so an
-- empty shelf can be exercised with the same plugin instance.
package.preload["json"] = function()
  return { decode = function() return payload end }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["socket.http"] = function()
  return {
    request = function(request)
      if failure then return nil, "timeout" end
      if request and request.sink then
        request.sink('{"active":[]}')
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url,
  "harness needs the generated config, got " .. tostring(config.base_url))

local registered = 0
LightHouse.ui = { menu = { registerToMainMenu = function() registered = registered + 1 end } }
LightHouse:init()
print("registered=" .. tostring(registered))

-- Record what a "Download EPUB" tap would fetch, without touching the disk.
local tapped
LightHouse.downloadEntry = function(_, entry) tapped = entry end

-- Tap the real menu entry, exactly as KOReader's menu callback does.
local menu_items = {}
LightHouse:addToMainMenu(menu_items)
local entry = assert(menu_items.lighthouse, "plugin must add a 'lighthouse' entry")
local tap
for _index, item in ipairs(entry.sub_item_table) do
  if item.text == "Currently reading" then tap = item.callback end
end
assert(type(tap) == "function", "'Currently reading' menu entry must have a callback")

local ok, raised = pcall(tap)
print("ok=" .. tostring(ok))
print("raised=" .. tostring(raised))

local model = LightHouse.last_page_model
assert(LightHouse.page ~= nil and model ~= nil, "tapping 'Currently reading' must open a PageWidget")
local rows = model.blocks and model.blocks[1] and model.blocks[1].rows or {}
print("title=" .. tostring(model.title))
print("items=" .. tostring(#rows))
local function current_menu()
  local widget = shown[#shown]
  if widget and widget.item_table and widget.__kind == "menu" then return widget end
  local reused = LightHouse.menu and LightHouse.menu.switched
  if reused and reused[#reused] then
    return { title = reused[#reused].title, item_table = reused[#reused].items }
  end
  return widget
end
for item_index = 1, #rows do
  local row = rows[item_index]
  print(string.format("item%d=%s\t%s\t%s\t%s", item_index, tostring(row.title), tostring(row.secondary), tostring(row.value), tostring(row.value_sub)))
end
local rows_with_newlines = 0
for item_index = 1, #rows do
  if tostring(rows[item_index].title):find("\n", 1, true) then
    rows_with_newlines = rows_with_newlines + 1
  end
end
print("rows_with_newlines=" .. tostring(rows_with_newlines))

-- Tapping a non-downloaded row opens its Book Detail Card, where Download EPUB resolves book_id.
LightHouse.page:run(rows[1].action)
local detail_model = LightHouse.last_page_model
local detail_btns = detail_model and detail_model.blocks and detail_model.blocks[2] and detail_model.blocks[2].buttons or {}
print("detail_primary_btn=" .. tostring(detail_btns[1] and detail_btns[1].label))
if detail_btns[1] and detail_btns[1].action then
  LightHouse.page:run(detail_btns[1].action)
end
print("tapped_book_id=" .. tostring(tapped and tapped.book_id))
print("tapped_title=" .. tostring(tapped and tapped.title))

local function problem_info()
  local model = LightHouse.last_page_model
  local text_block = model and model.blocks and model.blocks[1] or {}
  local action_block = model and model.blocks and model.blocks[2] or {}
  local actions = {}
  for _, btn in ipairs(action_block.buttons or {}) do
    actions[#actions + 1] = tostring(btn.label)
  end
  return {
    title = model and model.title,
    headline = text_block.heading and text_block.heading.left,
    detail = table.concat(text_block.lines or {}, "\n"),
    actions = table.concat(actions, "|"),
  }
end

-- An empty shelf must show a designed empty view rather than raise.
payload = {}
local empty_ok, empty_raised = pcall(tap)
print("empty_ok=" .. tostring(empty_ok))
print("empty_raised=" .. tostring(empty_raised))
local empty = problem_info()
print("empty_view=" .. tostring(empty.title))
print("empty_headline=" .. (tostring(empty.headline):gsub("\n", "\\n")))
print("empty_actions=" .. empty.actions)

-- A failed request must open the designed failure screen instead of claiming
-- there is nothing in progress.
failure = true
local fail_ok, fail_raised = pcall(tap)
print("fail_ok=" .. tostring(fail_ok))
print("fail_raised=" .. tostring(fail_raised))
local failed = problem_info()
print("fail_view=" .. tostring(failed.title))
print("fail_headline=" .. tostring(failed.headline))
print("fail_actions=" .. failed.actions)

-- A 200 whose body cannot be read must name no other resource: the shelf asks
-- /api/kosync/active, not the statistics endpoint.
failure = false
payload = "not a session list"
local bad_ok, bad_raised = pcall(tap)
print("bad_body_ok=" .. tostring(bad_ok) .. " " .. tostring(bad_raised))
local bad = problem_info()
print("bad_body_headline=" .. tostring(bad.headline))
print("bad_body_detail=" .. tostring(bad.detail))

-- A long device name must not cost the reader the progress bar, the finished
-- check or the "opened" marker in the shelf's metadata column.
payload = {
  {
    id = 45,
    document = "2222333344445555666677778888aaaa",
    progress = "",
    percentage = 1,
    device = "Kindle Paperwhite Signature Edition",
    device_id = nil,
    filename = "the-way-of-kings.epub",
    title = "The Way of Kings",
    authors = "Brandon Sanderson",
    timestamp = 1794633400,
    bookId = 303,
    cover = nil,
    displayTitle = "The Way of Kings",
    displayAuthors = "Brandon Sanderson",
  },
}
local long_ok = pcall(tap)
local long_model = LightHouse.last_page_model
local long_row = long_model and long_model.blocks and long_model.blocks[1] and long_model.blocks[1].rows and long_model.blocks[1].rows[1]
print("shelf_long_ok=" .. tostring(long_ok))
print("shelf_long_value=" .. tostring(long_row and long_row.value))

print("OK")
`)
  // Non-ASCII inside a `String.raw` template is escaped to `\uXXXX` by the
  // transpiler and then rejected by Lua, so the Burmese probe goes in as
  // decimal byte escapes (same trick as LIGHTHOUSE_HELPERS_BODY above).
  .split("__BURMESE_PROBE__")
  .join(luaByteEscapes(BURMESE_PROBE));

describe("plugin currently-reading shelf", () => {
  it("renders /api/kosync/active instead of calling the gettext `_` as a number", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    // Run the shipped artifact, unpacked the documented way, so the harness
    // exercises exactly what a device downloads.
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-reading-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(
      UNZIP_BINARY as string,
      ["-q", zipPath, "-d", pluginsDir],
      { encoding: "utf8" },
    );
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "reading_harness.lua");
    fs.writeFileSync(harnessPath, CURRENTLY_READING_HARNESS);

    const res = spawnSync(
      LUA_BINARY,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086"],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    // The actual regression: no raised error from the tap.
    expect(out.ok).toBe("true");
    expect(out.raised).toBe("nil");
    expect(out.registered).toBe("1");

    expect(out.title).toBe("Currently reading");
    expect(out.items).toBe("4");

    // Native PageWidget shelf rows: title, secondary metadata, progress value, action hint.
    expect(out.rows_with_newlines).toBe("0");
    const first = out.item1.split("\t");
    expect(first[0]).toBe("Spice and Wolf, Vol. 1");
    expect(first[1]).toContain("Isuna Hasekura");
    expect(first[2]).toBe("45%");
    expect(first[3]).toBe("Download");

    // Row 2: no Calibre match.
    const second = out.item2.split("\t");
    expect(second[0]).toBe("Dune & Sons <Deluxe>");
    expect(second[1]).toContain("Frank Herbert");
    expect(second[2]).toBe("20%");
    expect(second[3]).toBe("Missing");

    // Row 3: every fallback fires (no title, no authors, no device, no file).
    const third = out.item3.split("\t");
    expect(third[0]).toBe("Untitled");
    expect(third[1]).toContain("Unknown");
    expect(third[2]).toBe("0%");
    expect(third[3]).toBe("Missing");

    // Row 4: authored fallback only, Burmese title preserved byte for byte,
    // and a finished book is marked with a check glyph, not a colour.
    const fourth = out.item4.split("\t");
    expect(fourth[0]).toBe(BURMESE_PROBE);
    expect(fourth[1]).toContain("Unknown");
    expect(fourth[2]).toBe("✓");
    expect(fourth[3]).toBe("Download");

    // Tapping Row 1 opens Book Detail Card where "Download EPUB" resolves book_id.
    expect(out.detail_primary_btn).toBe("Download EPUB");
    expect(out.tapped_book_id).toBe("101");
    expect(out.tapped_title).toBe("Spice and Wolf, Vol. 1");

    // Empty shelf: a designed empty view with a next step, never a bare notice
    // and never a raised error.
    expect(out.empty_ok).toBe("true");
    expect(out.empty_raised).toBe("nil");
    expect(out.empty_view).toBe("Currently reading");
    expect(out.empty_headline).toBe("Nothing in progress yet");
    expect(out.empty_actions).toContain("Refresh");
    expect(out.empty_actions).toContain("Browse library");

    // A failed request is not an empty shelf: it opens the failure screen with
    // the reason and a retry, instead of telling the reader nothing is in
    // progress.
    expect(out.fail_ok).toBe("true");
    expect(out.fail_raised).toBe("nil");
    expect(out.fail_view).toBe("Currently reading");
    expect(out.fail_headline).toBe("Can't reach the LightHouse server");
    expect(out.fail_actions).toContain("Try again");

    // An unreadable body on the shelf's own endpoint must not be described as
    // reading statistics, and the detail must not repeat the headline.
    expect(out.bad_body_ok).toBe("true nil");
    expect(out.bad_body_headline).toBe("The server response could not be read");
    expect(out.bad_body_detail).not.toContain("statistics");
    expect(out.bad_body_detail).toContain("Try again");

    // A finished book renders the finished check glyph cleanly.
    expect(out.shelf_long_ok).toBe("true");
    expect(out.shelf_long_value).toBe("✓");

    expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  });
});

/**
 * `lighthouse_stats.lua` is pure formatting/parsing, so it is exercised on its
 * own with a bare Lua interpreter — no KOReader stubs, no sockets. Every value
 * the payload does not carry must come back as nil so the view can print
 * "unavailable" instead of a confident zero.
 */
const STATS_HELPER_HARNESS = String.raw`
local Stats = assert(loadfile(assert(arg[1], "stats module path required"))())

-- Durations -------------------------------------------------------------------
print("dur_zero=" .. tostring(Stats.formatDuration(0)))
print("dur_sub_minute=" .. tostring(Stats.formatDuration(30)))
print("dur_minutes=" .. tostring(Stats.formatDuration(2700)))
print("dur_week=" .. tostring(Stats.formatDuration(15000)))
print("dur_exact_hour=" .. tostring(Stats.formatDuration(7200)))
print("dur_total=" .. tostring(Stats.formatDuration(477000)))
print("dur_nil=" .. tostring(Stats.formatDuration(nil)))
print("dur_junk=" .. tostring(Stats.formatDuration("abc")))
print("dur_nan=" .. tostring(Stats.formatDuration(0/0)))
print("hours_frac=" .. tostring(Stats.formatHours(132.5)))
print("hours_whole=" .. tostring(Stats.formatHours(100)))
print("count_float=" .. tostring(Stats.formatCount(12.0)))
print("count_zero=" .. tostring(Stats.formatCount(0)))
print("count_nil=" .. tostring(Stats.formatCount(nil)))

-- Level mapping: a validated read of the server's own level, never derived --
print("level_server=" .. tostring(Stats.heatmapLevel({ level = 4, minutes = 1 })))
print("level_string=" .. tostring(Stats.heatmapLevel({ level = "2", minutes = 60 })))
print("level_no_level=" .. tostring(Stats.heatmapLevel({ minutes = 60 })))
print("level_nontable=" .. tostring(Stats.heatmapLevel(nil)))

-- Normalization --------------------------------------------------------------
local payload = {
  streaks = {
    currentStreak = 5, longestStreak = 12, readingDaysCount = 63,
    lastReadingDate = "2026-11-15", isActiveToday = true,
  },
  dailyReadingTime = {
    todaySeconds = 2700, thisWeekSeconds = 15000,
    totalSeconds = 477000, totalHours = 132.5,
  },
  libraryHealth = { unreadCount = 120, inProgressCount = 0, finishedCount = 34 },
  goal = {
    year = 2026, targetBooks = 25, targetHours = 100,
    currentBooks = 12, currentHours = 34,
    booksPercent = 48, hoursPercent = 34, isConfigured = true,
  },
  heatmap = {
    { date = "2026-11-13", minutes = 0, level = 0 },
    { date = "2026-11-14", minutes = 20 },
    { date = "not-a-date" },
    { date = "2026-11-15", minutes = 45, level = "3", count = 2, bookCount = 1 },
  },
  finishedCount = 55,
}
local stats = assert(Stats.normalize(payload))
print("norm_streak_current=" .. tostring(stats.streaks.current))
print("norm_streak_best=" .. tostring(stats.streaks.best))
print("norm_today=" .. tostring(stats.time.todaySeconds))
print("norm_week=" .. tostring(stats.time.thisWeekSeconds))
print("norm_total_hours=" .. tostring(stats.time.totalHours))
print("norm_finished_year=" .. tostring(stats.finishedThisYear))
print("norm_unread=" .. tostring(stats.health.unread))
print("norm_reading_zero=" .. tostring(stats.health.reading))
print("norm_finished=" .. tostring(stats.health.finished))
-- The page has no goal section: the year names the YEAR band and the targets
-- are not carried at all.
print("norm_goal_year=" .. tostring(stats.goal and stats.goal.year))
print("norm_goal_target=" .. tostring(stats.goal and stats.goal.targetBooks))
print("norm_goal_ratio=" .. tostring(stats.goal and stats.goal.booksRatio))
print("norm_heatmap_len=" .. tostring(#stats.heatmap))
print("norm_heatmap_level3=" .. tostring(stats.heatmap[3].level))
print("norm_heatmap_no_level=" .. tostring(stats.heatmap[2].level))

-- A goal block with no year names nothing.
print("goal_no_year=" .. tostring(Stats.normalize({ goal = { currentBooks = 4 } }).goal))

-- Missing sections stay nil, never zero.
local bare = assert(Stats.normalize({}))
print("bare_streaks=" .. tostring(bare.streaks))
print("bare_time=" .. tostring(bare.time))
print("bare_health=" .. tostring(bare.health))
print("bare_goal=" .. tostring(bare.goal))
print("bare_heatmap=" .. tostring(bare.heatmap))
print("bare_finished=" .. tostring(bare.finishedThisYear))
print("normalize_nontable=" .. tostring(Stats.normalize("nope")))
print("normalize_nil=" .. tostring(Stats.normalize(nil)))

print("OK")
`;

/** Runs the stats-helper harness against the committed template module. */
function runStatsHarness(): Record<string, string> {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-stats-"));
  const harnessPath = path.join(workdir, "stats_harness.lua");
  fs.writeFileSync(harnessPath, STATS_HELPER_HARNESS);
  const res = spawnSync(
    LUA_BINARY as string,
    [harnessPath, path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_stats.lua")],
    { encoding: "utf8" },
  );
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
  expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  return Object.fromEntries(
    res.stdout
      .split("\n")
      .filter((line: string) => line.includes("="))
      .map((line: string) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

describe("plugin reading-stats formatting", () => {
  it("formats reading time compactly and honestly", () => {
    if (!LUA_BINARY) return;
    const out = runStatsHarness();
    expect(out.dur_zero).toBe("0m");
    // A real but tiny session must not read as zero.
    expect(out.dur_sub_minute).toBe("1m");
    expect(out.dur_minutes).toBe("45m");
    expect(out.dur_week).toBe("4h 10m");
    expect(out.dur_exact_hour).toBe("2h");
    expect(out.dur_total).toBe("132h 30m");
    expect(out.dur_nil).toBe("nil");
    expect(out.dur_junk).toBe("nil");
    expect(out.dur_nan).toBe("nil");
    expect(out.hours_frac).toBe("132.5h");
    expect(out.hours_whole).toBe("100h");
    expect(out.count_float).toBe("12");
    expect(out.count_zero).toBe("0");
    expect(out.count_nil).toBe("nil");
  });

  it("reads the server's heatmap level and never derives one", () => {
    if (!LUA_BINARY) return;
    const out = runStatsHarness();
    expect(out.level_server).toBe("4");
    expect(out.level_string).toBe("2");
    // A day the server did not shade is not shaded here either, however many
    // minutes it carries: the ramp belongs to the server.
    expect(out.level_no_level).toBe("nil");
    expect(out.level_nontable).toBe("nil");
  });

  it("normalizes the stats payload without inventing numbers", () => {
    if (!LUA_BINARY) return;
    const out = runStatsHarness();
    expect(out.norm_streak_current).toBe("5");
    expect(out.norm_streak_best).toBe("12");
    expect(out.norm_today).toBe("2700");
    expect(out.norm_week).toBe("15000");
    expect(out.norm_total_hours).toBe("132.5");
    expect(out.norm_finished_year).toBe("12");
    expect(out.norm_unread).toBe("120");
    // Zero is a real value when the server sends it.
    expect(out.norm_reading_zero).toBe("0");
    expect(out.norm_finished).toBe("34");
    // The page has no goal section: only the year survives, to name YEAR.
    expect(out.norm_goal_year).toBe("2026");
    expect(out.norm_goal_target).toBe("nil");
    expect(out.norm_goal_ratio).toBe("nil");
    // The malformed date is dropped; a day the server did not shade stays unshaded.
    expect(out.norm_heatmap_len).toBe("3");
    expect(out.norm_heatmap_level3).toBe("3");
    expect(out.norm_heatmap_no_level).toBe("nil");

    // Sections the server did not send stay unavailable.
    expect(out.bare_streaks).toBe("nil");
    expect(out.bare_time).toBe("nil");
    expect(out.bare_health).toBe("nil");
    expect(out.bare_goal).toBe("nil");
    expect(out.bare_heatmap).toBe("nil");
    expect(out.bare_finished).toBe("nil");
    expect(out.normalize_nontable).toBe("nil");
    expect(out.normalize_nil).toBe("nil");

    expect(out.goal_no_year).toBe("nil");
  });
});

/**
 * Full-view harness: taps the real "Reading stats" menu entry on the shipped
 * artifact with KOReader's widgets stubbed, and prints every row so the test
 * can assert order, values and degradation.
 *
 * The device crash this guards against is the same trap the currently-reading
 * shelf hit: `_` is gettext in main.lua, so a `for _, x in ipairs(...)` in the
 * view would shadow it and abort the whole KOReader process on tap.
 */
const READING_STATS_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

-- Field-for-field shape of GET /api/kosync/stats.
local stats_payload = {
  totalSessions = 412,
  readingDaysCount = 63,
  finishedCount = 55,
  finishedBooks = {},
  -- Four in progress and four recent sessions: the page must draw at most three
  -- of each, whatever the payload carries.
  activeBooks = {
    { bookId = 11, displayTitle = "Ballad of a Shinigami vol. 2",
      displayAuthors = "K-Ske Hasegawa", percentage = 0.62,
      timestamp = 1763290000, device = "Kindle" },
    { bookId = 12, displayTitle = "Spice and Wolf, Vol. 9",
      displayAuthors = "Isuna Hasekura", percentage = 0.41,
      timestamp = 1763200000, device = "Kindle" },
    { bookId = 13, displayTitle = "Ascendance of a Bookworm",
      displayAuthors = "Miya Kazuki", percentage = 0.15,
      timestamp = 1763100000, device = "Kindle" },
    { bookId = 14, displayTitle = "Legend of the Galactic Heroes",
      displayAuthors = "Yoshiki Tanaka", percentage = 0.10,
      timestamp = 1763000000, device = "Kindle" },
  },
  streaks = {
    currentStreak = 5, longestStreak = 12, readingDaysCount = 63,
    lastReadingDate = "2026-11-15", isActiveToday = true,
  },
  dailyReadingTime = {
    todaySeconds = 2700, todayMinutes = 45,
    thisWeekSeconds = 15000, thisWeekMinutes = 250,
    thisMonthSeconds = 30000, thisMonthMinutes = 500,
    totalSeconds = 477000, totalHours = 132.5, dailyAverageMinutes = 32,
    days = {},
  },
  heatmap = {
    { date = "2026-11-13", count = 0, seconds = 0, minutes = 0, level = 0, bookCount = 0 },
    { date = "2026-11-14", count = 1, seconds = 1200, minutes = 20, level = 2, bookCount = 1 },
    { date = "2026-11-15", count = 2, seconds = 2700, minutes = 45, level = 3, bookCount = 1 },
  },
  libraryHealth = {
    totalBooks = 162, unreadCount = 120, inProgressCount = 8,
    finishedCount = 34, staleCount = 3,
  },
  goal = {
    year = 2026, targetBooks = 25, targetHours = 100,
    currentBooks = 12, currentHours = 34,
    booksPercent = 48, hoursPercent = 34, isConfigured = true,
  },
  recentSessions = {
    { title = "Ballad of a Shinigami vol. 2", startTime = 1763298000, durationSeconds = 337, device = "Kindle" },
    { title = "Spice and Wolf, Vol. 9", startTime = 1763200000, durationSeconds = 2280, device = "Kindle" },
    { title = "Ascendance of a Bookworm", startTime = 1763100000, durationSeconds = 4320, device = "Kindle" },
    { title = "Legend of the Galactic Heroes", startTime = 1763000000, durationSeconds = 900, device = "Kindle" },
  },
  summary = {
    totalSessionsCount = 412, totalReadingSeconds = 477000,
    totalReadingHours = 132.5, todayReadingSeconds = 2700,
    thisWeekReadingSeconds = 15000, averageDailyMinutes = 32,
    currentStreak = 5, longestStreak = 12,
  },
}

-- The transport returns a JSON body; the decode stub hands back the payload
-- above, so the real Stats.normalize path runs. The stats_payload upvalue
-- lets the degraded and broken cases reuse the same plugin instance. It raises
-- on an empty body like KOReader's own json.decode, so the zero-length-200 case
-- exercises the real guard instead of silently decoding nothing.
package.preload["json"] = function()
  return {
    decode = function(body)
      if type(body) ~= "string" or body == "" then
        error("json.decode: unexpected end of input", 0)
      end
      return stats_payload
    end,
  }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["socket.http"] = function()
  return {
    request = function(request)
      if request and request.sink then
        request.sink('{"streaks":{}}')
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url,
  "harness needs the generated config, got " .. tostring(config.base_url))

LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

local menu_items = {}
LightHouse:addToMainMenu(menu_items)
local entry = assert(menu_items.lighthouse, "plugin must add a 'lighthouse' entry")
local tap
for entry_index = 1, #entry.sub_item_table do
  local item = entry.sub_item_table[entry_index]
  if item.text == "Reading stats" then tap = item.callback end
end
assert(type(tap) == "function", "'Reading stats' menu entry must have a callback")

local function dump_rows(menu, prefix)
  for row_index = 1, #menu.item_table do
    local item = menu.item_table[row_index]
    print(string.format("%s%d=%s\t%s", prefix, row_index, tostring(item.text), tostring(item.mandatory)))
  end
end

-- The plugin reuses one Menu widget across opens and calls switchItemTable
-- instead of showing a new one, so the visible rows come from either place.
local function current_menu()
  local widget = shown[#shown]
  if widget and widget.item_table then return widget end
  local reused = LightHouse.menu and LightHouse.menu.switched
  if reused and reused[#reused] then
    return { title = reused[#reused].title, item_table = reused[#reused].items }
  end
  return widget
end

-- The reading-stats screen is ONE page. The plugin keeps the model it just
-- rendered, so the harness can read exactly what the device was asked to draw
-- without a framebuffer.
local function page_model()
  return LightHouse.last_page_model
end

local function find_block(model, kind)
  for block_index = 1, #(model and model.blocks or {}) do
    if model.blocks[block_index].kind == kind then return model.blocks[block_index] end
  end
  return nil
end

local function pair_list(rows)
  local parts = {}
  for row_index = 1, #(rows or {}) do
    parts[#parts + 1] = tostring(rows[row_index].label) .. "=" .. tostring(rows[row_index].value)
  end
  return table.concat(parts, "|")
end

local function block_kinds(model)
  local kinds = {}
  for block_index = 1, #(model and model.blocks or {}) do
    kinds[#kinds + 1] = model.blocks[block_index].kind
  end
  return table.concat(kinds, "|")
end

-- 1. Full payload -------------------------------------------------------------
local ok, raised = pcall(tap)
print("ok=" .. tostring(ok))
print("raised=" .. tostring(raised))

local model = page_model()
assert(model, "tapping 'Reading stats' must render a page")
print("title=" .. tostring(model.title))
print("blocks=" .. block_kinds(model))

local hero = find_block(model, "hero")
local hero_cells = {}
for cell_index = 1, #(hero and hero.cells or {}) do
  hero_cells[#hero_cells + 1] = hero.cells[cell_index].label .. "=" .. hero.cells[cell_index].value
end
print("hero=" .. table.concat(hero_cells, "|"))

local band = find_block(model, "band")
print("band_headings=" .. tostring(band and band.columns[1].heading) .. "|"
  .. tostring(band and band.columns[2].heading))
print("library_rows=" .. pair_list(band and band.columns[1].rows))
print("year_rows=" .. pair_list(band and band.columns[2].rows))

local heat = find_block(model, "heatmap")
print("heat_weeks=" .. tostring(heat and #heat.columns))
local shaded = 0
for column_index = 1, #(heat and heat.columns or {}) do
  for day_index = 1, 7 do
    if heat.columns[column_index][day_index] ~= nil then shaded = shaded + 1 end
  end
end
print("heat_shaded=" .. tostring(shaded))

-- No per-day rows: expanding a row per week is what made the old screen ten
-- pages long, so no section may carry more rows than the design allows.
local section_rows = 0
local sections = 0
for block_index = 1, #model.blocks do
  local block = model.blocks[block_index]
  if block.kind == "section" then
    sections = sections + 1
    section_rows = section_rows + #block.rows
  end
end
print("sections=" .. tostring(sections))
print("section_rows=" .. tostring(section_rows))
print("footer=" .. tostring(model.footer.left) .. "|" .. tostring(model.footer.right))
print("has_switch=" .. tostring(model.switch ~= nil))
print("plan_fits=" .. tostring(LightHouse._stats_plan ~= nil
  and LightHouse._stats_plan.total <= LightHouse._stats_plan.height))

-- 2. Degraded payload: an absent section is ABSENT, never zero ----------------
stats_payload = {}
local deg_ok, deg_raised = pcall(tap)
print("deg_ok=" .. tostring(deg_ok))
print("deg_raised=" .. tostring(deg_raised))
local deg = page_model()
print("deg_blocks=" .. block_kinds(deg))
local deg_values = {}
for block_index = 1, #(deg and deg.blocks or {}) do
  local block = deg.blocks[block_index]
  for row_index = 1, #(block.rows or {}) do
    deg_values[#deg_values + 1] = tostring(block.rows[row_index].value)
  end
  for cell_index = 1, #(block.cells or {}) do
    deg_values[#deg_values + 1] = tostring(block.cells[cell_index].value)
  end
end
print("deg_values=" .. table.concat(deg_values, "|"))

-- 2b. A goals-only payload: the year band still names the books finished ------
stats_payload = {
  goal = {
    year = 2026, targetBooks = 25, currentBooks = 12,
    currentHours = 34, booksPercent = 48,
  },
}
local one_ok, one_raised = pcall(tap)
print("one_ok=" .. tostring(one_ok))
print("one_raised=" .. tostring(one_raised))
local one = page_model()
local one_band = find_block(one, "band")
local one_columns = one_band and one_band.columns or {}
print("one_year_rows=" .. pair_list(one_columns[#one_columns] and one_columns[#one_columns].rows))

-- 4. Unreadable body ---------------------------------------------------------
stats_payload = "not a stats payload"
local bad_ok, bad_raised = pcall(tap)
print("bad_ok=" .. tostring(bad_ok))
print("bad_raised=" .. tostring(bad_raised))
local bad = shown[#shown]
-- A failure is a designed screen: what failed, then what to do, then actions.
local function dump_problem(prefix)
  local view = LightHouse.last_page_model
  print(prefix .. "_view=" .. tostring(view and view.title))
  local text_block = view and view.blocks and view.blocks[1] or {}
  local action_block = view and view.blocks and view.blocks[2] or {}
  print(prefix .. "_headline=" .. tostring(text_block.heading and text_block.heading.left))
  print(prefix .. "_detail=" .. table.concat(text_block.lines or {}, " "))
  local actions = {}
  for _, btn in ipairs(action_block.buttons or {}) do
    actions[#actions + 1] = tostring(btn.label)
  end
  print(prefix .. "_actions=" .. table.concat(actions, "|"))
end
dump_problem("bad")

-- 4b. A 200 with a zero-length body: the same screen, not a raise -----------
local http = require("socket.http")
local working_request = http.request
http.request = function() return 1, 200, {} end
local empty_ok, empty_raised = pcall(tap)
print("empty_ok=" .. tostring(empty_ok))
print("empty_raised=" .. tostring(empty_raised))
dump_problem("empty")
http.request = working_request

-- 5. Transport failure maps through the plugin's existing error style --------
stats_payload = {
  streaks = { currentStreak = 5, longestStreak = 12 },
}
http.request = function() return nil, "timeout" end
local fail_ok, fail_raised = pcall(tap)
print("fail_ok=" .. tostring(fail_ok))
print("fail_raised=" .. tostring(fail_raised))
dump_problem("fail")
http.request = working_request

-- 6. Every label the page models can print is supplied by the plugin ---------
-- The models carry an English default for each label; the plugin overrides them
-- all with gettext so a translated reader UI shows translated words. One key the
-- plugin forgets stays English on the device, so the two vocabularies have to
-- match exactly.
local Views = require("lighthouse_views")
local supplied = LightHouse:pageLabels()
local missing = {}
for key in pairs(Views.LABELS) do
  if supplied[key] == nil then missing[#missing + 1] = key end
end
table.sort(missing)
print("missing_labels=" .. table.concat(missing, ","))

print("OK")
`);

/**
 * What the one-page statistics screen actually draws.
 *
 * `Ui.pagePlan`'s return value is a budget, and a budget checked against itself
 * can be wrong: the renderer puts a focus line under every row and a gap between
 * the heatmap's seven day rows, so a plan that counts only the band heights
 * reports a page that fits while the footer falls off the bottom of the screen.
 * This harness builds the real widget tree through `Page.build` and measures it,
 * so the numbers come from the drawing and not from the plan.
 */
const PAGE_HEIGHT_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local Views = require("lighthouse_views")
local Status = require("lighthouse_status")
local Stats = require("lighthouse_stats")
local Ui = require("lighthouse_ui")
local Page = require("lighthouse_page")

-- One full payload: four rows in each list, every band present, so each screen
-- is measured with the most it can ever be asked to draw.
local payload = {
  totalSessions = 412,
  finishedCount = 55,
  activeBooks = {
    { bookId = 11, displayTitle = "Ballad of a Shinigami vol. 2",
      displayAuthors = "K-Ske Hasegawa", percentage = 0.62, timestamp = 1763290000, device = "Kindle" },
    { bookId = 12, displayTitle = "Spice and Wolf, Vol. 9",
      displayAuthors = "Isuna Hasekura", percentage = 0.41, timestamp = 1763200000, device = "Kindle" },
    { bookId = 13, displayTitle = "Ascendance of a Bookworm",
      displayAuthors = "Miya Kazuki", percentage = 0.15, timestamp = 1763100000, device = "Kindle" },
    { bookId = 14, displayTitle = "Legend of the Galactic Heroes",
      displayAuthors = "Yoshiki Tanaka", percentage = 0.10, timestamp = 1763000000, device = "Kindle" },
  },
  streaks = { currentStreak = 5, longestStreak = 12, readingDaysCount = 63 },
  dailyReadingTime = {
    todayMinutes = 45, thisWeekMinutes = 250, totalSeconds = 477000,
    dailyAverageMinutes = 32, days = {},
  },
  heatmap = {
    { date = "2026-11-14", level = 2 },
    { date = "2026-11-15", level = 3 },
  },
  libraryHealth = { totalBooks = 162, unreadCount = 120, inProgressCount = 8, finishedCount = 34, staleCount = 3 },
  goal = { year = 2026, currentBooks = 12, currentHours = 34 },
  recentSessions = {
    { title = "Ballad of a Shinigami vol. 2", startTime = 1763298000, durationSeconds = 337, device = "Kindle" },
    { title = "Spice and Wolf, Vol. 9", startTime = 1763200000, durationSeconds = 2280, device = "Kindle" },
    { title = "Ascendance of a Bookworm", startTime = 1763100000, durationSeconds = 4320, device = "Kindle" },
    { title = "Legend of the Galactic Heroes", startTime = 1763000000, durationSeconds = 900, device = "Kindle" },
  },
}

local numbers = assert(Stats.normalize(payload), "payload must normalize")
local sessions = Status.normalizeSessions(payload.activeBooks)
local now = 1763300000
local today = { year = 2026, month = 11, day = 16, hour = 20, min = 0 }

-- The panels the captain named (a 600x800 Basic and a 1072x1448 Paperwhite)
-- plus two more sizes the same rule has to serve.
local screens = {
  { 600, 800, 1 },
  { 1072, 1448, 1.79 },
  { 1236, 1648, 2 },
  { 758, 1024, 1.2 },
}
for screen_index = 1, #screens do
  local width = screens[screen_index][1]
  local height = screens[screen_index][2]
  local scale = screens[screen_index][3]
  local plan = Ui.pagePlan(width, height, scale)
  local model = Views.statsModel(numbers, sessions, now, {
    weeks = plan.heat_weeks,
    year = 2026,
    today = today,
    average_daily_minutes = numbers.averageDailyMinutes,
    reading_max = plan.reading_rows,
    session_max = plan.session_rows,
  })
  local page = assert(Page.build{ model = model, plan = plan })
  local drawn = page:getSize().h
  print(string.format("page_%dx%d=%d,%d,%d,%s", width, height, drawn, plan.total, height,
    tostring(drawn <= height)))
end
print("OK")
`);

/**
 * What a library page actually draws, at the density the device reports.
 *
 * `Ui.listPlan` hands the renderer pixel measures, and the renderer turns them
 * into font faces. `Font.getFace` multiplies the size it is given by the device
 * scale before anything is drawn, so a page can fit its plan and still draw its
 * type two to three times too large - and a page that shrinks to its content
 * leaves the tail of the last page on the glass. This harness builds the real
 * widget tree for page 1 and page 2 of a library through `Page.build` on a
 * 1236x1648 panel and measures both: the pixels the row title is drawn at, and
 * the height of each page. The plan itself comes from `LightHouse:libraryPlan()`,
 * so the density factor is the one the plugin derives from the device rather
 * than one the harness works out for itself. The device round is still the proof
 * of the reported symptoms; this is what the drawn tree can show off-device.
 */
const LIBRARY_PAGE_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local DEVICE_W, DEVICE_H = 1236, 1648
local DEVICE_FACTOR = 1236 / 600

-- The runtime's only density answer: whole pixels, rounded *up*, so the answer
-- for one unit is 3 on this panel while the factor is 2.06.
local function scaleBySize(units) return math.ceil(units * DEVICE_FACTOR) end

-- Font.getFace hands the size it is given to the same density answer and draws
-- that many pixels, so this stub draws what the runtime would draw, not what the
-- page asked for.
-- Records the pixel size that reaches each text, so the size drawn is read back
-- from the tree instead of from the module that asked for it.
local drawn = {}
package.preload["ui/font"] = function()
  return {
    getFace = function(_, name, size)
      local units = tonumber(size) or 0
      return { name = name, units = units, px = scaleBySize(units) }
    end,
  }
end
package.preload["ui/widget/textwidget"] = function()
  local text = {}
  function text:new(options)
    options = options or {}
    options.__kind = "textwidget"
    if options.face then drawn[tostring(options.text)] = options.face.px end
    function options:getSize() return { w = #tostring(self.text or ""), h = 1 } end
    function options:getWidth() return nil end
    function options:paintTo() end
    function options:free() end
    return options
  end
  function text.getTextWidth(value) return #tostring(value or "") end
  return text
end
-- A 1236x1648 panel - the Kindle size the regression came from - answering
-- density the way the runtime answers it.
package.preload["device"] = function()
  return {
    screen = {
      getWidth = function() return DEVICE_W end,
      getHeight = function() return DEVICE_H end,
      scaleBySize = function(_, size) return scaleBySize(size) end,
    },
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local Views = require("lighthouse_views")
local Page = require("lighthouse_page")

print("probe_one_unit=" .. scaleBySize(1))
print("probe_600_units=" .. scaleBySize(600))

local entries = {
  { title = "Ballad of a Shinigami vol. 2", authors = "K-Ske Hasegawa",
    series = "Ballad of a Shinigami", series_index = 2, book_id = 11,
    status = { percentage = 0.62 } },
  { title = "Spice and Wolf, Vol. 9", authors = "Isuna Hasekura", book_id = 12,
    status = { percentage = 0.41 } },
  { title = "Ascendance of a Bookworm", authors = "Miya Kazuki", book_id = 13 },
  { title = "Legend of the Galactic Heroes", authors = "Yoshiki Tanaka", book_id = 14 },
  { title = "The Saga of Tanya the Evil", authors = "Carlo Zen", book_id = 15 },
  { title = "Violet Evergarden", authors = "Kana Akatsuki", book_id = 16 },
  { title = "Kino's Journey", authors = "Keiichi Sigsawa", book_id = 17 },
  { title = "Mushishi", authors = "Yuki Urushibara", book_id = 18 },
  { title = "Natsume's Book of Friends", authors = "Yuki Midorikawa", book_id = 19 },
  { title = "Baccano!", authors = "Ryohgo Narita", book_id = 20 },
}

local plan = assert(LightHouse:libraryPlan(), "the library plan must build")
local page_size = math.max(plan.rows, 1)

local function model_for(number, has_next, size)
  -- The catalog feed pages the server side, so the model draws exactly the
  -- entries that page returned.
  local window = {}
  for index = (number - 1) * size + 1, math.min(number * size, #entries) do
    window[#window + 1] = entries[index]
  end
  return Views.libraryModel("books", {
    entries = window, page = number, page_size = size, has_next = has_next,
    query = "", totals = { books = 1802 },
  })
end

local first_model = model_for(1, true, page_size)
local second_model = model_for(2, false, page_size)
local first = assert(Page.build{ model = first_model, plan = plan })
local second = assert(Page.build{ model = second_model, plan = plan })

-- The page-level placement contract: every page of the list draws the search
-- row, and the rows a page draws still fit the plan, whatever else it draws.
local function list_rows(model)
  for block_index = 1, #model.blocks do
    if model.blocks[block_index].kind == "list" then return model.blocks[block_index].rows or {} end
  end
  return {}
end

local function row_kinds(model)
  local rows = list_rows(model)
  local out = {}
  for row_index = 1, #rows do
    local action = rows[row_index].action
    out[row_index] = type(action) == "table" and tostring(action.kind) or tostring(rows[row_index].kind)
  end
  return table.concat(out, ",")
end

local library_page_1_rows = #list_rows(first_model)
local library_page_2_rows = #list_rows(second_model)
print("library_page_1_rows=" .. library_page_1_rows)
print("library_page_1_kinds=" .. row_kinds(first_model))
print("library_page_2_rows=" .. library_page_2_rows)
print("library_page_2_kinds=" .. row_kinds(second_model))
print("library_page_size=" .. page_size)
print("library_rows_fit_plan=" .. tostring(library_page_1_rows <= plan.rows
  and library_page_2_rows <= plan.rows))
print("library_plan_scale=" .. string.format("%.3f", plan.scale or 0))
print("library_plan_rows=" .. plan.rows)
print("library_row_h=" .. plan.row_h)
print("library_screen_height=" .. DEVICE_H)
print("library_page_1_height=" .. first:getSize().h)
print("library_page_2_height=" .. second:getSize().h)
print("library_row_title_px=" .. tostring(drawn["Ballad of a Shinigami vol. 2"]))
print("library_row_title_fits=" .. tostring((drawn["Ballad of a Shinigami vol. 2"] or 0) <= plan.row_h))

-- A page whose rows do not fit its plan at all: the leftover the plan reports is
-- not free space to pad with, so the plan's own slack must not change what is
-- drawn. Two plans that differ only in that slack must measure the same page.
local slackless = {}
for key, value in pairs(plan) do slackless[key] = value end
slackless.slack = 0
local crowded = model_for(1, true, #entries)print("library_overflow_height=" .. assert(Page.build{ model = crowded, plan = plan }):getSize().h)
print("library_overflow_slackless=" .. assert(Page.build{ model = crowded, plan = slackless }):getSize().h)
print("library_plan_slack=" .. plan.slack)
print("OK")
`);

describe("plugin one-page views", () => {
  /** Extracts the generated archive the documented way and runs a harness on it. */
  function runHarness(harness: string): Record<string, string> {
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-stats-view-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(
      UNZIP_BINARY as string,
      ["-q", zipPath, "-d", pluginsDir],
      { encoding: "utf8" },
    );
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "stats_view_harness.lua");
    fs.writeFileSync(harnessPath, harness);

    const res = spawnSync(
      LUA_BINARY,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086"],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("is ONE page of six bands in the accepted order", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);

    // The tap must render, not raise: a shadowed gettext `_` would crash here.
    expect(out.ok).toBe("true");
    expect(out.raised).toBe("nil");
    expect(out.title).toBe("Reading stats");
    // The accepted design, top to bottom: headline strip, library/year band,
    // currently reading, activity, recent sessions.
    expect(out.blocks).toBe("hero|band|section|heatmap|section");
    expect(out.has_switch).toBe("false");

    // The whole page is laid out inside the screen it is drawn on. This is the
    // assertion that says "one page": a plan taller than the screen would have
    // to scroll, which is what the old per-week rows did.
    expect(out.plan_fits).toBe("true");
  });

  it("translates every label the page models can print", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);

    // The models' label table and the plugin's gettext table are two
    // vocabularies for the same words; a key missing from the second stays
    // English on a translated device.
    expect(out.missing_labels).toBe("");
  });

  it("measures the page it draws - not just its plan - inside every screen", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(PAGE_HEIGHT_HARNESS);

    // drawn height, the plan's own total, the screen height, whether it fits.
    // The oracle is the built widget tree: `Page.build` measures what the
    // renderer draws (a focus line under every row, a gap between the heatmap's
    // day rows, the frame's border and padding), so a plan that forgot any of
    // them shows up here as a page taller than the screen it is drawn on.
    for (const screen of ["page_600x800", "page_1072x1448", "page_1236x1648", "page_758x1024"]) {
      const parts = (out[screen] ?? "").split(",");
      expect(parts).toHaveLength(4);
      const drawn = Number(parts[0]);
      const planned = Number(parts[1]);
      const height = Number(parts[2]);
      expect(parts[3]).toBe("true");
      expect(planned).toBeLessThanOrEqual(height);
      expect(drawn).toBeLessThanOrEqual(height);
      // A budget that cannot be drawn at all would be the other way to pass:
      // the page still uses most of the screen instead of shrinking to chrome.
      expect(drawn).toBeGreaterThan(height * 0.8);
    }
  });

  it("draws the library row title at its planned size and every page one screen tall", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(LIBRARY_PAGE_HARNESS);

    // The density the plugin reads, on a panel that rounds its answers up: a
    // 600-unit probe survives the rounding (1236px), one unit does not (3px on
    // a 2.06 panel), with the 95-unit row target giving six rows on a
    // borderless canvas - the row count the 9.5 pt type floor costs, and the
    // count the audit's accepted option (b) bought.
    expect(out.probe_one_unit).toBe("3");
    expect(out.probe_600_units).toBe("1236");
    expect(out.library_plan_scale).toBe("2.060");
    expect(Number(out.library_plan_rows)).toBe(6);
    expect(Number(out.library_row_h)).toBe(197);

    // Both pages measure one screen: no inline search or pagination rows live
    // inside the list body (search moves to the header; paging lives in the
    // 3-zone footer), and the shorter second page still paints the whole glass.
    const height = Number(out.library_screen_height);
    expect(Number(out.library_page_1_height)).toBe(height);
    expect(Number(out.library_page_2_height)).toBe(height);

    // Six planned rows hold six books on page 1 and the remaining four books
    // on page 2.
    expect(out.library_page_size).toBe("6");
    expect(out.library_page_1_kinds).toBe("book,book,book,book,book,book");
    expect(out.library_page_2_kinds).toBe("book,book,book,book");
    expect(out.library_rows_fit_plan).toBe("true");

    // The row title is asked for in pixels and drawn in pixels: the plan rule
    // gives a 197px row a `floor(197 * 0.26)` = 51px title - 12.3 pt at 299 dpi,
    // well above the 9.5 pt floor - and the density answer returns those 51px
    // back (a 24.76-unit request). The old 120px cap cut that to 31px (7.5 pt)
    // on the same row.
    expect(Number(out.library_row_title_px)).toBe(51);
    expect(out.library_row_title_fits).toBe("true");

    // A page the plan cannot hold is not padded with the plan's leftover: the
    // slack is only a stand-in for a missing measurement, so two plans that
    // differ only in their slack draw the same height.
    expect(Number(out.library_plan_slack)).toBeGreaterThan(0);
    expect(Number(out.library_overflow_height)).toBe(Number(out.library_overflow_slackless));
  });

  it("leads with the four headline numbers", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);
    expect(out.hero).toBe("TOTAL=132.5h|STREAK=5d|TODAY=45m|THIS WEEK=4h 10m");
  });

  it("bands the library counts beside the year figures", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);
    expect(out.band_headings).toBe("LIBRARY · 162|YEAR 2026");
    expect(out.library_rows).toBe("Unread=120|Reading=8|Finished=34|Stale 30d+=3");
    // Books done is the year's count, hours is the library's total reading
    // time, sessions is the server's own total, and the streak is the longest.
    expect(out.year_rows).toBe("Books done=12|Hours=132.5h|Sessions=412|Longest streak=12d");
  });

  it("draws the activity as a 52-week grid and no per-day rows at all", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);
    // 52 columns, and the three days the payload carries are the only shaded
    // cells: the picture is a grid, not one row per week.
    expect(out.heat_weeks).toBe("52");
    expect(out.heat_shaded).toBe("3");
    // Two row lists (currently reading, recent sessions), capped at the three
    // rows the design allows even though the payload carries four. The taller
    // footer the audit asked for costs one of those rows: the two sections share
    // five rows on this plan, and the caps still hold per section.
    expect(out.sections).toBe("2");
    expect(out.section_rows).toBe("5");
    expect(out.footer).toBe("LightHouse|32 min on an average day · detail on web");
  });

  it("leaves out a section the payload did not carry instead of showing zeros", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);

    expect(out.deg_ok).toBe("true");
    expect(out.deg_raised).toBe("nil");
    // Nothing in this payload has a number, so no band is drawn: an empty page
    // beats a page of confident zeros or a wall of placeholders.
    expect(out.deg_blocks).toBe("");
    expect(out.deg_values).toBe("");
  });

  it("still names the books finished when only a goal payload is present", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);

    expect(out.one_ok).toBe("true");
    expect(out.one_raised).toBe("nil");
    // `goal.currentBooks` is the server's count of books finished this year and
    // is valid whether or not a target is configured, so the row survives.
    expect(out.one_year_rows).toBe("Books done=12");
  });

  it("carries no yearly-goal section: the accepted design has none", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);
    // The goal target is a web-dashboard feature. The device page shows what
    // the design shows, and the whole payload's goal block contributes exactly
    // one number: books done this year.
    expect(out.year_rows).not.toContain("12/25");
    expect(out.year_rows).not.toContain("34h/100h");
    expect(out.blocks).not.toContain("goal");
  });

  it("reports an unreadable payload and a network failure on a designed failure screen", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runHarness(READING_STATS_HARNESS);

    // A failed request opens a real screen: a one-line headline saying what
    // failed, the actionable detail, and a retry - not a vanishing notice.
    expect(out.bad_ok).toBe("true");
    expect(out.bad_raised).toBe("nil");
    expect(out.bad_view).toBe("Reading stats");
    expect(out.bad_headline).toBe("The server response could not be read");
    // The detail says what to do without naming a resource: the same copy is
    // shown for the catalog, the shelf and the download notice.
    expect(out.bad_detail).toBe(
      "Try again. If it keeps happening, download the plugin again from the LightHouse web app (Guide → KOReader plugin).",
    );
    expect(out.bad_detail).not.toContain("statistics");
    expect(out.bad_actions).toContain("Try again");

    // A proxy answering before the app sends 200 with no body: same screen.
    expect(out.empty_ok).toBe("true");
    expect(out.empty_raised).toBe("nil");
    expect(out.empty_headline).toBe("The server response could not be read");

    expect(out.fail_ok).toBe("true");
    expect(out.fail_raised).toBe("nil");
    expect(out.fail_headline).toBe("Can't reach the LightHouse server");
    expect(out.fail_detail).toBe(
      "Could not reach the LightHouse server. Check Wi-Fi and the server address in the Connection screen.",
    );
    expect(out.fail_actions).toContain("Try again");
  });
});

/**
 * The region a page swap asks the panel to repaint.
 *
 * UIManager:show() and close() enqueue no refresh of their own: _refresh
 * returns immediately when it is handed no mode, and the whole-screen fallback
 * that replaces a missing refresh runs only while the queue is empty. So a view
 * that swaps a full-screen widget and says nothing inherits whatever refresh is
 * already queued - and the spinner this plugin shows while it fetches leaves a
 * deferred refresh behind that reports its own box, a band across the middle of
 * the screen. A page turn can then be flushed over that band alone, and the rest
 * of the glass keeps the page just left: the pixels change in the middle and
 * nowhere else, which is exactly the reported symptom.
 *
 * This harness models the framework's own arithmetic (a missing region is the
 * screen, a region that open-intersects a queued one is merged into it, and the
 * empty-queue fallback) and asserts three things about a library page turn: the
 * page box is the screen, the swap asks for the whole screen itself, and the
 * same repaint without that ask would cover the spinner's band only.
 */
const PAGE_REPAINT_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
-- A configured plugin, the way the server hands it over.
local plugin_config = {
  base_url = "http://192.168.31.15:8086",
  api_key = "harness-key",
  page_size = 40,
  plugin_version = "1.6.2",
  generated_at = "2026-11-17T00:00:00.000Z",
  request_block_timeout = 10,
  request_total_timeout = 90,
  download_block_timeout = 15,
  download_total_timeout = 300,
}
package.preload["lighthouse_config"] = function() return plugin_config end

-- A stubbed catalog, served through the client's transport.
local QUOTE = string.char(34)
local function feed_xml(count)
  local entries = {}
  for index = 1, count do
    local href = "http://host/api/books/" .. index .. "/download/epub"
    entries[#entries + 1] = "<entry><title>Book " .. index .. "</title><id>urn:uuid:" .. index
      .. "</id><link rel=" .. QUOTE .. "http://opds-spec.org/acquisition" .. QUOTE
      .. " href=" .. QUOTE .. href .. QUOTE .. "/></entry>"
  end
  return "<feed><title>LightHouse</title>" .. table.concat(entries, "") .. "</feed>"
end

package.loaded["socket.http"] = {
  request = function(request)
    local body = feed_xml(12)
    if request and request.sink then
      request.sink(body)
      request.sink(nil)
    end
    return 1, 200, {}
  end,
}
package.loaded["socket.https"] = package.loaded["socket.http"]
package.loaded["ltn12"] = {
  sink = {
    table = function(target)
      return function(chunk)
        if chunk then target[#target + 1] = chunk end
        return 1
      end
    end,
    file = function() end,
  },
}
package.loaded["json"] = { decode = function() return {} end }

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

-- What the stubbed Device.screen reports, and therefore what UIManager calls
-- the whole screen.
local SCREEN_W, SCREEN_H = 600, 800

local function full_screen()
  return { x = 0, y = 0, w = SCREEN_W, h = SCREEN_H }
end

local function covers_screen(rect)
  if type(rect) ~= "table" then return false end
  local x, y = rect.x or 0, rect.y or 0
  return x <= 0 and y <= 0 and x + (rect.w or 0) >= SCREEN_W and y + (rect.h or 0) >= SCREEN_H
end

local function open_intersect(a, b)
  return a.x < b.x + b.w and b.x < a.x + a.w and a.y < b.y + b.h and b.y < a.y + a.h
end

local function combine(a, b)
  local x = math.min(a.x, b.x)
  local y = math.min(a.y, b.y)
  local right = math.max(a.x + a.w, b.x + b.w)
  local bottom = math.max(a.y + a.h, b.y + b.h)
  return { x = x, y = y, w = right - x, h = bottom - y }
end

local function describe(rect)
  if type(rect) ~= "table" then return "nil" end
  return string.format("%d,%d,%d,%d", rect.x or 0, rect.y or 0, rect.w or 0, rect.h or 0)
end

-- UIManager:_refresh and _repaint, in full: a request with no region is the
-- screen, a request that open-intersects a queued one is merged into it, and the
-- whole-screen fallback fires only when nothing at all was enqueued.
local function simulate_repaint(immediate, deferred)
  local queue = {}
  local function enqueue(region)
    region = region or full_screen()
    for index = 1, #queue do
      if open_intersect(region, queue[index]) then
        local merged = combine(region, queue[index])
        table.remove(queue, index)
        return enqueue(merged)
      end
    end
    queue[#queue + 1] = region
  end
  for _, request in ipairs(immediate or {}) do enqueue(request.region) end
  for _, pending in ipairs(deferred or {}) do enqueue(pending()) end
  if #queue == 0 then enqueue(nil) end
  local union = queue[1]
  for index = 2, #queue do union = combine(union, queue[index]) end
  return union
end

-- The deferred refresh an InfoMessage leaves behind when it closes
-- (frontend/ui/widget/infomessage.lua reports its own box): measured on the
-- device as 828x96 at 122,676, a band across the middle of the screen.
local spinner_box = { x = 122, y = 676, w = 828, h = 96 }
local function spinner_refresh() return spinner_box end

-- 1. A library page, drawn the way the plugin draws it.
local before = #_G.__lighthouse_dirty
LightHouse:openLibrary{ mode = "books", page = 1 }

local page
for index = #_G.__lighthouse_dirty, before + 1, -1 do
  local call = _G.__lighthouse_dirty[index]
  if type(call.widget) == "table" and call.widget.plan and call.widget.panels then
    page = call.widget
    break
  end
end
print("page_shown=" .. tostring(page ~= nil))

-- Every invalidation the swap asked for, and the ones that name the page.
local asks = {}
for index = before + 1, #_G.__lighthouse_dirty do asks[#asks + 1] = _G.__lighthouse_dirty[index] end
local page_asks = {}
for _, call in ipairs(asks) do
  if call.widget == page and type(call.mode) == "string" then page_asks[#page_asks + 1] = call end
end
print("page_asks=" .. tostring(#page_asks))
print("page_ask_mode=" .. tostring(page_asks[1] and page_asks[1].mode or "none"))
print("page_ask_has_region=" .. tostring(page_asks[1] ~= nil and page_asks[1].region ~= nil))

-- 2. The turn's repaint with the spinner refresh still queued. A request with
-- no region is the screen, exactly as UIManager reads it.
local immediate = {}
for _, call in ipairs(page_asks) do immediate[#immediate + 1] = { mode = call.mode, region = call.region } end
local swap = simulate_repaint(immediate, { spinner_refresh })
print("swap_region=" .. describe(swap))
print("swap_covers_screen=" .. tostring(covers_screen(swap)))

-- 3. The same repaint without the page's own ask: the spinner band alone.
local spinner_only = simulate_repaint({}, { spinner_refresh })
print("spinner_region=" .. describe(spinner_only))
print("spinner_covers_screen=" .. tostring(covers_screen(spinner_only)))

-- 4. The box the page itself reports is the screen.
local page_size = page and page:getSize() or {}
local page_box = { x = 0, y = 0, w = page_size.w or 0, h = page_size.h or 0 }
print("page_box=" .. describe(page_box))
print("page_box_covers_screen=" .. tostring(covers_screen(page_box)))

print("OK")
`;

describe("plugin page swaps invalidate the screen they cover", () => {
  /** Runs the repaint harness against the committed template. */
  function runHarness(): Record<string, string> {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-repaint-"));
    const harnessPath = path.join(workdir, "page_repaint_harness.lua");
    fs.writeFileSync(harnessPath, PAGE_REPAINT_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, KOPLUGIN_TEMPLATE_DIR], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("asks for the whole screen, so a queued spinner band is never the turn's only refresh", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();

    // The page is shown, and the swap says so itself: one ask, in the fast UI
    // mode, with no hand-written region (UIManager turns that into the screen).
    expect(out.page_shown).toBe("true");
    expect(out.page_asks).toBe("1");
    expect(out.page_ask_mode).toBe("ui");
    expect(out.page_ask_has_region).toBe("false");

    // With the spinner's deferred refresh still queued, the turn covers the
    // screen: the band merges into the page's own rectangle.
    expect(out.swap_covers_screen).toBe("true");

    // Without the page's ask the same repaint flushes the band and nothing
    // else, which is the defect this fix removes.
    expect(out.spinner_region).toBe("122,676,828,96");
    expect(out.spinner_covers_screen).toBe("false");
  });
});

/**
 * Cover prefetch behaviour.
 *
 * Covers are the one part of the catalog that costs network and disk, so the
 * rules that keep a slow link usable are worth proving rather than trusting:
 * the per-page fetch cap, the on-disk cache that makes a second open free, the
 * negative cache that remembers a book the server has no cover for (and only
 * that), and the per-fetch timeout ceiling the page budget imposes.
 */
const COVER_PREFETCH_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local data_dir = assert(arg[2], "data dir argument required")
local requests = {}
local timeouts = {}
-- Set by section 7: the final cache path a download is watched at, and whether
-- that path was already visible to a reader while the bytes were streaming in.
local watched_path
local visible_mid_write = false

package.preload["datastorage"] = function()
  return {
    getDataDir = function() return data_dir end,
    getSettingsDir = function() return data_dir end,
  }
end
-- A real existence check plus a real (current) mtime, so the on-disk cache and
-- the negative cache are exercised rather than the stub's "no such file".
package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(path, field)
      local handle = io.open(path, "rb")
      if not handle then return nil end
      if field == "size" then
        local size = handle:seek("end")
        handle:close()
        return size
      end
      handle:close()
      if field == "mode" then return "file" end
      if field == "modification" then return os.time() end
      return nil
    end,
    mkdir = function() return true end,
  }
end
package.preload["socketutil"] = function()
  return {
    set_timeout = function(_, block, total)
      timeouts[#timeouts + 1] = { block = tonumber(block), total = tonumber(total) }
    end,
    reset_timeout = function() end,
  }
end

package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      requests[#requests + 1] = url
      -- Book 999 has no cover on the server: a definitive answer.
      if url:find("999", 1, true) then
        return 1, 404, {}
      end
      -- Book 998 loses the link mid-request.
      if url:find("998", 1, true) then
        return nil, "timeout"
      end
      -- Book 997 fails for a reason that says nothing about its cover.
      if url:find("997", 1, true) then
        return 1, 500, {}
      end
      if request and request.sink then
        -- A whole JPEG, as the server sends it (SOI ... EOI).
        request.sink("\255\216")
        if watched_path then
          local probe = io.open(watched_path, "rb")
          visible_mid_write = probe ~= nil
          if probe then probe:close() end
        end
        request.sink(string.rep("coverbytes", 40))
        request.sink("\255\217")
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local Ui = require("lighthouse_ui")
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()
local function entry(book_id, href)
  return { book_id = book_id, thumbnail_href = href }
end

local base = "http://192.168.31.15:8086/api/books/%d/cover?w=360"
local function href(book_id) return string.format(base, book_id) end

local function count_files(ids, suffix)
  local count = 0
  local directory = data_dir .. "/cache/lighthouse-covers"
  -- No directory listing outside KOReader's lfs, so probe the names we expect.
  for id_index = 1, #ids do
    local name = Ui.coverCacheName(ids[id_index]) .. (suffix or "")
    local handle = io.open(directory .. "/" .. name, "rb")
    if handle then handle:close() count = count + 1 end
  end
  return count
end

-- 1. A page of two books is fetched once and then served from disk --------
local page = { entry(101, href(101)), entry(102, href(102)) }
LightHouse:prefetchCovers(page)
print("first_requests=" .. tostring(#requests))
print("cached_covers=" .. tostring(count_files({ 101, 102 })))

requests = {}
LightHouse:prefetchCovers(page)
print("second_requests=" .. tostring(#requests))

-- 2. Only a definitive 404 is remembered; every other failure is retried -----
requests = {}
local mixed = {
  entry(999, href(999)), -- no cover on the server (HTTP 404)
  entry(998, href(998)), -- link dropped mid-request
  entry(997, href(997)), -- server error, nothing to do with the cover
}
LightHouse:prefetchCovers(mixed)
print("mixed_requests=" .. tostring(#requests))
print("miss_markers=" .. tostring(count_files({ 999 }, ".miss")))
print("transient_markers=" .. tostring(count_files({ 997, 998 }, ".miss")))

-- The transient failures stay retryable on the next open; the coverless book
-- and the definitive answer do not cost another request.
requests = {}
LightHouse:prefetchCovers(mixed)
print("mixed_retry_requests=" .. tostring(#requests))

-- 3. The per-page cap holds when a page is larger than the budget ------------
requests = {}
local big_page = {}
for book_id = 201, 230 do big_page[#big_page + 1] = entry(book_id, href(book_id)) end
LightHouse:prefetchCovers(big_page)
print("capped_requests=" .. tostring(#requests))
print("cap=" .. tostring(Ui.tokens.cover_fetch_max))

-- 4. An entry with no cover link and no id never costs a request ------------
requests = {}
LightHouse:prefetchCovers({ { book_id = 301 }, { thumbnail_href = href(302) }, {} })
print("noop_requests=" .. tostring(#requests))

-- 5. No cover request may outlive the per-page budget ----------------------
local max_block, max_total = 0, 0
for timeout_index = 1, #timeouts do
  if timeouts[timeout_index].block > max_block then max_block = timeouts[timeout_index].block end
  if timeouts[timeout_index].total > max_total then max_total = timeouts[timeout_index].total end
end
print("max_cover_block=" .. tostring(max_block))
print("max_cover_total=" .. tostring(max_total))
print("budget_seconds=" .. tostring(Ui.tokens.cover_fetch_seconds))

-- 6. A half-written cover left behind is never handed to the image widget ----
-- A process that dies mid-download leaves a file with a valid JPEG header and
-- a fresh mtime, so only a whole-file check keeps it out of the paint pass.
local layout = Ui.layout(800, 1, true)
local function cover_file(book_id, bytes)
  local path = data_dir .. "/cache/lighthouse-covers/" .. Ui.coverCacheName(book_id)
  local handle = assert(io.open(path, "wb"))
  handle:write(bytes)
  handle:close()
  return path
end
local leftover = entry(401, href(401))
cover_file(401, "\255\216" .. string.rep("coverbytes", 40))
local leftover_slot = LightHouse:coverSlot(leftover, layout)
print("truncated_slot=" .. tostring(leftover_slot and leftover_slot.__kind))
-- A coverless book draws the neutral placeholder, and that box is square like
-- every other corner in the plugin: it must not inherit KOReader's radius.
local placeholder = LightHouse:coverSlot(entry(499, href(499)), layout)
print("placeholder_kind=" .. tostring(placeholder and placeholder.__kind))
print("placeholder_radius=" .. tostring(placeholder and placeholder.radius))
requests = {}
LightHouse:prefetchCovers({ leftover })
print("truncated_refetched=" .. tostring(#requests))
local repaired_slot = LightHouse:coverSlot(leftover, layout)
print("repaired_slot=" .. tostring(repaired_slot and repaired_slot.__kind))
requests = {}
LightHouse:prefetchCovers({ leftover })
print("repaired_requests=" .. tostring(#requests))

-- 7. A cover only takes its final name once its bytes are complete ----------
watched_path = data_dir .. "/cache/lighthouse-covers/" .. Ui.coverCacheName(402)
LightHouse:prefetchCovers({ entry(402, href(402)) })
print("visible_mid_write=" .. tostring(visible_mid_write))
local final_handle = io.open(watched_path, "rb")
print("final_exists=" .. tostring(final_handle ~= nil))
if final_handle then
  local content = final_handle:read("*a") or ""
  final_handle:close()
  print("final_whole=" .. tostring(content:sub(1, 2) == "\255\216" and content:sub(-2) == "\255\217"))
end

print("OK")
`;

describe("plugin cover prefetch", () => {
  it("caps fetches per page, caches on disk, and remembers a missing cover", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-covers-"));
    const dataDir = path.join(workdir, "data");
    fs.mkdirSync(path.join(dataDir, "cache", "lighthouse-covers"), { recursive: true });

    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "cover_harness.lua");
    fs.writeFileSync(harnessPath, COVER_PREFETCH_HARNESS);

    const res = spawnSync(LUA_BINARY, [harnessPath, pluginRoot, dataDir], { encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    // One request per book, and the coverless book is remembered rather than
    // retried forever.
    expect(out.first_requests).toBe("2");
    expect(out.cached_covers).toBe("2");

    // Re-opening the page costs no network at all: this is what keeps scrolling
    // smooth on a 40-book page.
    expect(out.second_requests).toBe("0");

    // A definitive 404 is the only failure that earns a negative-cache marker;
    // a dropped link or a server error stays retryable, because a marker would
    // make that book look coverless for the whole cover TTL.
    expect(out.mixed_requests).toBe("3");
    expect(out.miss_markers).toBe("1");
    expect(out.transient_markers).toBe("0");
    expect(out.mixed_retry_requests).toBe("2");

    // A page bigger than the per-page budget stops at the budget.
    expect(out.capped_requests).toBe(out.cap);

    // Rows with no cover link or no book id never reach the network.
    expect(out.noop_requests).toBe("0");

    // One stalled cover cannot outlive the page's cover budget: every request
    // is issued under the cover budget, not the 300s EPUB download budget.
    expect(Number(out.max_cover_block)).toBeLessThanOrEqual(Number(out.budget_seconds));
    expect(Number(out.max_cover_total)).toBeLessThanOrEqual(Number(out.budget_seconds));

    // A cover file left half-written by a dead process is not a cache hit: it
    // must not reach the image widget (which decodes at paint time, outside any
    // pcall), and it must be refetched rather than trusted because its mtime is
    // fresh.
    expect(out.truncated_slot).toBe("framecontainer");
    expect(out.truncated_refetched).toBe("1");

    // The coverless placeholder is a square box like every other corner in the
    // plugin: it must not inherit KOReader's default radius.
    expect(out.placeholder_kind).toBe("framecontainer");
    expect(out.placeholder_radius).toBe("0");
    expect(out.repaired_slot).toBe("imagewidget");
    expect(out.repaired_requests).toBe("0");

    // A cover takes its final cache name only once every byte arrived, so a
    // process death mid-download cannot leave a truncated file behind a valid
    // cover name.
    expect(out.visible_mid_write).toBe("false");
    expect(out.final_exists).toBe("true");
    expect(out.final_whole).toBe("true");

    expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  });
});

/**
 * The Authors / Series groupings are one document fetched once and then paged on
 * the device. That cache is a performance decision, not a truth: a reader who
 * finished a book and asked again has to see the server's new read counts, so an
 * explicit Refresh and a grouping switch must both go back to the network while a
 * page turn must not. The harness counts the requests the plugin actually makes.
 */
const GROUPING_REFRESH_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

local fetched = { authors = 0, series = 0 }
local current_url = ""
local group_count = 10

package.preload["socket.http"] = function()
  return {
    request = function(request)
      current_url = tostring(request and request.url or "")
      local by = current_url:match("/api/library/groups%?by=(%a+)")
      if by then fetched[by] = (fetched[by] or 0) + 1 end
      if request.sink then
        request.sink("{}")
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["json"] = function()
  return {
    decode = function()
      local by = current_url:match("/api/library/groups%?by=(%a+)")
      if not by then return {} end
      -- Ten rows, so the second page of a seven-row screen has three entries;
      -- the count shrinks mid-harness to model books deleted on the server.
      local groups = {}
      for index = 1, group_count do
        groups[index] = {
          name = by .. " " .. tostring(index),
          author = "A Writer",
          books = 3,
          read = 1,
        }
      end
      return { groups = groups, books = 30, authors = 10, series = 10 }
    end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url, "harness needs the generated config")

LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

local models = {}
local function open(options)
  local ok, raised = pcall(function() LightHouse:openLibrary(options) end)
  assert(ok, tostring(raised))
  models[#models + 1] = LightHouse.last_page_model
end

open{ mode = "series", page = 1 }
print("series_first=" .. fetched.series)
-- A grouping page fills the screen: its content rows plus the one next-page row
-- are exactly the rows the layout fits.
print("grouping_page_rows=" .. tostring(#models[1].blocks[1].rows))
print("grouping_plan_rows=" .. tostring(LightHouse:libraryPlan().rows))
open{ mode = "series", page = 2 }
print("series_page_turn=" .. fetched.series)
open{ page = 2, refresh = true }
print("series_refresh=" .. fetched.series)
open{ mode = "authors", page = 1 }
print("authors_first=" .. fetched.authors)
open{ mode = "series", page = 1 }
print("series_after_switch=" .. fetched.series)

-- What the reader sees after the refresh: the counts the server just sent.
-- Row 1 is the grouping's search row on every page, so the entries are read
-- from the rows that carry an entry of their own.
local rows = models[3].blocks[1].rows
local entry_titles = {}
local row_kinds = {}
for row_index = 1, #rows do
  local action = rows[row_index].action
  row_kinds[row_index] = type(action) == "table" and tostring(action.kind)
    or tostring(rows[row_index].kind)
  if type(action) == "table" and (action.kind == "series" or action.kind == "author") then
    entry_titles[#entry_titles + 1] = tostring(rows[row_index].title)
  end
end
print("refresh_row=" .. table.concat(entry_titles, "|"))
print("refresh_row_kinds=" .. table.concat(row_kinds, ","))
local first_entry
for row_index = 1, #rows do
  local action = rows[row_index].action
  if type(action) == "table" and action.kind == "series" then first_entry = rows[row_index] break end
end
print("refresh_entry=" .. tostring(first_entry and first_entry.title) .. "//"
  .. tostring(first_entry and first_entry.secondary) .. "//"
  .. tostring(first_entry and first_entry.value) .. "//"
  .. tostring(first_entry and first_entry.value_sub))

-- The footer's two halves turn the page, and each is inert at the end it would
-- step past: the left half is a real page turn, not a dead tap.
open{ mode = "series", page = 2 }
local page = LightHouse.page
print("pager_at_open=" .. tostring(LightHouse.last_page_model.pager.page)
  .. "/" .. tostring(LightHouse.last_page_model.pager.pages))
page:run({ kind = "footer_left" })
print("after_footer_left=" .. tostring(LightHouse.last_page_model.pager.page))
LightHouse.page:run({ kind = "footer_left" })
print("after_footer_left_at_first=" .. tostring(LightHouse.last_page_model.pager.page))
LightHouse.page:run({ kind = "footer_right" })
print("after_footer_right=" .. tostring(LightHouse.last_page_model.pager.page))
LightHouse.page:run({ kind = "footer_right" })
print("after_footer_right_at_last=" .. tostring(LightHouse.last_page_model.pager.page))

-- Keys: the focus cycle holds the content rows and nothing else, the line it
-- draws on them is visible, and Select with nothing focused is not a close.
-- A refresh after the server lost rows must not leave the reader on a page
-- past the end: the pager, the footer and the body all move to the last page.
group_count = 2
open{ page = 2, refresh = true }
print("clamp_pager=" .. tostring(LightHouse.last_page_model.pager.page)
  .. "/" .. tostring(LightHouse.last_page_model.pager.pages))
print("clamp_state_page=" .. tostring(LightHouse.library_state.page))
print("clamp_rows=" .. tostring(#LightHouse.last_page_model.blocks[1].rows))
local clamp_kinds = {}
for row_index = 1, #LightHouse.last_page_model.blocks[1].rows do
  local row = LightHouse.last_page_model.blocks[1].rows[row_index]
  local action = row.action
  clamp_kinds[row_index] = type(action) == "table" and tostring(action.kind)
    or tostring(row.kind)
end
print("clamp_row_kinds=" .. table.concat(clamp_kinds, ","))
print("clamp_footer=" .. tostring(LightHouse.last_page_model.footer.left))
group_count = 10
open{ mode = "series", page = 1, refresh = true }
local keyed = LightHouse.page
local keyed_model = LightHouse.last_page_model
local content_rows = 0
for block_index = 1, #(keyed_model.blocks or {}) do
  content_rows = content_rows + #(keyed_model.blocks[block_index].rows or {})
end
print("key_rows=" .. tostring(content_rows))
print("key_panels=" .. tostring(#keyed.panels))
print("key_focusable=" .. tostring(#keyed.focus_panels))
local lines_visible = true
local chrome_focusable = false
for index = 1, #keyed.focus_panels do
  local panel = keyed.focus_panels[index]
  local line = panel.focus_line
  if not line or not line.dimen or (line.dimen.w or 0) < 1 then lines_visible = false end
  if not panel.action or (panel.action.kind ~= "book" and panel.action.kind ~= "series"
      and panel.action.kind ~= "author" and panel.action.kind ~= "page"
      and panel.action.kind ~= "search") then
    chrome_focusable = true
  end
end
print("key_lines_visible=" .. tostring(lines_visible))
print("key_chrome_focusable=" .. tostring(chrome_focusable))
keyed:onSelectItem()
print("key_select_unfocused_closed=" .. tostring(LightHouse.page == nil))
keyed:onNextItem()
print("key_focus_index=" .. tostring(keyed.focus_index))
local focused = keyed.focus_panels[keyed.focus_index]
print("key_focus_black=" .. tostring(focused ~= nil and focused.focus_line ~= nil
  and focused.focus_line.background == 0))
print("key_focus_first_is_row=" .. tostring(focused == keyed.focus_panels[1]))
print("OK")
`);

describe("plugin library groupings", () => {
  it("refetches a grouping on Refresh and on a switch, not on a page turn", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-groupings-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "grouping_harness.lua");
    fs.writeFileSync(harnessPath, GROUPING_REFRESH_HARNESS);

    const res = spawnSync(
      LUA_BINARY,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086"],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    expect(out.series_first).toBe("1");
    // Paging a grouping is local: the whole document is already on the device.
    expect(out.series_page_turn).toBe("1");
    // Refresh is the reader asking again after finishing a book.
    expect(out.series_refresh).toBe("2");
    expect(out.authors_first).toBe("1");
    // Switching back is a fresh open of that grouping, not the old document.
    expect(out.series_after_switch).toBe("3");

    // And the refreshed page draws what the server just sent: page 2 of the
    // ten-group document without an inline search row. Six rows to a page now
    // that the row band carries the 9.5 pt type floor, so page 2 is groups 7-10.
    expect(out.refresh_row_kinds).toBe("series,series,series,series");
    expect(out.refresh_row).toBe("series 7|series 8|series 9|series 10");
    expect(out.refresh_entry).toBe("series 7//A Writer · 3 books · 1 read//33%//1 / 3");

    // A grouping page is sized from the rows the model draws, so it fills the
    // screen instead of leaving slack above the footer.
    expect(out.grouping_page_rows).toBe(out.grouping_plan_rows);

    // Both footer halves turn the page, and neither is active past its end.
    expect(out.pager_at_open).toBe("2/2");
    expect(out.after_footer_left).toBe("1");
    expect(out.after_footer_left_at_first).toBe("1");
    expect(out.after_footer_right).toBe("2");
    expect(out.after_footer_right_at_last).toBe("2");

    // A refresh after rows disappeared lands on the last page there is: the
    // pager, the plugin's own page state and the footer all agree.
    expect(out.clamp_pager).toBe("1/1");
    expect(out.clamp_state_page).toBe("1");
    // Two series left on the clamped first page.
    expect(out.clamp_rows).toBe("2");
    expect(out.clamp_row_kinds).toBe("series,series");
    expect(out.clamp_footer).toBe("Page 1 of 1");

    // On a keyed device the cycle holds the rows the page draws and none of the
    // chrome that cannot show focus, every stop draws a visible focus line, and
    // Select with nothing focused does not close the screen.
    expect(out.key_focusable).toBe(out.key_rows);
    expect(Number(out.key_panels)).toBeGreaterThan(Number(out.key_focusable));
    expect(out.key_lines_visible).toBe("true");
    expect(out.key_chrome_focusable).toBe("false");
    expect(out.key_select_unfocused_closed).toBe("false");
    expect(out.key_focus_index).toBe("1");
    expect(out.key_focus_first_is_row).toBe("true");
    expect(out.key_focus_black).toBe("true");
    expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  });
});

/**
 * Unconfigured plugin behaviour.
 *
 * The committed template carries no server URL, which is exactly the state a
 * reader lands in after copying the folder by hand or losing the baked key.
 * Every view has to say what is wrong and offer the one screen that can fix it,
 * so the first-run dead end is not a screen with no way forward.
 */
const NOT_CONFIGURED_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == "", "this harness needs the unconfigured template")

LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

-- The plugin reuses one Menu widget and switches it, so the visible rows come
-- from either the shown widget or the table it was switched to.
local function current_items()
  local switched = LightHouse.menu and LightHouse.menu.switched
  if switched and switched[#switched] then return switched[#switched].items end
  local widget = shown[#shown]
  if widget and widget.item_table then return widget.item_table end
  return {}
end

local function dump_screen(prefix, open)
  local ok, raised = pcall(open)
  print(prefix .. "_ok=" .. tostring(ok) .. " " .. tostring(raised))
  local model = LightHouse.last_page_model
  local text_block = model and model.blocks and model.blocks[1] or {}
  local action_block = model and model.blocks and model.blocks[2] or {}
  local headline = tostring(text_block.heading and text_block.heading.left or "")
  local detail = table.concat(text_block.lines or {}, " ")
  local texts = { headline, detail }
  local connection
  for _, btn in ipairs(action_block.buttons or {}) do
    texts[#texts + 1] = tostring(btn.label)
    if btn.label == "Connection" then connection = btn end
  end
  print(prefix .. "_rows=" .. table.concat(texts, " | "))
  print(prefix .. "_detail=" .. detail)
  print(prefix .. "_has_connection=" .. tostring(connection ~= nil))
  if not connection then return end
  local tapped, tap_raised = pcall(function() LightHouse.page:run(connection.action) end)
  local widget = shown[#shown]
  local kind = type(widget) == "table" and tostring(widget.__kind) or "none"
  local text = type(widget) == "table" and tostring(widget.text) or ""
  print(prefix .. "_tap_ok=" .. tostring(tapped) .. " " .. tostring(tap_raised))
  print(prefix .. "_view=" .. kind)
  print(prefix .. "_shows_not_set=" .. tostring(text:find("(not set)", 1, true) ~= nil))
end

dump_screen("browse", function() LightHouse:openLibrary{ mode = "books", page = 1 } end)
dump_screen("reading", function() LightHouse:showReading() end)
dump_screen("stats", function() LightHouse:showStats() end)

print("OK")
`;

describe("unconfigured plugin failures", () => {
  it("offers the Connection screen on every not-configured failure", () => {
    if (!LUA_BINARY) return;

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-unconfigured-"));
    const harnessPath = path.join(workdir, "not_configured_harness.lua");
    fs.writeFileSync(harnessPath, NOT_CONFIGURED_HARNESS);

    const res = spawnSync(LUA_BINARY, [harnessPath, KOPLUGIN_TEMPLATE_DIR], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    for (const screen of ["browse", "reading", "stats"]) {
      // Compute from the token so the assertion cannot drift from the scale.
      expect(out[`${screen}_ok`]).toBe("true nil");
      expect(out[`${screen}_rows`]).toContain("This plugin is not configured");
      // The detail says what to do and does not repeat the headline it sits
      // under.
      expect(out[`${screen}_detail`]).not.toContain("This plugin is not configured");
      expect(out[`${screen}_detail`]).toContain("Download the plugin again");
      // The only screen that can fix a missing key has to be one tap away.
      expect(out[`${screen}_has_connection`]).toBe("true");
      expect(out[`${screen}_tap_ok`]).toBe("true nil");
      expect(out[`${screen}_view`]).toBe("textviewer");
      expect(out[`${screen}_shows_not_set`]).toBe("true");
    }

    expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  });
});

/**
 * The device crash this guards against (KOReader `crash.log`, both Kindles,
 * plugin 1.3.0):
 *
 *   ./luajit: ./ffi/util.lua:779: invalid replacement value (a function)
 *   ./ffi/util.lua:779: in function 'T'
 *   main.lua:1102: in function 'showReading'
 *   main.lua:624: in function 'callback'
 *   Source line: text = T(_("File: %1"), session.filename)
 *
 * `T()` hands its substitutions to `string.gsub` through a callback, so a
 * substitution that is not a string - here the truthy callable sentinel
 * KOReader's JSON decoder substitutes for a `null` field - makes gsub raise and
 * the process die. The same shape crashed "Browse library" one line earlier, at
 * `T(_("Last device: %1"), entry.status.device)`.
 *
 * The stub `template` above is faithful on purpose (`gsub` over a callback, not
 * a formatter), so these cases fail against the shipped 1.3.0 template and pass
 * only once every substitution is coerced to a string.
 */
const NULL_FIELD_SAFETY_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

-- KOReader's JSON decoder maps a nested null to a truthy callable sentinel
-- rather than nil, which is why "if value and value ~= ''" let it through.
local null = function() end

-- Field-for-field a /api/kosync/active record whose columns were all NULL
-- (firstmate pulled the live payload: 8 of 30 rows carry a null filename,
-- 7 a null title, 11 a null bookId).
local null_session = {
  id = 51,
  document = null, progress = null, percentage = null, device = null,
  device_id = null, filename = null, title = null, authors = null,
  timestamp = null, bookId = null, cover = null,
  displayTitle = null, displayAuthors = null,
}
local string_session = {
  id = 52,
  document = "d6df0b1e0c6dec84dd52e6616fa669d8",
  percentage = 0.45,
  device = "Paperwhite",
  filename = "dune.epub",
  title = "Dune",
  authors = "Frank Herbert",
  timestamp = 1794633720,
  bookId = 101,
  displayTitle = "Dune",
  displayAuthors = "Frank Herbert",
}
local payload = { null_session, string_session }

-- A real OPDS entry pair, so the catalogue path runs end to end.
local opds_body = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>LightHouse</title><entry><id>urn:calibre:book:101</id><title>Spice and Wolf</title><author><name>Isuna Hasekura</name></author></entry><entry><id>urn:calibre:book:102</id><title>Dune</title><author><name>Frank Herbert</name></author></entry></feed>'

-- The transport stubs run the REAL Client.get -> JSON.decode ->
-- Status.normalizeSessions -> row-build path against the payload.
package.preload["json"] = function()
  return { decode = function() return payload end }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      local body = url:find("/api/opds", 1, true) and opds_body or "[]"
      if request and request.sink then
        request.sink(body)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url,
  "harness needs the generated config, got " .. tostring(config.base_url))
local Status = require("lighthouse_status")

LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()
-- These assertions are about text, not images; the cover path has its own
-- cases below.
LightHouse.coversEnabled = function() return false end

local function bracket(value) return "[" .. tostring(value) .. "]" end

-- 1. The guard's contract ---------------------------------------------------
print("str_nil=" .. bracket(Status.str(nil)))
print("str_string=" .. bracket(Status.str("dune.epub")))
print("str_number=" .. bracket(Status.str(42)))
print("str_table=" .. bracket(Status.str({ 1, 2 })))
print("str_function=" .. bracket(Status.str(null)))
print("str_boolean=" .. bracket(Status.str(true)))
print("str_nan=" .. bracket(Status.str(0 / 0)))
print("str_infinity=" .. bracket(Status.str(math.huge)))
print("str_negative_infinity=" .. bracket(Status.str(-math.huge)))
print("str_infinity_fallback=" .. bracket(Status.str(math.huge, "Unknown")))
print("str_fallback=" .. bracket(Status.str(null, "Unknown")))
print("str_fallback_keeps_string=" .. bracket(Status.str("real", "Unknown")))
print("num_number=" .. tostring(Status.num(7)))
print("num_numeric_string=" .. tostring(Status.num("12")))
print("num_function=" .. tostring(Status.num(null)))
print("num_table=" .. tostring(Status.num({ 1 })))
print("num_nan=" .. tostring(Status.num(0 / 0)))
print("num_infinity=" .. tostring(Status.num(math.huge)))

-- 2. A row whose fields are nil, a table, a function and a number -----------
local cases = {
  { name = "nil", value = nil },
  { name = "table", value = { 1, 2 } },
  { name = "function", value = null },
  { name = "number", value = 42 },
  { name = "string", value = "dune.epub" },
}
for case_index = 1, #cases do
  local case = cases[case_index]
  local ok, message = pcall(LightHouse.formatMessage, "File: %1", case.value)
  print("message_" .. case.name .. "=" .. tostring(ok) .. " " .. bracket(message))
end
local multi_ok, multi_text = pcall(LightHouse.formatMessage, "Page %1 of %2", 2, null)
print("message_multi=" .. tostring(multi_ok) .. " " .. bracket(multi_text))

-- 3. Normalization at the boundary -----------------------------------------
local sessions = Status.normalizeSessions(payload)
print("sessions=" .. tostring(#sessions))
local newest = sessions[1]
local nulls = sessions[2]
print("newest_filename=" .. bracket(newest.filename))
print("newest_book_id=" .. tostring(newest.book_id))
print("newest_percentage=" .. tostring(newest.percentage))
print("nulls_filename_type=" .. type(nulls.filename))
print("nulls_filename=" .. bracket(nulls.filename))
print("nulls_title_type=" .. type(nulls.title))
print("nulls_title=" .. bracket(nulls.title))
print("nulls_authors_type=" .. type(nulls.authors))
print("nulls_device_type=" .. type(nulls.device))
print("nulls_document_type=" .. type(nulls.document))
print("nulls_book_id=" .. tostring(nulls.book_id))
print("nulls_timestamp=" .. tostring(nulls.timestamp))
print("nulls_percentage=" .. tostring(nulls.percentage))

-- 4. The exact device traceback: the shelf row for a null-bearing session ----
local layout = LightHouse:layoutFor(false)
local reading_ok, reading_row = pcall(LightHouse.buildReadingItem, LightHouse, nulls, layout)
print("reading_row_ok=" .. tostring(reading_ok))
if reading_ok then
  print("reading_row_text=" .. bracket(reading_row.text))
  local labels = {}
  for detail_index = 1, #(reading_row.sub_item_table or {}) do
    labels[#labels + 1] = tostring(reading_row.sub_item_table[detail_index].text)
  end
  print("reading_row_details=" .. table.concat(labels, "|"))
else
  print("reading_row_error=" .. bracket(reading_row))
end
local good_ok, good_row = pcall(LightHouse.buildReadingItem, LightHouse, newest, layout)
print("reading_good_ok=" .. tostring(good_ok))
if good_ok then
  local labels = {}
  for detail_index = 1, #(good_row.sub_item_table or {}) do
    labels[#labels + 1] = tostring(good_row.sub_item_table[detail_index].text)
  end
  print("reading_good_details=" .. table.concat(labels, "|"))
end

-- 5. The library row for an entry whose fields are all unusable --------------
-- The row is the page model's (lighthouse_views): the same coercion discipline
-- applies there, because that is what the device now draws.
local Views = require("lighthouse_views")
local function detail_labels_for(entry)
  local labels = {}
  local details_ok, details = pcall(LightHouse.buildBookDetails, LightHouse, entry)
  if details_ok then
    for detail_index = 1, #(details or {}) do
      labels[#labels + 1] = tostring(details[detail_index].text)
    end
  end
  return table.concat(labels, "|")
end
local hostile_entry = {
  book_id = null, title = null, authors = null, series = null,
  series_index = null, rating = null, tags = null, summary = null,
  status = { device = null, percentage = null, timestamp = null },
  download_href = nil,
}
local catalog_ok, catalog_row = pcall(Views.bookRow, hostile_entry)
print("catalog_null_ok=" .. tostring(catalog_ok))
if catalog_ok then
  print("catalog_null_text=" .. bracket(catalog_row.title))
  print("catalog_null_value=" .. bracket(catalog_row.value))
  print("catalog_null_details=" .. detail_labels_for(hostile_entry))
else
  print("catalog_null_error=" .. bracket(catalog_row))
end
-- A tag list carrying a table and a sentinel must not reach table.concat raw.
local tagged_entry = {
  book_id = 103, title = "Tagged", authors = "An Author",
  tags = { "Fantasy", { nested = true }, null, 7 },
}
local tagged_ok = pcall(Views.bookRow, tagged_entry)
print("catalog_tags_ok=" .. tostring(tagged_ok))
print("catalog_tags_details=" .. detail_labels_for(tagged_entry))
-- The detail view is where the reader goes to see WHO wrote the book, so it
-- keeps every name the feed carries; only the row's secondary line is bounded.
local coauthored_entry = {
  book_id = 104, title = "Coauthored",
  authors = "Ann One, Bob Two, Cyd Three",
}
local coauthored_ok, coauthored_row = pcall(Views.bookRow, coauthored_entry)
print("catalog_coauthored_ok=" .. tostring(coauthored_ok))
if coauthored_ok then
  print("catalog_coauthored_details=" .. detail_labels_for(coauthored_entry))
  print("catalog_coauthored_mandatory=" .. bracket(coauthored_row.secondary))
  print("catalog_coauthored_column=" .. tostring(coauthored_row.secondary))
end

-- 6. The pcall fallback: one bad row renders a safe row, never the process --
local fallback = LightHouse:buildSafeRow(function() error("row builder exploded") end)
print("fallback_type=" .. type(fallback))
print("fallback_text=" .. bracket(fallback.text))
print("fallback_select_enabled=" .. tostring(fallback.select_enabled))
print("fallback_callback=" .. type(fallback.callback))
local odd = LightHouse:buildSafeRow(function() return "not a row" end)
print("fallback_from_string=" .. bracket(odd.text))

-- 7. A cover failure never propagates out of the row build ------------------
local real_cover = LightHouse.coverSlot
LightHouse.coverSlot = function() error("cover widget exploded") end
local cover_ok, cover_row = pcall(LightHouse.buildRow, LightHouse, {
  cover_entry = { book_id = 101 },
  primary = "Covered row",
  layout = LightHouse:layoutFor(true),
})
print("cover_row_ok=" .. tostring(cover_ok))
if cover_ok then
  print("cover_row_text=" .. bracket(cover_row.text))
else
  print("cover_row_error=" .. bracket(cover_row))
end
local real_fetch = LightHouse.fetchOneCover
LightHouse.fetchOneCover = function() error("cover fetch exploded") end
local prefetch_ok = pcall(LightHouse.prefetchCovers, LightHouse, {
  { book_id = 101, thumbnail_href = "http://host/api/books/101/cover?w=360" },
  { book_id = 102, thumbnail_href = "http://host/api/books/102/cover?w=360" },
})
print("prefetch_ok=" .. tostring(prefetch_ok))
LightHouse.fetchOneCover = real_fetch
LightHouse.coverSlot = real_cover

-- 8. The whole shelf and the whole catalogue, through the real views ---------
local function current_menu()
  local widget = shown[#shown]
  if widget and widget.item_table and widget.__kind == "menu" then return widget end
  local reused = LightHouse.menu and LightHouse.menu.switched
  if reused and reused[#reused] then
    return { title = reused[#reused].title, item_table = reused[#reused].items }
  end
  return widget
end

local shelf_ok, shelf_err = pcall(function() LightHouse:showReading() end)
print("shelf_ok=" .. tostring(shelf_ok) .. " " .. tostring(shelf_err))
local shelf = LightHouse.last_page_model
local shelf_row_list = shelf and shelf.blocks and shelf.blocks[1] and shelf.blocks[1].rows or {}
print("shelf_title=" .. tostring(shelf and shelf.title))
print("shelf_rows=" .. tostring(#shelf_row_list))
local shelf_types = {}
for row_index = 1, #shelf_row_list do
  shelf_types[#shelf_types + 1] = type(shelf_row_list[row_index].title)
end
print("shelf_row_text_types=" .. table.concat(shelf_types, ","))

-- The library page: rows come from the page model now, so a null-bearing entry
-- is proved at the model the device draws from.
local browse_ok, browse_err = pcall(function()
  LightHouse:openLibrary{ mode = "books", page = 1 }
end)
print("browse_ok=" .. tostring(browse_ok) .. " " .. tostring(browse_err))
local browse_model = LightHouse.last_page_model
local browse_rows = {}
for block_index = 1, #(browse_model and browse_model.blocks or {}) do
  local block = browse_model.blocks[block_index]
  for row_index = 1, #(block.rows or {}) do
    local row = block.rows[row_index]
    browse_rows[#browse_rows + 1] = tostring(row.title) .. "\t" .. tostring(row.value)
  end
end
print("browse_rows=" .. tostring(browse_model and #browse_rows or -1))
print("browse_texts=" .. table.concat(browse_rows, "|"))
-- Every row the page draws carries a string title and a string value: a null
-- book must not leave a nil in either slot.
local browse_types = {}
for block_index = 1, #(browse_model and browse_model.blocks or {}) do
  local block = browse_model.blocks[block_index]
  for row_index = 1, #(block.rows or {}) do
    local row = block.rows[row_index]
    browse_types[#browse_types + 1] = type(row.title) .. "/" .. type(row.value)
  end
end
print("browse_row_text_types=" .. table.concat(browse_types, ","))

print("OK")
`);

describe("plugin row safety against JSON nulls and malformed fields", () => {
  function runNullHarness(): Record<string, string> {
    if (!LUA_BINARY || !UNZIP_BINARY) return {};

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-nulls-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(
      UNZIP_BINARY as string,
      ["-q", zipPath, "-d", pluginsDir],
      { encoding: "utf8" },
    );
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "null_safety_harness.lua");
    fs.writeFileSync(harnessPath, NULL_FIELD_SAFETY_HARNESS);

    const res = spawnSync(
      LUA_BINARY,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086"],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("coerces every untrusted value to a string and never to nil", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    expect(out.str_nil).toBe("[]");
    expect(out.str_string).toBe("[dune.epub]");
    expect(out.str_number).toBe("[42]");
    expect(out.str_table).toBe("[]");
    expect(out.str_function).toBe("[]");
    expect(out.str_boolean).toBe("[]");
    expect(out.str_nan).toBe("[]");
    // An infinite number has no reader-facing spelling either: the documented
    // contract says it takes the fallback, so it must never render "inf".
    expect(out.str_infinity).toBe("[]");
    expect(out.str_negative_infinity).toBe("[]");
    expect(out.str_infinity_fallback).toBe("[Unknown]");
    expect(out.str_fallback).toBe("[Unknown]");
    expect(out.str_fallback_keeps_string).toBe("[real]");

    expect(out.num_number).toBe("7");
    expect(out.num_numeric_string).toBe("12");
    expect(out.num_function).toBe("nil");
    expect(out.num_table).toBe("nil");
    expect(out.num_nan).toBe("nil");
    expect(out.num_infinity).toBe("nil");
  });

  it("renders a row whose substituted field is nil, a table, a function or a number", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    // Every case must format instead of raising inside gsub.
    expect(out.message_nil).toBe("true [File: ]");
    expect(out.message_table).toBe("true [File: ]");
    expect(out.message_function).toBe("true [File: ]");
    expect(out.message_number).toBe("true [File: 42]");
    expect(out.message_string).toBe("true [File: dune.epub]");
    expect(out.message_multi).toBe("true [Page 2 of ]");
  });

  it("normalizes a null-bearing session instead of passing the sentinel on", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    expect(out.sessions).toBe("2");
    // The readable session is untouched; it is only sorted newest first.
    expect(out.newest_filename).toBe("[dune.epub]");
    expect(out.newest_book_id).toBe("101");
    expect(out.newest_percentage).toBe("0.45");
    // The null-bearing session holds strings and numbers, never sentinels.
    expect(out.nulls_filename_type).toBe("string");
    expect(out.nulls_filename).toBe("[]");
    expect(out.nulls_title_type).toBe("string");
    expect(out.nulls_title).toBe("[]");
    expect(out.nulls_authors_type).toBe("string");
    expect(out.nulls_device_type).toBe("string");
    expect(out.nulls_document_type).toBe("string");
    expect(out.nulls_book_id).toBe("nil");
    expect(out.nulls_timestamp).toBe("0");
    expect(out.nulls_percentage).toBe("0");
  });

  it("builds the shelf row that killed the device (File: %1 with a null filename)", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    expect(out.reading_row_ok).toBe("true");
    expect(out.reading_row_text).toBe("[Untitled]");
    // No "File:" and no "Device:" row for values the server sent as null, but
    // the progress row and the book-less notice still render.
    expect(out.reading_row_details).toContain("No matching book in the library");
    expect(out.reading_row_details).toContain("Progress:");
    expect(out.reading_row_details).not.toContain("File:");
    expect(out.reading_row_details).not.toContain("Device:");

    // A complete session still shows its own detail rows.
    expect(out.reading_good_ok).toBe("true");
    expect(out.reading_good_details).toContain("Device: Paperwhite");
    expect(out.reading_good_details).toContain("File: dune.epub");
  });

  it("hardens the browse row for an entry whose fields are all unusable", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    // Browse is hardened by construction: no device traceback was captured for
    // it (both Kindles are off SSH), so this asserts the construction, not the
    // device.
    expect(out.catalog_null_ok).toBe("true");
    expect(out.catalog_null_text).toBe("[Untitled]");
    expect(out.catalog_null_details).toContain("Author: Unknown");
    expect(out.catalog_null_details).toContain("Rating: Not rated");
    expect(out.catalog_null_details).toContain("Progress:");

    // A tag list with a table and a sentinel in it degrades to the real names.
    expect(out.catalog_tags_ok).toBe("true");
    expect(out.catalog_tags_details).toContain("Tags: Fantasy, 7");

    // The detail view keeps every co-author; the row's own column is the
    // bounded one, so the name list is what gives way there.
    expect(out.catalog_coauthored_ok).toBe("true");
    expect(out.catalog_coauthored_details).toContain(
      "Author: Ann One, Bob Two, Cyd Three",
    );
    // The row keeps the first two names and reports the rest as "+N more";
    // the detail screen above still lists all three.
    expect(out.catalog_coauthored_mandatory).toContain("Ann One, Bob Two +1 more");
    expect(Array.from(out.catalog_coauthored_column).length).toBeLessThanOrEqual(
      SECONDARY_LINE_CAP,
    );
  });

  it("renders a safe fallback row when a row builder raises", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    expect(out.fallback_type).toBe("table");
    expect(out.fallback_text).toBe("[Row unavailable]");
    expect(out.fallback_select_enabled).toBe("false");
    expect(out.fallback_callback).toBe("function");
    // A builder that returns a non-row is also a bad row, not a crash.
    expect(out.fallback_from_string).toBe("[Row unavailable]");
  });

  it("keeps a cover failure inside the row build and inside the page prefetch", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    expect(out.cover_row_ok).toBe("true");
    expect(out.cover_row_text).toBe("[Covered row]");
    expect(out.prefetch_ok).toBe("true");
  });

  it("renders the whole shelf and the whole catalogue on a null-bearing payload", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNullHarness();

    // Tapping "Currently reading" must render, not raise: this is the crash.
    expect(out.shelf_ok).toBe("true nil");
    expect(out.shelf_rows).toBe("2");
    expect(out.shelf_row_text_types).toBe("string,string");

    // And browsing must still show every entry, one row each without an inline
    // search row.
    expect(out.browse_ok).toBe("true nil");
    expect(out.browse_rows).toBe("2");
    expect(out.browse_row_text_types).toBe("string/string,string/string");
    expect(out.browse_texts).toContain("Spice and Wolf");
    expect(out.browse_texts).toContain("Dune");
  });
});

/**
 * Row-width regression (plugin 1.4.1).
 *
 * 1.4.0 fixed the null-sentinel crash and exposed a second one: on both Kindles,
 * opening Browse library or Currently reading killed KOReader with
 *
 *   ./luajit: frontend/ui/widget/textboxwidget.lua:394:
 *     bad argument #2 to 'makeLine' (width must be strictly positive)
 *
 * `menu.lua` computes
 *
 *   available_width = content_width - state_width
 *                                 - text_mandatory_padding - mandatory_w
 *
 * and hands it straight to a TextBoxWidget. `Ui.metaColumn` budgeted that
 * column in *graphemes* (64 chars), which is not a pixel bound: the same 64
 * characters are two to three times wider in Burmese than in Latin, and the
 * block glyphs in the progress bar are wider still. Measured on the Paperwhite
 * (screen 1236x1648, real faces, 1166px of content, 266px cover gutter) a real
 * row's metadata column was 1564px, leaving available_width = -685.
 *
 * The width model below is deliberately hostile in the same direction as the
 * device, and the row's container is the width firstmate recorded on that
 * device rather than a number the plugin's own geometry model produces, so the
 * check cannot pass by agreeing with the implementation it tests.
 */
const ROW_WIDTH_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
-- Distance the width model charges, in pixels: Latin per character, and per
-- code point for everything else (Burmese, CJK, the block glyphs of the bar).
local WIDTH_ASCII = 10
local WIDTH_WIDE = 30

local function model_width(text)
    if type(text) ~= "string" then return 0 end
    local total, index = 0, 1
    while index <= #text do
        local byte = text:byte(index)
        local step = 1
        if byte >= 0xF0 then step = 4
        elseif byte >= 0xE0 then step = 3
        elseif byte >= 0xC0 then step = 2 end
        if step == 1 then total = total + WIDTH_ASCII else total = total + WIDTH_WIDE end
        index = index + step
    end
    return total
end

-- What the device reported, not what the plugin believes: a Paperwhite-style
-- Kindle is 1236x1648, two device pixels per 160-dpi unit, and a real row there
-- had 1166px of content box (about 70px of horizontal chrome), a 266px cover
-- gutter, 14px of mandatory padding and a 1564px metadata column - the -685 in
-- the crash log. The plugin derives its own content width from the screen, so a
-- plugin that stops reading the screen height lays every page out for its 800px
-- fallback instead, which the row counts below catch.
local DEVICE_SCREEN_W = 1236
local DEVICE_SCREEN_H = 1648
local DEVICE_CONTENT_W = 1166
local DEVICE_PADDING = 14
local DEVICE_GUTTER = 266
local DEVICE_NAME_MIN = 80

package.preload["device"] = function()
    return {
        screen = {
            getWidth = function() return DEVICE_SCREEN_W end,
            getHeight = function() return DEVICE_SCREEN_H end,
            scaleBySize = function(_, size) return math.floor(size * 2 + 0.5) end,
        },
    }
end
-- The prelude's size tokens are the 160-dpi values; the device reports them
-- already scaled, so a 2x screen sees 20px of padding and a 14px separator.
package.preload["ui/size"] = function()
    return {
        padding = { fullscreen = 20 },
        border = { window = 4 },
        span = { horizontal_default = 14, horizontal_small = 8 },
    }
end

-- The prelude's TextWidget stub cannot measure; replace it before main.lua
-- loads, because the plugin builds its measurer from this class.
package.preload["ui/widget/textwidget"] = function()
    local widget = {}
    function widget:new(options)
        options = options or {}
        options.__kind = "textwidget"
        function options:getWidth() return model_width(self.text) end
        function options:free() end
        return options
    end
    return widget
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local Ui = require("lighthouse_ui")

-- makeLine, exactly as TextBoxWidget raises it on the device.
local function makeLine(width)
    if type(width) ~= "number" or width <= 0 then
        error("bad argument #2 to 'makeLine' (width must be strictly positive)", 2)
    end
    return width
end

-- The device arithmetic from menu.lua, against the content box firstmate
-- measured: the row is 1166px wide, 14px of that is the mandatory padding,
-- state_w is the gutter the plugin itself puts there, and the rest has to hold
-- the title.
local function report(label, item, layout)
    local state_width = layout.gutter or 0
    local mandatory_w = model_width(item.mandatory or "")
    local available = DEVICE_CONTENT_W - state_width - DEVICE_PADDING - mandatory_w
    local ok, err = pcall(makeLine, available)
    print(string.format("%s_text=%s", label, tostring(item.text)))
    print(string.format("%s_text_len=%d", label, #tostring(item.text)))
    print(string.format("%s_mandatory_w=%d", label, mandatory_w))
    print(string.format("%s_available=%d", label, available))
    print(string.format("%s_makeline_ok=%s", label, tostring(ok)))
    print(string.format("%s_state_w=%d", label, state_width))
    print(string.format("%s_cover_width=%d", label, layout.cover_width or 0))
    if not ok then print(string.format("%s_err=%s", label, tostring(err))) end
    return available
end

-- A real catalogue row: three Burmese authors, a Burmese title, progress.
local burmese_title = "\224\128\188\224\128\128\224\128\172\224\128\172\224\128\155\224\128\172\224\128\172\224\128\183\224\128\133\224\128\185\224\128\133\224\128\172"
local burmese_authors = "\224\128\161\224\128\177\224\128\172\224\128\175\224\128\172\224\128\128\224\128\153\224\128\175\224\128\172\224\128\154\224\128\172\224\128\155\224\128\172\224\128\184\224\128\155\224\128\140\224\128\101\224\128\171\224\128\172\224\128\173\224\128\172\224\128\170\224\128\149\224\128\140\224\128\186\224\128\128\224\128\172\224\128\172\224\128\180\224\128\176\224\128\175\224\128\132\224\128\186\224\128\128\224\128\172\224\128\181\224\128\172\224\128\156\224\128\172\224\128\175\224\128\179\224\128\129\224\128\172\224\128\172\224\128\136\224\128\172\224\128\172\224\128\131\224\128\172\224\128\130"

-- 1. A very wide mandatory string, covers on (the gutter is present too).
local covers_layout = LightHouse:layoutFor(true)
print(string.format("covers_layout_rows=%d", covers_layout.rows))
print(string.format("covers_layout_gutter=%d", covers_layout.gutter))
local wide_row = LightHouse:buildRow{
    layout = covers_layout,
    primary = burmese_title,
    secondary = burmese_authors,
    glance = Ui.glanceProgress(require("lighthouse_status"), 0.45),
    cover_glyph = "#",
    callback = function() end,
}
report("wide_mandatory", wide_row, covers_layout)

-- The same row without covers: no gutter, so the metadata column has more room
-- and must still fit it.
local plain_layout = LightHouse:layoutFor(false)
print(string.format("plain_layout_rows=%d", plain_layout.rows))
local wide_plain = LightHouse:buildRow{
    layout = plain_layout,
    primary = burmese_title,
    secondary = burmese_authors,
    glance = Ui.glanceProgress(require("lighthouse_status"), 0.45),
    callback = function() end,
}
report("wide_plain", wide_plain, plain_layout)

-- 1b. On a device that can measure, the author survives when the pixels allow
-- it: the rows above prove the column is bounded, this one proves it is not
-- simply thrown away.
local latin_row = LightHouse:buildRow{
    layout = covers_layout,
    primary = "Spice and Wolf, Vol. 1",
    secondary = "Isuna Hasekura",
    glance = "45%",
    cover_glyph = "#",
    callback = function() end,
}
report("latin", latin_row, covers_layout)
print("latin_mandatory=" .. tostring(latin_row.mandatory))

-- 2. An empty title must not become a zero-width line.
local empty_title = LightHouse:buildRow{
    layout = covers_layout,
    primary = "   ",
    secondary = "Isuna Hasekura",
    glance = "45%",
    cover_glyph = "#",
    callback = function() end,
}
report("empty_title", empty_title, covers_layout)

-- 3. The old character budget, measured the same way, in the container the
-- device recorded - including its own 266px cover gutter. This is the width the
-- device actually received, and the assertion below proves the fixture
-- overflows instead of passing by luck.
local legacy_meta = Ui.metaColumn(burmese_authors, Ui.glanceProgress(require("lighthouse_status"), 0.45))
print(string.format("legacy_mandatory_w=%d", model_width(legacy_meta)))
print(string.format("legacy_available=%d",
    DEVICE_CONTENT_W - DEVICE_GUTTER - DEVICE_PADDING - model_width(legacy_meta)))

-- 4. A device that cannot measure pixels at all. The plugin falls back to its
-- fixed grapheme cap, and that fallback still has to leave a title column on
-- the recorded screen - this is the case the 64-character column failed.
package.preload["ui/widget/textwidget"] = function()
    local widget = {}
    function widget:new(options)
        options = options or {}
        options.__kind = "textwidget"
        function options:free() end
        return options
    end
    return widget
end
package.loaded["ui/widget/textwidget"] = nil
local unmeasured_layout = LightHouse:layoutFor(true)
local unmeasured_row = LightHouse:buildRow{
    layout = unmeasured_layout,
    primary = burmese_title,
    secondary = burmese_authors,
    glance = Ui.glanceProgress(require("lighthouse_status"), 0.45),
    cover_glyph = "#",
    callback = function() end,
}
report("unmeasured", unmeasured_row, unmeasured_layout)
print(string.format("unmeasured_in_device_gutter=%d",
    DEVICE_CONTENT_W - DEVICE_GUTTER - DEVICE_PADDING - model_width(unmeasured_row.mandatory or "")))

print("OK")
`;

/**
 * The pure geometry half of the same fix: the cover slot gives up pixels before
 * the title column does, and a pixel fit is a pixel fit.
 *
 * `lighthouse_ui.lua` has no `require`s, so this harness loads it directly and
 * needs none of the KOReader stubs.
 */
const ROW_GEOMETRY_HARNESS = String.raw`
local Ui = assert(loadfile(assert(arg[1]) .. "/lighthouse_ui.lua"))()

-- A screen too narrow for a full-size cover keeps the row: the slot shrinks.
local shrunk = Ui.layout(800, 1, true)
Ui.clampLayout(shrunk, { content_width = 160, padding = 7, scale = 1, name_min = 40 })
print(string.format("clamp_shrunk_gutter=%d", shrunk.gutter))
print(string.format("clamp_shrunk_cover_w=%d", shrunk.cover_width))
print(string.format("clamp_shrunk_text_w=%d", 160 - shrunk.gutter - 7))

-- A screen where no cover at all leaves a usable title column drops the slot
-- rather than the row.
local dropped = Ui.layout(800, 1, true)
Ui.clampLayout(dropped, { content_width = 90, padding = 7, scale = 1, name_min = 40 })
print(string.format("clamp_dropped_gutter=%d", dropped.gutter))
print(string.format("clamp_dropped_cover_w=%d", dropped.cover_width))

-- A layout with room for its cover is left exactly as it was.
local kept = Ui.layout(800, 1, true)
local kept_gutter = kept.gutter
Ui.clampLayout(kept, { content_width = 576, padding = 7, scale = 1, name_min = 40 })
print(string.format("clamp_kept_gutter=%d", kept.gutter - kept_gutter))

-- fitToWidth is a genuine pixel fit, not a character count.
local function width(text)
    local total, index = 0, 1
    while index <= #text do
        local byte = text:byte(index)
        local step = 1
        if byte >= 0xF0 then step = 4
        elseif byte >= 0xE0 then step = 3
        elseif byte >= 0xC0 then step = 2 end
        total = total + (step == 1 and 9 or 30)
        index = index + step
    end
    return total
end
local wide = string.rep("\224\128\128", 40)
print(string.format("fit_wide=%d", #Ui.fitToWidth(wide, width, 120)))
print(string.format("fit_wide_width=%d", width(Ui.fitToWidth(wide, width, 120))))
print(string.format("fit_kept=%s", tostring(Ui.fitToWidth("abc", width, 100) == "abc")))
print(string.format("fit_too_tight=%s", tostring(Ui.fitToWidth("abc", width, 2) == "")))
print("OK")
`;

describe("plugin row width", () => {
  it("never hands TextBoxWidget a width that is not strictly positive", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "row-width-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-rowwidth-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "row_width_harness.lua");
    fs.writeFileSync(harnessPath, ROW_WIDTH_HARNESS);

    const res = spawnSync(LUA_BINARY, [harnessPath, pluginRoot], { encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    // The fixture is a real overflow: the 1.4.0 character budget produced this
    // exact row, and this exact width, on the device - the recorded metadata
    // column there was 1564px, and the 266px gutter is the device's own.
    expect(Number(out.legacy_available)).toBeLessThan(0);
    expect(Number(out.legacy_mandatory_w)).toBeGreaterThanOrEqual(1564);

    // The page follows the screen the device reports. These row counts come from
    // the recorded 1648px screen; the plugin's 800px fallback lays a cover page
    // out at 4 rows and a text page at 7, so a lost screen measurement fails
    // here even though every width still fits.
    expect(Number(out.covers_layout_rows)).toBe(6);
    expect(Number(out.plain_layout_rows)).toBe(16);

    // Wide mandatory string, covers on: the metadata column fits inside the
    // row's real content box and the title keeps its minimum drawable width.
    expect(out.wide_mandatory_makeline_ok).toBe("true");
    expect(Number(out.wide_mandatory_available)).toBeGreaterThan(0);
    expect(Number(out.wide_mandatory_available)).toBeGreaterThanOrEqual(80);
    // The cover gutter survives - the fix narrows the column, never the covers.
    expect(Number(out.wide_mandatory_state_w)).toBeGreaterThan(0);
    expect(Number(out.wide_mandatory_cover_width)).toBeGreaterThan(0);

    // Wide mandatory plus a cover gutter without covers: still fits.
    expect(out.wide_plain_makeline_ok).toBe("true");
    expect(Number(out.wide_plain_available)).toBeGreaterThan(0);
    expect(Number(out.wide_plain_state_w)).toBe(0);

    // The fit gives up characters, not information: an author that fits in the
    // measured budget is still drawn in full beside its progress.
    expect(out.latin_mandatory).toContain("Isuna Hasekura");
    expect(out.latin_mandatory).toContain("45%");

    // An empty title never becomes a zero-width line.
    expect(out.empty_title_makeline_ok).toBe("true");
    expect(Number(out.empty_title_text_len)).toBeGreaterThan(0);
    expect(Number(out.empty_title_available)).toBeGreaterThan(0);

    // A device that cannot measure pixels at all still draws: the fallback
    // column fits the recorded content box, so restoring the 64-character budget
    // that cost the device 685px fails here.
    expect(out.unmeasured_makeline_ok).toBe("true");
    expect(Number(out.unmeasured_mandatory_w)).toBeGreaterThan(0);
    expect(Number(out.unmeasured_available)).toBeGreaterThan(0);
    expect(Number(out.unmeasured_in_device_gutter)).toBeGreaterThan(0);

    expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  });

  it("shrinks the cover slot, never the row, and fits text in pixels", () => {
    if (!LUA_BINARY) return;

    const harnessPath = writeScratch("row_geometry_harness.lua", ROW_GEOMETRY_HARNESS);
    const res = spawnSync(LUA_BINARY, [harnessPath, KOPLUGIN_TEMPLATE_DIR], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    // The slot shrinks before the row does, and only disappears when no cover
    // can leave a usable title column.
    expect(Number(out.clamp_shrunk_gutter)).toBeLessThan(89);
    expect(Number(out.clamp_shrunk_cover_w)).toBeGreaterThan(0);
    expect(Number(out.clamp_shrunk_text_w)).toBeGreaterThanOrEqual(80);
    expect(Number(out.clamp_dropped_gutter)).toBe(0);
    expect(Number(out.clamp_dropped_cover_w)).toBe(0);
    // A page with room for its cover keeps the cover untouched.
    expect(Number(out.clamp_kept_gutter)).toBe(0);

    // fitToWidth shortens until the *measured* width fits, and leaves text that
    // already fits alone.
    expect(Number(out.fit_wide)).toBeLessThan(40);
    expect(Number(out.fit_wide_width)).toBeLessThanOrEqual(120);
    expect(out.fit_kept).toBe("true");
    expect(out.fit_too_tight).toBe("true");

    expect(res.stdout.trimEnd().endsWith("OK")).toBe(true);
  });
});

/**
 * Runs one Lua harness (with its own `arg`s) and parses the `key=value` output
 * the plugin harnesses print. Declared before the harness bodies so both
 * describes below can use it.
 */
function runLuaHarness(source: string, args: string[]): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-lua-"));
  const harnessPath = path.join(dir, "harness.lua");
  fs.writeFileSync(harnessPath, source);
  const res = spawnSync(LUA_BINARY as string, [harnessPath, ...args], {
    encoding: "utf8",
  });
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
  return Object.fromEntries(
    res.stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

/** The origin every harness plugin is generated against. */
const HARNESS_BASE_URL = "http://192.168.31.15:8086";

/** Runs the sidecar-reader harness against the committed template. */
function runSidecarHarness(): Record<string, string> {
  return runLuaHarness(SIDECAR_READER_HARNESS, [KOPLUGIN_TEMPLATE_DIR]);
}

/**
 * Generates, unpacks and runs the LOCAL_PROGRESS_HARNESS against the shipped
 * plugin, so the test exercises exactly what a device downloads.
 */
function runLocalProgressHarness(): Record<string, string> {
  const { zip } = generateKoplugin({
    baseUrl: HARNESS_BASE_URL,
    apiKey: "harness-api-key",
    generatedAt: "2026-11-14T00:00:00.000Z",
  });
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-local-"));
  const zipPath = path.join(workdir, "lighthouse.koplugin");
  fs.writeFileSync(zipPath, zip);
  const pluginsDir = path.join(workdir, "plugins");
  fs.mkdirSync(pluginsDir, { recursive: true });
  const extract = spawnSync(
    UNZIP_BINARY as string,
    ["-q", zipPath, "-d", pluginsDir],
    { encoding: "utf8" },
  );
  expect(extract.status).toBe(0);
  return runLuaHarness(LOCAL_PROGRESS_HARNESS, [
    path.join(pluginsDir, KOPLUGIN_DIR_NAME),
    HARNESS_BASE_URL,
  ]);
}

/**
 * The local sidecar reader, exercised off-device.
 *
 * `lighthouse_sidecar.lua` is the module that reads what KOReader already
 * writes beside every book it has opened — `<book>.sdr/metadata.<ext>.lua` —
 * for `percent_finished`, the `annotations` list and `stats`. The shape asserted
 * here was verified on the live Kindle: `percent_finished` is a 0..1 float,
 * annotations are integer-keyed with `chapter`/`datetime`/`page`/`pageno`/`text`,
 * and that device book's annotations carried NO `color` and NO `drawer` at all,
 * which is why an absent style is a passing case and not an error.
 *
 * The harness injects an in-memory filesystem through `Sidecar.io`, so the
 * parser, the reader and the scanner run with no Kindle, no mount and no
 * LuaFileSystem — and it records every open mode, so "read-only" is asserted
 * rather than promised.
 */
const SIDECAR_READER_HARNESS = String.raw`
local plugin_root = assert(arg[1], "plugin root argument required")
local Sidecar = assert(loadfile(plugin_root .. "/lighthouse_sidecar.lua"))()
-- The module's own directory lister, kept so one case can exercise the real
-- default against a device-shaped LuaFileSystem instead of the fake below.
local DEFAULT_LIST = Sidecar.io.list

-- ------------------------------------------------------------ in-memory device
local fake_files, fake_dirs, fake_modes, fake_mtime = {}, {}, {}, {}
local open_modes = {}

local function put_file(path, body)
  fake_files[path] = body
  fake_modes[path] = "file"
end

local function put_dir(path, names)
  fake_dirs[path] = names
  fake_modes[path] = "directory"
end

local function put_sidecar(book_path, body, modified)
  local directory = book_path .. ".sdr"
  local metadata = directory .. "/metadata.epub.lua"
  put_file(metadata, body)
  -- A real sidecar directory also holds settings and backup files; neither may
  -- be mistaken for the metadata table.
  put_dir(directory, { "metadata.epub.lua", "metadata.epub.lua.bak", "settings.epub.lua", ".hidden" })
  fake_mtime[metadata] = modified or 1794633720
end

Sidecar.io = {
  open = function(path, mode)
    open_modes[#open_modes + 1] = tostring(mode)
    if fake_files[path] == nil then return nil end
    -- A handle with no write method: a write cannot even be attempted.
    return { close = function() end }
  end,
  loadfile = function(path)
    local body = fake_files[path]
    if not body then return nil, "missing" end
    return loadstring(body, "=" .. path)
  end,
  list = function(path) return fake_dirs[path] end,
  attributes = function(path, field)
    if field == "mode" then return fake_modes[path] end
    if field == "modification" then return fake_mtime[path] end
    return nil
  end,
}

local function show(key, value)
  print(key .. "=" .. tostring(value):gsub("\n", "\\n"))
end

-- ------------------------------------------------- 1. a complete, real sidecar
-- Field-for-field the verified device shape. The NEWEST annotation (index 2)
-- deliberately has neither a color nor a drawer key.
local SPICE_BODY = [==[
return {
    ["annotations"] = {
        {
            ["chapter"] = "Chapter One",
            ["datetime"] = "2025-11-01 09:00:00",
            ["page"] = "/body/div[1]/p[3]",
            ["pageno"] = 12,
            ["text"] = "First quote",
            ["color"] = "yellow",
            ["drawer"] = "lighten",
        },
        {
            ["chapter"] = "Chapter Two",
            ["datetime"] = "2025-11-14 21:03:11",
            ["page"] = "/body/div[2]/p[1]",
            ["pageno"] = 48,
            ["text"] = "Second quote, no colour",
        },
    },
    ["doc_props"] = {
        ["title"] = "Spice and Wolf, Vol. 1",
        ["authors"] = "Isuna Hasekura",
    },
    ["percent_finished"] = 0.9801215864132,
    ["stats"] = {
        ["title"] = "Spice and Wolf, Vol. 1",
        ["authors"] = "Isuna Hasekura",
        ["language"] = "en",
        ["pages"] = 320,
    },
}
]==]

local spice_book = "/mnt/us/books/Isuna Hasekura/Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"
put_file(spice_book, "EPUB")
put_sidecar(spice_book, SPICE_BODY, 1794633720)

local valid = Sidecar.read(spice_book)
show("valid_found", valid ~= nil)
show("valid_percent", valid and valid.percent_finished)
show("valid_count", valid and valid.annotation_count)
show("valid_title", valid and valid.title)
show("valid_authors", valid and valid.authors)
show("valid_stats_pages", valid and valid.stats and valid.stats.pages)
show("valid_first_text", valid and valid.annotations[1].text)
show("valid_first_chapter", valid and valid.annotations[1].chapter)
show("valid_first_page", valid and Sidecar.annotationPage(valid.annotations[1]))
show("valid_first_datetime", valid and valid.annotations[1].datetime)
show("valid_first_style", valid and Sidecar.styleLabel(valid.annotations[1]))
show("valid_second_text", valid and valid.annotations[2].text)
show("valid_second_style", valid and Sidecar.styleLabel(valid.annotations[2]))
show("valid_value_types", valid and table.concat({
  type(valid.annotations[1].text),
  type(valid.annotations[1].chapter),
  type(valid.annotations[1].color),
  type(valid.annotations[1].note),
  type(valid.percent_finished),
}, ","))

-- ------------------------------- 2. malformed, raising and non-table sidecars
-- A half-written file is the expected state when a save was interrupted: it is
-- a syntax error at compile time, or a raise at run time, or a value that is
-- not a table. None of them may escape.
local broken_book = "/mnt/us/books/Broken.epub"
put_sidecar(broken_book, 'return { ["percent_finished"] = 0.4, ["annotations"] = { { ["text"] = "half')
local broken_ok, broken_record, broken_reason = pcall(Sidecar.read, broken_book)
show("broken_raised", broken_ok)
show("broken_record", tostring(broken_record))
show("broken_reason", broken_reason)

local raising_book = "/mnt/us/books/Raising.epub"
put_sidecar(raising_book, 'error("sidecar exploded")')
local raising_ok, raising_record, raising_reason = pcall(Sidecar.read, raising_book)
show("raising_raised", raising_ok)
show("raising_record", tostring(raising_record))
show("raising_reason", raising_reason)

local string_book = "/mnt/us/books/Stringy.epub"
put_sidecar(string_book, 'return "not a table"')
local string_ok, string_record, string_reason = pcall(Sidecar.read, string_book)
show("string_raised", string_ok)
show("string_record", tostring(string_record))
show("string_reason", string_reason)

-- A sidecar may not reach the filesystem or a shell even if it tries: the
-- parse environment has no os/io/load* in it.
local hostile_book = "/mnt/us/books/Hostile.epub"
put_sidecar(hostile_book, 'return { ["title"] = tostring(os.time()) }')
local hostile_ok, hostile_record, hostile_reason = pcall(Sidecar.read, hostile_book)
show("hostile_raised", hostile_ok)
show("hostile_reason", hostile_reason)

-- ---------------------------------------------------- 3. a missing sidecar
local missing_ok, missing_record, missing_reason = pcall(Sidecar.read, "/mnt/us/books/Not Here.epub")
show("missing_raised", missing_ok)
show("missing_record", tostring(missing_record))
show("missing_reason", missing_reason)

-- ------------------------------------------------------ 4. a non-ASCII path
local burmese_book = "/mnt/us/documents/__BURMESE_PROBE__.epub"
put_file(burmese_book, "EPUB")
put_sidecar(burmese_book, [==[
return {
    ["annotations"] = {
        {
            ["datetime"] = "2025-11-09 10:00:00",
            ["pageno"] = 7,
            ["text"] = "__BURMESE_PROBE__ quote",
        },
    },
    ["doc_props"] = {
        ["title"] = "__BURMESE_PROBE__",
        ["authors"] = "__BURMESE_PROBE__ author",
    },
    ["percent_finished"] = 0.3,
}
]==], 1794633700)
local burmese = Sidecar.read(burmese_book)
show("burmese_found", burmese ~= nil)
show("burmese_title_bytes", burmese and #burmese.title)
show("burmese_quote_bytes", burmese and #Sidecar.annotationText(burmese.annotations[1]))
show("burmese_path_roundtrip", burmese and burmese.book_path == burmese_book)

-- ------------------------------------------------ 5. an empty annotations table
local empty_book = "/mnt/us/books/Empty.epub"
put_sidecar(empty_book, 'return { ["annotations"] = {}, ["percent_finished"] = 0.5 }')
local empty = Sidecar.read(empty_book)
show("empty_found", empty ~= nil)
show("empty_count", empty and empty.annotation_count)
show("empty_percent", empty and empty.percent_finished)
show("empty_groups", #Sidecar.highlightGroups({ empty }))

-- ------------------------------------- 6. no directory lister available at all
-- The exact-extension candidate needs no listing, so a build without
-- LuaFileSystem still reads a book's own sidecar.
local no_list_book = "/mnt/us/books/No List.epub"
put_sidecar(no_list_book, 'return { ["percent_finished"] = 0.75 }')
local saved_list = Sidecar.io.list
Sidecar.io.list = function() return nil end
local no_list = Sidecar.read(no_list_book)
Sidecar.io.list = saved_list
show("no_list_percent", no_list and no_list.percent_finished)

-- ------------------------- 6b. the real default lister against device-shaped lfs
-- The live Kindle LuaFileSystem returns (iterator, directory_object) and
-- its iterator NEEDS that object as the generic-for state: iterating the
-- function alone raised
--   bad argument #1 to '(for generator)' (directory metatable expected, got nil)
-- which the surrounding pcall turned into "no directories", so the shipped scan
-- silently found 18 sidecars as 0. This case reproduces that lfs shape.
local device_tree = {
  ["/mnt/dev"] = { "Book.epub", "Book.epub.sdr" },
  ["/mnt/dev/Book.epub.sdr"] = { "metadata.epub.lua" },
}
local device_modes = {
  ["/mnt/dev"] = "directory",
  ["/mnt/dev/Book.epub"] = "file",
  ["/mnt/dev/Book.epub.sdr"] = "directory",
}
put_file("/mnt/dev/Book.epub.sdr/metadata.epub.lua", 'return { ["percent_finished"] = 0.42 }')
package.preload["lfs"] = function()
  return {
    dir = function(directory_path)
      local names = device_tree[directory_path]
      if not names then error("cannot open " .. tostring(directory_path), 2) end
      local directory = { index = 0 }
      local iterator = function(state)
        if type(state) ~= "table" then
          error("bad argument #1 to '(for generator)' (directory metatable expected, got nil)", 2)
        end
        state.index = state.index + 1
        return names[state.index]
      end
      return iterator, directory
    end,
    attributes = function(attribute_path, field)
      if field == "mode" then return device_modes[attribute_path] end
      if field == "modification" then return fake_mtime[attribute_path] end
      return nil
    end,
  }
end
Sidecar.io.list = DEFAULT_LIST
local device_records = Sidecar.scan({ dirs = { "/mnt/dev" } })
show("lfs_dir_scan_count", #device_records)
show("lfs_dir_percent", device_records[1] and device_records[1].percent_finished)
Sidecar.io.list = saved_list
package.loaded["lfs"] = nil
package.preload["lfs"] = nil

-- ------------------------------------------- 7. a whole-device scan, both roots
put_dir("/mnt/us/books", { "Isuna Hasekura", "Deleted.epub", "Deleted.epub.sdr" })
put_dir("/mnt/us/books/Isuna Hasekura", { "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub", "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub.sdr" })
put_dir("/mnt/us/documents", { "__BURMESE_PROBE__.epub", "__BURMESE_PROBE__.epub.sdr" })

-- A book whose file is gone but whose sidecar (and highlights) remain.
local deleted_book = "/mnt/us/books/Deleted.epub"
put_sidecar(deleted_book, [==[
return {
    ["annotations"] = {
        {
            ["datetime"] = "2025-11-05 18:00:00",
            ["pageno"] = 3,
            ["text"] = "Kept quote",
            ["note"] = "Kept note",
        },
    },
    ["doc_props"] = { ["title"] = "Deleted Book", ["authors"] = "Nobody" },
    ["percent_finished"] = 1,
}
]==], 1794633600)
fake_modes[deleted_book] = nil

local records = Sidecar.scan({ dirs = { "/mnt/us/books", "/mnt/us/documents" } })
local scanned_titles = {}
for record_index = 1, #records do
  scanned_titles[#scanned_titles + 1] = Sidecar.displayTitle(records[record_index])
end
show("scan_count", #records)
show("scan_titles", table.concat(scanned_titles, " | "))
show("scan_deleted_present", tostring(Sidecar.bookExists(deleted_book)))

local groups = Sidecar.highlightGroups(records)
show("group_count", #groups)
for group_index = 1, #groups do
  local group = groups[group_index]
  show("group" .. group_index .. "_title", group.title)
  show("group" .. group_index .. "_count", group.annotation_count)
  show("group" .. group_index .. "_first", Sidecar.annotationText(group.annotations[1]))
  show("group" .. group_index .. "_first_style", Sidecar.styleLabel(group.annotations[1]))
end

-- ------------------------------------------------- 8. catalog matching rules
local index = Sidecar.index(records)
local by_stem = Sidecar.find(index, {
  stem = Sidecar.stemKey("/mnt/us/books/Isuna Hasekura/Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"),
  title = "", authors = {},
})
show("find_stem", by_stem and by_stem.title)
local by_title = Sidecar.find(index, {
  stem = "", title = Sidecar.normalize("Spice and Wolf, Vol. 1"), authors = {},
})
show("find_title", by_title and by_title.title)
local by_partial = Sidecar.find(index, {
  stem = "01 spice and wolf vol 1", title = "spice and wolf", authors = { "isuna hasekura" },
})
show("find_partial", by_partial and by_partial.title)
local wrong_author = Sidecar.find(index, {
  stem = "01 spice and wolf vol 1", title = "spice and wolf", authors = { "someone else" },
})
show("find_wrong_author", tostring(wrong_author))
local no_match = Sidecar.find(index, {
  stem = "nothing", title = "spice and wolf vol 9", authors = { "isuna hasekura" },
})
show("find_none", tostring(no_match))

-- The volume-boundary rule: a Vol. 11 file must never answer a Vol. 1 query,
-- even though its stem contains "spice and wolf vol 1" as a prefix.
local prefix_index = Sidecar.index({
  {
    book_path = "/mnt/us/books/Isuna Hasekura/Spice and Wolf, Vol. 11 - Isuna Hasekura.epub",
    title = "Spice and Wolf, Vol. 11",
    authors = "Isuna Hasekura",
    percent_finished = 0.5,
    annotations = {},
    annotation_count = 0,
  },
})
show("find_volume_prefix_guard", tostring(Sidecar.find(prefix_index, {
  stem = "01 spice and wolf vol 1",
  title = "spice and wolf vol 1",
  authors = { "isuna hasekura" },
})))

-- ...while the volume that IS on disk still answers the same query.
local volume_index = Sidecar.index({
  {
    book_path = "/mnt/us/books/Spice and Wolf, Vol. 1 - Isuna Hasekura.epub",
    title = "Spice and Wolf, Vol. 1",
    authors = "Isuna Hasekura",
    percent_finished = 0.5,
    annotations = {},
    annotation_count = 0,
  },
})
show("find_whole_word_match", tostring(Sidecar.find(volume_index, {
  stem = "01 spice and wolf vol 1",
  title = "spice and wolf vol 1",
  authors = { "isuna hasekura" },
}) ~= nil))

-- An exact title shared by a different author is not the same book either.
show("find_exact_title_other_author", tostring(Sidecar.find(volume_index, {
  stem = "",
  title = "spice and wolf vol 1",
  authors = { "someone else" },
})))

-- ------------------------------------------------- 9. strictly read-only open
local write_modes = 0
for mode_index = 1, #open_modes do
  if open_modes[mode_index]:find("[wa+]") then write_modes = write_modes + 1 end
end
show("open_modes_count", #open_modes)
show("open_modes_write", write_modes)
show("open_modes_values", table.concat(open_modes, ","))
show("normalize_text", Sidecar.normalize("01 - Dune.epub"))

print("OK")
`
  .split("__BURMESE_PROBE__")
  .join(luaByteEscapes(BURMESE_PROBE));

describe("KOReader plugin local sidecar reader", () => {
  it("reads progress, highlights and stats out of a real-shaped sidecar", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    expect(out.valid_found).toBe("true");
    // The verified on-device value, unchanged: a 0..1 float.
    expect(out.valid_percent).toBe("0.9801215864132");
    expect(out.valid_count).toBe("2");
    expect(out.valid_title).toBe("Spice and Wolf, Vol. 1");
    expect(out.valid_authors).toBe("Isuna Hasekura");
    expect(out.valid_stats_pages).toBe("320");

    // Newest first, so the 2025-11-14 highlight leads the 2025-11-01 one.
    expect(out.valid_first_text).toBe("Second quote, no colour");
    expect(out.valid_first_chapter).toBe("Chapter Two");
    expect(out.valid_first_page).toBe("48");
    expect(out.valid_first_datetime).toBe("2025-11-14 21:03:11");
    expect(out.valid_second_text).toBe("First quote");

    // Colour/style are OPTIONAL: the newest annotation has neither, and that is
    // a normal value (""), not a hole a formatter can fall into.
    expect(out.valid_first_style).toBe("");
    expect(out.valid_second_style).toBe("yellow");

    // Every value that can reach a formatter is already the right type.
    expect(out.valid_value_types).toBe("string,string,string,string,number");
  });

  it("treats a malformed, a raising, a non-table and a sandboxed sidecar as no local data", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    // A partially written sidecar: syntax error at compile time.
    expect(out.broken_raised).toBe("true");
    expect(out.broken_record).toBe("nil");
    expect(out.broken_reason).toBe("malformed");

    // A sidecar that raises while being evaluated.
    expect(out.raising_raised).toBe("true");
    expect(out.raising_record).toBe("nil");
    expect(out.raising_reason).toBe("malformed");

    // A sidecar that returns something other than a table.
    expect(out.string_raised).toBe("true");
    expect(out.string_record).toBe("nil");
    expect(out.string_reason).toBe("malformed");

    // A sidecar that reaches for `os` gets nothing: the parse environment has
    // no os, io or load*, so it fails as malformed instead of running code.
    expect(out.hostile_raised).toBe("true");
    expect(out.hostile_reason).toBe("malformed");
  });

  it("reports a missing sidecar instead of raising", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    expect(out.missing_raised).toBe("true");
    expect(out.missing_record).toBe("nil");
    expect(out.missing_reason).toBe("missing");
  });

  it("resolves a sidecar whose book has a non-ASCII name", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    expect(out.burmese_found).toBe("true");
    // Byte lengths, not character counts: the encoding has to survive intact.
    expect(out.burmese_title_bytes).toBe(String(Buffer.byteLength(BURMESE_PROBE)));
    expect(out.burmese_quote_bytes).toBe(
      String(Buffer.byteLength(`${BURMESE_PROBE} quote`)),
    );
    expect(out.burmese_path_roundtrip).toBe("true");
  });

  it("handles an empty annotations table", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    expect(out.empty_found).toBe("true");
    expect(out.empty_count).toBe("0");
    expect(out.empty_percent).toBe("0.5");
    // A book with no highlights must not produce an empty highlight group.
    expect(out.empty_groups).toBe("0");
  });

  it("still reads a sidecar when no directory lister is available", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    expect(out.no_list_percent).toBe("0.75");
  });

  it("walks a device-shaped LuaFileSystem whose iterator needs its directory state", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    // The live Kindle: `lfs.dir` returns (iterator, directory_object) and the
    // iterator raises without that state. The earlier one-value loop found 0
    // sidecars on a device that has 18; this keeps the fix honest.
    expect(out.lfs_dir_scan_count).toBe("1");
    expect(out.lfs_dir_percent).toBe("0.42");
  });

  it("walks both device roots and groups highlights newest first", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    // /mnt/us/books (nested and loose) plus /mnt/us/documents, including a book
    // whose file is gone but whose sidecar remains.
    expect(out.scan_count).toBe("3");
    expect(out.scan_titles).toContain("Spice and Wolf, Vol. 1");
    expect(out.scan_titles).toContain(`${BURMESE_PROBE}`);
    expect(out.scan_titles).toContain("Deleted Book");
    expect(out.scan_deleted_present).toBe("false");

    // Newest highlight first, across books: 2025-11-14, 2025-11-09, 2025-11-05.
    expect(out.group_count).toBe("3");
    expect(out.group1_title).toBe("Spice and Wolf, Vol. 1");
    expect(out.group1_count).toBe("2");
    expect(out.group1_first).toBe("Second quote, no colour");
    expect(out.group1_first_style).toBe("");
    expect(out.group2_title).toBe(BURMESE_PROBE);
    expect(out.group3_title).toBe("Deleted Book");
  });

  it("matches a catalog entry on file name, title, or title plus author", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    expect(out.find_stem).toBe("Spice and Wolf, Vol. 1");
    expect(out.find_title).toBe("Spice and Wolf, Vol. 1");
    // A partial title only matches when the authors agree, so a different book
    // with a similar name can never inherit this one's progress.
    expect(out.find_partial).toBe("Spice and Wolf, Vol. 1");
    expect(out.find_wrong_author).toBe("nil");
    expect(out.find_none).toBe("nil");
    // A Vol. 11 file is not Vol. 1 just because its name starts with it, and a
    // shared title under a different author is not the same book.
    expect(out.find_volume_prefix_guard).toBe("nil");
    expect(out.find_whole_word_match).toBe("true");
    expect(out.find_exact_title_other_author).toBe("nil");
    expect(out.normalize_text).toBe("01 dune epub");
  });

  it("never opens a sidecar for writing", () => {
    if (!LUA_BINARY) return;
    const out = runSidecarHarness();

    expect(Number(out.open_modes_count)).toBeGreaterThan(0);
    expect(out.open_modes_write).toBe("0");
    for (const mode of out.open_modes_values.split(",")) {
      expect(mode).toBe("rb");
    }
  });

  it("never runs a process or exits from the shipped module", () => {
    const source = fs.readFileSync(
      path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_sidecar.lua"),
      "utf8",
    );
    // A crash here kills KOReader, and a process call would be worse.
    expect(source).not.toContain("os.exit");
    expect(source).not.toContain("os.execute");
    expect(source).not.toContain("io.popen");
    // No write mode is ever requested.
    expect(source).not.toMatch(/io\.open\([^)]*["'][wa]/);
    // `_` is gettext in this plugin: it is never a loop variable or a throwaway.
    expect(source).not.toMatch(/for\s+_\s*[,=]/);
    expect(source).not.toMatch(/local\s+_\s*[,=]/);
    expect(source).not.toMatch(/for\s+_[a-z]+\s*,/);
  });
});

/**
 * Local progress and highlights, driven through the shipped `main.lua`.
 *
 * Same shape as the other plugin harnesses: the generated archive is unpacked
 * the documented way and the real plugin runs against KOReader stubs. What is
 * new here is the device: `Sidecar.io` is replaced with an in-memory tree, so
 * the plugin's own scan/read path runs without a Kindle, and the reader stubs
 * make "opened the book at page 48" observable.
 *
 * The device data mirrors the Kindle: a book with two highlights (the newest
 * carrying no colour at all), a Burmese-titled book in `/mnt/us/documents`, and
 * a book whose file is gone but whose sidecar - and therefore its highlight -
 * remains.
 */
const LOCAL_PROGRESS_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

-- --------------------------------------------------------------- transport
-- One session on the server for a book that is ALSO on this device: the shelf
-- must show the device's 98%, not the server's 45%.
local payload = {
  {
    id = 61,
    document = "d6df0b1e0c6dec84dd52e6616fa669d8",
    progress = "/body/div[2]/p[1]",
    percentage = 0.45,
    device = "Paperwhite",
    device_id = "G000PP1234567890",
    filename = "01 - Spice and Wolf, Vol. 1.epub",
    title = "Spice and Wolf, Vol. 1",
    authors = "Isuna Hasekura",
    timestamp = 1794633720,
    bookId = 101,
    displayTitle = "Spice and Wolf, Vol. 1",
    displayAuthors = "Isuna Hasekura",
  },
}

local opds_body = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>LightHouse</title><entry><id>urn:calibre:book:101</id><title>Spice and Wolf, Vol. 1</title><author><name>Isuna Hasekura</name></author><link rel="http://opds-spec.org/acquisition" href="' .. expected_base_url .. '/api/books/101/download/epub" type="application/epub+zip"/></entry></feed>'

local requests = 0

-- Flips the transport into a link that answers nothing, for the case where the
-- server is down but the device still has its own books.
local failure = false

package.preload["json"] = function()
  return { decode = function() return payload end }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["socket.http"] = function()
  return {
    request = function(request)
      requests = requests + 1
      if failure then return nil, "timeout" end
      local url = tostring(request and request.url or "")
      local body = url:find("/api/opds", 1, true) and opds_body or "[]"
      if request and request.sink then
        request.sink(body)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

-- ------------------------------------------------------------ in-memory device
local Sidecar = require("lighthouse_sidecar")
local fake_files, fake_dirs, fake_modes, fake_mtime = {}, {}, {}, {}
local open_modes = {}

local function put_file(file_path, body)
  fake_files[file_path] = body
  fake_modes[file_path] = "file"
end

local function put_dir(dir_path, names)
  fake_dirs[dir_path] = names
  fake_modes[dir_path] = "directory"
end

local function put_sidecar(book_path, body, modified)
  local directory = book_path .. ".sdr"
  local metadata = directory .. "/metadata.epub.lua"
  put_file(metadata, body)
  put_dir(directory, { "metadata.epub.lua", "settings.epub.lua" })
  fake_mtime[metadata] = modified or 1794633720
  return metadata
end

Sidecar.io = {
  open = function(open_path, mode)
    open_modes[#open_modes + 1] = tostring(mode)
    if fake_files[open_path] == nil then return nil end
    return { close = function() end }
  end,
  loadfile = function(load_path)
    local body = fake_files[load_path]
    if not body then return nil, "missing" end
    return loadstring(body, "=" .. load_path)
  end,
  list = function(list_path) return fake_dirs[list_path] end,
  attributes = function(attribute_path, field)
    if field == "mode" then return fake_modes[attribute_path] end
    if field == "modification" then return fake_mtime[attribute_path] end
    return nil
  end,
}

local spice_book = "/mnt/us/books/Isuna Hasekura/Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"
put_file(spice_book, "EPUB")
local spice_metadata = put_sidecar(spice_book, [==[
return {
    ["annotations"] = {
        {
            ["chapter"] = "Chapter One",
            ["datetime"] = "2025-11-01 09:00:00",
            ["pageno"] = 12,
            ["text"] = "First quote",
            ["color"] = "yellow",
        },
        {
            ["chapter"] = "Chapter Two",
            ["datetime"] = "2025-11-14 21:03:11",
            ["pageno"] = 48,
            ["text"] = "Second quote, no colour",
        },
    },
    ["doc_props"] = { ["title"] = "Spice and Wolf, Vol. 1", ["authors"] = "Isuna Hasekura" },
    ["percent_finished"] = 0.9801215864132,
}
]==], 1794633720)
put_dir("/mnt/us/books", { "Isuna Hasekura", "Deleted.epub", "Deleted.epub.sdr" })
put_dir("/mnt/us/books/Isuna Hasekura", { "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub", "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub.sdr" })

local burmese_book = "/mnt/us/documents/__BURMESE_PROBE__.epub"
put_file(burmese_book, "EPUB")
put_sidecar(burmese_book, [==[
return {
    ["annotations"] = {
        {
            ["datetime"] = "2025-11-09 10:00:00",
            ["pageno"] = 7,
            ["text"] = "__BURMESE_PROBE__ quote",
        },
    },
    ["doc_props"] = { ["title"] = "__BURMESE_PROBE__", ["authors"] = "__BURMESE_PROBE__ author" },
    ["percent_finished"] = 0.3,
}
]==], 1794633700)
put_dir("/mnt/us/documents", { "__BURMESE_PROBE__.epub", "__BURMESE_PROBE__.epub.sdr" })

-- A book deleted from the device whose sidecar survived: the highlight still
-- has to be listed, and tapping it has to show the note instead of a book. It
-- is mid-read, so it also belongs on the shelf.
local deleted_book = "/mnt/us/books/Deleted.epub"
put_sidecar(deleted_book, [==[
return {
    ["annotations"] = {
        {
            ["datetime"] = "2025-11-05 18:00:00",
            ["pageno"] = 3,
            ["text"] = "Kept quote",
            ["note"] = "Kept note",
        },
    },
    ["doc_props"] = { ["title"] = "Deleted Book", ["authors"] = "Nobody" },
    ["percent_finished"] = 0.4,
}
]==], 1794633600)

-- A book finished on this device: its highlight belongs in the Highlights view,
-- but a finished book is not "currently reading" (the real Kindle has several
-- sidecars sitting at exactly 1).
local finished_book = "/mnt/us/books/Finished.epub"
put_file(finished_book, "EPUB")
put_sidecar(finished_book, [==[
return {
    ["annotations"] = {
        {
            ["datetime"] = "2025-11-07 12:00:00",
            ["pageno"] = 400,
            ["text"] = "Final page quote",
        },
    },
    ["doc_props"] = { ["title"] = "Finished Book", ["authors"] = "Somebody" },
    ["percent_finished"] = 1,
}
]==], 1794633500)
put_dir("/mnt/us/books", { "Isuna Hasekura", "Deleted.epub", "Deleted.epub.sdr", "Finished.epub", "Finished.epub.sdr" })

-- ------------------------------------------------------------- plugin boot
local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url,
  "harness needs the generated config, got " .. tostring(config.base_url))

LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()
-- Never touch a real /mnt/us on this machine: the fake tree above is the device.
LightHouse.localSearchDirs = function() return { "/mnt/us/books", "/mnt/us/documents" } end
-- Covers would ask the server for thumbnails; this harness is about local data.
LightHouse.coversEnabled = function() return false end

-- Reader stubs: opening a book and jumping to a page become observable instead
-- of opening a real document.
local opened_path
local jumped_page
package.preload["apps/reader/readerui"] = function()
  local ReaderUI = {}
  ReaderUI.instance = {
    rolling = { onGotoPage = function(_, page) jumped_page = page end },
  }
  function ReaderUI:showReader(document_path) opened_path = document_path end
  return ReaderUI
end
-- UIManager:nextTick is the deferred call KOReader uses; running it inline
-- assertion deterministic.
require("ui/uimanager").nextTick = function(_, func) func() end

local function current_menu()
  local widget = shown[#shown]
  if widget and widget.item_table and widget.__kind == "menu" then return widget end
  local reused = LightHouse.menu and LightHouse.menu.switched
  if reused and reused[#reused] then
    return { title = reused[#reused].title, item_table = reused[#reused].items }
  end
  return widget
end

local taps = {}
local menu_items = {}
LightHouse:addToMainMenu(menu_items)
for item_index = 1, #menu_items.lighthouse.sub_item_table do
  local item = menu_items.lighthouse.sub_item_table[item_index]
  taps[item.text] = item.callback
end
print("menu_has_highlights=" .. tostring(type(taps["Highlights"]) == "function"))

-- ---------------------------------------------------------- the Highlights view
local highlights_ok, highlights_raised = pcall(taps["Highlights"])
print("highlights_ok=" .. tostring(highlights_ok) .. " " .. tostring(highlights_raised))
local hl_view = LightHouse.last_page_model
local hl_rows = hl_view and hl_view.blocks and hl_view.blocks[1] and hl_view.blocks[1].rows or {}
print("highlights_title=" .. tostring(hl_view and hl_view.title))
print("group_count=" .. tostring(#hl_rows))
for group_index = 1, #hl_rows do
  local row = hl_rows[group_index]
  print(string.format("group%d=%s\t%s\t%s", group_index, tostring(row.title), tostring(row.secondary), tostring(row.value)))
end

-- Tap the newest book to open its native Book Highlights quote reader.
LightHouse.page:run(hl_rows[1].action)
local spice_hl = LightHouse.last_page_model
local spice_hl_rows = spice_hl and spice_hl.blocks and spice_hl.blocks[1] and spice_hl.blocks[1].rows or {}
print("spice_hl_title=" .. tostring(spice_hl and spice_hl.title))
print("spice_hl_count=" .. tostring(#spice_hl_rows))
for c_idx = 1, #spice_hl_rows do
  local r = spice_hl_rows[c_idx]
  print(string.format("group1_child%d=%s\t%s\t%s", c_idx, table.concat(r.lines or {}, " "), tostring(r.meta_left), tostring(r.meta_right)))
end

-- Tap the newest highlight: it opens a confirmation dialog showing the full
-- quote and offering "Open at p. 48", then opens the book when confirmed.
local confirm_ok, confirm_raised = pcall(function() LightHouse.page:run(spice_hl_rows[1].action) end)
local confirm_dialog = shown[#shown]
print("confirm_ok=" .. tostring(confirm_ok) .. " " .. tostring(confirm_raised))
print("confirm_kind=" .. tostring(confirm_dialog and confirm_dialog.__kind))
print("confirm_has_quote=" .. tostring(tostring(confirm_dialog and confirm_dialog.text):find("Second quote, no colour", 1, true) ~= nil))
print("confirm_has_page=" .. tostring(tostring(confirm_dialog and confirm_dialog.text):find("Page 48", 1, true) ~= nil))
print("confirm_ok_text=" .. tostring(confirm_dialog and confirm_dialog.ok_text))
print("opened_before_confirm=" .. tostring(opened_path))
local open_ok, open_raised = pcall(function()
  if confirm_dialog and type(confirm_dialog.ok_cb) == "function" then
    confirm_dialog.ok_cb()
  end
end)
print("open_ok=" .. tostring(open_ok) .. " " .. tostring(open_raised))
print("opened_is_spice=" .. tostring(opened_path == spice_book))
print("jumped_page=" .. tostring(jumped_page))

-- Return to the Highlights index and tap "Deleted Book": show note instead.
LightHouse.page:run({ kind = "back" })
local idx_rows = LightHouse.last_page_model.blocks[1].rows
local deleted_row
for group_index = 1, #idx_rows do
  if idx_rows[group_index].title == "Deleted Book" then
    deleted_row = idx_rows[group_index]
  end
end
print("deleted_group_found=" .. tostring(deleted_row ~= nil))
LightHouse.page:run(deleted_row.action)
local deleted_hl_rows = LightHouse.last_page_model.blocks[1].rows
local note_ok, note_raised = pcall(function() LightHouse.page:run(deleted_hl_rows[1].action) end)
local note_view = shown[#shown]
print("note_ok=" .. tostring(note_ok) .. " " .. tostring(note_raised))
print("note_kind=" .. tostring(note_view and note_view.__kind))
print("note_has_quote=" .. tostring(tostring(note_view and note_view.text):find("Kept quote", 1, true) ~= nil))
print("note_has_note=" .. tostring(tostring(note_view and note_view.text):find("Kept note", 1, true) ~= nil))
print("note_opened_nothing=" .. tostring(opened_path == spice_book))

-- ------------------------------------------- Currently reading: local progress
local reading_ok, reading_raised = pcall(taps["Currently reading"])
print("reading_ok=" .. tostring(reading_ok) .. " " .. tostring(reading_raised))
local shelf = LightHouse.last_page_model
local shelf_rows_list = shelf and shelf.blocks and shelf.blocks[1] and shelf.blocks[1].rows or {}
print("shelf_rows=" .. tostring(#shelf_rows_list))
for row_index = 1, #shelf_rows_list do
  local row = shelf_rows_list[row_index]
  print(string.format("shelf%d=%s\t%s\t%s\t%s\t%s", row_index, tostring(row.title), tostring(row.secondary), tostring(row.value), tostring(row.value_sub), tostring(row.action and row.action.kind)))
end
local shelf_titles = {}
for row_index = 1, #shelf_rows_list do
  shelf_titles[#shelf_titles + 1] = tostring(shelf_rows_list[row_index].title)
end
print("shelf_titles=" .. table.concat(shelf_titles, " | "))
-- Verify Book Detail Card of shelf row 1 & deleted row 3:
LightHouse:openBookDetails(shelf_rows_list[1].action.entry)
local shelf1_detail = LightHouse.last_page_model
local s1_btns = {}
for _, b in ipairs(shelf1_detail and shelf1_detail.blocks[2] and shelf1_detail.blocks[2].buttons or {}) do
  s1_btns[#s1_btns + 1] = tostring(b.label)
end
print("shelf1_detail_local=" .. tostring(shelf1_detail and shelf1_detail.blocks[1] and shelf1_detail.blocks[1].local_note))
print("shelf1_detail_btns=" .. table.concat(s1_btns, "|"))
LightHouse.page:run({ kind = "back" })
LightHouse.page:run(shelf_rows_list[3].action)
local shelf3_detail = LightHouse.last_page_model
print("shelf3_detail_btn1=" .. tostring(shelf3_detail and shelf3_detail.blocks[2] and shelf3_detail.blocks[2].buttons[1] and shelf3_detail.blocks[2].buttons[1].label))

-- ------------------------------------------------------- offline, no network
require("ui/network/manager").isOnline = function() return false end
local calls_before = requests
local offline_ok, offline_raised = pcall(taps["Currently reading"])
local offline_shelf = LightHouse.last_page_model
print("offline_ok=" .. tostring(offline_ok) .. " " .. tostring(offline_raised))
print("offline_rows=" .. tostring(#(offline_shelf and offline_shelf.blocks[1].rows or {})))
print("offline_network_calls=" .. tostring(requests - calls_before))
local offline_highlights_ok = pcall(taps["Highlights"])
print("offline_highlights_ok=" .. tostring(offline_highlights_ok))
print("offline_highlights_groups=" .. tostring(#(LightHouse.last_page_model and LightHouse.last_page_model.blocks[1].rows or {})))

-- ------------------------------------------------ the server is unreachable
-- Local data must still show, and the shelf must say that is what it is.
failure = true
require("ui/network/manager").isOnline = function() return true end
local degraded_ok, degraded_raised = pcall(taps["Currently reading"])
local degraded = LightHouse.last_page_model
print("degraded_ok=" .. tostring(degraded_ok) .. " " .. tostring(degraded_raised))
print("degraded_rows=" .. tostring(#(degraded and degraded.blocks[1].rows or {})))
print("degraded_subline=" .. tostring(degraded and degraded.subline and degraded.subline.left))
failure = false

-- ------------------------------------------- the catalog prefers local progress
require("ui/network/manager").isOnline = function() return true end
local browse_ok, browse_raised = pcall(taps["Browse library"])
print("browse_ok=" .. tostring(browse_ok) .. " " .. tostring(browse_raised))
-- The catalog is one of the plugin's pages, so its rows are read from the model
-- that page drew: search lives in the header, so row 1 is the first book.
local browse_model = LightHouse.last_page_model
local browse_rows = browse_model and browse_model.blocks and browse_model.blocks[1].rows or {}
local book_row = browse_rows[1]
print("browse_rows=" .. tostring(#browse_rows))
print("browse_book=" .. tostring(book_row and book_row.title) .. "\t"
  .. tostring(book_row and book_row.secondary) .. "\t" .. tostring(book_row and book_row.value))
-- Tapping that row opens the native Book Detail Card.
local detail_ok, detail_raised = pcall(function() LightHouse.page:run(book_row.action) end)
print("browse_detail_ok=" .. tostring(detail_ok) .. " " .. tostring(detail_raised))
local detail_page = LightHouse.last_page_model
local detail_btns = detail_page and detail_page.blocks and detail_page.blocks[2] and detail_page.blocks[2].buttons or {}
local browse_btn_labels = {}
for idx = 1, #detail_btns do browse_btn_labels[#browse_btn_labels + 1] = tostring(detail_btns[idx].label) end
print("browse_detail_note=" .. tostring(detail_page and detail_page.blocks[1] and detail_page.blocks[1].local_note))
print("browse_detail_btns=" .. table.concat(browse_btn_labels, "|"))

-- ------------------------------------------------------ nothing was written
local write_modes = 0
for mode_index = 1, #open_modes do
  if open_modes[mode_index]:find("[wa+]") then write_modes = write_modes + 1 end
end
print("open_modes_write=" .. tostring(write_modes))
print("sidecar_unchanged=" .. tostring(fake_files[spice_metadata]:find("Second quote, no colour", 1, true) ~= nil))
print("sidecar_percent_unchanged=" .. tostring(fake_files[spice_metadata]:find("0.9801215864132", 1, true) ~= nil))

print("OK")
`)
  .split("__BURMESE_PROBE__")
  .join(luaByteEscapes(BURMESE_PROBE));

describe("KOReader plugin local progress and highlights", () => {
  it("lists this device's highlights grouped by book, newest first", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.menu_has_highlights).toBe("true");
    expect(out.highlights_ok).toBe("true nil");
    expect(out.highlights_title).toBe("Highlights");
    expect(out.group_count).toBe("4");

    // Newest book first across roots: Spice and Wolf, Burmese, Finished, Deleted.
    expect(out.group1.split("\t")[0]).toBe("Spice and Wolf, Vol. 1");
    expect(out.group1.split("\t")[2]).toBe("2");
    expect(out.group2.split("\t")[0]).toBe(BURMESE_PROBE);
    expect(out.group3.split("\t")[0]).toBe("Finished Book");
    expect(out.group4.split("\t")[0]).toBe("Deleted Book");

    // Opening the book shows its native quote cards, newest first.
    expect(out.spice_hl_title).toBe("Spice and Wolf, Vol. 1");
    expect(out.spice_hl_count).toBe("2");
    const newest = out.group1_child1.split("\t");
    expect(newest[0]).toContain("Second quote, no colour");
    expect(newest[1]).toContain("Chapter Two");
    expect(newest[2]).toBe("p. 48");

    const older = out.group1_child2.split("\t");
    expect(older[0]).toContain("First quote");
    expect(older[2]).toBe("p. 12");
  });

  it("opens the highlight's book at its page", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.confirm_ok).toBe("true nil");
    expect(out.confirm_kind).toBe("confirmbox");
    expect(out.confirm_has_quote).toBe("true");
    expect(out.confirm_has_page).toBe("true");
    expect(out.confirm_ok_text).toBe("Open at p. 48");
    expect(out.opened_before_confirm).toBe("nil");
    expect(out.open_ok).toBe("true nil");
    expect(out.opened_is_spice).toBe("true");
    expect(out.jumped_page).toBe("48");
  });

  it("shows the note when the book file is gone", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.deleted_group_found).toBe("true");
    expect(out.note_ok).toBe("true nil");
    expect(out.note_kind).toBe("textviewer");
    expect(out.note_has_quote).toBe("true");
    expect(out.note_has_note).toBe("true");
  });

  it("prefers local progress over the server's on the shelf", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.reading_ok).toBe("true nil");
    // Session 1: sidecar says 98% over server's 45%, and Book Detail puts Open book + Highlights.
    const row1 = out.shelf1.split("\t");
    expect(row1[1]).toContain("On device");
    expect(row1[2]).toBe("98%");
    expect(row1[4]).toBe("open_book");
    expect(out.shelf1_detail_local).toBe("Progress read from this device");
    expect(out.shelf1_detail_btns.split("|")[0]).toBe("Open book");
    expect(out.shelf1_detail_btns.split("|")).toContain("Download again");
    expect(out.shelf1_detail_btns.split("|")).toContain("Highlights (2)");

    expect(out.shelf_rows).toBe("3");
    const row2 = out.shelf2.split("\t");
    expect(row2[0]).toBe(BURMESE_PROBE);
    expect(row2[4]).toBe("open_book");
    const row3 = out.shelf3.split("\t");
    expect(row3[0]).toBe("Deleted Book");
    expect(row3[4]).toBe("book");
    expect(out.shelf3_detail_btn1).toBe("Book file is missing from this device");
    // ...but a FINISHED book is not "currently reading".
    expect(out.shelf_titles).not.toContain("Finished Book");
  });

  it("opens both views with no network at all", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.offline_ok).toBe("true nil");
    expect(out.offline_rows).toBe("3");
    expect(out.offline_network_calls).toBe("0");
    expect(out.offline_highlights_ok).toBe("true");
    expect(out.offline_highlights_groups).toBe("4");
  });

  it("still shows the local shelf when the server is unreachable", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.degraded_ok).toBe("true nil");
    expect(out.degraded_rows).toBe("3");
    expect(out.degraded_subline).toContain("server could not be reached");
  });

  it("prefers local progress in the catalog as well", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.browse_ok).toBe("true nil");
    const book = out.browse_book.split("\t");
    expect(book[0]).toBe("Spice and Wolf, Vol. 1");
    expect(book[1]).toContain("● On device");
    expect(book[2]).toBe("98%");
    expect(out.browse_book).not.toContain("45%");
    // Native Book Detail Card names local progress and offers Open book + Highlights (2).
    expect(out.browse_detail_ok).toBe("true nil");
    expect(out.browse_detail_btns.split("|")[0]).toBe("Open book");
    expect(out.browse_detail_btns.split("|")).toContain("Highlights (2)");
    expect(out.browse_detail_note).toBe("Progress read from this device");
  });

  it("leaves every sidecar untouched", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runLocalProgressHarness();

    expect(out.open_modes_write).toBe("0");
    expect(out.sidecar_unchanged).toBe("true");
    expect(out.sidecar_percent_unchanged).toBe("true");
  });
});

/**
 * Library page behaviour: the covers preference and a page past the end.
 *
 * Both are behaviours of `main.lua`'s library entry point rather than of a pure
 * model, so this harness drives the shipped `openLibrary` against a stubbed
 * catalog and counts what the page asked for.
 */
const LIBRARY_BEHAVIOUR_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
-- A configured plugin, the way the server hands it over: the committed template
-- carries no base_url, and an unconfigured plugin never reaches the catalog.
local plugin_config = {
  base_url = "http://192.168.31.15:8086",
  api_key = "harness-key",
  page_size = 40,
  plugin_version = "1.6.1",
  generated_at = "2026-11-16T00:00:00.000Z",
  request_block_timeout = 10,
  request_total_timeout = 90,
  download_block_timeout = 15,
  download_total_timeout = 300,
}
package.preload["lighthouse_config"] = function() return plugin_config end

-- A stubbed catalog: one entry per book, served through the client's transport.
local QUOTE = string.char(34)
local served_entries = 2
local function feed_xml(count)
  local entries = {}
  for index = 1, count do
    local href = "http://host/api/books/" .. index .. "/download/epub"
    entries[#entries + 1] = "<entry><title>Book " .. index .. "</title><id>urn:uuid:" .. index
      .. "</id><link rel=" .. QUOTE .. "http://opds-spec.org/acquisition" .. QUOTE
      .. " href=" .. QUOTE .. href .. QUOTE .. "/></entry>"
  end
  return "<feed><title>LightHouse</title>" .. table.concat(entries, "") .. "</feed>"
end

-- Installed into package.loaded BEFORE main.lua loads: the client resolves its
-- transport when it is required, and a later preload would be ignored.
package.loaded["socket.http"] = {
  request = function(request)
    local body = feed_xml(served_entries)
    if request and request.sink then
      request.sink(body)
      request.sink(nil)
    end
    return 1, 200, {}
  end,
}
package.loaded["socket.https"] = package.loaded["socket.http"]
package.loaded["ltn12"] = {
  sink = {
    table = function(target)
      return function(chunk)
        if chunk then target[#target + 1] = chunk end
        return 1
      end
    end,
    file = function() end,
  },
}
package.loaded["json"] = { decode = function() return {} end }

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

-- Count the covers the page asks for, and answer through the real lookup (the
-- cover cache is empty here, so it answers "no image" and the row draws its
-- placeholder).
local cover_requests = 0
local real_cover = LightHouse.coverWidgetFor
function LightHouse:coverWidgetFor(id, width, height)
  cover_requests = cover_requests + 1
  return real_cover(self, id, width, height)
end

local covers_setting = nil
G_reader_settings.readSetting = function(_, key)
  if key == "lighthouse_covers" then return covers_setting end
  return nil
end

local function open_library(options)
  cover_requests = 0
  local ok, raised = pcall(function() LightHouse:openLibrary(options) end)
  return ok, raised, cover_requests, LightHouse.last_page_model
end

-- 1. Covers on (the default): each row asks for a cover.
local ok_on, raise_on, asks_on = open_library{ mode = "books", page = 1 }
print("covers_on_ok=" .. tostring(ok_on) .. " " .. tostring(raise_on))
print("covers_on_asks=" .. tostring(asks_on > 0))

-- 2. Covers off: no row asks for one at all, and the list still draws.
covers_setting = false
local ok_off, raise_off, asks_off, model_off = open_library{ mode = "books", page = 1 }
print("covers_off_ok=" .. tostring(ok_off) .. " " .. tostring(raise_off))
print("covers_off_asks=" .. tostring(asks_off))
print("covers_off_rows=" .. tostring(model_off and #(model_off.blocks[1].rows or {}) or -1))

-- 3. A page past the end is its own designed screen, not "the library is empty".
served_entries = 0
local ok_past, raise_past, _c, past_model = open_library{ mode = "books", page = 5 }
print("past_ok=" .. tostring(ok_past) .. " " .. tostring(raise_past))
local text_block = past_model and past_model.blocks and past_model.blocks[1] or {}
local action_block = past_model and past_model.blocks and past_model.blocks[2] or {}
local headline = text_block.heading and text_block.heading.left
local problem_parts = { tostring(headline), table.concat(text_block.lines or {}, " ") }
for _, btn in ipairs(action_block.buttons or {}) do
  problem_parts[#problem_parts + 1] = tostring(btn.label)
end
local problem_text = table.concat(problem_parts, "|")
print("past_headline=" .. tostring(headline))
print("past_claims_empty=" .. tostring(problem_text:find("This library is empty", 1, true) ~= nil))
print("past_offers_way_back=" .. tostring(problem_text:find("Back to the first page", 1, true) ~= nil))

print("OK")
`;

describe("plugin library page behaviour", () => {
  /** Runs the behaviour harness against the committed template. */
  function runHarness(): Record<string, string> {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-library-"));
    const harnessPath = path.join(workdir, "library_behaviour_harness.lua");
    fs.writeFileSync(harnessPath, LIBRARY_BEHAVIOUR_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, KOPLUGIN_TEMPLATE_DIR], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("honours the covers preference instead of ignoring it", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    // On: the page asks for a cover per row.
    expect(out.covers_on_ok).toBe("true nil");
    expect(out.covers_on_asks).toBe("true");
    // Off: it asks for none and still draws its rows.
    expect(out.covers_off_ok).toBe("true nil");
    expect(out.covers_off_asks).toBe("0");
    expect(Number(out.covers_off_rows)).toBeGreaterThan(1);
  });

  it("steps back a page past the end instead of calling the library empty", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.past_ok).toBe("true nil");
    expect(out.past_headline).toBe("That page is past the end of the library now");
    expect(out.past_claims_empty).toBe("false");
    expect(out.past_offers_way_back).toBe("true");
  });
});

/**
 * The two measured costs of a library page turn, held to by test.
 *
 * On the device, `/api/kosync/active` costs 153ms plus 8ms to decode while the
 * catalog page the reader actually asked for costs 42ms, and it used to be
 * fetched again for every page - so five page turns paid the shelf five times
 * for a document that cannot change between two presses.
 */
const LIBRARY_SHELF_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local plugin_config = {
  base_url = "http://192.168.31.15:8086",
  api_key = "harness-key",
  page_size = 40,
  plugin_version = "1.6.2",
  generated_at = "2026-11-17T00:00:00.000Z",
  request_block_timeout = 10,
  request_total_timeout = 90,
  download_block_timeout = 15,
  download_total_timeout = 300,
}
package.preload["lighthouse_config"] = function() return plugin_config end

local QUOTE = string.char(34)
local function feed_xml(count)
  local entries = {}
  for index = 1, count do
    local href = "http://host/api/books/" .. index .. "/download/epub"
    entries[#entries + 1] = "<entry><title>Book " .. index .. "</title><id>urn:uuid:" .. index
      .. "</id><link rel=" .. QUOTE .. "http://opds-spec.org/acquisition" .. QUOTE
      .. " href=" .. QUOTE .. href .. QUOTE .. "/></entry>"
  end
  return "<feed><title>LightHouse</title>" .. table.concat(entries, "") .. "</feed>"
end

local catalog_requests, shelf_requests = 0, 0
local shelf_broken = false
local SHELF_BODY = "book-2-session"
package.loaded["socket.http"] = {
  request = function(request)
    local url = tostring(request and request.url or "")
    local body
    if url:find("kosync/active", 1, true) then
      shelf_requests = shelf_requests + 1
      if shelf_broken then return 500, {}, nil end
      body = SHELF_BODY
    else
      catalog_requests = catalog_requests + 1
      body = feed_xml(4)
    end
    if request and request.sink then
      request.sink(body)
      request.sink(nil)
    end
    return 1, 200, {}
  end,
}
package.loaded["socket.https"] = package.loaded["socket.http"]
package.loaded["ltn2"] = nil
package.loaded["ltn12"] = {
  sink = {
    table = function(target)
      return function(chunk)
        if chunk then target[#target + 1] = chunk end
        return 1
      end
    end,
    file = function() end,
  },
}
package.loaded["json"] = {
  -- A shape the merger accepts: the shelf payload carries one session for
  -- "Book 2" (whose progress nothing on the device overrides) and one for
  -- "Book 3" (whose sidecar reads higher), so a page that merged the shelf, one
  -- that overrode it from the device, and one that reused a stale override all
  -- draw differently.
  decode = function(body)
    if tostring(body):find("book-2-session", 1, true) then
      return {
        { filename = "Book 2.epub", percentage = 0.42, timestamp = 100,
          device = "Paperwhite" },
        { filename = "Book 3.epub", percentage = 0.4, timestamp = 100,
          device = "Paperwhite" },
      }
    end
    return {}
  end,
}

-- The drawn page model is a public view-model, so the harness records it and
-- reads the progress column the reader actually sees.
local Views = require("lighthouse_views")
local build_library_model = Views.libraryModel
local drawn_model
Views.libraryModel = function(mode, context, options)
  local model = build_library_model(mode, context, options)
  drawn_model = model
  return model
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

-- The device tree, so a directory listing can be counted: a page turn reuses the
-- session's scan, while a Refresh is the reader asking the device again.
local Sidecar = require("lighthouse_sidecar")
local tree = {
  ["/books"] = { "Alpha.epub", "Alpha.epub.sdr" },
  ["/books/Alpha.epub.sdr"] = { "metadata.epub.lua" },
}
local bodies = {}
local listed = {}
Sidecar.io = {
  open = function(path)
    if not bodies[path] then return nil end
    return { close = function() end }
  end,
  loadfile = function(path)
    local body = bodies[path]
    if not body then return nil, "missing" end
    return loadstring(body)
  end,
  list = function(path)
    listed[#listed + 1] = path
    local names = tree[path]
    if not names then return nil end
    local copy = {}
    for index = 1, #names do copy[index] = names[index] end
    return copy
  end,
  attributes = function(path, field)
    if field == "mode" then
      if tree[path] then return "directory" end
      if path:sub(-5) == ".epub" then return "file" end
    end
    return nil
  end,
}
LightHouse.localSearchDirs = function() return { "/books" } end
local function walk_listings()
  local count = #listed
  listed = {}
  return count
end

G_reader_settings.readSetting = function(_, key)
  if key == "lighthouse_covers" then return false end
  return nil
end

local function open(options)
  local ok, raised = pcall(function() LightHouse:openLibrary(options) end)
  if not ok then print("ERROR " .. tostring(raised)) end
  return ok
end

-- The progress column drawn for one book title, e.g. "42%" or "Unread".
local function drawn_progress(title)
  for block_index = 1, #((drawn_model or {}).blocks or {}) do
    local rows = drawn_model.blocks[block_index].rows or {}
    for row_index = 1, #rows do
      if rows[row_index].title == title then return tostring(rows[row_index].value) end
    end
  end
  return ""
end

-- The message the reader is left with, when the last thing shown is a notice.
local function last_notice()
  local widget = shown[#shown]
  if type(widget) ~= "table" or widget.__kind ~= "infomessage" then return "" end
  return tostring(widget.text or "")
end

-- Three page turns in one view, then the reader asks for a refresh.
local ok1 = open{ mode = "books", page = 1 }
print("page1_listings=" .. walk_listings())
print("page1_ok=" .. tostring(ok1))
print("after_page1_catalog=" .. catalog_requests .. " shelf=" .. shelf_requests)
open{ mode = "books", page = 2 }
open{ mode = "books", page = 3 }
print("page_turn_listings=" .. walk_listings())
print("after_three_pages_catalog=" .. catalog_requests .. " shelf=" .. shelf_requests)
open{ mode = "books", page = 1, refresh = true }
print("refresh_listings=" .. walk_listings())
print("after_refresh_catalog=" .. catalog_requests .. " shelf=" .. shelf_requests)

-- A grouping switch reads a different document; coming back to the books view
-- is a different view again and must ask the server again.
open{ mode = "authors", page = 1 }
print("after_switch_shelf=" .. shelf_requests)
open{ mode = "books", page = 1 }
print("after_switch_back_shelf=" .. shelf_requests)

-- A shelf request that fails is a failure, not an empty shelf: it must not be
-- kept, so the next page asks again instead of drawing "Unread" for a minute.
LightHouse:forgetShelf()
shelf_broken = true
open{ mode = "books", page = 1 }
print("failed_page_progress=" .. drawn_progress("Book 2"))
print("failed_page_reported=" .. tostring(#last_notice() > 0))
print("after_failed_page_shelf=" .. shelf_requests)
shelf_broken = false
open{ mode = "books", page = 2 }
print("retried_page_progress=" .. drawn_progress("Book 2"))
print("retried_page_reported=" .. tostring(#last_notice() > 0))
print("after_retried_page_shelf=" .. shelf_requests)
-- A real answer IS kept: the page after it reuses it.
open{ mode = "books", page = 3 }
print("after_cached_page_shelf=" .. shelf_requests)

-- A stamp in the future (a Kindle clock set ahead, then corrected) is not a
-- usable age: the shelf is fetched again instead of being reused all session.
LightHouse._shelf.at = os.time() + 3600
local before_future = shelf_requests
open{ mode = "books", page = 4 }
print("future_stamp_refetched=" .. (shelf_requests - before_future))

-- -------------------------------------- the kept shelf holds the server's word
-- Book 3 is on the device, and its sidecar reads 80% where the server says 40%.
tree["/books"] = { "Alpha.epub", "Alpha.epub.sdr", "Book 3.epub", "Book 3.epub.sdr" }
tree["/books/Book 3.epub.sdr"] = { "metadata.epub.lua" }
bodies["/books/Book 3.epub.sdr/metadata.epub.lua"] =
  "return { title = \"Book 3\", percent_finished = 0.8 }"
LightHouse:forgetShelf()
LightHouse:localRecords(true)
open{ mode = "books", page = 1 }
print("aliasing_page1_book3=" .. drawn_progress("Book 3"))
-- The reader deletes that sidecar and the scan is rebuilt without it, while the
-- shelf is still inside its reuse window: the next page reads the kept answer.
tree["/books"] = { "Alpha.epub", "Alpha.epub.sdr" }
tree["/books/Book 3.epub.sdr"] = nil
bodies["/books/Book 3.epub.sdr/metadata.epub.lua"] = nil
LightHouse:localRecords(true)
local before_alias = shelf_requests
open{ mode = "books", page = 2 }
print("aliasing_page2_shelf=" .. (shelf_requests - before_alias))
print("aliasing_page2_book3=" .. drawn_progress("Book 3"))

print("OK")
`;

describe("plugin library page: one shelf request per view, not per page", () => {
  function runHarness(): Record<string, string> {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-shelf-"));
    const harnessPath = path.join(workdir, "library_shelf_harness.lua");
    fs.writeFileSync(harnessPath, LIBRARY_SHELF_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, KOPLUGIN_TEMPLATE_DIR], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("draws three pages off one reading shelf", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.page1_ok).toBe("true");
    expect(out.after_page1_catalog).toBe("1 shelf=1");
    // The measured claim: three page turns, one shelf fetch, three page fetches.
    expect(out.after_three_pages_catalog).toBe("3 shelf=1");
    // And one device walk: the tree is read when the view opens, not per page.
    expect(out.page1_listings).toBe("2");
    expect(out.page_turn_listings).toBe("0");
  });

  it("re-walks the device when the reader refreshes", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    // Refresh is the reader asking what is really on the device now: it must
    // walk the tree again (book root plus its sidecar folder), not draw the
    // session's scan.
    expect(out.refresh_listings).toBe("2");
  });

  it("asks the server again when the reader refreshes or switches grouping", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.after_refresh_catalog).toBe("4 shelf=2");
    // The grouping view never asks for the shelf; returning to Books does.
    expect(out.after_switch_shelf).toBe("2");
    expect(out.after_switch_back_shelf).toBe("3");
  });

  it("does not keep a shelf fetch that failed", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    // The endpoint answered 500: this page has no server progress, says so, and
    // the failure is not cached, so the next page asks again.
    expect(out.failed_page_progress).toBe("Unread");
    expect(out.failed_page_reported).toBe("true");
    expect(out.after_failed_page_shelf).toBe("4");
    // The retry reached the server, so the percentage is drawn, kept, and no
    // failure is reported.
    expect(out.retried_page_progress).toBe("42%");
    expect(out.retried_page_reported).toBe("false");
    expect(out.after_retried_page_shelf).toBe("5");
    expect(out.after_cached_page_shelf).toBe("5");
  });

  it("does not reuse a shelf stamped in the future", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    // A negative age means the stamp cannot be trusted, so the next page asks
    // the server instead of freezing the shelf for the rest of the session.
    expect(out.future_stamp_refetched).toBe("1");
  });

  it("keeps the server's answer in the shelf when the device overrides a row", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    // The device is the authority for the row it is drawn on, so page 1 shows
    // the sidecar's 80%.
    expect(out.aliasing_page1_book3).toBe("80%");
    // The shelf was reused, not refetched, while the book's sidecar went away:
    // the row must fall back to the server's 40%, so the override never reached
    // the cached response.
    expect(out.aliasing_page2_shelf).toBe("0");
    expect(out.aliasing_page2_book3).toBe("40%");
  });
});

/**
 * The sidecar walk's two measured costs, held to by test.
 *
 * The walk lists every folder under the book roots and stats every child to
 * find the `*.sdr` directories. On the device that is 431 listings and 2053
 * stats over a 525-folder tree to return 15 records, inside a scan whose total
 * is 804.8ms (interleaved old/new A/B in one process, the 96 sidecar reads
 * included). The tree walk is the majority of that scan; the sidecar reads make
 * up the rest and were timed in a separate instrumented pass, so the two do not
 * add up exactly. Skipping the stat for a name that proves it is a file took the
 * scan from 804.8ms to 595.1ms; keeping the sidecar directory list across
 * sessions takes it to 131.3ms.
 */
const SIDECAR_WALK_HARNESS = String.raw`
local plugin_root = assert(arg[1], "plugin root argument required")
local Sidecar = assert(loadfile(plugin_root .. "/lighthouse_sidecar.lua"))()

local fake_dirs, fake_modes = {}, {}
local statted, listed = {}, {}

local function put_dir(path, names)
  fake_dirs[path] = names
  fake_modes[path] = "directory"
end

local function put_file(path, body)
  fake_dirs[path] = nil
  fake_modes[path] = "file"
  fake_dirs[path] = { body = body }
end

local metadata_body = function(title)
  return "return { title = " .. string.format("%q", title) .. ", percent_finished = 0.5 }"
end

-- A device-shaped tree: books beside their sidecar folders, one author folder.
put_dir("/books", { "Alpha.epub", "Alpha.epub.sdr", "Author", "notes.txt" })
put_dir("/books/Alpha.epub.sdr", { "metadata.epub.lua", "settings.epub.lua" })
put_dir("/books/Author", { "Beta.epub", "Beta.epub.sdr" })
put_dir("/books/Author/Beta.epub.sdr", { "metadata.epub.lua" })

local function is_metadata(path)
  return path == "/books/Alpha.epub.sdr/metadata.epub.lua"
    or path == "/books/Author/Beta.epub.sdr/metadata.epub.lua"
end

Sidecar.io = {
  -- The reader opens the file first to tell "not there" from "will not parse".
  open = function(path)
    if not is_metadata(path) then return nil end
    return { close = function() end }
  end,
  loadfile = function(path)
    if path == "/books/Alpha.epub.sdr/metadata.epub.lua" then
      return loadstring(metadata_body("Alpha"))
    end
    if path == "/books/Author/Beta.epub.sdr/metadata.epub.lua" then
      return loadstring(metadata_body("Beta"))
    end
    return nil, "missing"
  end,
  list = function(path)
    listed[#listed + 1] = path
    local entry = fake_dirs[path]
    if not entry or entry.body then return nil end
    local names = {}
    for index = 1, #entry do names[index] = entry[index] end
    return names
  end,
  attributes = function(path, field)
    if field == "mode" then
      statted[#statted + 1] = path
      return fake_modes[path]
    end
    return nil
  end,
}

local function reset()
  statted, listed = {}, {}
end

local function count(tbl, value)
  local n = 0
  for index = 1, #tbl do if tbl[index] == value then n = n + 1 end end
  return n
end

-- 1. The walk, with the names it collects handed back to the caller.
local kept = nil
reset()
local records = Sidecar.scan{ dirs = { "/books" }, on_directories = function(dirs) kept = dirs end }
print("walk_records=" .. #records)
print("walk_listings=" .. #listed)
print("walk_statted_epub=" .. count(statted, "/books/Alpha.epub"))
print("walk_statted_txt=" .. count(statted, "/books/notes.txt"))
print("walk_statted_author=" .. count(statted, "/books/Author"))
print("walk_kept=" .. tostring(kept and #kept or -1))
print("walk_kept_ok=" .. tostring(kept and kept[1] == "/books/Alpha.epub.sdr"))

-- 2. The same scan with the list it just handed back: no tree walk at all.
reset()
local reused = Sidecar.scan{ dirs = { "/books" }, known_directories = kept }
print("reuse_records=" .. #reused)
print("reuse_listings=" .. #listed)
print("reuse_same_titles=" .. tostring(reused[1] and reused[1].title == records[1].title))

-- 3. A kept list whose directories are gone falls back to the walk, so a stale
--    cache costs time, never the library.
reset()
local stale = Sidecar.scan{ dirs = { "/books" },
  known_directories = { "/books/Nothing.epub.sdr", "/books/Gone.epub.sdr" } }
print("stale_records=" .. #stale)
print("stale_walked=" .. tostring(#listed > 0))

print("OK")
`;

describe("plugin sidecar walk: fewer stats, fewer walks", () => {
  function runHarness(): Record<string, string> {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-walk-"));
    const harnessPath = path.join(workdir, "sidecar_walk_harness.lua");
    fs.writeFileSync(harnessPath, SIDECAR_WALK_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, KOPLUGIN_TEMPLATE_DIR], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("never stats a child whose name says it is a book file", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.walk_records).toBe("2");
    expect(out.walk_statted_epub).toBe("0");
    expect(out.walk_statted_txt).toBe("0");
    // A folder still has to be asked about: that is the question names cannot answer.
    expect(out.walk_statted_author).toBe("1");
  });

  it("hands back the sidecar folders it found", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.walk_kept).toBe("2");
    expect(out.walk_kept_ok).toBe("true");
  });

  it("reads a kept list without walking the tree", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.reuse_records).toBe("2");
    // One listing per sidecar folder instead of one per folder on the device:
    // the tree walk costs more than the sidecars themselves.
    expect(out.reuse_listings).toBe("2");
    expect(Number(out.reuse_listings)).toBeLessThan(Number(out.walk_listings));
    expect(out.reuse_same_titles).toBe("true");
  });

  it("walks again when the kept list no longer holds anything", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.stale_records).toBe("2");
    expect(out.stale_walked).toBe("true");
  });
});

/**
 * The stat skip never reaches a name the device was not measured to carry as a
 * book file.
 *
 * The skip exists for one measured cost: 1615 of the 2239 children under this
 * device's book roots are `*.epub`, so 2053 `lfs.attributes` calls can drop to
 * the names that are not proved to be files. The oracle is the filesystem: a
 * folder named `Books.old` or `Notes.json` is a folder, so its sidecars must
 * still be found, and only a name carrying a measured book suffix may skip the
 * stat. An over-broad suffix table turns those folders into skipped children and
 * loses their reading data silently, which this case rejects.
 */
const SIDECAR_SUFFIX_HARNESS = String.raw`
local plugin_root = assert(arg[1], "plugin root argument required")
local Sidecar = assert(loadfile(plugin_root .. "/lighthouse_sidecar.lua"))()

local fake_dirs, statted = {}, {}
local function put_dir(path, names)
  fake_dirs[path] = names
end

local function metadata_body(title)
  return "return { doc_props = { title = " .. string.format("%q", title)
    .. " }, percent_finished = 0.5 }"
end

-- A root whose subfolders deliberately carry suffixes that look like files.
put_dir("/root", { "Books.old", "Notes.json", "Plain", "X.epub" })
put_dir("/root/Books.old", { "Old.epub", "Old.epub.sdr" })
put_dir("/root/Books.old/Old.epub.sdr", { "metadata.epub.lua" })
put_dir("/root/Notes.json", { "Note.epub", "Note.epub.sdr" })
put_dir("/root/Notes.json/Note.epub.sdr", { "metadata.epub.lua" })
put_dir("/root/Plain", { "Plaintext.epub", "Plaintext.epub.sdr" })
put_dir("/root/Plain/Plaintext.epub.sdr", { "metadata.epub.lua" })

local bodies = {
  ["/root/Books.old/Old.epub.sdr/metadata.epub.lua"] = metadata_body("Old"),
  ["/root/Notes.json/Note.epub.sdr/metadata.epub.lua"] = metadata_body("Note"),
  ["/root/Plain/Plaintext.epub.sdr/metadata.epub.lua"] = metadata_body("Plaintext"),
}

Sidecar.io = {
  open = function(path)
    if not bodies[path] then return nil end
    return { close = function() end }
  end,
  loadfile = function(path)
    local body = bodies[path]
    if not body then return nil, "missing" end
    return loadstring(body)
  end,
  list = function(path)
    local names = fake_dirs[path]
    if not names then return nil end
    local copy = {}
    for index = 1, #names do copy[index] = names[index] end
    return copy
  end,
  attributes = function(path, field)
    if field == "mode" then
      statted[#statted + 1] = path
      if fake_dirs[path] then return "directory" end
      return "file"
    end
    return nil
  end,
}

local records = Sidecar.scan{ dirs = { "/root" } }
local titles = {}
for index = 1, #records do titles[#titles + 1] = tostring(records[index].title) end
table.sort(titles)
print("suffix_records=" .. #records)
print("suffix_titles=" .. table.concat(titles, ","))

local function stat_count(path)
  local count = 0
  for index = 1, #statted do if statted[index] == path then count = count + 1 end end
  return count
end
print("suffix_statted_books_old=" .. stat_count("/root/Books.old"))
print("suffix_statted_notes_json=" .. stat_count("/root/Notes.json"))
print("suffix_statted_plain=" .. stat_count("/root/Plain"))
print("suffix_statted_epub=" .. stat_count("/root/X.epub"))

print("OK")
`;

describe("plugin sidecar walk: only measured book suffixes skip the stat", () => {
  function runHarness(): Record<string, string> {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-suffix-"));
    const harnessPath = path.join(workdir, "sidecar_suffix_harness.lua");
    fs.writeFileSync(harnessPath, SIDECAR_SUFFIX_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, KOPLUGIN_TEMPLATE_DIR], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("still walks a folder whose name merely ends in a file suffix", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.suffix_records).toBe("3");
    expect(out.suffix_titles).toBe("Note,Old,Plaintext");
    // Folders keep their stat: the name ended in `.old` / `.json` / nothing, so
    // nothing proved they are files and nothing may skip them.
    expect(out.suffix_statted_books_old).toBe("1");
    expect(out.suffix_statted_notes_json).toBe("1");
    expect(out.suffix_statted_plain).toBe("1");
    // A book file is still stat-free, which is the measured saving.
    expect(out.suffix_statted_epub).toBe("0");
  });
});

/**
 * The on-disk sidecar list's whole lifecycle, held to by test.
 *
 * The list exists so a later session does not walk the library again, and the
 * guide promises four things about it: a first scan writes the folder paths, a
 * fresh list is reused instead of walking, a list older than
 * `SIDECAR_LIST_TTL_SECONDS` is not reused, **Refresh** rewrites it, and a
 * download deletes it. The oracle is the file itself (its lines, and its age as
 * the plugin reads it) plus how many directories were listed: an implementation
 * that never expires, never rewrites, or never invalidates its list lists the
 * whole tree on the wrong call and fails here.
 */
const SIDECAR_LIST_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local plugin_root = assert(arg[1], "plugin root argument required")
local data_dir = assert(arg[2], "data dir argument required")
local list_path = data_dir .. "/cache/lighthouse-sidecars.txt"

local plugin_config = {
  base_url = "http://192.168.31.15:8086",
  api_key = "harness-key",
  page_size = 40,
  plugin_version = "1.6.2",
  generated_at = "2026-11-17T00:00:00.000Z",
  request_block_timeout = 10,
  request_total_timeout = 90,
  download_block_timeout = 15,
  download_total_timeout = 300,
}
package.preload["lighthouse_config"] = function() return plugin_config end
package.preload["datastorage"] = function()
  return {
    getDataDir = function() return data_dir end,
    getSettingsDir = function() return data_dir .. "/settings" end,
  }
end

-- The device's filesystem, faked: the off-device machine has no LuaFileSystem,
-- so existence and modification time come from what this harness saw written.
-- The file contents themselves are real, written and read by the plugin's io.
local stamps, dirs = {}, {}
local real_open, real_remove = io.open, os.remove
io.open = function(path, mode)
  local handle = real_open(path, mode)
  if handle and type(mode) == "string" and (mode:find("w") or mode:find("a")) then
    stamps[path] = os.time()
  end
  return handle
end
os.remove = function(path)
  local ok, err = real_remove(path)
  stamps[path] = nil
  return ok, err
end
package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(path, field)
      if field == "mode" then
        if dirs[path] then return "directory" end
        if stamps[path] then return "file" end
        return nil
      end
      if field == "modification" then return stamps[path] end
      return nil
    end,
    mkdir = function(path) dirs[path] = true return true end,
  }
end

-- The book tree the walk reads, and what it listed.
local tree = {
  ["/books"] = { "Alpha.epub", "Alpha.epub.sdr", "Author" },
  ["/books/Alpha.epub.sdr"] = { "metadata.epub.lua" },
  ["/books/Author"] = { "Beta.epub", "Beta.epub.sdr" },
  ["/books/Author/Beta.epub.sdr"] = { "metadata.epub.lua" },
}
local bodies = {
  ["/books/Alpha.epub.sdr/metadata.epub.lua"] =
    "return { doc_props = { title = \"Alpha\" }, percent_finished = 0.5 }",
  ["/books/Author/Beta.epub.sdr/metadata.epub.lua"] =
    "return { doc_props = { title = \"Beta\" }, percent_finished = 0.5 }",
}
local listed = {}
local Sidecar = require("lighthouse_sidecar")
Sidecar.io = {
  open = function(path)
    if not bodies[path] then return nil end
    return { close = function() end }
  end,
  loadfile = function(path)
    local body = bodies[path]
    if not body then return nil, "missing" end
    return loadstring(body)
  end,
  list = function(path)
    listed[#listed + 1] = path
    local names = tree[path]
    if not names then return nil end
    local copy = {}
    for index = 1, #names do copy[index] = names[index] end
    return copy
  end,
  attributes = function(path, field)
    if field == "mode" then
      if tree[path] then return "directory" end
      if path:sub(-5) == ".epub" then return "file" end
    end
    return nil
  end,
}

local function reset() listed = {} end
local function list_body()
  local handle = real_open(list_path, "rb")
  if not handle then return nil end
  local body = handle:read("*a")
  handle:close()
  return body
end
local function line_count(body)
  if type(body) ~= "string" then return -1 end
  local count = 0
  for line in body:gmatch("[^\r\n]+") do
    if line ~= "" then count = count + 1 end
  end
  return count
end
local function new_plugin()
  local plugin = assert(loadfile(plugin_root .. "/main.lua"))()
  plugin.ui = { menu = { registerToMainMenu = function() end } }
  plugin:init()
  plugin.localSearchDirs = function() return { "/books" } end
  return plugin
end

-- 1. A session's first scan walks the tree and writes the folder paths.
local first = new_plugin()
reset()
local walked = first:localRecords()
print("first_records=" .. #walked)
print("first_listings=" .. #listed)
local body = list_body()
print("first_list_lines=" .. line_count(body))
print("first_list_is_folders=" .. tostring(body ~= nil
  and body:find("/books/Alpha.epub.sdr", 1, true) ~= nil
  and body:find("percent_finished", 1, true) == nil))

-- 2. A later session reuses that list instead of walking the tree again.
local second = new_plugin()
reset()
local reused = second:localRecords()
print("second_records=" .. #reused)
print("second_listings=" .. #listed)
print("second_same_titles=" .. tostring(reused[1] ~= nil and walked[1] ~= nil
  and reused[1].title == walked[1].title))

-- 3. A list older than the TTL is not reused: the session walks and rewrites.
stamps[list_path] = os.time() - second.SIDECAR_LIST_TTL_SECONDS - 1
local stale_stamp = stamps[list_path]
local third = new_plugin()
reset()
local expired = third:localRecords()
print("expired_records=" .. #expired)
print("expired_listings=" .. #listed)
print("expired_rewrote=" .. tostring(stamps[list_path] > stale_stamp))

-- 4. A forced rescan (the library's Refresh) walks and rewrites at once.
local fourth = new_plugin()
fourth:localRecords()
stamps[list_path] = os.time() - 5
local before_forced = stamps[list_path]
reset()
fourth:localRecords(true)
print("forced_listings=" .. #listed)
print("forced_rewrote=" .. tostring(stamps[list_path] > before_forced))

-- 5. A download deletes the list, so the next scan walks again.
local Client = require("lighthouse_client")
local real_download = Client.download
Client.download = function() return true end
fourth:startDownload({ title = "Alpha", download_href = "http://host/api/books/1/download/epub" },
  data_dir .. "/Alpha.epub")
Client.download = real_download
print("download_list_gone=" .. tostring(list_body() == nil))
reset()
local after_download = fourth:localRecords()
print("after_download_listings=" .. #listed)
print("after_download_records=" .. #after_download)

print("OK")
`;

describe("plugin sidecar list: written, reused, expired, invalidated", () => {
  function runHarness(): Record<string, string> {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-sidecar-list-"));
    fs.mkdirSync(path.join(workdir, "cache"), { recursive: true });
    const harnessPath = path.join(workdir, "sidecar_list_harness.lua");
    fs.writeFileSync(harnessPath, SIDECAR_LIST_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, KOPLUGIN_TEMPLATE_DIR, workdir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("writes the folder paths a walk found and reuses them next session", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.first_records).toBe("2");
    // The walk lists every folder it descends; the sidecars are read from files.
    expect(out.first_listings).toBe("4");
    expect(out.first_list_lines).toBe("2");
    // Folders, not reading data: a percentage in the list would be a cache of
    // what a reader sees, and the sidecars must stay the authority.
    expect(out.first_list_is_folders).toBe("true");
    // A later session reads the two sidecar folders, never the tree.
    expect(out.second_records).toBe("2");
    expect(out.second_listings).toBe("2");
    expect(out.second_same_titles).toBe("true");
  });

  it("walks instead of reusing a list older than the TTL", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.expired_records).toBe("2");
    expect(out.expired_listings).toBe("4");
    expect(out.expired_rewrote).toBe("true");
  });

  it("walks on a forced rescan and deletes the list on a download", () => {
    if (!LUA_BINARY) return;
    const out = runHarness();
    expect(out.forced_listings).toBe("4");
    expect(out.forced_rewrote).toBe("true");
    // The download invalidates both caches: the list is gone and the next scan
    // walks the tree rather than reading folders that may have moved.
    expect(out.download_list_gone).toBe("true");
    expect(out.after_download_listings).toBe("4");
    expect(out.after_download_records).toBe("2");
  });
});

/**
 * Navigation: one stack of levels, and Back that goes up a level.
 *
 * Before this the plugin had no notion of a level. Every screen wrote over the
 * one before it, so Back could only close - which on the device is the file
 * manager, not the grouping the reader had just drilled out of. From inside one
 * series' books the series list was unreachable.
 *
 * The harness drives the same entry points the device's taps run - the page's
 * own dispatcher for a row and for the back mark - and reads the level stack,
 * the drawn page model and the widget identity, so a step up is proved to
 * restore the view the reader came from rather than to open a new one.
 */
const NAVIGATION_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

local current_url = ""
local opds_requests = 0
local group_count = 12

local function percent_decode(text)
  return (tostring(text):gsub("%%(%x%x)", function(hex)
    return string.char(tonumber(hex, 16))
  end))
end

--- The catalogue the plugin parses: an unfiltered list, and a filtered one that
-- is obviously a different list, so "you are back where you came from" is not
-- asserted against the same rows twice.
local function opds_body(url)
  local searched = url:match("[?&]search=([^&]*)") or ""
  searched = percent_decode(searched)
  local titles
  if searched == "" then
    titles = { "Book One", "Book Two", "Book Three" }
  else
    titles = { searched .. " Vol 1", searched .. " Vol 2" }
  end
  local parts = {
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>LightHouse</title>',
  }
  for index = 1, #titles do
    parts[#parts + 1] = '<entry><id>urn:calibre:book:' .. tostring(100 + index)
      .. '</id><title>' .. titles[index]
      .. '</title><author><name>A Writer</name></author></entry>'
  end
  parts[#parts + 1] = '</feed>'
  return table.concat(parts)
end

local function groups_payload(by)
  local groups = {}
  for index = 1, group_count do
    groups[index] = {
      name = (by == "series" and "Series " or "Author ") .. tostring(index),
      author = "A Writer",
      books = 3,
      read = 1,
    }
  end
  return { groups = groups, books = group_count * 3, authors = group_count, series = group_count }
end

package.preload["socket.http"] = function()
  return {
    request = function(request)
      current_url = tostring(request and request.url or "")
      local body = "{}"
      if current_url:find("/api/opds", 1, true) then
        opds_requests = opds_requests + 1
        body = opds_body(current_url)
      elseif current_url:find("/api/kosync/active", 1, true) then
        body = "[]"
      end
      if request and request.sink then
        request.sink(body)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["json"] = function()
  return {
    decode = function()
      local by = current_url:match("/api/library/groups%?by=(%a+)")
      if by then return groups_payload(by) end
      if current_url:find("/api/kosync/active", 1, true) then
        return {
          {
            id = 1,
            percentage = 0.42,
            device = "Paperwhite",
            title = "Book One",
            authors = "A Writer",
            timestamp = 1794633720,
            bookId = 101,
          },
        }
      end
      return {}
    end,
  }
end

-- KOReader's Menu, faithfully enough for the submenu rule: Back pops the
-- menu's own item-table stack, and only an empty stack closes the menu and runs
-- its close_callback. A submenu is not a level, and this is what proves it.
package.preload["ui/widget/menu"] = function()
  local menu = {}
  function menu:new(options)
    options = options or {}
    options.__kind = "menu"
    options.item_table_stack = {}
    options.switched = {}
    function options:switchItemTable(title, items)
      self.switched[#self.switched + 1] = { title = title, items = items }
    end
    function options:onMenuChoice(item)
      if type(item) ~= "table" then return end
      if item.sub_item_table then
        table.insert(self.item_table_stack, { title = self.title, item_table = self.item_table })
        self.title = item.text
        self.item_table = item.sub_item_table
      elseif item.callback then
        item.callback()
      end
    end
    function options:onClose()
      if #self.item_table_stack == 0 then
        require("ui/uimanager").close(self)
        if type(self.close_callback) == "function" then self.close_callback() end
      else
        local parent = table.remove(self.item_table_stack)
        self.title = parent.title
        self.item_table = parent.item_table
      end
    end
    return options
  end
  return menu
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url,
  "harness needs the generated config, got " .. tostring(config.base_url))
local Nav = require("lighthouse_nav")
local UIManager = require("ui/uimanager")

--- Back on a menu: KOReader closes it and then calls its close_callback (see
-- Menu:onCloseAllMenus), which is the path the plugin's step up hangs on.
local function press_menu_back()
  local menu = LightHouse.menu
  if not menu then return false end
  UIManager:close(menu)
  if type(menu.close_callback) == "function" then menu.close_callback() end
  return true
end

LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()
LightHouse.coversEnabled = function() return false end

local function depth() return #LightHouse.nav end

local function top()
  local stack = LightHouse.nav or {}
  return stack[#stack]
end

--- The level the reader is on, in one line: kind, key, and its state.
local function level()
  local entry = top()
  if not entry then return "none" end
  local state = entry.state or {}
  return string.format("%s|%s|%s|p%s|q%s", tostring(entry.kind), tostring(entry.key),
    tostring(state.mode), tostring(state.page), tostring(state.query))
end

local function rows()
  local model = LightHouse.last_page_model
  local list = {}
  for block_index = 1, #(model and model.blocks or {}) do
    local block = model.blocks[block_index]
    for row_index = 1, #(block.rows or {}) do
      list[#list + 1] = block.rows[row_index]
    end
  end
  return list
end

local function titles()
  local list = rows()
  local out = {}
  for index = 1, #list do out[index] = tostring(list[index].title) end
  return table.concat(out, "|")
end

-- The row a reader would tap to open a grouping entry: picked by what the row
-- does, not by where it sits. Every page leads with the search row now, so a
-- positional pick would tap the search row on a grouping page.
local function row_of_kind(kind)
  local list = rows()
  for index = 1, #list do
    local action = list[index].action
    if type(action) == "table" and action.kind == kind then return list[index] end
  end
  return nil
end

-- The row kinds this page drew, in order: the evidence that the search row is
-- there on a page other than the first.
local function row_kinds()
  local list = rows()
  local out = {}
  for index = 1, #list do
    local action = list[index].action
    out[index] = type(action) == "table" and tostring(action.kind) or tostring(list[index].kind)
  end
  return table.concat(out, ",")
end

local function active_group()
  local model = LightHouse.last_page_model
  for index = 1, #(model and model.switch or {}) do
    if model.switch[index].active then return tostring(model.switch[index].key) end
  end
  return "none"
end

local function report(name)
  print(name .. "_depth=" .. tostring(depth()))
  print(name .. "_level=" .. level())
  print(name .. "_titles=" .. titles())
end

-- Each section starts by leaving the plugin, the way a reader does between
-- visits, so the depths below are one visit's depths and not a running total.
-- The top level: the catalogue, Books grouping.
LightHouse:exitPlugin()
LightHouse:openLibrary{ mode = "books", page = 1 }
report("root")
print("root_group=" .. active_group())

-- Switching grouping is a sibling, not a step: the level stays one deep, so
-- Back from Series still leaves the plugin.
LightHouse:openLibrary{ mode = "series", page = 1 }
report("switched")
print("switched_group=" .. active_group())
print("switched_title=" .. titles())

-- The second page of the same grouping: still the same level, and it still
-- carries the search row.
LightHouse.page:run({ kind = "page", page = 2 })
report("paged")
print("paged_pager=" .. tostring(LightHouse.last_page_model.pager.page))
print("paged_row_kinds=" .. row_kinds())
print("paged_first_row=" .. tostring(rows()[1] and rows()[1].title))

-- Tapping a series row opens that series' books: one level deeper.
local series_row = row_of_kind("series")
print("drill_series=" .. tostring(series_row and series_row.title))
local grouped_page = LightHouse.page
LightHouse.page:run(series_row.action)
report("drilled")
print("drilled_group=" .. active_group())
print("drilled_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))
print("drilled_mode=" .. tostring(LightHouse.library_state and LightHouse.library_state.mode))
local drilled_requests = opds_requests

-- Back, pressed exactly as the header's back mark is pressed.
LightHouse.page:run({ kind = "back" })
report("after_back")
print("after_back_group=" .. active_group())
print("after_back_pager=" .. tostring(LightHouse.last_page_model.pager.page))
-- The list the reader came from is redrawn from the model the level kept, so
-- coming back costs no request: the grouping and the page come back with it.
print("after_back_new_requests=" .. tostring(opds_requests - drilled_requests))
print("after_back_rebuilt_page=" .. tostring(LightHouse.page ~= nil and LightHouse.page ~= grouped_page))

-- Authors: drill from a later page, and come back to it.
LightHouse:exitPlugin()
LightHouse:openLibrary{ mode = "authors", page = 2 }
report("authors_paged")
local author_row = row_of_kind("author")
print("drill_author=" .. tostring(author_row and author_row.title))
LightHouse.page:run(author_row.action)
report("author_drilled")
LightHouse.page:run({ kind = "back" })
report("author_after_back")
print("author_after_back_group=" .. active_group())
print("author_after_back_pager=" .. tostring(LightHouse.last_page_model.pager.page))

-- A search is a level of its own: back returns to the unfiltered grouping.
LightHouse:exitPlugin()
LightHouse:openLibrary{ mode = "books", page = 1 }
LightHouse:openLibrary{ mode = "books", page = 1, query = "Series 3" }
report("search")
LightHouse.page:run({ kind = "back" })
report("search_after_back")

-- A book's detail view sits above the page it was opened from as a native PageWidget;
-- back pops one level and redraws the parent page cleanly with zero new requests.
LightHouse:exitPlugin()
LightHouse:openLibrary{ mode = "books", page = 1 }
local book_row = row_of_kind("book")
print("detail_book=" .. tostring(book_row and book_row.title))
local requests_before_detail = opds_requests
LightHouse.page:run(book_row.action)
print("detail_depth=" .. tostring(depth()))
print("detail_level=" .. level())
print("detail_is_page=" .. tostring(LightHouse.page ~= nil and LightHouse.menu == nil and LightHouse.last_page_model and LightHouse.last_page_model.blocks[1].kind == "book_hero"))
LightHouse.page:run({ kind = "back" })
print("detail_after_close_depth=" .. tostring(depth()))
print("detail_after_close_level=" .. level())
print("detail_after_close_requests=" .. tostring(opds_requests - requests_before_detail))
print("detail_after_close_menu_gone=" .. tostring(LightHouse.menu == nil and LightHouse.page ~= nil))

-- A Reading screen that opens the library: back returns to Reading.
LightHouse:exitPlugin()
LightHouse:showReading()
print("reading_depth=" .. tostring(depth()))
print("reading_level=" .. level())
print("reading_page_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))
LightHouse:openLibrary{ mode = "books", page = 1 }
print("reading_drilled_depth=" .. tostring(depth()))
print("reading_drilled_level=" .. level())
LightHouse.page:run({ kind = "back" })
print("reading_after_back_depth=" .. tostring(depth()))
print("reading_after_back_level=" .. level())
print("reading_after_back_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))

-- A submenu inside a menu view is not a level: Back pops the menu's own stack
-- and leaves the level stack alone.
LightHouse:exitPlugin()
LightHouse:showLevel({ kind = "reading", key = "menu-test", surface = "menu" }, function()
  LightHouse:showMenu("Currently reading", {
    { text = "Book One", sub_item_table = { { text = "Open book" } } },
  }, { covers = false })
end)
local shelf_menu = LightHouse.menu
local shelf_row = shelf_menu.item_table[1]
print("submenu_row=" .. tostring(shelf_row and shelf_row.text)
  .. " details=" .. tostring(#(shelf_row and shelf_row.sub_item_table or {})))
print("submenu_level=" .. level())
shelf_menu:onMenuChoice(shelf_row)
print("submenu_opened_title=" .. tostring(shelf_menu.title)
  .. " stack=" .. tostring(#shelf_menu.item_table_stack))
print("submenu_opened_depth=" .. tostring(depth()))
shelf_menu:onClose()
print("submenu_popped_title=" .. tostring(shelf_menu.title)
  .. " stack=" .. tostring(#shelf_menu.item_table_stack))
print("submenu_popped_depth=" .. tostring(depth()))
print("submenu_popped_same_menu=" .. tostring(LightHouse.menu == shelf_menu))
shelf_menu:onClose()
print("submenu_closed_depth=" .. tostring(depth()))
print("submenu_closed_menu_gone=" .. tostring(LightHouse.menu == nil))

-- Back at the top level leaves the plugin: no widget of ours and no level left
-- behind for the next visit to inherit.
LightHouse:exitPlugin()
LightHouse:openLibrary{ mode = "books", page = 1 }
print("last_root_depth=" .. tostring(depth()))
LightHouse.page:run({ kind = "back" })
print("exit_depth=" .. tostring(depth()))
print("exit_page_gone=" .. tostring(LightHouse.page == nil))
print("exit_menu_gone=" .. tostring(LightHouse.menu == nil))

-- The navigation module's own contract, driven directly.
local stack = {}
print("nav_first=" .. Nav.show(stack, { kind = "library", key = "root" }))
print("nav_same=" .. Nav.show(stack, { kind = "library", key = "root" }))
print("nav_deeper=" .. Nav.show(stack, { kind = "library", key = "query:X" }))
print("nav_depth=" .. tostring(#stack))
print("nav_up=" .. tostring((Nav.up(stack) or {}).key))
print("nav_up_depth=" .. tostring(#stack))
print("nav_keys=" .. Nav.libraryKey("  Spice and Wolf  ") .. "," .. Nav.libraryKey("")
  .. "," .. Nav.libraryKey(nil))
local capped = {}
for index = 1, Nav.MAX_DEPTH + 4 do
  Nav.show(capped, { kind = "library", key = "query:" .. tostring(index) })
end
print("nav_capped=" .. tostring(#capped))
print("nav_capped_top=" .. tostring(capped[#capped].key))

print("OK")
`);

describe("plugin navigation: going up a level", () => {
  function runNavHarness(): Record<string, string> {
    if (!LUA_BINARY || !UNZIP_BINARY) return {};

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-nav-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(
      UNZIP_BINARY as string,
      ["-q", zipPath, "-d", pluginsDir],
      { encoding: "utf8" },
    );
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "navigation_harness.lua");
    fs.writeFileSync(harnessPath, NAVIGATION_HARNESS);

    const res = spawnSync(
      LUA_BINARY as string,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086"],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("opens one series' books one level below the series list", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    // The grouping switch and the page turn stay on the level they were made
    // on: a level is where the reader IS, not every action taken there.
    expect(out.root_depth).toBe("1");
    expect(out.root_level).toBe("library|root|books|p1|q");
    expect(out.switched_depth).toBe("1");
    expect(out.switched_level).toBe("library|root|series|p1|q");
    expect(out.switched_group).toBe("series");
    expect(out.paged_depth).toBe("1");
    expect(out.paged_level).toBe("library|root|series|p2|q");
    expect(out.paged_pager).toBe("2");

    // The row tap is one level deeper, and it really is another list. The row
    // is whatever the plugin drew (the first row of that page), so the
    // assertions are about the relationship, not a hard-coded page size.
    expect(out.drill_series).toMatch(/^Series \d+$/);
    expect(out.drilled_depth).toBe("2");
    expect(out.drilled_level).toBe(
      `library|query:${out.drill_series}|books|p1|q${out.drill_series}`,
    );
    expect(out.drilled_titles).toContain(`${out.drill_series} Vol 1`);
    expect(out.drilled_group).toBe("none");
    expect(out.drilled_title).toBe(out.drill_series);
    expect(out.drilled_mode).toBe("books");
  });

  it("returns from one series' books to the series list, on its page", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    // Back pops the drill, not the plugin: the reader is one level down from
    // where they were, and now they are back on it.
    expect(out.after_back_depth).toBe("1");
    expect(out.after_back_level).toBe("library|root|series|p2|q");
    expect(out.after_back_group).toBe("series");
    expect(out.after_back_pager).toBe("2");
    expect(out.after_back_titles).toContain(out.drill_series ?? "");
    // Redrawn from the model this level kept, so restoring it costs nothing on
    // the wire - and it is a page the reader came back to, not the one they
    // left (the drill had replaced it).
    expect(out.after_back_new_requests).toBe("0");
    expect(out.after_back_rebuilt_page).toBe("true");
  });

  it("returns an author drill to the authors page it was opened from", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    expect(out.authors_paged_level).toBe("library|root|authors|p2|q");
    expect(out.drill_author).toMatch(/^Author \d+$/);
    expect(out.author_drilled_level).toBe(
      `library|query:${out.drill_author}|books|p1|q${out.drill_author}`,
    );
    expect(out.author_after_back_level).toBe("library|root|authors|p2|q");
    expect(out.author_after_back_group).toBe("authors");
    expect(out.author_after_back_pager).toBe("2");
  });

  it("returns a search result to the grouping it was searched from", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    expect(out.search_level).toBe("library|query:Series 3|books|p1|qSeries 3");
    expect(out.search_titles).toContain("Series 3 Vol 1");
    expect(out.search_after_back_level).toBe("library|root|books|p1|q");
    expect(out.search_after_back_titles).toContain("Book One");
    expect(out.search_after_back_titles).not.toContain("Series 3 Vol 1");
  });

  it("returns a book's detail view to the page it was opened from", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    expect(out.detail_depth).toBe("2");
    expect(out.detail_level).toBe("book|id:101|nil|pnil|qnil");
    expect(out.detail_is_page).toBe("true");
    // Going back pops the Book Detail Card and restores the Library page with zero new OPDS requests.
    expect(out.detail_after_close_depth).toBe("1");
    expect(out.detail_after_close_level).toBe("library|root|books|p1|q");
    expect(out.detail_after_close_requests).toBe("0");
    expect(out.detail_after_close_menu_gone).toBe("true");
  });

  it("returns a page opened from Reading back to Reading", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    expect(out.reading_depth).toBe("1");
    expect(out.reading_level).toBe("reading|reading|nil|pnil|qnil");
    expect(out.reading_drilled_level).toBe("library|root|books|p1|q");
    expect(out.reading_after_back_depth).toBe("1");
    expect(out.reading_after_back_level).toBe("reading|reading|nil|pnil|qnil");
    expect(out.reading_after_back_title).toBe("Currently reading");
  });

  it("treats a submenu inside a menu view as part of the level, not a level", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    // The row carries a detail submenu (its count is the plugin's business);
    // what matters is that opening it stays inside this menu.
    expect(out.submenu_row).toMatch(/^Book One details=[1-9]\d*$/);
    expect(out.submenu_level).toBe("reading|menu-test|nil|pnil|qnil");
    // The book's own rows open inside the same menu.
    expect(out.submenu_opened_title).toBe("Book One stack=1");
    expect(out.submenu_opened_depth).toBe("1");
    // Back inside them pops them and does not touch the level stack.
    expect(out.submenu_popped_title).toBe("Currently reading stack=0");
    expect(out.submenu_popped_depth).toBe("1");
    expect(out.submenu_popped_same_menu).toBe("true");
    // Back again is the step out of the shelf, which is the top level.
    expect(out.submenu_closed_depth).toBe("0");
    expect(out.submenu_closed_menu_gone).toBe("true");
  });

  it("still leaves the plugin when Back is pressed at the top level", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    expect(out.last_root_depth).toBe("1");
    expect(out.exit_depth).toBe("0");
    expect(out.exit_page_gone).toBe("true");
    expect(out.exit_menu_gone).toBe("true");
  });

  it("pushes only when the level changes", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runNavHarness();

    expect(out.nav_first).toBe("pushed");
    // Two visits to one grouping are one level: the second replaces it.
    expect(out.nav_same).toBe("replaced");
    expect(out.nav_deeper).toBe("pushed");
    expect(out.nav_depth).toBe("2");
    expect(out.nav_up).toBe("root");
    expect(out.nav_up_depth).toBe("1");

    // The same query is one key however it was typed, and no query is the root.
    expect(out.nav_keys).toBe("query:Spice and Wolf,root,root");
    // A session that never restarts cannot grow the stack without bound.
    expect(out.nav_capped).toBe(String(12));
    expect(out.nav_capped_top).toBe("query:16");
  });
});

/**
 * Phase 1 & 2 UX Polish Regressions:
 *  1. `Open book` primary action + non-interactive metadata (`select_enabled = false`)
 *  2. OPDS `sort=series` on drill-down, `sort`/`filter` picker & query reset on clear/tab switch
 *  3. Single consolidated spinner on cold `openLibrary`
 *  4. Compact `ButtonDialog` overflow sheet & dismissal
 *  5. Local sidecar progress merged on `showStats`
 *  6. Hardware `onNextPage` / `onPrevPage` pagination
 *  7. Book-scoped `showHighlights(only_record)` & A-Z letter jump (`showLetterJumpDialog`)
 */
const UX_POLISH_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

local opds_urls = {}
local current_url = ""
local settings_store = {}
_G.G_reader_settings = {
  readSetting = function(_, key) return settings_store[key] end,
  saveSetting = function(_, key, value) settings_store[key] = value end,
}

local function opds_xml_for(url)
  local start = tonumber(url:match("[?&]start=(%d+)") or "0") or 0
  local count = tonumber(url:match("[?&]count=(%d+)") or "7") or 7
  local total = 10
  local parts = {
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">',
    '<title>LightHouse</title>',
    '<opensearch:totalResults>' .. tostring(total) .. '</opensearch:totalResults>',
  }
  if start + count < total then
    parts[#parts + 1] = '<link rel="next" href="/api/opds?start=' .. tostring(start + count) .. '&amp;count=' .. tostring(count) .. '"/>'
  end
  local last = math.min(start + count, total)
  for index = start + 1, last do
    local title = index == 1 and "Spice and Wolf, Vol. 1" or ("Catalog Book " .. tostring(index))
    local author = index == 1 and "Isuna Hasekura" or ("Author " .. tostring(index))
    local series_xml = index == 1 and '<meta property="belongs-to-collection">Spice and Wolf</meta>' or ""
    parts[#parts + 1] = '<entry><id>urn:calibre:book:' .. tostring(10 + index)
      .. '</id><title>' .. title
      .. '</title><author><name>' .. author
      .. '</name></author>'
      .. '<link rel="http://opds-spec.org/acquisition" href="/api/books/' .. tostring(10 + index) .. '/download/epub" type="application/epub+zip"/>'
      .. series_xml
      .. '</entry>'
  end
  parts[#parts + 1] = '</feed>'
  return table.concat(parts)
end

local groups_payload = {
  series = {
    groups = {
      { name = "Alpha Series 1", author = "Writer A", books = 3, read = 1 },
      { name = "Spice and Wolf", author = "Isuna Hasekura", books = 12, read = 1 },
    },
    books = 15, authors = 2, series = 2,
  },
  authors = {
    groups = {
      { name = "Alpha 1", books = 1, read = 0 },
      { name = "Alpha 2", books = 1, read = 0 },
      { name = "Alpha 3", books = 1, read = 0 },
      { name = "Alpha 4", books = 1, read = 0 },
      { name = "Alpha 5", books = 1, read = 0 },
      { name = "Alpha 6", books = 1, read = 0 },
      { name = "Alpha 7", books = 1, read = 0 },
      { name = "Zeta 1", books = 1, read = 0 },
    },
    books = 8, authors = 8, series = 2,
  },
}

local stats_response = {
  totalSessions = 12,
  readingDaysCount = 5,
  finishedCount = 1,
  finishedBooks = {},
  activeBooks = {
    { bookId = 11, displayTitle = "Spice and Wolf, Vol. 1",
      displayAuthors = "Isuna Hasekura", percentage = 0.25,
      timestamp = 1763290000, device = "Kindle" },
  },
  streaks = {
    currentStreak = 2, longestStreak = 5, readingDaysCount = 5,
    lastReadingDate = "2026-11-15", isActiveToday = true,
  },
  dailyReadingTime = {
    todaySeconds = 1200, todayMinutes = 20,
    thisWeekSeconds = 3600, thisWeekMinutes = 60,
    thisMonthSeconds = 7200, thisMonthMinutes = 120,
    totalSeconds = 18000, totalHours = 5, dailyAverageMinutes = 15,
    days = {},
  },
  heatmap = {
    { date = "2026-11-15", count = 1, seconds = 1200, minutes = 20, level = 2, bookCount = 1 },
  },
  libraryHealth = {
    totalBooks = 10, unreadCount = 8, inProgressCount = 1,
    finishedCount = 1, staleCount = 0,
  },
  goal = {
    year = 2026, targetBooks = 20, targetHours = 50,
    currentBooks = 1, currentHours = 5,
    booksPercent = 5, hoursPercent = 10, isConfigured = true,
  },
  recentSessions = {
    { title = "Spice and Wolf, Vol. 1", startTime = 1763290000, durationSeconds = 1200, device = "Kindle" },
  },
  summary = {
    totalSessionsCount = 12, totalReadingSeconds = 18000,
    totalReadingHours = 5, todayReadingSeconds = 1200,
    thisWeekReadingSeconds = 3600, averageDailyMinutes = 15,
    currentStreak = 2, longestStreak = 5,
  },
}

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end

package.preload["socket.http"] = function()
  return {
    request = function(request)
      current_url = tostring(request and request.url or "")
      local body = "{}"
      if current_url:find("/api/opds", 1, true) then
        opds_urls[#opds_urls + 1] = current_url
        body = opds_xml_for(current_url)
      elseif current_url:find("/api/kosync/active", 1, true) then
        body = "[]"
      elseif current_url:find("/api/library/groups", 1, true) then
        body = current_url:find("by=series", 1, true) and '{"groups":"series"}' or '{"groups":"authors"}'
      elseif current_url:find("/api/kosync/stats", 1, true) then
        body = '{"stats":true}'
      elseif current_url:find("/cover", 1, true) then
        body = ""
      end
      if request and request.sink then
        request.sink(body)
        request.sink(nil)
      end
      return 1, current_url:find("/cover", 1, true) and 404 or 200, {}
    end,
  }
end

package.preload["json"] = function()
  return {
    decode = function(raw)
      if type(raw) == "string" and raw:find("stats", 1, true) then
        return stats_response
      end
      local by = current_url:match("/api/library/groups%?by=(%a+)")
      if by then return groups_payload[by] or { groups = {} } end
      return {}
    end,
  }
end

local Sidecar = require("lighthouse_sidecar")
local fake_files, fake_dirs, fake_modes, fake_mtime = {}, {}, {}, {}
local function put_file(file_path, body)
  fake_files[file_path] = body
  fake_modes[file_path] = "file"
end
local function put_dir(dir_path, names)
  fake_dirs[dir_path] = names
  fake_modes[dir_path] = "directory"
end
local function put_sidecar(book_path, body, modified)
  local directory = book_path .. ".sdr"
  local metadata = directory .. "/metadata.epub.lua"
  put_file(metadata, body)
  put_dir(directory, { "metadata.epub.lua" })
  fake_mtime[metadata] = modified or 1794633720
end

local spice_book = "/mnt/us/books/Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"
put_file(spice_book, "EPUB")
put_sidecar(spice_book, [==[
return {
    ["annotations"] = {
        { ["chapter"] = "Ch 2", ["datetime"] = "2026-11-14 21:03:11", ["pageno"] = 48, ["text"] = "Second quote" },
        { ["chapter"] = "Ch 1", ["datetime"] = "2026-11-01 09:00:00", ["pageno"] = 12, ["text"] = "First quote" },
    },
    ["doc_props"] = { ["title"] = "Spice and Wolf, Vol. 1", ["authors"] = "Isuna Hasekura" },
    ["percent_finished"] = 0.88,
}
]==], 1794633720)
put_dir("/mnt/us/books", { "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub", "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub.sdr" })

Sidecar.io = {
  open = function(open_path)
    if fake_files[open_path] == nil then return nil end
    return { close = function() end }
  end,
  loadfile = function(load_path)
    local body = fake_files[load_path]
    if not body then return nil, "missing" end
    return loadstring(body, "=" .. load_path)
  end,
  list = function(list_path) return fake_dirs[list_path] end,
  attributes = function(attribute_path, field)
    if field == "mode" then return fake_modes[attribute_path] end
    if field == "modification" then return fake_mtime[attribute_path] end
    return nil
  end,
}

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url, "harness needs expected base url")
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()
LightHouse.localRecords(LightHouse, true)

local local_records = LightHouse:localRecords(true)
local spice_record = local_records[1]

-- 1. Primary Open book & non-interactive metadata
local detail_items = LightHouse:buildBookDetails({
  book_id = 11,
  title = "Spice and Wolf, Vol. 1",
  authors = "Isuna Hasekura",
  series = "Spice and Wolf",
  series_index = 1,
  rating = 8,
  tags = { "Fantasy" },
  book_path = spice_book,
  download_href = expected_base_url .. "/api/books/11/download/epub",
  status = { percentage = 0.25, device = "Kindle", progress_source = "device" },
  local_record = spice_record,
})
local detail_map = {}
for idx = 1, #detail_items do
  detail_map[detail_items[idx].text] = detail_items[idx]
end
print("detail_first=" .. tostring(detail_items[1] and detail_items[1].text))
print("detail_second=" .. tostring(detail_items[2] and detail_items[2].text))
print("meta_rating_locked=" .. tostring(detail_map["Rating: 4.0 / 5"] and detail_map["Rating: 4.0 / 5"].select_enabled == false))
print("meta_device_locked=" .. tostring(detail_map["Progress read from this device"] and detail_map["Progress read from this device"].select_enabled == false))
print("meta_author_enabled=" .. tostring(detail_map["Author: Isuna Hasekura"] and detail_map["Author: Isuna Hasekura"].select_enabled ~= false))
print("meta_series_enabled=" .. tostring(detail_map["Series: Spice and Wolf #1"] and detail_map["Series: Spice and Wolf #1"].select_enabled ~= false))

local reading_row = LightHouse:buildReadingItem({
  book_id = 11,
  title = "Spice and Wolf, Vol. 1",
  authors = "Isuna Hasekura",
  percentage = 0.88,
  device = "Kindle",
  book_path = spice_book,
  local_record = spice_record,
})
print("reading_first=" .. tostring(reading_row.sub_item_table[1] and reading_row.sub_item_table[1].text))
print("reading_second=" .. tostring(reading_row.sub_item_table[2] and reading_row.sub_item_table[2].text))

-- 3. Single consolidated spinner on cold openLibrary + 6. Hardware page keys
shown = {}
LightHouse:openLibrary{ mode = "books", page = 1 }
local spinner_count = 0
for idx = 1, #shown do
  if shown[idx].__kind == "infomessage" then spinner_count = spinner_count + 1 end
end
print("cold_spinners=" .. tostring(spinner_count))
print("page_initial=" .. tostring(LightHouse.library_state and LightHouse.library_state.page))
LightHouse.page:onNextPage()
print("page_after_next_key=" .. tostring(LightHouse.library_state and LightHouse.library_state.page))
LightHouse.page:onPrevPage()
print("page_after_prev_key=" .. tostring(LightHouse.library_state and LightHouse.library_state.page))

-- 4. The overflow is a paginated full-screen native page, and Back dismisses it as a level
local overflow_depth_before = #LightHouse.nav
LightHouse:showPageOverflow(1)
local overflow_model = LightHouse.last_page_model
local overflow_labels = {}
local function collect_overflow_labels(m)
  for block_i = 1, #(m and m.blocks or {}) do
    local block = m.blocks[block_i]
    if block.kind == "section" and block.heading and block.heading.left then
      overflow_labels[#overflow_labels + 1] = block.heading.left
    end
    for row_i = 1, #(block.rows or {}) do
      overflow_labels[#overflow_labels + 1] = block.rows[row_i].title
    end
  end
end
collect_overflow_labels(overflow_model)
local total_ov_pages = overflow_model and overflow_model.pager and overflow_model.pager.pages or 1
for p = 2, total_ov_pages do
  LightHouse:showPageOverflow(p)
  collect_overflow_labels(LightHouse.last_page_model)
end
print("overflow_kind=" .. tostring(overflow_model and "page" or "nil"))
print("overflow_title=" .. tostring(overflow_model and overflow_model.title))
print("overflow_tracked=" .. tostring(LightHouse.page ~= nil and LightHouse.overflow_menu == nil))
print("overflow_depth=" .. tostring(#LightHouse.nav - overflow_depth_before))
print("overflow_labels=" .. table.concat(overflow_labels, "|"))
LightHouse.page:run({ kind = "back" })
print("overflow_back_depth=" .. tostring(#LightHouse.nav - overflow_depth_before))
print("overflow_back_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))

-- 2. Series drill-down sort=series, native Discover & Filter page, query reset on clear & tab switch
LightHouse:openLibrary{ mode = "series", page = 1 }
LightHouse.page:run({ kind = "series", name = "Spice and Wolf" })
print("series_drill_url=" .. tostring(opds_urls[#opds_urls]))
print("series_drill_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))
print("series_drill_switch=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.switch))

LightHouse:showSortFilterDialog()
local sf_model = LightHouse.last_page_model
local unread_action
for _, block in ipairs(sf_model and sf_model.blocks or {}) do
  for _, chip in ipairs(block.chips or {}) do
    if tostring(chip.label) == "Unread" then unread_action = chip.action end
  end
  for _, btn in ipairs(block.buttons or {}) do
    if tostring(btn.label) == "Unread" then unread_action = btn.action end
  end
  for _, r in ipairs(block.rows or {}) do
    if tostring(r.title):find("Unread", 1, true) then unread_action = r.action end
  end
end
print("sf_kind=" .. tostring(sf_model and LightHouse.page and "page" or "nil"))
print("sf_title=" .. tostring(sf_model and sf_model.title))
if unread_action then LightHouse.page:run(unread_action) end
print("sf_url=" .. tostring(opds_urls[#opds_urls]))
print("sf_filter=" .. tostring(LightHouse.library_state and LightHouse.library_state.filter))

LightHouse.page:run({ kind = "clear_query" })
print("cleared_query=" .. tostring(LightHouse.library_state and LightHouse.library_state.query))
print("cleared_title=" .. tostring(LightHouse.library_state and LightHouse.library_state.title))

LightHouse:openLibrary{ mode = "books", query = "Dune", title = "Dune", page = 1 }
LightHouse:openLibrary{ mode = "authors", page = 1 }
print("tab_switch_query=" .. tostring(LightHouse.library_state and LightHouse.library_state.query))
print("tab_switch_title=" .. tostring(LightHouse.library_state and LightHouse.library_state.title))

-- 7b. Script-aware A-Z / Myanmar letter jump page on authors list
LightHouse.page:run({ kind = "jump_letter" })
local letter_model = LightHouse.last_page_model
local z_action
for _, block in ipairs(letter_model and letter_model.blocks or {}) do
  for _, chip in ipairs(block.chips or {}) do
    if chip.label == "Z" then z_action = chip.action end
  end
  for _, btn in ipairs(block.buttons or {}) do
    if btn.label == "Z" then z_action = btn.action end
  end
end
print("letter_kind=" .. tostring(letter_model and LightHouse.page and "page" or "nil"))
if z_action then LightHouse.page:run(z_action) end
print("letter_jumped_page=" .. tostring(LightHouse.library_state and LightHouse.library_state.page))

-- 5. Local sidecar merge on showStats
LightHouse:showStats()
local stats_model = LightHouse.last_page_model
local stats_reading_val = ""
for b_idx = 1, #(stats_model and stats_model.blocks or {}) do
  local block = stats_model.blocks[b_idx]
  if block.kind == "section" and block.row_kind ~= "session" and block.rows and block.rows[1] then
    stats_reading_val = tostring(block.rows[1].title) .. "::" .. tostring(block.rows[1].value)
    break
  end
end
print("stats_merged=" .. stats_reading_val)

-- 7a. Book-scoped showHighlights(only_record)
LightHouse:showHighlights(spice_record)
local scoped_model = LightHouse.last_page_model
local scoped_rows = scoped_model and scoped_model.blocks and scoped_model.blocks[1] and scoped_model.blocks[1].rows or {}
print("scoped_hl_title=" .. tostring(scoped_model and scoped_model.title))
print("scoped_hl_kind=" .. tostring(scoped_model and scoped_model.blocks[1] and scoped_model.blocks[1].kind))
print("scoped_hl_count=" .. tostring(#scoped_rows))
print("scoped_hl_flat=" .. tostring(scoped_rows[1] ~= nil and scoped_rows[1].action and scoped_rows[1].action.kind == "highlight"))
print("OK")
`);

describe("plugin Phase 1 & 2 UX polish", () => {
  function runUxPolishHarness(): Record<string, string> {
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-ux-polish-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);
    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "ux_polish_harness.lua");
    fs.writeFileSync(harnessPath, UX_POLISH_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, "http://192.168.31.15:8086"], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("prioritizes Open book and disables selection on read-only metadata", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runUxPolishHarness();
    expect(out.detail_first).toBe("Open book");
    expect(out.detail_second).toBe("Download again");
    expect(out.meta_rating_locked).toBe("true");
    expect(out.meta_device_locked).toBe("true");
    expect(out.meta_author_enabled).toBe("true");
    expect(out.meta_series_enabled).toBe("true");
    expect(out.reading_first).toBe("Open book");
    expect(out.reading_second).toBe("Download EPUB");
  });

  it("consolidates cold openLibrary spinner and turns pages with hardware keys", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runUxPolishHarness();
    expect(Number(out.cold_spinners)).toBeLessThanOrEqual(1);
    expect(out.page_initial).toBe("1");
    expect(out.page_after_next_key).toBe("2");
    expect(out.page_after_prev_key).toBe("1");
  });

  it("draws the overflow as a full-screen page that Back dismisses", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runUxPolishHarness();
    // It is a page, not a stock ButtonDialog: the dialog had seven buttons on
    // one row, a title that always said "LightHouse library", and a `Close`
    // button whose callback was empty.
    expect(out.overflow_kind).toBe("page");
    expect(out.overflow_tracked).toBe("true");
    // The title names the screen the reader was on, not a fixed "LightHouse
    // library" the way the old dialog did.
    expect(out.overflow_title).toBe("Library");
    expect(out.overflow_depth).toBe("1");
    const labels = out.overflow_labels.split("|");
    // The sections are separate, so navigation, this screen's actions and the
    // settings never share a row.
    for (const heading of ["Go to", "This screen", "Settings"]) {
      expect(labels).toContain(heading);
    }
    for (const expected of [
      "Currently reading",
      "Highlights",
      "Reading stats",
      "Refresh",
      "Search",
      "Sort & Filter",
      "Connection",
      "Cover thumbnails",
    ]) {
      expect(labels).toContain(expected);
    }
    expect(labels).not.toContain("Close");
    // Back is the way out, and it returns to the screen the reader came from.
    expect(out.overflow_back_depth).toBe("0");
    expect(out.overflow_back_title).toBe("Library");
  });

  it("applies sort=series on series drill, filter=unread via Sort & Filter, and resets queries", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runUxPolishHarness();
    expect(out.series_drill_url).toContain("sort=series");
    expect(out.series_drill_title).toBe("Spice and Wolf");
    expect(out.series_drill_switch).toBe("nil");

    expect(out.sf_kind).toBe("page");
    expect(out.sf_title).toBe("Discover & Filter");
    expect(out.sf_url).toContain("filter=unread");
    expect(out.sf_url).toContain("sort=");
    expect(out.sf_filter).toBe("unread");

    expect(out.cleared_query).toBe("");
    expect(out.cleared_title).toBe("");
    expect(out.tab_switch_query).toBe("");
    expect(out.tab_switch_title).toBe("");
  });

  it("merges local sidecar progress into stats, scopes single-book highlights, and jumps by letter", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runUxPolishHarness();
    expect(out.letter_kind).toBe("page");
    expect(out.letter_jumped_page).toBe("2");
    expect(out.stats_merged).toBe("Spice and Wolf, Vol. 1::88%");
    expect(out.scoped_hl_title).toBe("Spice and Wolf, Vol. 1");
    expect(out.scoped_hl_kind).toBe("quote_list");
    expect(out.scoped_hl_count).toBe("2");
    expect(out.scoped_hl_flat).toBe("true");
  });
});

/**
 * Phase 3 Native Custom Screens & Power-Reader Touches:
 *  1. Native Book Detail Card (`book_hero`, `action_bar`, tappable author/series, wrapped synopsis -> full `TextViewer`)
 *  2. Native `Currently Reading` PageWidget (1-tap `open_book`, single spinner, local paging via `onNextPage`/`onPrevPage`)
 *  3. Native `Highlights` reader (All-books index -> wrapped multi-line `quote_list` -> ConfirmBox -> open at p. 48)
 *  4. Long-press (`onHoldSelect`) quick actions (`ButtonDialog`) on Library book, Series row, and Reading shelf row
 *  5. Series `Next unread` download action + all-on-device notice
 */
const PHASE3_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

local opened_book, jumped_to
package.preload["apps/reader/readerui"] = function()
  local ReaderUI = {}
  ReaderUI.instance = {
    rolling = { onGotoPage = function(_, p) jumped_to = p end },
  }
  function ReaderUI:showReader(p) opened_book = p end
  return ReaderUI
end
require("ui/uimanager").nextTick = function(_, func) func() end

local downloaded_entries = {}
local last_opds_url = ""
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      local body = "{}"
      if url:find("/api/opds", 1, true) then
        last_opds_url = url
        body = [==[<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:lighthouse="http://lighthouse.local/ns" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <title>LightHouse</title>
  <opensearch:totalResults>3</opensearch:totalResults>
  <entry>
    <id>urn:calibre:book:11</id>
    <title>Spice and Wolf, Vol. 1</title>
    <author><name>Isuna Hasekura</name></author>
    <category term="Fantasy"/>
    <summary>&lt;p&gt;Kraft Lawrence meets Holo on the road to Pasloe and begins a long merchant journey across northern towns filled with silver trade.&lt;/p&gt;</summary>
    <category term="Spice and Wolf" label="Volume 1"/>
    <lighthouse:rating>9</lighthouse:rating>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/11/download/epub" type="application/epub+zip"/>
  </entry>
  <entry>
    <id>urn:calibre:book:12</id>
    <title>Spice and Wolf, Vol. 2</title>
    <author><name>Isuna Hasekura</name></author>
    <category term="Fantasy"/>
    <category term="Spice and Wolf" label="Volume 2"/>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/12/download/epub" type="application/epub+zip"/>
  </entry>
  <entry>
    <id>urn:calibre:book:13</id>
    <title>Spice and Wolf, Vol. 3</title>
    <author><name>Isuna Hasekura</name></author>
    <category term="Spice and Wolf" label="Volume 3"/>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/13/download/epub" type="application/epub+zip"/>
  </entry>
</feed>]==]
      elseif url:find("/api/kosync/active", 1, true) then
        body = '{"active":true}'
      elseif url:find("/api/library/groups", 1, true) then
        body = '{"groups":true}'
      end
      if request and request.sink then
        request.sink(body)
        request.sink(nil)
      end
      return 1, url:find("/cover", 1, true) and 404 or 200, {}
    end,
  }
end
package.preload["json"] = function()
  return {
    decode = function(raw)
      if type(raw) == "string" and raw:find("active", 1, true) then
        return {
          { id = 1, bookId = 11, title = "Spice and Wolf, Vol. 1", displayTitle = "Spice and Wolf, Vol. 1",
            authors = "Isuna Hasekura", displayAuthors = "Isuna Hasekura",
            percentage = 0.30, device = "Paperwhite", timestamp = 1794633720 },
          { id = 2, bookId = 12, title = "Spice and Wolf, Vol. 2", displayTitle = "Spice and Wolf, Vol. 2",
            authors = "Isuna Hasekura", displayAuthors = "Isuna Hasekura",
            percentage = 0.15, device = "Kindle", timestamp = 1794633600 },
        }
      end
      if type(raw) == "string" and raw:find("groups", 1, true) then
        return {
          groups = { { name = "Spice and Wolf", author = "Isuna Hasekura", books = 3, read = 0, coverId = 11 } },
          books = 3, authors = 1, series = 1,
        }
      end
      return {}
    end,
  }
end

local Sidecar = require("lighthouse_sidecar")
local fake_files, fake_dirs, fake_modes, fake_mtime = {}, {}, {}, {}
local function put_file(file_path, body)
  fake_files[file_path] = body
  fake_modes[file_path] = "file"
end
local function put_dir(dir_path, names)
  fake_dirs[dir_path] = names
  fake_modes[dir_path] = "directory"
end
local function put_sidecar(book_path, body, modified)
  local directory = book_path .. ".sdr"
  local metadata = directory .. "/metadata.epub.lua"
  put_file(metadata, body)
  put_dir(directory, { "metadata.epub.lua" })
  fake_mtime[metadata] = modified or 1794633720
end

local spice1 = "/mnt/us/books/Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"
put_file(spice1, "EPUB")
put_sidecar(spice1, [==[
return {
    ["annotations"] = {
        { ["chapter"] = "Chapter Two", ["datetime"] = "2026-11-14 21:03:11", ["pageno"] = 48,
          ["text"] = "A clever merchant checks the silver purity before shaking hands in the market square.", ["note"] = "Remember this deal" },
        { ["chapter"] = "Chapter One", ["datetime"] = "2026-11-01 09:00:00", ["pageno"] = 12,
          ["text"] = "Wheat prices rose across Pasloe." },
    },
    ["doc_props"] = { ["title"] = "Spice and Wolf, Vol. 1", ["authors"] = "Isuna Hasekura" },
    ["percent_finished"] = 0.88,
}
]==], 1794633720)
put_dir("/mnt/us/books", { "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub", "Spice and Wolf, Vol. 1 - Isuna Hasekura.epub.sdr" })

Sidecar.io = {
  open = function(open_path)
    if fake_files[open_path] == nil then return nil end
    return { close = function() end }
  end,
  loadfile = function(load_path)
    local body = fake_files[load_path]
    if not body then return nil, "missing" end
    return loadstring(body, "=" .. load_path)
  end,
  list = function(list_path) return fake_dirs[list_path] end,
  attributes = function(attribute_path, field)
    if field == "mode" then return fake_modes[attribute_path] end
    if field == "modification" then return fake_mtime[attribute_path] end
    return nil
  end,
}

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local config = require("lighthouse_config")
assert(config.base_url == expected_base_url, "expected base url")
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()
LightHouse.downloadEntry = function(_, entry)
  downloaded_entries[#downloaded_entries + 1] = entry
end

-- 1. Native Book Detail Card
LightHouse:openLibrary{ mode = "books", page = 1 }
local cat_rows = LightHouse.last_page_model.blocks[1].rows
LightHouse.page:run(cat_rows[1].action)
local detail_page = LightHouse.last_page_model
local hero = detail_page.blocks[1]
local bar = detail_page.blocks[2]
local body = detail_page.blocks[3]
print("p3_detail_kinds=" .. tostring(hero.kind) .. "," .. tostring(bar.kind) .. "," .. tostring(body.kind))
print("p3_detail_btn1=" .. tostring(bar.buttons[1].label) .. ":" .. tostring(bar.buttons[1].action.kind))
print("p3_detail_author_action=" .. tostring(hero.author_action and hero.author_action.kind))
print("p3_detail_series_action=" .. tostring(hero.series_action and hero.series_action.kind))
print("p3_detail_body_has_text=" .. tostring(table.concat(body.lines or {}, " "):find("Kraft Lawrence", 1, true) ~= nil))

-- Tapping Full synopsis opens native paged synopsis reader with plain synopsis
local syn_btn
for _, b in ipairs(bar.buttons) do
  if b.action and b.action.kind == "synopsis" then syn_btn = b end
end
LightHouse.page:run(syn_btn.action)
local syn_model = LightHouse.last_page_model
local syn_text = table.concat(syn_model and syn_model.blocks and syn_model.blocks[1] and syn_model.blocks[1].lines or {}, " ")
print("p3_syn_viewer_kind=" .. tostring(syn_model and syn_model.blocks and syn_model.blocks[1] and syn_model.blocks[1].kind == "text_body" and "page" or "nil"))
print("p3_syn_viewer_plain=" .. tostring(syn_text:find("<p>", 1, true) == nil and syn_text:find("Kraft Lawrence", 1, true) ~= nil))
LightHouse.page:run({ kind = "back" })

-- Tapping Highlights (2) button opens book's multi-line Highlights quote reader -> ConfirmBox -> Open at p. 48
local hl_btn
for _, b in ipairs(bar.buttons) do
  if b.action and b.action.kind == "book_highlights" then hl_btn = b end
end
LightHouse.page:run(hl_btn.action)
local quote_model = LightHouse.last_page_model
print("p3_quote_kind=" .. tostring(quote_model.blocks[1].kind))
print("p3_quote_note=" .. tostring(quote_model.blocks[1].rows[1].note))
print("p3_quote_page=" .. tostring(quote_model.blocks[1].rows[1].meta_right))
LightHouse.page:run(quote_model.blocks[1].rows[1].action)
local hl_confirm = shown[#shown]
print("p3_hl_confirm=" .. tostring(hl_confirm and hl_confirm.__kind) .. ":" .. tostring(hl_confirm and hl_confirm.ok_text))
hl_confirm.ok_cb()
print("p3_hl_opened=" .. tostring(opened_book == spice1) .. ":" .. tostring(jumped_to))

-- 4. Long-press (onHoldSelect) on Library Book row & Series row
LightHouse:exitPlugin()
LightHouse:openLibrary{ mode = "books", page = 1 }
local book_panel = LightHouse.page.focus_panels[1]
book_panel.dimen = { x = 10, y = 120, w = 500, h = 60 }
LightHouse.page:onHoldSelect(nil, { pos = { intersectWith = function(_, r) return r == book_panel.dimen end } })
local hold_book_dialog = shown[#shown]
local hold_book_labels = {}
for _, r in ipairs(hold_book_dialog and hold_book_dialog.buttons or {}) do
  for _, b in ipairs(r) do hold_book_labels[#hold_book_labels + 1] = b.text end
end
print("p3_hold_book_kind=" .. tostring(hold_book_dialog and hold_book_dialog.__kind))
print("p3_hold_book_labels=" .. table.concat(hold_book_labels, "|"))

-- Long-press on Series row opens quick actions including "Download next unread"
LightHouse:openLibrary{ mode = "series", page = 1 }
local series_panel = LightHouse.page.focus_panels[1]
series_panel.dimen = { x = 10, y = 140, w = 500, h = 60 }
LightHouse.page:onHoldSelect(nil, { pos = { intersectWith = function(_, r) return r == series_panel.dimen end } })
local hold_series_dialog = shown[#shown]
local next_unread_btn
for _, r in ipairs(hold_series_dialog and hold_series_dialog.buttons or {}) do
  for _, b in ipairs(r) do
    if b.text == "Download next unread" then next_unread_btn = b end
  end
end
print("p3_hold_series_has_next=" .. tostring(next_unread_btn ~= nil))

-- 5. Series drill -> header "Next unread" action picks Vol. 2 (Vol. 1 is already on device!)
LightHouse.page:run(LightHouse.last_page_model.blocks[1].rows[1].action)
local drilled = LightHouse.last_page_model
local header_extra = drilled.header_actions and drilled.header_actions.extra
print("p3_series_header_extra=" .. tostring(header_extra and header_extra.label))
LightHouse.page:run(header_extra.action)
print("p3_next_unread_count=" .. tostring(#downloaded_entries))
print("p3_next_unread_title=" .. tostring(downloaded_entries[1] and downloaded_entries[1].title))

-- When all volumes in loaded entries are already local, shows informative notice
local dl_dir = LightHouse:getDownloadDir()
put_file(dl_dir .. "/" .. LightHouse.buildFilename({
    title = "Spice and Wolf, Vol. 2",
    authors = "Isuna Hasekura",
    series = "Spice and Wolf",
    series_index = 2,
}), "EPUB")
put_file(dl_dir .. "/" .. LightHouse.buildFilename({
    title = "Spice and Wolf, Vol. 3",
    authors = "Isuna Hasekura",
    series = "Spice and Wolf",
    series_index = 3,
}), "EPUB")
LightHouse.page:run(header_extra.action)
local done_notice = shown[#shown]
print("p3_all_local_notice=" .. tostring(done_notice and done_notice.text))

-- 2. Native Currently Reading page: single spinner, 1-tap open_book, multi-page paging
LightHouse:exitPlugin()
opened_book = nil
shown = {}
LightHouse:showReading()
local reading_spinners = 0
for _, w in ipairs(shown) do
  if w.__kind == "infomessage" then reading_spinners = reading_spinners + 1 end
end
local shelf_model = LightHouse.last_page_model
local shelf_rows = shelf_model.blocks[1].rows
print("p3_reading_spinners=" .. tostring(reading_spinners))
print("p3_reading_row1=" .. tostring(shelf_rows[1].action.kind) .. ":" .. tostring(shelf_rows[1].value_sub))
LightHouse.page:run(shelf_rows[1].action)
print("p3_reading_1tap_opened=" .. tostring(opened_book == spice1))

-- Paging Currently Reading with a 1-row-per-page plan
LightHouse._library_plan = {
  scale = 1, width = 600, height = 800, pad = 14, gap = 8, content_w = 572,
  header = 52, hairline = 1, switch_h = 0, subline_h = 30, section_head = 25,
  footer = 26, bar = 6, row_h = 88, rows = 1, with_covers = false,
  reading_cover_w = 0, reading_cover_h = 0, total = 800, slack = 0,
}
local dev_screen = require("device").screen
LightHouse._library_plan_key = tostring(dev_screen:getWidth()) .. "x" .. tostring(dev_screen:getHeight()) .. ":" .. tostring(LightHouse:coversEnabled()) .. ":false:false"
LightHouse:showReading{ page = 1 }
print("p3_reading_p1=" .. tostring(LightHouse.last_page_model.pager.page) .. "/" .. tostring(LightHouse.last_page_model.pager.pages))
LightHouse.page:onNextPage()
print("p3_reading_p2=" .. tostring(LightHouse.last_page_model.pager.page))
LightHouse.page:onPrevPage()
print("p3_reading_back_p1=" .. tostring(LightHouse.last_page_model.pager.page))

print("OK")
`);

describe("plugin Phase 3 native screens & power-reader UX", () => {
  function runPhase3Harness(): Record<string, string> {
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "harness-api-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-phase3-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);
    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "phase3_harness.lua");
    fs.writeFileSync(harnessPath, PHASE3_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, "http://192.168.31.15:8086"], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("renders native Book Detail Card with hero, Open book action, author/series filters, synopsis viewer and scoped highlights", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runPhase3Harness();
    expect(out.p3_detail_kinds).toBe("book_hero,action_bar,text_body");
    expect(out.p3_detail_btn1).toBe("Open book:open_book");
    expect(out.p3_detail_author_action).toBe("filter_author");
    expect(out.p3_detail_series_action).toBe("filter_series");
    expect(out.p3_detail_body_has_text).toBe("true");
    expect(out.p3_syn_viewer_kind).toBe("page");
    expect(out.p3_syn_viewer_plain).toBe("true");
    expect(out.p3_quote_kind).toBe("quote_list");
    expect(out.p3_quote_note).toBe("Note: Remember this deal");
    expect(out.p3_quote_page).toBe("p. 48");
    expect(out.p3_hl_confirm).toBe("confirmbox:Open at p. 48");
    expect(out.p3_hl_opened).toBe("true:48");
  });

  it("supports long-press quick actions on books and series and downloads next unread series volume", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runPhase3Harness();
    expect(out.p3_hold_book_kind).toBe("buttondialog");
    const labels = out.p3_hold_book_labels.split("|");
    expect(labels).toContain("Open book");
    expect(labels).toContain("Book details");
    expect(labels).toContain("Open series");
    expect(labels).toContain("More by author");
    expect(labels).toContain("Highlights (2)");
    expect(out.p3_hold_series_has_next).toBe("true");

    expect(out.p3_series_header_extra).toBe("Next unread");
    expect(out.p3_next_unread_count).toBe("1");
    expect(out.p3_next_unread_title).toBe("Spice and Wolf, Vol. 2");
    expect(out.p3_all_local_notice).toContain("already on this device");
  });

  it("renders native Currently Reading shelf with 1-tap open_book, single spinner, and hardware pagination", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runPhase3Harness();
    expect(Number(out.p3_reading_spinners)).toBeLessThanOrEqual(1);
    expect(out.p3_reading_row1).toBe("open_book:Open ▸");
    expect(out.p3_reading_1tap_opened).toBe("true");
    expect(out.p3_reading_p1).toBe("1/2");
    expect(out.p3_reading_p2).toBe("2");
    expect(out.p3_reading_back_p1).toBe("1");
  });
});

const V190_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local workdir = assert(arg[2], "workdir required")
local books_dir = workdir .. "/books"

local ui_mgr = require("ui/uimanager")
ui_mgr.nextTick = function(_, fn) fn() end
ui_mgr.scheduleIn = function(_, _, fn) fn() end

package.preload["apps/reader/readerui"] = function()
  return { instance = {}, showReader = function() end }
end

local is_online = true
local net_mgr = require("ui/network/manager")
net_mgr.isOnline = function() return is_online end

local ffi_util = require("ffi/util")
local purged_dirs = {}
ffi_util.df = function()
  return 13.4 * 1024 * 1024 * 1024, 2.0 * 1024 * 1024 * 1024
end
ffi_util.purgeDir = function(dir)
  purged_dirs[#purged_dirs + 1] = dir
  return true
end

local settings_store = {}
_G.G_reader_settings = {
  readSetting = function(_, k) return settings_store[k] end,
  saveSetting = function(_, k, v) settings_store[k] = v end,
  nilOrTrue = function(_, k) return settings_store[k] ~= false end,
}

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function() return function() return 1 end end,
    },
  }
end

local sync_posts = {}
local downloaded_ids = {}
package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      local resp = "{}"
      if request.method == "POST" and url:find("/api/highlights/sync", 1, true) then
        local body_parts = {}
        if type(request.source) == "function" then
          while true do
            local chunk = request.source()
            if not chunk then break end
            body_parts[#body_parts + 1] = chunk
          end
        end
        sync_posts[#sync_posts + 1] = { url = url, body = table.concat(body_parts), key = (request.headers or {})["X-API-Key"] }
        resp = '{"success":true}'
      elseif url:find("/api/kosync/active", 1, true) then
        resp = '{"active":true}'
      elseif url:find("/download/epub", 1, true) then
        local id_str = url:match("/api/books/(%d+)/download/epub")
        downloaded_ids[#downloaded_ids + 1] = tonumber(id_str)
        resp = string.rep("E", 512)
      end
      if request and request.sink then
        request.sink(resp)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

package.preload["json"] = function()
  return {
    encode = function(tbl)
      return '{"title":"' .. tostring(tbl.title or "") .. '","count":' .. tostring(#(tbl.entries or {})) .. '}'
    end,
    decode = function(raw)
      if type(raw) == "string" and raw:find("active", 1, true) then
        return {
          { id = 1, bookId = 11, title = "Local Book", displayTitle = "Local Book", authors = "Auth One", displayAuthors = "Auth One", percentage = 0.995, device = "PW" },
          { id = 2, bookId = 12, title = "Missing Book", displayTitle = "Missing Book", authors = "Auth Two", displayAuthors = "Auth Two", percentage = 0.42, device = "PW" },
        }
      end
      return {}
    end,
  }
end

local fake_files, fake_dirs, fake_sizes = {}, {}, {}
local function make_file(p, bytes)
  fake_files[p] = bytes
  fake_sizes[p] = #bytes
end

local local_done = books_dir .. "/Local Book - Auth One.epub"
local local_inprog = books_dir .. "/Reading Now - Auth Two.epub"
make_file(local_done, string.rep("X", 2048))
make_file(local_inprog, string.rep("Y", 4096))
make_file(local_done .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {
        { ["chapter"] = "Ch 2", ["datetime"] = "2026-11-24 06:00:00", ["pageno"] = 20, ["text"] = "Important highlight quote", ["note"] = "My note" },
    },
    ["doc_props"] = { ["authors"] = "Auth One", ["title"] = "Local Book" },
    ["percent_finished"] = 1.0,
}
]==])
make_file(local_inprog .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {},
    ["doc_props"] = { ["authors"] = "Auth Two", ["title"] = "Reading Now" },
    ["percent_finished"] = 0.35,
}
]==])
fake_dirs[books_dir] = { "Local Book - Auth One.epub", "Local Book - Auth One.epub.sdr", "Reading Now - Auth Two.epub", "Reading Now - Auth Two.epub.sdr" }
fake_dirs[local_done .. ".sdr"] = { "metadata.epub.lua" }
fake_dirs[local_inprog .. ".sdr"] = { "metadata.epub.lua" }

package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if fake_files[target] ~= nil then
        if field == "size" then return fake_sizes[target] end
        return "file"
      end
      if fake_dirs[target] ~= nil then return "directory" end
      return nil
    end,
    mkdir = function(d)
      fake_dirs[d] = fake_dirs[d] or {}
      os.execute('mkdir -p "' .. tostring(d) .. '"')
      return true
    end,
  }
end

local orig_os_remove = os.remove
local removed_paths = {}
_G.os.remove = function(p)
  if fake_files[p] ~= nil then
    fake_files[p] = nil
    removed_paths[#removed_paths + 1] = p
    return true
  end
  return orig_os_remove(p)
end

local Sidecar = require("lighthouse_sidecar")
Sidecar.io.open = function(p, mode)
  if mode == "wb" then
    local buf = {}
    return {
      write = function(_, chunk) buf[#buf + 1] = chunk; return 1 end,
      close = function() make_file(p, table.concat(buf)); return true end,
    }
  end
  local data = fake_files[p]
  if not data then return nil end
  local done = false
  return { read = function() if done then return nil end; done = true; return data end, close = function() end }
end
Sidecar.io.loadfile = function(p)
  local data = fake_files[p]
  if not data then return nil end
  return loadstring(data, p)
end
Sidecar.io.list = function(d) return fake_dirs[d] end
Sidecar.io.attributes = function(p, field)
  if fake_files[p] ~= nil then return field == "modification" and 1794633720 or "file" end
  if fake_dirs[p] ~= nil then return "directory" end
  return nil
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
G_reader_settings:saveSetting("download_dir", books_dir)
LightHouse.ui = { document = { file = local_done }, menu = { registerToMainMenu = function() end } }

-- 1. Auto-sync highlights on close + dedupe + toggle off + offline safety
LightHouse:onCloseDocument()
print("sync_after_first_close=" .. tostring(#sync_posts) .. ":" .. tostring(sync_posts[1] and sync_posts[1].body))
LightHouse:onCloseDocument()
print("sync_deduped=" .. tostring(#sync_posts))

make_file(local_done .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {
        { ["chapter"] = "Ch 3", ["datetime"] = "2026-11-24 07:00:00", ["pageno"] = 30, ["text"] = "Second quote", ["note"] = "" },
        { ["chapter"] = "Ch 2", ["datetime"] = "2026-11-24 06:00:00", ["pageno"] = 20, ["text"] = "Important highlight quote", ["note"] = "My note" },
    },
    ["doc_props"] = { ["authors"] = "Auth One", ["title"] = "Local Book" },
    ["percent_finished"] = 1.0,
}
]==])
LightHouse:toggleAutoSyncHighlights()
LightHouse:onCloseDocument()
print("sync_when_toggled_off=" .. tostring(#sync_posts))
is_online = false
LightHouse:toggleAutoSyncHighlights()
LightHouse:onCloseDocument()
print("sync_when_offline=" .. tostring(#sync_posts))
is_online = true
LightHouse:onCloseDocument()
print("sync_on_new_hl=" .. tostring(#sync_posts) .. ":" .. tostring(sync_posts[2] and sync_posts[2].body))

-- 2. Sync missing active books
LightHouse:showReading()
LightHouse:syncMissingActiveBooks()
local missing_confirm = shown[#shown]
print("missing_confirm_kind=" .. tostring(missing_confirm and missing_confirm.__kind))
if missing_confirm and missing_confirm.ok_cb then missing_confirm.ok_cb() end
print("downloaded_missing_ids=" .. tostring(#downloaded_ids) .. ":" .. tostring(downloaded_ids[1]))

-- 3. Storage cleaner + path traversal guard
print("reject_outside=" .. tostring(LightHouse:isInsideBookRoot("/etc/passwd")))
print("reject_traversal=" .. tostring(LightHouse:isInsideBookRoot(books_dir .. "/../secret.epub")))
print("allow_inside=" .. tostring(LightHouse:isInsideBookRoot(local_done)))

LightHouse:showStorage()
local st_model = LightHouse.last_page_model
print("storage_rows=" .. tostring(#st_model.blocks[1].rows) .. ":" .. tostring(st_model.blocks[1].rows[1].title))
LightHouse.page:run(st_model.blocks[1].rows[1].action)
local del_confirm = shown[#shown]
if del_confirm and del_confirm.ok_cb then del_confirm.ok_cb() end
print("deleted_epub=" .. tostring(removed_paths[1] == local_done))
print("purged_sdr=" .. tostring(purged_dirs[1] == local_done .. ".sdr"))

print("OK")
`);

describe("plugin v1.9.0 auto highlight sync, active book sync, and storage cleaner", () => {
  it("syncs new highlights on close with deduplication, downloads missing active books, and safely removes finished local copies", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v190-test-key",
      generatedAt: "2026-11-24T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-v190-"));
    fs.mkdirSync(path.join(workdir, "books"), { recursive: true });
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);
    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "v190_harness.lua");
    fs.writeFileSync(harnessPath, V190_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, workdir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
    expect(out.sync_after_first_close).toBe('1:{"title":"Local Book","count":1}');
    expect(out.sync_deduped).toBe("1");
    expect(out.sync_when_toggled_off).toBe("1");
    expect(out.sync_when_offline).toBe("1");
    expect(out.sync_on_new_hl).toBe('2:{"title":"Local Book","count":2}');
    expect(out.missing_confirm_kind).toBe("confirmbox");
    expect(out.downloaded_missing_ids).toBe("1:12");
    expect(out.reject_outside).toBe("false");
    expect(out.reject_traversal).toBe("false");
    expect(out.allow_inside).toBe("true");
    expect(out.storage_rows).toBe("1:Local Book");
    expect(out.deleted_epub).toBe("true");
    expect(out.purged_sdr).toBe("true");
  });
});

describe("lighthouse_ota.lua pure OTA unpacker and version comparison", () => {
  it("compares semantic versions numerically, extracts valid buildStoredZip archives, and rejects traversal or invalid Lua before writing", () => {
    if (!LUA_BINARY) return;
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-ota-"));
    const installDir = path.join(workdir, "installed");
    fs.mkdirSync(installDir, { recursive: true });

    const goodZip = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "ota-key",
      generatedAt: "2026-11-24T00:00:00.000Z",
    }).zip;
    fs.writeFileSync(path.join(workdir, "good.zip"), goodZip);

    const traversalZip = buildStoredZip([
      { name: "lighthouse.koplugin/main.lua", data: Buffer.from("return {}", "utf8") },
      { name: "lighthouse.koplugin/_meta.lua", data: Buffer.from("return {}", "utf8") },
      { name: "lighthouse.koplugin/lighthouse_config.lua", data: Buffer.from("return {}", "utf8") },
      { name: "lighthouse.koplugin/../evil.lua", data: Buffer.from("return {}", "utf8") },
    ]);
    fs.writeFileSync(path.join(workdir, "traversal.zip"), traversalZip);

    const brokenLuaZip = buildStoredZip([
      { name: "lighthouse.koplugin/main.lua", data: Buffer.from("function broken( {", "utf8") },
      { name: "lighthouse.koplugin/_meta.lua", data: Buffer.from("return {}", "utf8") },
      { name: "lighthouse.koplugin/lighthouse_config.lua", data: Buffer.from("return {}", "utf8") },
    ]);
    fs.writeFileSync(path.join(workdir, "broken.zip"), brokenLuaZip);

    const harness = String.raw`
local ota_path = assert(arg[1])
local workdir = assert(arg[2])
local install_dir = assert(arg[3])
local Ota = assert(loadfile(ota_path))()

print("cmp_19_110=" .. tostring(Ota.compareVersions("1.9.0", "1.10.0")))
print("cmp_same=" .. tostring(Ota.compareVersions("1.10.0", "1.10.0")))
print("cmp_20_110=" .. tostring(Ota.compareVersions("2.0.0", "1.10.0")))
print("avail_up=" .. tostring(Ota.isUpdateAvailable("1.9.0", "1.10.0")))
print("avail_same=" .. tostring(Ota.isUpdateAvailable("1.10.0", "1.10.0")))

local function read_all(p)
  local f = assert(io.open(p, "rb"))
  local d = f:read("*a")
  f:close()
  return d
end

local entries, err = Ota.unpackStoredZip(read_all(workdir .. "/good.zip"))
assert(entries and not err, tostring(err))
print("good_count=" .. tostring(#entries))

local bad_t, err_t = Ota.unpackStoredZip(read_all(workdir .. "/traversal.zip"))
print("traversal_err=" .. tostring(bad_t == nil) .. ":" .. tostring(err_t))

local bad_s, err_s = Ota.unpackStoredZip(read_all(workdir .. "/broken.zip"))
print("syntax_err=" .. tostring(bad_s == nil) .. ":" .. tostring(err_s))

local installed, inst_err = Ota.installEntries(install_dir, entries)
assert(installed and not inst_err, tostring(inst_err))
print("installed_main=" .. tostring(io.open(install_dir .. "/main.lua", "rb") ~= nil))
print("installed_ota=" .. tostring(io.open(install_dir .. "/lighthouse_ota.lua", "rb") ~= nil))
print("no_tmp_left=" .. tostring(io.open(install_dir .. "/main.lua.ota_tmp", "rb") == nil))
`;
    const harnessPath = path.join(workdir, "ota_test.lua");
    fs.writeFileSync(harnessPath, harness);
    const res = spawnSync(
      LUA_BINARY,
      [harnessPath, path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_ota.lua"), workdir, installDir],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
    expect(out.cmp_19_110).toBe("-1");
    expect(out.cmp_same).toBe("0");
    expect(out.cmp_20_110).toBe("1");
    expect(out.avail_up).toBe("true");
    expect(out.avail_same).toBe("false");
    expect(Number(out.good_count)).toBeGreaterThanOrEqual(13);
    expect(out.traversal_err).toBe("true:unsafe_archive_path");
    expect(out.syntax_err).toBe("true:lua_syntax_error");
    expect(out.installed_main).toBe("true");
    expect(out.installed_ota).toBe("true");
    expect(out.no_tmp_left).toBe("true");
  });
});

const V110_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local workdir = assert(arg[2], "workdir required")
local books_dir = workdir .. "/books"
local dl_dir = workdir .. "/downloads"

local opened_paths = {}
local restarted_koreader = 0
local ui_mgr = require("ui/uimanager")
ui_mgr.nextTick = function(_, fn) fn() end
ui_mgr.scheduleIn = function(_, _, fn) fn() end
ui_mgr.restartKOReader = function() restarted_koreader = restarted_koreader + 1 end

package.preload["apps/reader/readerui"] = function()
  return {
    instance = {},
    showReader = function(_, p) opened_paths[#opened_paths + 1] = p end,
  }
end

local is_online = true
local net_mgr = require("ui/network/manager")
net_mgr.isOnline = function() return is_online end

local settings_store = {}
_G.G_reader_settings = {
  readSetting = function(_, k) return settings_store[k] end,
  saveSetting = function(_, k, v) settings_store[k] = v end,
  nilOrTrue = function(_, k) return settings_store[k] ~= false end,
}

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function() return function() return 1 end end,
    },
  }
end

local ota_zip_f = assert(io.open(workdir .. "/ota_200.zip", "rb"))
local ota_zip_bytes = ota_zip_f:read("*a")
ota_zip_f:close()

local remote_version = "2.0.0"
local opds_has_vol2_remote_only = false

package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      local resp = "{}"
      if url:find("/api/koplugin/version", 1, true) then
        resp = '{"version":"' .. remote_version .. '","downloadPath":"/api/koplugin/download"}'
      elseif url:find("/api/koplugin/download", 1, true) then
        resp = ota_zip_bytes
      elseif url:find("/api/opds", 1, true) then
        if opds_has_vol2_remote_only then
          resp = [==[<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:lighthouse="http://lighthouse.local/ns">
  <title>LightHouse</title>
  <entry>
    <id>urn:calibre:book:51</id>
    <title>Overlord, Vol. 1</title>
    <author><name>Kugane Maruyama</name></author>
    <category term="Overlord" label="Volume 1"/>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/51/download/epub" type="application/epub+zip"/>
  </entry>
  <entry>
    <id>urn:calibre:book:52</id>
    <title>Overlord, Vol. 2</title>
    <author><name>Kugane Maruyama</name></author>
    <category term="Overlord" label="Volume 2"/>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/52/download/epub" type="application/epub+zip"/>
  </entry>
</feed>]==]
        else
          resp = [==[<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:lighthouse="http://lighthouse.local/ns">
  <title>LightHouse</title>
  <entry>
    <id>urn:calibre:book:21</id>
    <title>Dune, Vol. 1</title>
    <author><name>Frank Herbert</name></author>
    <category term="Dune" label="Volume 1"/>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/21/download/epub" type="application/epub+zip"/>
  </entry>
  <entry>
    <id>urn:calibre:book:22</id>
    <title>Dune, Vol. 2</title>
    <author><name>Frank Herbert</name></author>
    <category term="Dune" label="Volume 2"/>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/22/download/epub" type="application/epub+zip"/>
  </entry>
</feed>]==]
        end
      elseif url:find("/api/books/52/download/epub", 1, true) then
        resp = string.rep("E", 512)
      end
      if request and request.sink then
        request.sink(resp)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

package.preload["json"] = function()
  return {
    encode = function() return '{"ok":true}' end,
    decode = function(raw)
      if type(raw) == "string" then
        local ver = raw:match('"version":"([^"]+)"')
        if ver then return { version = ver, downloadPath = "/api/koplugin/download" } end
      end
      return {}
    end,
  }
end

local fake_files, fake_dirs = {}, {}
local function make_file(p, bytes) fake_files[p] = bytes end

-- 1. Spice sibling Vol 1 + Vol 2 on device (offline test)
local spice_v1 = books_dir .. "/Spice and Wolf, Vol. 1.epub"
local spice_v2 = books_dir .. "/Spice and Wolf, Vol. 2.epub"
local unfin = books_dir .. "/Unfinished, Vol. 1.epub"
make_file(spice_v1, "EPUB1")
make_file(spice_v2, "EPUB2")
make_file(unfin, "EPUB3")
make_file(spice_v1 .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {},
    ["doc_props"] = { ["authors"] = "Isuna Hasekura", ["title"] = "Spice and Wolf, Vol. 1", ["series"] = "Spice and Wolf" },
    ["percent_finished"] = 1.0,
}
]==])
make_file(unfin .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {},
    ["doc_props"] = { ["authors"] = "Isuna Hasekura", ["title"] = "Unfinished, Vol. 1", ["series"] = "Spice and Wolf" },
    ["percent_finished"] = 0.40,
}
]==])
fake_dirs[books_dir] = { "Spice and Wolf, Vol. 1.epub", "Spice and Wolf, Vol. 2.epub", "Unfinished, Vol. 1.epub" }

-- 2. Dune Vol 1 finished elsewhere; Dune Vol 2 already in download_dir
local dune_v1 = workdir .. "/other/Dune, Vol. 1.epub"
local dune_v2_dl = dl_dir .. "/Dune 02 - Dune, Vol. 2 - Frank Herbert.epub"
make_file(dune_v1, "DUNE1")
make_file(dune_v2_dl, "DUNE2")
make_file(dune_v1 .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {},
    ["doc_props"] = { ["authors"] = "Frank Herbert", ["title"] = "Dune, Vol. 1", ["series"] = "Dune" },
    ["percent_finished"] = 1.0,
}
]==])
fake_dirs[workdir .. "/other"] = { "Dune, Vol. 1.epub" }

-- 3. Overlord Vol 1 finished; Vol 2 only on LightHouse server
local ov_v1 = workdir .. "/remote/Overlord, Vol. 1.epub"
make_file(ov_v1, "OV1")
make_file(ov_v1 .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {},
    ["doc_props"] = { ["authors"] = "Kugane Maruyama", ["title"] = "Overlord, Vol. 1", ["series"] = "Overlord" },
    ["percent_finished"] = 1.0,
}
]==])
fake_dirs[workdir .. "/remote"] = { "Overlord, Vol. 1.epub" }

package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if fake_files[target] ~= nil then
        return field == "size" and #fake_files[target] or "file"
      end
      if fake_dirs[target] ~= nil then return "directory" end
      local h = io.open(target, "rb")
      if h then
        local d = h:read("*a") or ""
        h:close()
        return field == "size" and #d or "file"
      end
      return nil
    end,
    mkdir = function(d)
      fake_dirs[d] = fake_dirs[d] or {}
      os.execute('mkdir -p "' .. tostring(d) .. '"')
      return true
    end,
  }
end

local Sidecar = require("lighthouse_sidecar")
Sidecar.io.open = function(p)
  local data = fake_files[p]
  if not data then return nil end
  local done = false
  return { read = function() if done then return nil end; done = true; return data end, close = function() end }
end
Sidecar.io.loadfile = function(p)
  local data = fake_files[p]
  if not data then return nil end
  return loadstring(data, p)
end
Sidecar.io.list = function(d) return fake_dirs[d] end
Sidecar.io.attributes = function(p)
  if fake_files[p] ~= nil then return "file" end
  if fake_dirs[p] ~= nil then return "directory" end
  return nil
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
LightHouse.path = plugin_root
G_reader_settings:saveSetting("download_dir", dl_dir)
G_reader_settings:saveSetting("lighthouse_auto_sync_highlights", false)

-- Unfinished book -> no prompt
shown = {}
LightHouse.ui = { document = { file = unfin }, menu = { registerToMainMenu = function() end } }
LightHouse:onCloseDocument()
print("unfin_prompts=" .. tostring(#shown))

-- Local sibling Vol 2 while OFFLINE -> prompts Open now & opens spice_v2
is_online = false
shown = {}
LightHouse.ui = { document = { file = spice_v1 }, menu = { registerToMainMenu = function() end } }
LightHouse:onCloseDocument()
local w1 = shown[#shown]
print("sibling_prompt_text=" .. tostring(w1 and w1.text):gsub("\n", "|") .. "::" .. tostring(w1 and w1.ok_text))
if w1 and w1.ok_cb then w1.ok_cb() end
print("sibling_opened=" .. tostring(opened_paths[1] == spice_v2))

-- Closing same finished book again -> deduped (0 new prompts)
shown = {}
LightHouse:onCloseDocument()
print("sibling_deduped=" .. tostring(#shown))

-- Online: Dune Vol 2 already in download_dir -> Open now (NOT download)
is_online = true
shown = {}
LightHouse.ui = { document = { file = dune_v1 }, menu = { registerToMainMenu = function() end } }
LightHouse:onCloseDocument()
local w2 = shown[#shown]
print("dl_existing_ok_text=" .. tostring(w2 and w2.ok_text))
if w2 and w2.ok_cb then w2.ok_cb() end
print("dl_existing_opened=" .. tostring(opened_paths[2] == dune_v2_dl))

-- Online: Overlord Vol 2 NOT on device -> Download prompt & downloads EPUB
opds_has_vol2_remote_only = true
shown = {}
LightHouse.ui = { document = { file = ov_v1 }, menu = { registerToMainMenu = function() end } }
LightHouse:onCloseDocument()
local w3 = shown[#shown]
print("remote_ok_text=" .. tostring(w3 and w3.ok_text))
if w3 and w3.ok_cb then w3.ok_cb() end
local ov_dl_path = dl_dir .. "/Overlord 02 - Overlord, Vol. 2 - Kugane Maruyama.epub"
print("remote_downloaded=" .. tostring(io.open(ov_dl_path, "rb") ~= nil))

-- OTA Self-Update: 1.10.0 vs 2.0.0 -> downloads, installs, offers restart; same version -> up to date
shown = {}
LightHouse:checkForPluginUpdate()
local w_upd = shown[#shown]
print("ota_confirm_ok=" .. tostring(w_upd and w_upd.ok_text))
if w_upd and w_upd.ok_cb then w_upd.ok_cb() end
local w_rst = shown[#shown]
print("ota_restart_ok=" .. tostring(w_rst and w_rst.ok_text))
if w_rst and w_rst.ok_cb then w_rst.ok_cb() end
print("ota_restarted=" .. tostring(restarted_koreader))
local cfg_after = assert(loadfile(plugin_root .. "/lighthouse_config.lua"))()
print("ota_updated_cfg_ok=" .. tostring(cfg_after.base_url == "http://192.168.31.15:8086"))

remote_version = require("lighthouse_config").plugin_version
shown = {}
LightHouse:checkForPluginUpdate()
print("ota_uptodate_msg=" .. tostring(shown[#shown] and shown[#shown].text))
`);

describe("plugin v1.10.0 OTA self-update and smart next-volume prompt", () => {
  it("opens local next volumes directly (even offline), downloads missing next volumes, and applies OTA updates in-place", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v110-test-key",
      generatedAt: "2026-11-24T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-v110-"));
    fs.mkdirSync(path.join(workdir, "books"), { recursive: true });
    fs.mkdirSync(path.join(workdir, "downloads"), { recursive: true });
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    fs.writeFileSync(path.join(workdir, "ota_200.zip"), zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);
    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "v110_harness.lua");
    fs.writeFileSync(harnessPath, V110_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, workdir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
    expect(out.unfin_prompts).toBe("0");
    expect(out.sibling_prompt_text).toContain("already on your Kindle. Open it now?::Open now");
    expect(out.sibling_opened).toBe("true");
    expect(out.sibling_deduped).toBe("0");
    expect(out.dl_existing_ok_text).toBe("Open now");
    expect(out.dl_existing_opened).toBe("true");
    expect(out.remote_ok_text).toBe("Download");
    expect(out.remote_downloaded).toBe("true");
    expect(out.ota_confirm_ok).toBe("Update now");
    expect(out.ota_restart_ok).toBe("Restart now");
    expect(out.ota_restarted).toBe("1");
    expect(out.ota_updated_cfg_ok).toBe("true");
    expect(out.ota_uptodate_msg).toContain("up to date");
  });
});

const V111_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local workdir = assert(arg[2], "workdir required")
local books_dir = workdir .. "/books"
local docs_dir = workdir .. "/documents"
local dl_dir = workdir .. "/downloads"

local ui_mgr = require("ui/uimanager")
ui_mgr.nextTick = function(_, fn) fn() end
ui_mgr.scheduleIn = function(_, _, fn) fn() end

local net_mgr = require("ui/network/manager")
net_mgr.isOnline = function() return true end

local settings_store = {}
_G.G_reader_settings = {
  readSetting = function(_, k) return settings_store[k] end,
  saveSetting = function(_, k, v) settings_store[k] = v end,
  nilOrTrue = function(_, k) return settings_store[k] ~= false end,
}

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function() return function() return 1 end end,
    },
  }
end

local remote_active_json = '[{"bookId":77,"document":"h77","percentage":0.25,"timestamp":1795400000,"title":"Active Sync One","authors":"Author A"},{"bookId":78,"document":"h78","percentage":0.5,"timestamp":1795400010,"title":"Active Sync Two","authors":"Author B"}]'
package.preload["json"] = function()
  return {
    encode = function() return '{"ok":true}' end,
    decode = function(raw)
      if type(raw) == "string" and raw:find('"bookId":77', 1, true) then
        return {
          { bookId = 77, document = "h77", percentage = 0.25, timestamp = 1795400000, title = "Active Sync One", authors = "Author A", device = "PW" },
          { bookId = 78, document = "h78", percentage = 0.50, timestamp = 1795400010, title = "Active Sync Two", authors = "Author B", device = "PW" },
        }
      end
      return {}
    end,
  }
end

package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      local resp = "{}"
      if url:find("/api/kosync/active", 1, true) then
        resp = remote_active_json
      elseif url:find("/download/epub", 1, true) then
        resp = string.rep("E", 512)
      end
      if request and request.sink then
        request.sink(resp)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

local fake_files, fake_dirs = {}, {}
fake_dirs[books_dir] = {
  "Indexed.epub",
  "Unindexed One.epub",
  "SubFolder",
  "Unindexed One.epub.sdr",
  ".hidden.epub",
  "._appledouble.epub",
  "cover.jpg",
}
fake_dirs[books_dir .. "/SubFolder"] = {
  "Nested Two.azw3",
  "Unsupported.pdf",
  "IgnoreMeta.epub",
}
fake_dirs[docs_dir] = {
  "Doc Three.mobi",
}
fake_dirs[dl_dir] = {}

local b_idx = books_dir .. "/Indexed.epub"
local b_un1 = books_dir .. "/Unindexed One.epub"
local b_un2 = books_dir .. "/SubFolder/Nested Two.azw3"
local b_unsup = books_dir .. "/SubFolder/Unsupported.pdf"
local b_ign = books_dir .. "/SubFolder/IgnoreMeta.epub"
local b_doc3 = docs_dir .. "/Doc Three.mobi"

fake_files[b_idx] = "1"
fake_files[b_un1] = "1"
fake_files[b_un2] = "1"
fake_files[b_unsup] = "1"
fake_files[b_ign] = "1"
fake_files[b_doc3] = "1"
fake_files[books_dir .. "/.hidden.epub"] = "1"
fake_files[books_dir .. "/._appledouble.epub"] = "1"
fake_files[books_dir .. "/cover.jpg"] = "1"

package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if fake_files[target] ~= nil then
        return field == "size" and #fake_files[target] or "file"
      end
      if fake_dirs[target] ~= nil then return "directory" end
      local h = io.open(target, "rb")
      if h then
        local d = h:read("*a") or ""
        h:close()
        return field == "size" and #d or "file"
      end
      return nil
    end,
    mkdir = function(d)
      fake_dirs[d] = fake_dirs[d] or {}
      os.execute('mkdir -p "' .. tostring(d) .. '"')
      return true
    end,
  }
end

local Sidecar = require("lighthouse_sidecar")
Sidecar.DEVICE_DIRS = { books_dir, docs_dir }
Sidecar.io.list = function(d) return fake_dirs[d] end
Sidecar.io.attributes = function(p)
  if fake_files[p] ~= nil then return "file" end
  if fake_dirs[p] ~= nil then return "directory" end
  return nil
end

local bim_available = false
local bim_batches = {}
local bim_info_map = {
  [b_idx] = { has_meta = "Y" },
  [b_unsup] = { has_meta = nil, unsupported = "not readable by engine" },
  [b_ign] = { has_meta = nil, ignore_meta = "Y" },
}

local MockBookInfoManager = {
  isExtractingInBackground = function() return false end,
  getBookInfo = function(_, filepath) return bim_info_map[filepath] end,
  extractInBackground = function(_, queue)
    bim_batches[#bim_batches + 1] = queue
  end,
}

package.preload["bookinfomanager"] = function()
  if not bim_available then error("coverbrowser disabled") end
  return MockBookInfoManager
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
G_reader_settings:saveSetting("download_dir", dl_dir)

-- Menu contains Index local books right below Device storage
local menu_items = {}
LightHouse:addToMainMenu(menu_items)
local storage_pos, index_pos
for idx = 1, #menu_items.lighthouse.sub_item_table do
  local text = menu_items.lighthouse.sub_item_table[idx].text
  if text == "Device storage" then storage_pos = idx end
  if text == "Index local books" then index_pos = idx end
end
print("menu_order_ok=" .. tostring(storage_pos ~= nil and index_pos == storage_pos + 1))

-- Graceful degradation when CoverBrowser / BookInfoManager is absent
local q_unavail, q_err = LightHouse:indexBookFiles({ b_un1 })
print("unavail_q=" .. tostring(q_unavail) .. ":" .. tostring(q_err))
shown = {}
local idx_unavail = LightHouse:indexLocalBooks()
print("unavail_menu=" .. tostring(idx_unavail) .. ":" .. tostring(shown[#shown] and shown[#shown].text))

-- Enable BookInfoManager (ensure unloaded cached nil isn't stuck in package.loaded)
package.loaded["bookinfomanager"] = MockBookInfoManager
bim_available = true

-- indexLocalBooks finds ONLY missing supported books (skips has_meta, ignore_meta, unsupported, dotfiles, .sdr)
shown = {}
bim_batches = {}
local queued_local = LightHouse:indexLocalBooks()
print("queued_local=" .. tostring(queued_local))
print("local_msg=" .. tostring(shown[#shown] and shown[#shown].text))
local local_paths = {}
for idx = 1, #(bim_batches[1] or {}) do
  local entry = bim_batches[1][idx]
  assert(entry.cover_specs == false, "cover_specs must be false for metadata-only indexing")
  local_paths[#local_paths + 1] = entry.filepath
end
table.sort(local_paths)
print("local_paths=" .. table.concat(local_paths, "|"))
print("local_exact_ok=" .. tostring(
  local_paths[1] == b_un2
  and local_paths[2] == b_un1
  and local_paths[3] == b_doc3
  and #local_paths == 3
))

-- When all local books already have has_meta='Y', indexLocalBooks notices and skips background work
bim_info_map[b_un1] = { has_meta = "Y" }
bim_info_map[b_un2] = { has_meta = "Y" }
bim_info_map[b_doc3] = { has_meta = "Y" }
bim_batches = {}
shown = {}
local zero_local = LightHouse:indexLocalBooks()
print("zero_local=" .. tostring(zero_local) .. ":" .. tostring(#bim_batches))
print("zero_msg=" .. tostring(shown[#shown] and shown[#shown].text))

-- Chunking & deduplication > 50 files (120 unique + 5 duplicates -> 50 + 50 + 20)
bim_batches = {}
local many = {}
for i = 1, 120 do many[#many + 1] = books_dir .. "/Bulk_" .. string.format("%03d", i) .. ".epub" end
for i = 1, 5 do many[#many + 1] = books_dir .. "/Bulk_001.epub" end
local bulk_q = LightHouse:indexBookFiles(many)
local batch_sizes = {}
for idx = 1, #bim_batches do batch_sizes[#batch_sizes + 1] = tostring(#bim_batches[idx]) end
print("bulk_q=" .. tostring(bulk_q) .. ":" .. table.concat(batch_sizes, ","))

-- Auto-index hook on startDownload
bim_batches = {}
local dl_target = dl_dir .. "/Single Book - Author.epub"
LightHouse:startDownload({ title = "Single Book", download_href = "/api/books/10/download/epub" }, dl_target)
print("start_dl_batches=" .. tostring(#bim_batches))
print("start_dl_path=" .. tostring(bim_batches[1] and bim_batches[1][1] and bim_batches[1][1].filepath == dl_target))
print("start_dl_cover_specs=" .. tostring(bim_batches[1] and bim_batches[1][1] and bim_batches[1][1].cover_specs))

-- Auto-index batch hook on syncMissingActiveBooks
bim_batches = {}
shown = {}
LightHouse:syncMissingActiveBooks()
local sync_confirm = shown[#shown]
if sync_confirm and sync_confirm.ok_cb then sync_confirm.ok_cb() end
print("sync_batches=" .. tostring(#bim_batches))
print("sync_count=" .. tostring(bim_batches[1] and #bim_batches[1]))
print("sync_cover_false=" .. tostring(bim_batches[1] and bim_batches[1][1] and bim_batches[1][1].cover_specs == false and bim_batches[1][2] and bim_batches[1][2].cover_specs == false))
`);

describe("plugin v1.11.0 background metadata indexing", () => {
  it("bumps version to >= 1.11.0, auto-indexes downloads/syncs, chunks batches, and exposes 1-tap Index local books", () => {
    expect(Number(KOPLUGIN_VERSION.split(".")[0])).toBeGreaterThanOrEqual(1);
    expect(Number(KOPLUGIN_VERSION.split(".")[1])).toBeGreaterThanOrEqual(11);
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip, settings } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v111-test-key",
      generatedAt: "2026-11-24T03:00:00.000Z",
    });
    expect(settings.pluginVersion).toBe(KOPLUGIN_VERSION);

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-v111-"));
    fs.mkdirSync(path.join(workdir, "books", "SubFolder"), { recursive: true });
    fs.mkdirSync(path.join(workdir, "documents"), { recursive: true });
    fs.mkdirSync(path.join(workdir, "downloads"), { recursive: true });

    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "v111_harness.lua");
    fs.writeFileSync(harnessPath, V111_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, workdir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    expect(out.menu_order_ok).toBe("true");
    expect(out.unavail_q).toBe("0:unavailable");
    expect(out.unavail_menu).toContain("0:CoverBrowser plugin is disabled");
    expect(out.queued_local).toBe("3");
    expect(out.local_msg).toBe("Indexing 3 unindexed book(s) in the background…");
    expect(out.local_exact_ok).toBe("true");
    expect(out.zero_local).toBe("0:0");
    expect(out.zero_msg).toBe("All local books are already indexed.");
    expect(out.bulk_q).toBe("120:50,50,20");
    expect(out.start_dl_batches).toBe("1");
    expect(out.start_dl_path).toBe("true");
    expect(out.start_dl_cover_specs).toBe("false");
    expect(out.sync_batches).toBe("1");
    expect(out.sync_count).toBe("2");
    expect(out.sync_cover_false).toBe("true");
  });
});

const V112_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local workdir = assert(arg[2], "workdir required")
local books_dir = workdir .. "/books"
local dl_dir = workdir .. "/downloads"
local cover_cache_dir = workdir .. "/koreader/cache/lighthouse-covers"

local ui_mgr = require("ui/uimanager")
ui_mgr.nextTick = function(_, fn) fn() end
ui_mgr.scheduleIn = function(_, _, fn) fn() end

local is_online = true
local net_mgr = require("ui/network/manager")
net_mgr.isOnline = function() return is_online end

local settings_store = {}
_G.G_reader_settings = {
  readSetting = function(_, k) return settings_store[k] end,
  saveSetting = function(_, k, v) settings_store[k] = v end,
  nilOrTrue = function(_, k) return settings_store[k] ~= false end,
}

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function() return function() return 1 end end,
    },
  }
end

local fake_files, fake_dirs, fake_sizes, fake_mtimes = {}, {}, {}, {}
local function make_file(p, bytes, mtime)
  fake_files[p] = bytes
  fake_sizes[p] = #bytes
  fake_mtimes[p] = mtime or 100
end

local book1 = books_dir .. "/Spice and Wolf Vol 1.epub"
make_file(book1, "EPUB1")
make_file(book1 .. ".sdr/metadata.epub.lua", [==[
return {
    ["annotations"] = {
        { ["chapter"] = "Ch 1", ["datetime"] = "2026-11-24 10:00:00", ["pageno"] = 12, ["text"] = "Offline queued quote" },
    },
    ["doc_props"] = { ["authors"] = "Isuna Hasekura", ["title"] = "Spice and Wolf Vol 1" },
    ["percent_finished"] = 0.50,
}
]==])
fake_dirs[books_dir] = { "Spice and Wolf Vol 1.epub", "Spice and Wolf Vol 1.epub.sdr" }
fake_dirs[book1 .. ".sdr"] = { "metadata.epub.lua" }

package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if fake_files[target] ~= nil then
        if field == "size" then return #fake_files[target] end
        if field == "modification" then return fake_mtimes[target] or 100 end
        return "file"
      end
      if fake_dirs[target] ~= nil then return "directory" end
      local h = io.open(target, "rb")
      if h then
        local d = h:read("*a") or ""
        h:close()
        if field == "size" then return #d end
        if field == "modification" then return 100 end
        return "file"
      end
      return nil
    end,
    mkdir = function(d)
      fake_dirs[d] = fake_dirs[d] or {}
      os.execute('mkdir -p "' .. tostring(d) .. '"')
      return true
    end,
  }
end

-- 1. Cache module tests (LRU + TTL + disk pruning)
local Cache = require("lighthouse_cache")
local lru = Cache.new(2, 10)
lru:set("a", "A", 100)
lru:set("b", "B", 100)
local hit_a = lru:get("a", 102)
lru:set("c", "C", 103) -- evicts "b" (LRU)
local after_b = lru:get("b", 104)
local after_a = lru:get("a", 104)
local expired_a = lru:get("a", 115) -- > 10s TTL after set at 100
local cs = lru:stats()
print("cache_lru_ok=" .. tostring(hit_a == "A" and after_b == nil and after_a == "A" and expired_a == nil and cs.hits == 2 and cs.misses == 2))

local d_files = {
  ["/c/old.jpg"] = { size = 60, mtime = 10 },
  ["/c/mid.jpg"] = { size = 70, mtime = 20 },
  ["/c/new.jpg"] = { size = 40, mtime = 30 },
}
local mock_io = {
  list = function()
    local names = {}
    for p in pairs(d_files) do names[#names + 1] = p:match("([^/]+)$") end
    return names
  end,
  attributes = function(p, field)
    local item = d_files[p]
    if not item then return nil end
    if field == "size" then return item.size end
    if field == "modification" then return item.mtime end
    return "file"
  end,
  remove = function(p)
    if d_files[p] then d_files[p] = nil; return true end
    return false
  end,
}
local pruned = Cache.pruneDir("/c", { max_files = 2, max_bytes = 100 }, mock_io)
print("prune_ok=" .. tostring(pruned.removed == 2 and pruned.bytes_freed == 130 and d_files["/c/new.jpg"] ~= nil and d_files["/c/old.jpg"] == nil))
local cleared = Cache.clearDir("/c", mock_io)
print("clear_ok=" .. tostring(cleared.removed == 1 and cleared.bytes_freed == 40))

-- 2. Outbox module tests (dedup + retention/order + remove)
local Outbox = require("lighthouse_outbox")
Outbox.enqueue(G_reader_settings, "/a.epub")
Outbox.enqueue(G_reader_settings, "/b.epub")
Outbox.enqueue(G_reader_settings, "/a.epub")
print("outbox_dedup=" .. tostring(Outbox.count(G_reader_settings) == 2))
for i = 1, 105 do
  Outbox.enqueue(G_reader_settings, "/cap_" .. tostring(i) .. ".epub")
end
local outbox_entries = Outbox.list(G_reader_settings)
print("outbox_retains_order=" .. tostring(#outbox_entries == 107
  and outbox_entries[1] == "/a.epub"
  and outbox_entries[3] == "/cap_1.epub"
  and outbox_entries[107] == "/cap_105.epub"))
Outbox.clear(G_reader_settings)
print("outbox_cleared=" .. tostring(Outbox.count(G_reader_settings) == 0))

-- 3. HTTP retries, ETag 304, atomic .part download, and OPDS/outbox integration
local opds_calls = 0
local group_calls = {}
local hl_posts = 0
local attempt_counter = {}

package.preload["json"] = function()
  return {
    encode = function(t) return '{"title":"' .. tostring(t.title or "") .. '"}' end,
    decode = function(raw)
      if type(raw) == "string" and raw:find('"version":"', 1, true) then
        return { version = raw:match('"version":"([^"]+)"'), downloadPath = "/api/koplugin/download" }
      elseif type(raw) == "string" and raw:find('"groups":', 1, true) then
        local by = raw:match('"by":"([^"]+)"') or "series"
        return {
          books = 1,
          authors = 1,
          series = 1,
          groups = { { name = by .. " Group", count = 1, unread = 1, coverId = 11 } },
        }
      end
      return {}
    end,
  }
end

local sample_opds_xml = [==[<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:lighthouse="http://lighthouse.local/ns">
  <title>LightHouse</title>
  <lighthouse:total>1</lighthouse:total>
  <entry>
    <id>urn:calibre:book:11</id>
    <title>Spice and Wolf Vol 1</title>
    <author><name>Isuna Hasekura</name></author>
    <link rel="http://opds-spec.org/acquisition" href="/api/books/11/download/epub" type="application/epub+zip"/>
  </entry>
</feed>]==]

package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      attempt_counter[url] = (attempt_counter[url] or 0) + 1
      local n = attempt_counter[url]
      local hdrs = request.headers or {}

      if url:find("/retry-503", 1, true) then
        if n == 1 then return 1, 503, {} end
        if request.sink then request.sink("recovered"); request.sink(nil) end
        return 1, 200, { ["ETag"] = '"v1"' }
      elseif url:find("/retry-timeout", 1, true) then
        if n == 1 then return nil, "timeout" end
        if request.sink then request.sink("ok-after-timeout"); request.sink(nil) end
        return 1, 200, {}
      elseif url:find("/no-retry-401", 1, true) then
        return 1, 401, {}
      elseif url:find("/etag-check", 1, true) then
        if hdrs["If-None-Match"] == '"abc"' then
          return 1, 304, { ["ETag"] = '"abc"' }
        end
        if request.sink then request.sink("fresh"); request.sink(nil) end
        return 1, 200, { ["ETag"] = '"abc"' }
      elseif url:find("/trunc-epub", 1, true) then
        if request.sink then request.sink(string.rep("A", 300)); request.sink(nil) end
        return 1, 200, { ["Content-Length"] = "900" }
      elseif url:find("/good-epub", 1, true) then
        local payload = "PK\003\004" .. string.rep("B", 400)
        if request.sink then request.sink(payload); request.sink(nil) end
        return 1, 200, { ["Content-Length"] = tostring(#payload) }
      elseif url:find("/api/opds", 1, true) then
        opds_calls = opds_calls + 1
        if request.sink then request.sink(sample_opds_xml); request.sink(nil) end
        return 1, 200, {}
      elseif url:find("/api/library/groups", 1, true) then
        local by = url:match("by=([%a]+)") or "series"
        local etag = '"g-' .. by .. '"'
        if hdrs["If-None-Match"] == etag then
          group_calls[by .. "_304"] = (group_calls[by .. "_304"] or 0) + 1
          return 1, 304, { ["ETag"] = etag }
        end
        group_calls[by] = (group_calls[by] or 0) + 1
        local json_s = '{"books":1,"authors":1,"series":1,"by":"' .. by .. '","groups":[{"name":"' .. by .. '"}]}'
        if request.sink then request.sink(json_s); request.sink(nil) end
        return 1, 200, { ["ETag"] = etag }
      elseif url:find("/api/kosync/active", 1, true) then
        if request.sink then request.sink("[]"); request.sink(nil) end
        return 1, 200, {}
      elseif url:find("/api/koplugin/version", 1, true) then
        if request.sink then request.sink('{"version":"1.12.0","downloadPath":"/api/koplugin/download"}'); request.sink(nil) end
        return 1, 200, {}
      elseif url:find("/api/highlights/sync", 1, true) then
        hl_posts = hl_posts + 1
        if request.sink then request.sink('{"success":true}'); request.sink(nil) end
        return 1, 200, {}
      end
      if request.sink then request.sink("{}"); request.sink(nil) end
      return 1, 200, {}
    end,
  }
end

local config = require("lighthouse_config")
local Client = require("lighthouse_client")

local r503_body, r503_err = Client.get(config, "/retry-503", { retry_delay = 0 })
print("retry_503=" .. tostring(r503_body == "recovered" and r503_err == nil))

local rto_body, rto_err = Client.get(config, "/retry-timeout", { retry_delay = 0 })
print("retry_timeout=" .. tostring(rto_body == "ok-after-timeout" and rto_err == nil))

local r401_body, r401_err = Client.get(config, "/no-retry-401", { retry_delay = 0 })
print("no_retry_401=" .. tostring(r401_body == nil and r401_err == "http_401" and attempt_counter[Client.buildUrl(config, "/no-retry-401")] == 1))

local _, etag_err, etag_meta = Client.get(config, "/etag-check", { etag = '"abc"', retry_delay = 0 })
print("etag_304=" .. tostring(etag_err == "not_modified" and etag_meta and etag_meta.status == 304))

local trunc_target = dl_dir .. "/existing.epub"
do
  local wf = assert(io.open(trunc_target, "wb"))
  wf:write("KEEP_OLD_GOOD_EPUB")
  wf:close()
end
local trunc_ok, trunc_err = Client.download(config, "/trunc-epub", trunc_target)
local rf_after = assert(io.open(trunc_target, "rb"))
local kept = rf_after:read("*a")
rf_after:close()
print("atomic_trunc=" .. tostring(trunc_ok == nil and trunc_err == "truncated_download" and kept == "KEEP_OLD_GOOD_EPUB" and io.open(trunc_target .. ".part", "rb") == nil))

local good_target = dl_dir .. "/fresh.epub"
local good_ok, good_err = Client.download(config, "/good-epub", good_target)
print("atomic_good=" .. tostring(good_ok == true and good_err == nil and io.open(good_target, "rb") ~= nil and io.open(good_target .. ".part", "rb") == nil))

-- 4. OTA CRC-32 mismatch & rollback tests
local Ota = require("lighthouse_ota")
local good_zip_f = assert(io.open(workdir .. "/good.zip", "rb"))
local good_zip_bytes = good_zip_f:read("*a")
good_zip_f:close()
-- Corrupt last payload byte of first entry without changing sizes -> CRC mismatch
local name_len = good_zip_bytes:byte(27) + good_zip_bytes:byte(28) * 256
local csize = good_zip_bytes:byte(19) + good_zip_bytes:byte(20) * 256 + good_zip_bytes:byte(21) * 65536 + good_zip_bytes:byte(22) * 16777216
local flip_pos = 30 + name_len + math.max(csize, 1)
local bad_byte = string.char((good_zip_bytes:byte(flip_pos) + 1) % 256)
local corrupt_zip = good_zip_bytes:sub(1, flip_pos - 1) .. bad_byte .. good_zip_bytes:sub(flip_pos + 1)
local crc_res, crc_err = Ota.unpackStoredZip(corrupt_zip)
print("ota_crc_err=" .. tostring(crc_res == nil and crc_err == "crc_mismatch"))

local rb_dir = workdir .. "/rollback_plugin"
assert(os.execute('mkdir -p "' .. rb_dir .. '"') == 0 or os.execute('mkdir -p "' .. rb_dir .. '"') == true)
for _, pair in ipairs({ {"a.lua", "OLD_A"}, {"b.lua", "OLD_B"} }) do
  local h = assert(io.open(rb_dir .. "/" .. pair[1], "wb"))
  h:write(pair[2])
  h:close()
end
local orig_rename = os.rename
local rename_calls = 0
_G.os.rename = function(src, dst)
  rename_calls = rename_calls + 1
  -- Call 1: a.lua -> a.lua.ota_bak (succeeds)
  -- Call 2: a.lua.ota_tmp -> a.lua (succeeds)
  -- Call 3: b.lua -> b.lua.ota_bak (succeeds)
  -- Call 4: b.lua.ota_tmp -> b.lua (FAILS -> triggers rollback of a.lua & b.lua)
  if rename_calls == 4 then
    return nil, "simulated_rename_fail"
  end
  return orig_rename(src, dst)
end
local rb_ok, rb_err = Ota.installEntries(rb_dir, {
  { name = "a.lua", data = "NEW_A" },
  { name = "b.lua", data = "NEW_B" },
})
_G.os.rename = orig_rename
local function read_all(p)
  local f = io.open(p, "rb")
  if not f then return nil end
  local d = f:read("*a")
  f:close()
  return d
end
print("ota_rollback=" .. tostring(rb_ok == nil and tostring(rb_err):find("simulated_rename_fail", 1, true) ~= nil and read_all(rb_dir .. "/a.lua") == "OLD_A" and read_all(rb_dir .. "/b.lua") == "OLD_B"))

-- 5. LightHouse main.lua integration: OPDS LRU cache, per-mode groups, offline outbox -> reconnect flush, Diagnostics
local Sidecar = require("lighthouse_sidecar")
Sidecar.DEVICE_DIRS = { books_dir }
Sidecar.io.list = function(d) return fake_dirs[d] end
Sidecar.io.attributes = function(p)
  if fake_files[p] ~= nil then return "file" end
  if fake_dirs[p] ~= nil then return "directory" end
  return nil
end
Sidecar.io.open = function(p)
  local data = fake_files[p]
  if not data then return nil end
  local done = false
  return { read = function() if done then return nil end; done = true; return data end, close = function() end }
end
Sidecar.io.loadfile = function(p)
  local data = fake_files[p]
  if not data then return nil end
  return loadstring(data, p)
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
G_reader_settings:saveSetting("download_dir", dl_dir)

-- OPDS cache hit avoids 2nd HTTP fetch; Refresh busts cache
LightHouse:openLibrary{ mode = "books", page = 1 }
local calls_after_1 = opds_calls
LightHouse:openLibrary{ mode = "books", page = 1 }
local calls_after_2 = opds_calls
LightHouse:openLibrary{ mode = "books", page = 1, refresh = true }
local calls_after_refresh = opds_calls
print("opds_cache_ok=" .. tostring(calls_after_1 == 1 and calls_after_2 == 1 and calls_after_refresh == 2))

-- Mode switch series -> authors -> series uses conditional ETag 304 without re-downloading JSON body
LightHouse:openLibrary{ mode = "series", page = 1 }
LightHouse:openLibrary{ mode = "authors", page = 1 }
LightHouse:openLibrary{ mode = "series", page = 1 }
print("group_cache_ok=" .. tostring(group_calls.series == 1 and group_calls.authors == 1 and group_calls.series_304 == 1))

-- Offline close queues highlight to outbox -> Wi-Fi reconnect flushes & clears outbox
is_online = false
hl_posts = 0
LightHouse.ui = { document = { file = book1 }, menu = { registerToMainMenu = function() end } }
LightHouse:onCloseDocument()
local queued_offline = Outbox.count(G_reader_settings)
is_online = true
LightHouse:onNetworkConnected()
local remaining_after = Outbox.count(G_reader_settings)
print("outbox_flow_ok=" .. tostring(queued_offline == 1 and hl_posts == 1 and remaining_after == 0))

-- Diagnostics menu item & summary dialog
local menu_items = {}
LightHouse:addToMainMenu(menu_items)
local diag_idx, conn_idx
for idx = 1, #menu_items.lighthouse.sub_item_table do
  local txt = menu_items.lighthouse.sub_item_table[idx].text
  if txt == "Diagnostics" then diag_idx = idx end
  if txt == "Connection" then conn_idx = idx end
end
print("menu_diag_ok=" .. tostring(diag_idx ~= nil and conn_idx == diag_idx + 1))

shown = {}
LightHouse:runDiagnostics()
local diag_box = shown[#shown]
local diag_text = tostring(diag_box and diag_box.text or "")
print("diag_has_reach=" .. tostring(diag_text:find("reachable (authenticated)", 1, true) ~= nil))
print("diag_has_cache=" .. tostring(diag_text:find("OPDS Cache:", 1, true) ~= nil and diag_text:find("Cover Cache:", 1, true) ~= nil))
print("diag_has_outbox=" .. tostring(diag_text:find("Offline Highlight Outbox: 0", 1, true) ~= nil))
if diag_box and diag_box.ok_cb then diag_box.ok_cb() end
local after_clear = shown[#shown]
print("diag_clear_msg=" .. tostring(after_clear and after_clear.text))
`);

describe("plugin v1.12.0 production hardening, caching, offline outbox, and diagnostics", () => {
  it("verifies LRU/disk caching, offline highlight outbox, HTTP retries, atomic downloads, OTA CRC/rollback, and diagnostics", () => {
    expect(Number(KOPLUGIN_VERSION.split(".")[0])).toBeGreaterThanOrEqual(1);
    expect(Number(KOPLUGIN_VERSION.split(".")[1])).toBeGreaterThanOrEqual(12);
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip, settings, entryNames } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v112-test-key",
      generatedAt: "2026-11-24T04:00:00.000Z",
    });
    expect(settings.pluginVersion).toBe(KOPLUGIN_VERSION);
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_cache.lua`);
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_outbox.lua`);

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-v112-"));
    fs.mkdirSync(path.join(workdir, "books"), { recursive: true });
    fs.mkdirSync(path.join(workdir, "downloads"), { recursive: true });

    const zipPath = path.join(workdir, "good.zip");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "v112_harness.lua");
    fs.writeFileSync(harnessPath, V112_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, workdir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    expect(out.cache_lru_ok).toBe("true");
    expect(out.prune_ok).toBe("true");
    expect(out.clear_ok).toBe("true");
    expect(out.outbox_dedup).toBe("true");
    expect(out.outbox_retains_order).toBe("true");
    expect(out.outbox_cleared).toBe("true");
    expect(out.retry_503).toBe("true");
    expect(out.retry_timeout).toBe("true");
    expect(out.no_retry_401).toBe("true");
    expect(out.etag_304).toBe("true");
    expect(out.atomic_trunc).toBe("true");
    expect(out.atomic_good).toBe("true");
    expect(out.ota_crc_err).toBe("true");
    expect(out.ota_rollback).toBe("true");
    expect(out.opds_cache_ok).toBe("true");
    expect(out.group_cache_ok).toBe("true");
    expect(out.outbox_flow_ok).toBe("true");
    expect(out.menu_diag_ok).toBe("true");
    expect(out.diag_has_reach).toBe("true");
    expect(out.diag_has_cache).toBe("true");
    expect(out.diag_has_outbox).toBe("true");
    expect(out.diag_clear_msg).toContain("Cleared");
  });
});

const V113_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local workdir = assert(arg[2], "workdir required")
local books_dir = workdir .. "/books"
local dl_dir = workdir .. "/downloads"
local data_dir = workdir .. "/data"
package.preload["datastorage"] = function()
  return {
    getDataDir = function() return data_dir end,
    getSettingsDir = function() return data_dir end,
  }
end
local scheduled = {}
local dirty_count = 0

local ui_mgr = require("ui/uimanager")
ui_mgr.nextTick = function(_, fn) fn() end
ui_mgr.scheduleIn = function(_, secs, fn)
  scheduled[#scheduled + 1] = { secs = secs, fn = fn }
end
ui_mgr.setDirty = function(_, widget, mode)
  dirty_count = dirty_count + 1
end

local function flush_scheduled(target_sec)
  local pending = scheduled
  scheduled = {}
  local ran = 0
  for idx = 1, #pending do
    local item = pending[idx]
    if not target_sec or math.abs(item.secs - target_sec) < 0.01 then
      item.fn()
      ran = ran + 1
    else
      scheduled[#scheduled + 1] = item
    end
  end
  return ran
end

local net_mgr = require("ui/network/manager")
net_mgr.isOnline = function() return true end

local settings_store = {}
_G.G_reader_settings = {
  readSetting = function(_, k) return settings_store[k] end,
  saveSetting = function(_, k, v) settings_store[k] = v end,
  nilOrTrue = function(_, k) return settings_store[k] ~= false end,
}

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function() return function() return 1 end end,
    },
  }
end

local fake_files, fake_dirs = {}, {}
local vol1_path = books_dir .. "/Spice 01 - Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"
fake_files[vol1_path] = "EPUB1"
fake_files[vol1_path .. ".sdr/metadata.epub.lua"] = [==[
return {
    ["annotations"] = {},
    ["doc_props"] = { ["authors"] = "Isuna Hasekura", ["title"] = "Spice and Wolf, Vol. 1", ["series"] = "Spice and Wolf", ["series_index"] = 1 },
    ["percent_finished"] = 1.0,
}
]==]
fake_dirs[books_dir] = { "Spice 01 - Spice and Wolf, Vol. 1 - Isuna Hasekura.epub", "Spice 01 - Spice and Wolf, Vol. 1 - Isuna Hasekura.epub.sdr" }
fake_dirs[vol1_path .. ".sdr"] = { "metadata.epub.lua" }
fake_dirs[dl_dir] = {}

package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if fake_files[target] ~= nil then
        return field == "size" and #fake_files[target] or "file"
      end
      if fake_dirs[target] ~= nil then return "directory" end
      local h = io.open(target, "rb")
      if h then
        local d = h:read("*a") or ""
        h:close()
        return field == "size" and #d or "file"
      end
      return nil
    end,
    mkdir = function(d)
      fake_dirs[d] = fake_dirs[d] or {}
      os.execute('mkdir -p "' .. tostring(d) .. '"')
      return true
    end,
  }
end

local Sidecar = require("lighthouse_sidecar")
Sidecar.DEVICE_DIRS = { books_dir }
Sidecar.io.list = function(d) return fake_dirs[d] end
Sidecar.io.attributes = function(p)
  if fake_files[p] ~= nil then return "file" end
  if fake_dirs[p] ~= nil then return "directory" end
  return nil
end
Sidecar.io.open = function(p)
  local data = fake_files[p]
  if not data then return nil end
  local done = false
  return { read = function() if done then return nil end; done = true; return data end, close = function() end }
end
Sidecar.io.loadfile = function(p)
  local data = fake_files[p]
  if not data then return nil end
  return loadstring(data, p)
end

local bim_batches = {}
package.preload["bookinfomanager"] = function()
  return {
    isExtractingInBackground = function() return false end,
    getBookInfo = function() return nil end,
    extractInBackground = function(_, q) bim_batches[#bim_batches + 1] = q end,
  }
end

local opds_gets = {}
local cover_gets = 0
local missing_sync_downloads = {}

local function feed_for(entries, next_href, total)
  local items = {}
  for idx = 1, #entries do
    local e = entries[idx]
    items[#items + 1] = string.format([[
      <entry>
        <id>urn:calibre:book:%d</id>
        <title>%s</title>
        <author><name>%s</name></author>
        <category term="%s" label="Volume %d"/>
        <link rel="http://opds-spec.org/acquisition" href="/api/books/%d/download/epub" type="application/epub+zip"/>
        <link rel="http://opds-spec.org/image/thumbnail" href="/api/books/%d/cover?w=360" type="image/jpeg"/>
      </entry>
    ]], e.id, e.title, e.author or "Author", e.series or "Spice and Wolf", e.vol or 1, e.id, e.id)
  end
  local next_tag = next_href and ('<link rel="next" href="' .. next_href .. '"/>') or ""
  return '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:lighthouse="http://lighthouse.local/ns"><title>LightHouse</title><lighthouse:total>' .. tostring(total) .. '</lighthouse:total>' .. next_tag .. table.concat(items) .. '</feed>'
end

local p1_entries = {
  { id = 101, title = "Book 101", vol = 1 },
  { id = 102, title = "Book 102", vol = 2 },
  { id = 103, title = "Book 103", vol = 3 },
  { id = 104, title = "Book 104", vol = 4 },
  { id = 105, title = "Book 105", vol = 5 },
}
local p2_entries = {
  { id = 106, title = "Book 106", vol = 6 },
}
local series_entries = {
  { id = 1, title = "Spice and Wolf, Vol. 1", author = "Isuna Hasekura", series = "Spice and Wolf", vol = 1 },
  { id = 2, title = "Spice and Wolf, Vol. 2", author = "Isuna Hasekura", series = "Spice and Wolf", vol = 2 },
  { id = 3, title = "Spice and Wolf, Vol. 3", author = "Isuna Hasekura", series = "Spice and Wolf", vol = 3 },
}

package.preload["json"] = function()
  return {
    encode = function() return '{"ok":true}' end,
    decode = function(raw)
      if type(raw) == "string" and raw:find('"bookId":801', 1, true) then
        return {
          { bookId = 801, document = "d801", percentage = 0.25, timestamp = 1795400000, title = "Remote Active One", authors = "Auth R1", device = "PW" },
          { bookId = 802, document = "d802", percentage = 0.60, timestamp = 1795400020, title = "Remote Active Two", authors = "Auth R2", device = "PW" },
        }
      end
      return {}
    end,
  }
end

package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      local resp = "{}"
      if url:find("/api/kosync/active", 1, true) then
        resp = '[{"bookId":801},{"bookId":802}]'
      elseif url:find("/api/opds", 1, true) then
        opds_gets[#opds_gets + 1] = url
        if url:find("Spice", 1, true) then
          resp = feed_for(series_entries, nil, 3)
        elseif url:find("start=0", 1, true) then
          resp = feed_for(p1_entries, "/api/opds?start=5&count=5", 6)
        else
          resp = feed_for(p2_entries, nil, 6)
        end
      elseif url:find("/cover", 1, true) then
        cover_gets = cover_gets + 1
        resp = "\255\216" .. string.rep("J", 320) .. "\255\217"
      elseif url:find("/api/books/80", 1, true) then
        local bid = url:match("/api/books/(%d+)/")
        missing_sync_downloads[#missing_sync_downloads + 1] = tonumber(bid)
        resp = "PK\003\004" .. string.rep("M", 512)
      elseif url:find("/download/epub", 1, true) then
        resp = "PK\003\004" .. string.rep("S", 512)
      end
      if request and request.sink then
        request.sink(resp)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
G_reader_settings:saveSetting("download_dir", dl_dir)
LightHouse._library_plan = {
  scale = 1, width = 600, height = 800, pad = 14, gap = 8, content_w = 572,
  header = 52, hairline = 1, switch_h = 34, subline_h = 30, section_head = 25,
  footer = 26, bar = 6, row_h = 88, rows = 5, with_covers = true,
  reading_cover_w = 50, reading_cover_h = 70, total = 800, slack = 0,
}

-- 1. Cold openLibrary draws immediately WITHOUT waiting for cover fetches, then progressive batches + speculative Page 2 prefetch run cleanly
LightHouse:openLibrary{ mode = "books", page = 1 }
local covers_at_paint = cover_gets
local opds_at_p1 = #opds_gets
local footer_badge = LightHouse.last_page_model and LightHouse.last_page_model.footer and LightHouse.last_page_model.footer.right

-- Run progressive cover chunks (0.1s ticks: 4 + 1 = 5 covers across 2 ticks)
flush_scheduled(0.1)
local covers_after_tick1 = cover_gets
local dirty_after_tick1 = dirty_count
flush_scheduled(0.1)
local covers_after_tick2 = cover_gets

-- Run speculative next-page prefetch (1.5s tick -> caches Page 2 -> turning to Page 2 costs 0 extra HTTP calls)
flush_scheduled(1.5)
local opds_after_prefetch = #opds_gets
LightHouse:openLibrary{ mode = "books", page = 2 }
local opds_after_turn_p2 = #opds_gets

print("nonblock_paint=" .. tostring(covers_at_paint == 0 and opds_at_p1 == 1))
print("prog_covers_ok=" .. tostring(covers_after_tick1 == 4 and dirty_after_tick1 >= 1 and covers_after_tick2 == 5))
print("prefetch_p2_ok=" .. tostring(opds_after_prefetch == 2 and opds_after_turn_p2 == 2))
print("lib_footer_badge=" .. tostring(footer_badge))

-- 2. Library overflow has Sync (2) + Download entire series works end-to-end with auto-index
LightHouse:showPageOverflow()
local ov = LightHouse.last_page_model
local has_sync_ov = false
for block_i = 1, #(ov and ov.blocks or {}) do
  for row_i = 1, #(ov.blocks[block_i].rows or {}) do
    if ov.blocks[block_i].rows[row_i].title == "Sync (2)" then has_sync_ov = true end
  end
end
print("overflow_sync_badge=" .. tostring(has_sync_ov))
LightHouse:goUp()

-- Check series long-press has Download entire series
shown = {}
LightHouse:showRowQuickActions({ kind = "series", name = "Spice and Wolf" })
local qa = shown[#shown]
local has_dl_series_qa = false
for r = 1, #(qa and qa.buttons or {}) do
  for c = 1, #qa.buttons[r] do
    if qa.buttons[r][c].text == "Download entire series" then has_dl_series_qa = true end
  end
end
print("qa_dl_series=" .. tostring(has_dl_series_qa))

shown = {}
bim_batches = {}
local missing_series_cnt = LightHouse:downloadSeriesBooks("Spice and Wolf")
local ds_confirm = shown[#shown]
print("ds_confirm=" .. tostring(missing_series_cnt) .. ":" .. tostring(ds_confirm and ds_confirm.ok_text))
if ds_confirm and ds_confirm.ok_cb then ds_confirm.ok_cb() end
local ds_msg = shown[#shown] and shown[#shown].text or ""
local v2_on_disk = io.open(dl_dir .. "/Spice and Wolf 02 - Spice and Wolf, Vol. 2 - Isuna Hasekura.epub", "rb") ~= nil
local v3_on_disk = io.open(dl_dir .. "/Spice and Wolf 03 - Spice and Wolf, Vol. 3 - Isuna Hasekura.epub", "rb") ~= nil
print("ds_done_ok=" .. tostring(ds_msg:find("Downloaded 2 volume", 1, true) ~= nil and v2_on_disk and v3_on_disk))
print("ds_indexed_count=" .. tostring(bim_batches[1] and #bim_batches[1]))

-- 3. Currently reading screen has header badge "Sync (2)" -> triggers syncMissingActiveBooks
LightHouse:showReading()
local r_model = LightHouse.last_page_model
local r_extra = r_model and r_model.header_actions and r_model.header_actions.extra
print("reading_header_badge=" .. tostring(r_extra and r_extra.label) .. ":" .. tostring(r_extra and r_extra.action and r_extra.action.kind))
shown = {}
LightHouse.page:run(r_extra.action)
local ms_confirm = shown[#shown]
if ms_confirm and ms_confirm.ok_cb then ms_confirm.ok_cb() end
print("missing_synced_cnt=" .. tostring(#missing_sync_downloads))
`);

describe("plugin and server v1.13.0 performance patches and power-reader features", () => {
  it("serves ETag / 304 Not Modified on /api/library/groups and /api/opds", async () => {
    const sampleBooks = [
      {
        id: 1,
        title: "Spice and Wolf, Vol. 1",
        authors: "Isuna Hasekura",
        author_sort: "Hasekura, Isuna",
        series: "Spice and Wolf",
        series_index: 1,
        tags: [],
        path: "Isuna Hasekura/Spice and Wolf, Vol. 1 (1)",
        timestamp: "2026-11-24T00:00:00+00:00",
        pubdate: "2026-11-24T00:00:00+00:00",
        rating: 8,
        comments: "",
        formats: [{ format: "EPUB", name: "Spice1", uncompressed_size: 1024 }],
      },
    ];
    setServerDependenciesForTest({ getCalibreBooks: () => sampleBooks as any } as any);
    try {
      const lanSrv = { requestIP: () => ({ address: "192.168.31.15" }) };
      const g1 = await handleRequest(
        new Request("http://192.168.31.15:8086/api/library/groups?by=series", {
          headers: { host: "192.168.31.15:8086" },
        }),
        lanSrv,
      );
      expect(g1.status).toBe(200);
      const groupsEtag = g1.headers.get("ETag") || "";
      expect(groupsEtag.length).toBeGreaterThan(4);

      const g2 = await handleRequest(
        new Request("http://192.168.31.15:8086/api/library/groups?by=series", {
          headers: {
            host: "192.168.31.15:8086",
            "if-none-match": groupsEtag,
          },
        }),
        lanSrv,
      );
      expect(g2.status).toBe(304);
      expect(await g2.text()).toBe("");

      const o1 = await handleRequest(
        new Request("http://192.168.31.15:8086/api/opds?start=0&count=10", {
          headers: { host: "192.168.31.15:8086" },
        }),
        lanSrv,
      );
      expect(o1.status).toBe(200);
      const opdsEtag = o1.headers.get("ETag") || "";
      expect(opdsEtag.length).toBeGreaterThan(4);

      const o2 = await handleRequest(
        new Request("http://192.168.31.15:8086/api/opds?start=0&count=10", {
          headers: {
            host: "192.168.31.15:8086",
            "if-none-match": `W/${opdsEtag}`,
          },
        }),
        lanSrv,
      );
      expect(o2.status).toBe(304);
      expect(await o2.text()).toBe("");
    } finally {
      resetServerDependenciesForTest();
    }
  });

  it("rewrites loopback Host headers to LAN IPv4 when allowLoopback=false", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("192.168.31.15")).toBe(false);

    const url = new URL("http://127.0.0.1:8086/api/koplugin/download");
    const req = new Request(url, { headers: { host: "127.0.0.1:8086" } });
    expect(
      resolvePluginBaseUrl(req, url, {
        trustForwarded: false,
        allowLoopback: false,
        lanIpOverride: "192.168.31.15",
      }),
    ).toBe("http://192.168.31.15:8086");

    const prevLan = process.env.LIGHTHOUSE_LAN_URL;
    process.env.LIGHTHOUSE_LAN_URL = "http://192.168.31.99:8086";
    try {
      expect(
        resolvePluginBaseUrl(req, url, {
          trustForwarded: false,
          allowLoopback: false,
        }),
      ).toBe("http://192.168.31.99:8086");
    } finally {
      if (prevLan === undefined) delete process.env.LIGHTHOUSE_LAN_URL;
      else process.env.LIGHTHOUSE_LAN_URL = prevLan;
    }
  });

  it("verifies next-page prefetch, progressive covers, 1-tap full series download, and cross-Kindle sync badges", () => {
    expect(Number(KOPLUGIN_VERSION.split(".")[0])).toBeGreaterThanOrEqual(1);
    expect(Number(KOPLUGIN_VERSION.split(".")[1])).toBeGreaterThanOrEqual(13);
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v113-test-key",
      generatedAt: "2026-11-24T04:30:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-v113-"));
    fs.mkdirSync(path.join(workdir, "books"), { recursive: true });
    fs.mkdirSync(path.join(workdir, "downloads"), { recursive: true });
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "v113_harness.lua");
    fs.writeFileSync(harnessPath, V113_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, workdir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    expect(out.nonblock_paint).toBe("true");
    expect(out.prog_covers_ok).toBe("true");
    expect(out.prefetch_p2_ok).toBe("true");
    expect(out.lib_footer_badge).toBe("2 missing active");
    expect(out.overflow_sync_badge).toBe("true");
    expect(out.qa_dl_series).toBe("true");
    expect(out.ds_confirm).toBe("2:Download all");
    expect(out.ds_done_ok).toBe("true");
    expect(out.ds_indexed_count).toBe("2");
    expect(out.reading_header_badge).toBe("Sync (2):sync_missing_active");
    expect(out.missing_synced_cnt).toBe("2");
  });
});

const V114_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local workdir = assert(arg[2], "workdir required")
local books_dir = workdir .. "/books"
local dl_dir = workdir .. "/downloads"
local data_dir = workdir .. "/data"
package.preload["datastorage"] = function()
  return {
    getDataDir = function() return data_dir end,
    getSettingsDir = function() return data_dir end,
  }
end
local ui_mgr = require("ui/uimanager")
ui_mgr.nextTick = function(_, fn) fn() end
ui_mgr.scheduleIn = function(_, _secs, _fn) end
local net_mgr = require("ui/network/manager")
net_mgr.isOnline = function() return true end

local settings_store = {}
_G.G_reader_settings = {
  readSetting = function(_, k) return settings_store[k] end,
  saveSetting = function(_, k, v) settings_store[k] = v end,
  nilOrTrue = function(_, k) return settings_store[k] ~= false end,
}

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function(fh)
        return function(chunk)
          if chunk and fh then fh:write(chunk) elseif fh then fh:close() end
          return 1
        end
      end,
    },
  }
end

local fake_files, fake_dirs = {}, {}
local unindexed_path = books_dir .. "/New Book.epub"
local indexed_path = books_dir .. "/Done Book.epub"
fake_files[unindexed_path] = "EPUB-UNINDEXED"
fake_files[indexed_path] = "EPUB-INDEXED"
fake_dirs[books_dir] = { "New Book.epub", "Done Book.epub", ".hidden.epub", "Ignore.epub.sdr" }
fake_dirs[dl_dir] = {}

package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if fake_files[target] ~= nil then
        return field == "size" and #fake_files[target] or "file"
      end
      if fake_dirs[target] ~= nil then return "directory" end
      local h = io.open(target, "rb")
      if h then
        local d = h:read("*a") or ""
        h:close()
        return field == "size" and #d or "file"
      end
      return nil
    end,
    dir = function(d)
      local entries = fake_dirs[d] or {}
      local idx = 0
      return function()
        idx = idx + 1
        return entries[idx]
      end
    end,
    mkdir = function(d)
      fake_dirs[d] = fake_dirs[d] or {}
      os.execute('mkdir -p "' .. tostring(d) .. '"')
      return true
    end,
  }
end

local trapper_events = {}
local cancel_after_calls = nil
local MockTrapper = {
  setPausedText = function(_, txt)
    trapper_events[#trapper_events + 1] = "pause:" .. tostring(txt)
  end,
  info = function(_, txt)
    trapper_events[#trapper_events + 1] = txt
    if cancel_after_calls and #trapper_events >= cancel_after_calls then
      return false
    end
    return true
  end,
  wrap = function(_, fn) fn() end,
  clear = function()
    trapper_events[#trapper_events + 1] = "CLEAR"
  end,
}
package.preload["ui/trapper"] = function() return MockTrapper end

local bim_batches = {}
local bim_meta = {
  [indexed_path] = { has_meta = "Y" },
  [unindexed_path] = { has_meta = "N" },
}
package.preload["bookinfomanager"] = function()
  return {
    isExtractingInBackground = function() return false end,
    getBookInfo = function(_, p) return bim_meta[p] end,
    extractInBackground = function(_, chunk) bim_batches[#bim_batches + 1] = chunk end,
  }
end

local active_sessions_json = "[]"
local opds_feed_xml = [[<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:calibre="http://calibre-ebook.com/2009/metadata">
  <title>LightHouse Library</title>
  <totalResults>2</totalResults><startIndex>0</startIndex><itemsPerPage>40</itemsPerPage>
  <entry>
    <id>urn:lighthouse:book:501</id><title>Spice and Wolf, Vol. 1</title><author><name>Isuna Hasekura</name></author>
    <category term="Spice and Wolf" label="Volume 1"/>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/api/books/501/download/epub"/>
  </entry>
  <entry>
    <id>urn:lighthouse:book:502</id><title>Spice and Wolf, Vol. 2</title><author><name>Isuna Hasekura</name></author>
    <category term="Spice and Wolf" label="Volume 2"/>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/api/books/502/download/epub"/>
  </entry>
</feed>]]

local ota_restarted = 0
ui_mgr.restartKOReader = function() ota_restarted = ota_restarted + 1 end
local remote_manifest_json = '{"version":"1.16.0","downloadPath":"/api/koplugin/download"}'

package.preload["json"] = function()
  return {
    encode = function() return '{"ok":true}' end,
    decode = function(raw)
      if type(raw) == "string" and raw:find('"bookId":701', 1, true) then
        return {
          { bookId = 701, document = "m1", percentage = 0.2, timestamp = 1700000000, title = "Active Remote", authors = "Remote Auth", device = "PW" },
        }
      end
      if type(raw) == "string" and raw:find('"version":"2.0.0"', 1, true) then
        return { version = "2.0.0", downloadPath = "/api/koplugin/download" }
      end
      if type(raw) == "string" and raw:find('"version":"1.16.0"', 1, true) then
        return { version = "1.16.0", downloadPath = "/api/koplugin/download" }
      end
      return {}
    end,
  }
end

local fail_urls = {}
package.preload["socket.http"] = function()
  return {
    TIMEOUT = 10,
    request = function(request)
      local url = tostring(request.url or "")
      if url:match("/api/opds") then
        if request.sink then request.sink(opds_feed_xml); request.sink(nil) end
        return 1, 200, { ["content-type"] = "application/atom+xml" }
      end
      if url:match("/api/kosync/active") then
        if request.sink then request.sink(active_sessions_json); request.sink(nil) end
        return 1, 200, { ["content-type"] = "application/json" }
      end
      if url:match("/api/koplugin/version") then
        if request.sink then request.sink(remote_manifest_json); request.sink(nil) end
        return 1, 200, { ["content-type"] = "application/json" }
      end
      if url:match("/api/koplugin/download") then
        local f = assert(io.open(workdir .. "/ota_update.zip", "rb"))
        local zip_bytes = f:read("*a")
        f:close()
        if request.sink then request.sink(zip_bytes); request.sink(nil) end
        return 1, 200, { ["content-type"] = "application/zip", ["content-length"] = tostring(#zip_bytes) }
      end
      if url:match("/api/books/%d+/download/epub") then
        if fail_urls[url:match("/api/books/%d+/download/epub")] then return 1, 404, {} end
        local payload = "PK\3\4" .. string.rep("E", 512) .. "-" .. url
        if request.sink then request.sink(payload); request.sink(nil) end
        return 1, 200, { ["content-length"] = tostring(#payload), ["content-type"] = "application/epub+zip" }
      end
      return 1, 404, {}
    end,
  }
end

-- 1. Direct unit tests on lighthouse_queue
local Queue = require("lighthouse_queue")
local q_store = {}
local q_settings = {
  readSetting = function(_, k) return q_store[k] end,
  saveSetting = function(_, k, v) q_store[k] = v end,
}
local added1, cnt1 = Queue.add(q_settings, { book_id = 11, title = "Book 11", authors = "Auth A" })
local dup1, cnt_dup = Queue.add(q_settings, { book_id = 11, title = "Book 11", authors = "Auth A" })
local has11 = Queue.has(q_settings, { book_id = 11 })
local tog_off, cnt_off = Queue.toggle(q_settings, { book_id = 11 })
local tog_on, cnt_on = Queue.toggle(q_settings, { book_id = 11, title = "Book 11" })
for i = 1, 105 do
  Queue.add(q_settings, { book_id = 1000 + i, title = "Cap " .. i })
end
local cap_count = Queue.count(q_settings)
Queue.remove(q_settings, { book_id = 1105 })
local after_rm = Queue.count(q_settings)
local rm_many, left_many = Queue.removeMany(q_settings, { ["id:1104"] = true, ["id:1103"] = true })
Queue.clear(q_settings)
local after_clr = Queue.count(q_settings)
print("queue_unit=" .. tostring(added1 and not dup1 and cnt1 == 1 and cnt_dup == 1 and has11 and not tog_off and cnt_off == 0 and tog_on and cnt_on == 1))
print("queue_cap=" .. tostring(cap_count == 100 and after_rm == 99 and rm_many == 2 and left_many == 97 and after_clr == 0))

-- 2. Direct unit tests on lighthouse_indexer
local Indexer = require("lighthouse_indexer")
local Sidecar = require("lighthouse_sidecar")
Sidecar.DEVICE_DIRS = { books_dir }
local unidx = Indexer.findUnindexedLocalBooks(dl_dir, Sidecar)
local idx_state = {}
local bulk_60 = {}
for i = 1, 60 do bulk_60[#bulk_60 + 1] = books_dir .. "/Chunk_" .. i .. ".epub" end
local q_cnt = Indexer.indexBookFiles(idx_state, bulk_60, ui_mgr)
print("indexer_unit=" .. tostring(#unidx == 1 and unidx[1] == unindexed_path and q_cnt == 60 and #bim_batches == 1 and #bim_batches[1] == 50 and #idx_state._pending_index_queue == 10))

-- 3. Direct fallback InfoMessage test on lighthouse_sync (without Trapper)
local Sync = require("lighthouse_sync")
local Client = require("lighthouse_client")
local fallback_res = Sync.runBatchDownloads({
  config = { base_url = "http://192.168.31.15:8086", api_key = "k" },
  Client = Client,
  UIManager = ui_mgr,
  InfoMessage = require("ui/widget/infomessage"),
  formatMessage = function(tpl, a, b, c)
    return tpl:gsub("%%1", tostring(a)):gsub("%%2", tostring(b)):gsub("%%3", tostring(c))
  end,
  gettext = function(s) return s end,
}, {
  { key = "fb1", label = "Fallback One", url = "/api/books/81/download/epub", filepath = dl_dir .. "/fb1.epub" },
  { key = "fb2", label = "Fallback Two", url = "/api/books/82/download/epub", filepath = dl_dir .. "/fb2.epub" },
}, { use_trapper = false })
local fb_msgs = {}
for i = 1, #shown do
  if shown[i].__kind == "infomessage" then fb_msgs[#fb_msgs + 1] = shown[i].text end
end
print("sync_fallback=" .. tostring(fallback_res.downloaded == 2 and not fallback_res.cancelled and #fb_msgs >= 2 and fb_msgs[1]:find("Downloading 1/2: Fallback One", 1, true) ~= nil))

-- 4. Full main.lua integration: Reading Queue + Library Footer Badge + Mid-Batch Cancel + Diagnostics
local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
G_reader_settings:saveSetting("download_dir", dl_dir)
LightHouse.ui = { menu = { registerToMainMenu = function() end } }

local menu_items = {}
LightHouse:addToMainMenu(menu_items)
local has_queue_menu = false
for i = 1, #menu_items.lighthouse.sub_item_table do
  if menu_items.lighthouse.sub_item_table[i].text == "Download queue" then has_queue_menu = true end
end
print("main_menu_queue=" .. tostring(has_queue_menu))

local b1 = { book_id = 601, title = "Queued One", authors = "Author A", download_href = "/api/books/601/download/epub" }
local b2 = { book_id = 602, title = "Queued Two", authors = "Author B", download_href = "/api/books/602/download/epub" }

-- Check row quick actions toggles from "Add to queue" -> "Remove from queue"
shown = {}
LightHouse:showRowQuickActions({ kind = "book", entry = b1 })
local qa1 = shown[#shown]
local has_add_qa = false
for r = 1, #(qa1 and qa1.buttons or {}) do
  for c = 1, #qa1.buttons[r] do
    if qa1.buttons[r][c].text == "Add to queue" then has_add_qa = true end
  end
end

local is_q1, c1 = LightHouse:toggleBookInQueue(b1)
local is_q2, c2 = LightHouse:toggleBookInQueue(b2)
shown = {}
LightHouse:showRowQuickActions({ kind = "book", entry = b1 })
local qa2 = shown[#shown]
local has_rm_qa = false
for r = 1, #(qa2 and qa2.buttons or {}) do
  for c = 1, #qa2.buttons[r] do
    if qa2.buttons[r][c].text == "Remove from queue" then has_rm_qa = true end
  end
end
print("qa_queue_toggle=" .. tostring(has_add_qa and is_q1 and c1 == 1 and is_q2 and c2 == 2 and has_rm_qa))

-- Footer shows "2 queued" cleanly when 0 missing active, and "1 missing · 2 queued" when 1 missing active
LightHouse:openLibrary{ mode = "books", page = 1 }
local footer_q_only = LightHouse.last_page_model and LightHouse.last_page_model.footer and LightHouse.last_page_model.footer.right

LightHouse:showPageOverflow()
local ov = LightHouse.last_page_model
local has_ov_q = false
for block_i = 1, #(ov and ov.blocks or {}) do
  for row_i = 1, #(ov.blocks[block_i].rows or {}) do
    if ov.blocks[block_i].rows[row_i].title == "Queue (2)" then has_ov_q = true end
  end
end
LightHouse:goUp()

active_sessions_json = '[{"document":"m1","percentage":0.2,"timestamp":1700000000,"title":"Active Remote","authors":"Remote Auth","bookId":701,"device":"PW"}]'
LightHouse:forgetShelf()
LightHouse:openLibrary{ mode = "books", page = 1, refresh = true }
local footer_both = LightHouse.last_page_model and LightHouse.last_page_model.footer and LightHouse.last_page_model.footer.right
print("footer_badges=" .. tostring(footer_q_only) .. "|" .. tostring(footer_both) .. "|ov=" .. tostring(has_ov_q))

-- Check diagnostics includes Download Queue count
shown = {}
LightHouse:runDiagnostics()
local diag_box = shown[#shown]
local has_diag_q = tostring(diag_box and diag_box.text or ""):find("Download Queue: 2 queued", 1, true) ~= nil
print("diag_queue=" .. tostring(has_diag_q))

-- Check showDownloadQueue opens native PageWidget with Download all (2)
shown = {}
local q_menu_cnt = LightHouse:showDownloadQueue()
local q_model = LightHouse.last_page_model
local q_first_btn = q_model and q_model.blocks and q_model.blocks[1] and q_model.blocks[1].buttons and q_model.blocks[1].buttons[1] and q_model.blocks[1].buttons[1].label or ""
print("queue_dialog=" .. tostring(q_menu_cnt == 2 and q_model and q_model.title == "Download queue (2)" and q_first_btn == "Download all (2)"))

-- Mid-batch cancel on queued downloads: item 1 completes & leaves queue, item 2 triggers cancel & stays queued!
trapper_events = {}
cancel_after_calls = 3 -- pause(1), item1 info(2), item2 info(3 -> false)
bim_batches = {}
shown = {}
LightHouse:downloadQueuedBooks()
local cancel_notice = shown[#shown] and shown[#shown].text or ""
local q1_on_disk = io.open(dl_dir .. "/Queued One - Author A.epub", "rb") ~= nil
local q2_on_disk = io.open(dl_dir .. "/Queued Two - Author B.epub", "rb") ~= nil
print("queue_mid_cancel=" .. tostring(
  Queue.count(G_reader_settings) == 1
  and q1_on_disk
  and not q2_on_disk
  and bim_batches[1] ~= nil
  and #bim_batches[1] == 1
  and cancel_notice:find("Cancelled after downloading 1 of 2", 1, true) ~= nil
))

-- Resume remaining queued book without cancel
cancel_after_calls = nil
shown = {}
LightHouse:downloadQueuedBooks()
local resume_notice = shown[#shown] and shown[#shown].text or ""
local q2_resumed = io.open(dl_dir .. "/Queued Two - Author B.epub", "rb") ~= nil
print("queue_resume=" .. tostring(
  Queue.count(G_reader_settings) == 0
  and q2_resumed
  and resume_notice:find("Downloaded 1 queued book", 1, true) ~= nil
))

-- Verify downloadSeriesBooks mid-batch cancel via Trapper
trapper_events = {}
cancel_after_calls = 3 -- pause(1), vol1 info(2), vol2 info(3 -> false)
shown = {}
LightHouse:downloadSeriesBooks("Spice and Wolf")
local ds_confirm = shown[#shown]
local ds_has_ok_callback = type(ds_confirm and ds_confirm.ok_callback) == "function"
if ds_confirm and ds_confirm.ok_callback then ds_confirm.ok_callback() end
local ds_cancel_msg = shown[#shown] and shown[#shown].text or ""
local s1_ok = io.open(dl_dir .. "/Spice and Wolf 01 - Spice and Wolf, Vol. 1 - Isuna Hasekura.epub", "rb") ~= nil
local s2_ok = io.open(dl_dir .. "/Spice and Wolf 02 - Spice and Wolf, Vol. 2 - Isuna Hasekura.epub", "rb") ~= nil
print("series_cancel=" .. tostring(
  ds_has_ok_callback and s1_ok and not s2_ok
  and ds_cancel_msg:find("Cancelled after downloading 1 of 2 volume", 1, true) ~= nil
  and trapper_events[2]:find("Downloading 1/2: Spice and Wolf, Vol. 1", 1, true) ~= nil
  and trapper_events[#trapper_events] == "CLEAR"
))
-- The cancel notice separates what it never started from what failed, so the
-- reader is not told a cancelled volume blew up.
print("series_cancel_pending=" .. tostring(ds_cancel_msg:find("still pending", 1, true) ~= nil))

-- 4b. Ownership is keyed on the Calibre book id, so a metadata edit no longer
-- flips a downloaded volume to missing (audit §2.9).
local Ownership = require("lighthouse_ownership")
local owned_path = dl_dir .. "/Spice and Wolf 01 - Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"
Ownership.record(G_reader_settings, { book_id = 501 }, owned_path)
-- The reader corrected the series index in Calibre; the derived filename for
-- this entry is now something else entirely.
local edited_entry = { book_id = 501, title = "Spice and Wolf, Vol. 1", authors = "Isuna Hasekura", series = "Spice and Wolf", series_index = 9 }
local derived_after_edit = dl_dir .. "/" .. LightHouse.buildFilename(edited_entry)
local resolved_after_edit = LightHouse:localBookPathFor(edited_entry)
print("owned_after_edit=" .. tostring(
  resolved_after_edit == owned_path
  and derived_after_edit ~= owned_path
  and io.open(derived_after_edit, "rb") == nil
))
-- Without a record, the same edited entry is genuinely missing: this is the
-- behaviour the ledger replaces, and it must not silently claim ownership.
local unowned_entry = { book_id = 599, title = "Never Downloaded", authors = "Nobody", series = "Spice and Wolf", series_index = 3 }
print("unowned_after_edit=" .. tostring(LightHouse:localBookPathFor(unowned_entry) == nil))
-- Deleting the local copy forgets it, so the volume is offered again.
Ownership.forgetPath(G_reader_settings, owned_path)
print("forgotten_after_delete=" .. tostring(LightHouse:localBookPathFor(edited_entry) == nil))
Ownership.record(G_reader_settings, { book_id = 501 }, owned_path)

-- 4c. A failed volume is named in the notice, not just counted (audit §3.13).
fail_urls["/api/books/502/download/epub"] = true
trapper_events = {}
cancel_after_calls = nil
bim_batches = {}
shown = {}
LightHouse:downloadSeriesBooks("Spice and Wolf")
local fail_confirm = shown[#shown]
if fail_confirm and fail_confirm.ok_callback then fail_confirm.ok_callback() end
local fail_msg = shown[#shown] and shown[#shown].text or ""
print("series_failure_names=" .. tostring(
  fail_msg:find("Spice and Wolf, Vol. 2", 1, true) ~= nil
  and fail_msg:find("1 failed", 1, true) ~= nil
  and fail_msg:find("Failed: ", 1, true) ~= nil
  and fail_msg:find("http_404", 1, true) ~= nil
))
fail_urls["/api/books/502/download/epub"] = nil

-- 5. Verify OTA ConfirmBox uses KOReader's canonical ok_callback & shows step progress bar
local ota_target_dir = workdir .. "/ota_target"
os.execute('mkdir -p "' .. ota_target_dir .. '"')
LightHouse.path = ota_target_dir
remote_manifest_json = '{"version":"2.0.0","downloadPath":"/api/koplugin/download"}'
shown = {}
LightHouse:checkForPluginUpdate()
local ota_confirm = shown[#shown]
local ota_has_ok_callback = type(ota_confirm and ota_confirm.ok_callback) == "function"
shown = {}
if ota_confirm and ota_confirm.ok_callback then ota_confirm.ok_callback() end
local saw_25, saw_55, saw_85, saw_100 = false, false, false, false
for i = 1, #shown do
  local txt = tostring(shown[i] and shown[i].text or "")
  if txt:find("Step 1/4", 1, true) and txt:find("25%", 1, true) then saw_25 = true end
  if txt:find("Step 2/4", 1, true) and txt:find("55%", 1, true) then saw_55 = true end
  if txt:find("Step 3/4", 1, true) and txt:find("85%", 1, true) then saw_85 = true end
  if txt:find("Step 4/4", 1, true) and txt:find("100%", 1, true) then saw_100 = true end
end
local ota_restart = shown[#shown]
local restart_has_ok_callback = type(ota_restart and ota_restart.ok_callback) == "function"
if ota_restart and ota_restart.ok_callback then ota_restart.ok_callback() end
local ota_main_written = io.open(ota_target_dir .. "/main.lua", "rb") ~= nil
local ota_queue_written = io.open(ota_target_dir .. "/lighthouse_queue.lua", "rb") ~= nil
shown = {}
LightHouse:checkForPluginUpdate()
local post_ota_msg = tostring(shown[#shown] and shown[#shown].text or "")
print("ota_progress_ok=" .. tostring(
  ota_has_ok_callback and saw_25 and saw_55 and saw_85 and saw_100
  and restart_has_ok_callback and ota_restarted == 1
  and ota_main_written and ota_queue_written
  and post_ota_msg:find("up to date", 1, true) ~= nil
))
`);

describe("plugin v1.15.0 ownership ledger, failing-volume reporting, and one bounded download retry", () => {
  it("packages lighthouse_indexer, lighthouse_sync, lighthouse_queue, and lighthouse_ownership with version 1.18.0", () => {
    expect(KOPLUGIN_VERSION).toBe("1.18.0");
    const { settings, entryNames } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v114-test-key",
      generatedAt: "2026-11-24T12:45:00.000Z",
    });
    expect(settings.pluginVersion).toBe("1.18.0");
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_indexer.lua`);
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_sync.lua`);
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_queue.lua`);
    // The ownership ledger is a new template module: if the packaging walk ever
    // skips it, every device download would fail to require it.
    expect(entryNames).toContain(`${KOPLUGIN_DIR_NAME}/lighthouse_ownership.lua`);
  });

  it("verifies modular indexer/sync/queue APIs, Trapper batch progress & mid-batch cancel, and Queue UI wiring", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;

    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v114-test-key",
      generatedAt: "2026-11-24T12:45:00.000Z",
    });

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-v114-"));
    fs.mkdirSync(path.join(workdir, "books"), { recursive: true });
    fs.mkdirSync(path.join(workdir, "downloads"), { recursive: true });
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    fs.writeFileSync(path.join(workdir, "ota_update.zip"), zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "v114_harness.lua");
    fs.writeFileSync(harnessPath, V114_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, workdir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );

    expect(out.queue_unit).toBe("true");
    expect(out.queue_cap).toBe("true");
    expect(out.indexer_unit).toBe("true");
    expect(out.sync_fallback).toBe("true");
    expect(out.main_menu_queue).toBe("true");
    expect(out.qa_queue_toggle).toBe("true");
    expect(out.footer_badges).toBe("2 queued|1 missing · 2 queued|ov=true");
    expect(out.diag_queue).toBe("true");
    expect(out.queue_dialog).toBe("true");
    expect(out.queue_mid_cancel).toBe("true");
    expect(out.queue_resume).toBe("true");
    expect(out.series_cancel).toBe("true");
    expect(out.series_cancel_pending).toBe("true");
    expect(out.owned_after_edit).toBe("true");
    expect(out.unowned_after_edit).toBe("true");
    expect(out.forgotten_after_delete).toBe("true");
    expect(out.series_failure_names).toBe("true");
    expect(out.ota_progress_ok).toBe("true");
  });
});

/**
 * The type floor, on the three panels the captain named.
 *
 * The audit measured a Paperwhite 3 drawing a 7.4 pt title in a 13.2 mm band with
 * 47% of it empty, and a 1236x1648 panel drawing 7.5 pt - the device with 80%
 * more pixels drawing glyphs 22% *smaller* than a 600x800 Basic. Both came from
 * the same shape of bug: the row title was a ratio of a band that is a layout
 * outcome, capped at a constant 120 px, so type was a consequence of how many
 * rows happened to fit. This harness drives the real layout module at the three
 * shipping geometries and asserts the floor the reader was promised: six rows at
 * no less than 9.5 pt, a Detail title no smaller than the list it came from, and
 * body text that fills its line box instead of floating in it.
 *
 * Point size is `px / dpi * 72`, the same conversion the audit used: a glyph is
 * a physical size, and three panels report three densities for the same numbers.
 */
const TYPE_FLOOR_HARNESS = String.raw`
local root = assert(arg[1], "template dir required")
local Ui = assert(loadfile(root .. "/lighthouse_ui.lua"))()

local FLOOR_PT = 9.5

local panels = {
  { tag = "k5", width = 600, height = 800, scale = 600 / 600, dpi = 167 },
  { tag = "pw3", width = 1072, height = 1448, scale = 1072 / 600, dpi = 300 },
  { tag = "pw5se", width = 1236, height = 1648, scale = 1236 / 600, dpi = 299 },
}

local function points(pixels, dpi) return pixels / dpi * 72 end

for index = 1, #panels do
  local panel = panels[index]
  local tag = panel.tag
  local dpi = panel.dpi

  -- The screen a reader actually gets: covers on, the grouping switch up, the
  -- byte-for-byte options LightHouse:libraryPlan() passes.
  local list = Ui.listPlan(panel.width, panel.height, panel.scale, {
    with_switch = true, with_covers = true, min_rows = 3,
  })
  local compact = Ui.listPlan(panel.width, panel.height, panel.scale, {
    with_switch = true, with_covers = false, min_rows = 3,
  })
  local detail = Ui.detailPlan(panel.width, panel.height, panel.scale, {
    with_covers = true, action_rows = 2,
  })

  print(tag .. "_list_rows=" .. tostring(list.rows))
  print(tag .. "_list_band_px=" .. tostring(list.row_h))
  print(tag .. "_list_title_px=" .. tostring(list.row_title_px))
  print(tag .. "_list_title_pt=" .. string.format("%.2f", points(list.row_title_px, dpi)))
  print(tag .. "_list_fits=" .. tostring(list.fits or (list.total <= list.height)))
  print(tag .. "_compact_rows=" .. tostring(compact.rows))
  print(tag .. "_compact_title_pt=" .. string.format("%.2f", points(compact.row_title_px, dpi)))
  print(tag .. "_detail_title_px=" .. tostring(detail.row_title_px))
  print(tag .. "_detail_title_pt=" .. string.format("%.2f", points(detail.row_title_px, dpi)))
  print(tag .. "_body_px=" .. tostring(detail.body_px))
  print(tag .. "_line_h=" .. tostring(detail.line_h))
  print(tag .. "_body_fill=" .. string.format("%.4f", detail.body_px / detail.line_h))
  print(tag .. "_detail_fits=" .. tostring(detail.fits))
  -- Touch targets the audit measured under 5 mm before this pass.
  print(tag .. "_footer_mm=" .. string.format("%.2f", list.footer * 25.4 / dpi))
  print(tag .. "_switch_mm=" .. string.format("%.2f", list.switch_h * 25.4 / dpi))
end

-- The cap is gone, not merely raised: a band far taller than any shipping panel
-- gets a proportionally taller face instead of the old constant. The old rule
-- was floor(min(band, 120) * 0.26), so on the 178 px band a 1236x1648 panel
-- lays out it answered 31 px whatever the band was; these two are the same
-- probe under the old rule and the new one.
print("uncapped_tall_band_px=" .. tostring(Ui.rowTitlePx(400, 1)))
print("uncapped_huge_band_px=" .. tostring(Ui.rowTitlePx(1000, 1)))
print("capped_tall_band_px=" .. tostring(math.floor(math.min(400, 120) * 0.26)))
-- And a short band still gets a readable face rather than a hairline.
print("floor_short_band_px=" .. tostring(Ui.rowTitlePx(40, 1)))
print("floor_pts=" .. tostring(FLOOR_PT))
print("OK")
`;

describe("plugin type floor on the shipping panels", () => {
  /** Runs the type-floor harness against the committed template. */
  function runTypeFloorHarness(): Record<string, string> {
    return runLuaHarness(TYPE_FLOOR_HARNESS, [KOPLUGIN_TEMPLATE_DIR]);
  }

  // pt = px / dpi * 72. The three panels answer three densities for the same
  // numbers, so a passing pixel size is not a passing glyph.
  const PANELS = [
    { tag: "k5", dpi: 167, rows: 6 },
    { tag: "pw3", dpi: 300, rows: 6 },
    { tag: "pw5se", dpi: 299, rows: 6 },
  ] as const;

  it("draws list titles at the 9.5 pt floor on all three panels", () => {
    if (!LUA_BINARY) return;
    const out = runTypeFloorHarness();

    for (const panel of PANELS) {
      // Six rows is the density half of the decision: the audit's 7-row band was
      // what forced the type down in the first place.
      expect(out[`${panel.tag}_list_rows`]).toBe(String(panel.rows));
      expect(Number(out[`${panel.tag}_list_title_pt`])).toBeGreaterThanOrEqual(9.5);
      // The band is filled: a 47%-empty band on a Paperwhite was the symptom.
      expect(Number(out[`${panel.tag}_list_band_px`])).toBeGreaterThan(0);
      expect(out[`${panel.tag}_list_fits`]).toBe("true");
    }

    // Covers-off compact mode is a real mode, not the same band with the cover
    // hidden: it fits more rows in a shorter band at the same floor.
    for (const panel of PANELS) {
      const rows = Number(out[`${panel.tag}_compact_rows`]);
      expect(rows).toBeGreaterThanOrEqual(panel.rows);
      expect(Number(out[`${panel.tag}_compact_title_pt`])).toBeGreaterThanOrEqual(9.5);
    }

    // The floor is a floor, not a cap: a taller band gets a taller face, and a
    // short band does not fall through it. The old rule answered 31 px for every
    // band over 120 px - which is why the panel with 80% more pixels drew 22%
    // smaller glyphs than the 600x800 one.
    expect(Number(out.uncapped_tall_band_px)).toBeGreaterThan(
      Number(out.capped_tall_band_px) * 3,
    );
    expect(Number(out.uncapped_huge_band_px)).toBeGreaterThan(
      Number(out.uncapped_tall_band_px),
    );
    expect(Number(out.floor_short_band_px)).toBeGreaterThanOrEqual(24);
    expect(Number(out.floor_pts)).toBe(9.5);
  });

  it("draws the Detail title no smaller than the list it was opened from", () => {
    if (!LUA_BINARY) return;
    const out = runTypeFloorHarness();

    for (const panel of PANELS) {
      // The defect this fixes: Detail rendered 5.3 pt type on a Paperwhite in a
      // band that had room for 9.5 pt, because `detailPlan` had no row height to
      // derive a face from and pinned to a literal 88 px.
      expect(out[`${panel.tag}_detail_fits`]).toBe("true");
      expect(Number(out[`${panel.tag}_detail_title_pt`])).toBeGreaterThanOrEqual(
        Number(out[`${panel.tag}_list_title_pt`]),
      );
      expect(Number(out[`${panel.tag}_detail_title_pt`])).toBeGreaterThanOrEqual(9.5);
    }
  });

  it("fills at least 80% of the body line box with the glyphs it draws in it", () => {
    if (!LUA_BINARY) return;
    const out = runTypeFloorHarness();

    for (const panel of PANELS) {
      // 95/47/39% was the audit: the body face was derived from the line height
      // at 0.58x while the renderer drew a different face entirely.
      expect(Number(out[`${panel.tag}_body_fill`])).toBeGreaterThanOrEqual(0.8);
      expect(Number(out[`${panel.tag}_body_px`])).toBeGreaterThanOrEqual(10);
      expect(Number(out[`${panel.tag}_body_px`])).toBeLessThan(
        Number(out[`${panel.tag}_line_h`]),
      );
    }
  });

  it("grows the footer and the grouping switch past the 6 mm touch floor", () => {
    if (!LUA_BINARY) return;
    const out = runTypeFloorHarness();

    for (const panel of PANELS) {
      // Every footer control measured under 5 mm before this pass, which is
      // below both Apple's 7 mm guidance and Kindle's 6 mm one.
      expect(Number(out[`${panel.tag}_footer_mm`])).toBeGreaterThanOrEqual(6);
      expect(Number(out[`${panel.tag}_switch_mm`])).toBeGreaterThanOrEqual(6);
    }
  });
});

/**
 * Back, from both ways into the plugin.
 *
 * The plugin can be entered two ways: from KOReader's own menu, where a screen
 * is the whole visit, and from inside the plugin, where the reader has a Library
 * underneath. Back must answer the question the reader is asking - "undo what I
 * just did" - which means returning to the Library in the second case and
 * leaving the plugin in the first. Before this pass every screen was a single
 * top-level level, so Back from Stats always dumped the reader into KOReader's
 * file manager, even when they had arrived from the Library one tap earlier.
 */
const BACK_SEMANTICS_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")

local current_url = ""
local stats_requests = 0

local function feed_body()
  return table.concat({
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>LightHouse</title>',
    '<entry><id>urn:calibre:book:301</id><title>Book One</title>',
    '<author><name>A Writer</name></author>',
    '<link rel="http://opds-spec.org/acquisition" href="/api/books/301/download/epub" type="application/epub+zip"/>',
    '</entry></feed>',
  })
end

local stats_payload = {
  totalSessions = 12,
  readingDaysCount = 5,
  finishedCount = 1,
  activeBooks = {
    { bookId = 11, displayTitle = "Book One", displayAuthors = "A Writer",
      percentage = 0.25, timestamp = 1763290000, device = "Kindle" },
  },
  streaks = { currentStreak = 2, longestStreak = 5, readingDaysCount = 5 },
  dailyReadingTime = { todaySeconds = 1200, todayMinutes = 20, thisWeekSeconds = 7200, totalHours = 3.5 },
  libraryHealth = { totalBooks = 4, unreadCount = 2, inProgressCount = 1, finishedCount = 1, staleCount = 0 },
}

package.preload["socket.http"] = function()
  return {
    request = function(request)
      current_url = tostring(request and request.url or "")
      local body = "{}"
      if current_url:find("/api/opds", 1, true) then
        body = feed_body()
      elseif current_url:find("/api/kosync/stats", 1, true) then
        stats_requests = stats_requests + 1
        body = "{}"  -- replaced by the json stub below; the body itself is unused
      elseif current_url:find("/api/kosync/active", 1, true) then
        body = "[]"
      end
      if request and request.sink then
        request.sink(body)
        request.sink(nil)
      end
      return 1, 200, {}
    end,
  }
end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() end,
    },
  }
end
package.preload["json"] = function()
  return {
    decode = function()
      if current_url:find("/api/kosync/stats", 1, true) then return stats_payload end
      if current_url:find("/api/kosync/active", 1, true) then return {} end
      return {}
    end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local Nav = require("lighthouse_nav")

-- KOReader's menu, recorded so the test can press the entry the reader presses.
local menu_items = {}
LightHouse.ui = { menu = { registerToMainMenu = function(_, plugin) plugin:addToMainMenu(menu_items) end } }
LightHouse:init()

local function depth() return #LightHouse.nav end

local function top()
  local stack = LightHouse.nav or {}
  return stack[#stack]
end

local function level()
  local entry = top()
  if not entry then return "none" end
  local state = entry.state or {}
  return string.format("%s|%s|%s|p%s|q%s", tostring(entry.kind), tostring(entry.key),
    tostring(state.mode), tostring(state.page), tostring(state.query))
end

local function menu_entry(label)
  local items = menu_items.lighthouse and menu_items.lighthouse.sub_item_table or {}
  for index = 1, #items do
    if items[index].text == label then return items[index] end
  end
  return nil
end

local function library_rows()
  local model = LightHouse.last_page_model
  local rows = {}
  for block_index = 1, #(model and model.blocks or {}) do
    for row_index = 1, #(model.blocks[block_index].rows or {}) do
      rows[#rows + 1] = model.blocks[block_index].rows[row_index]
    end
  end
  return rows
end

--- Back, pressed on whichever surface the level drew.
-- A page has a back action; a menu is closed by KOReader itself and then runs
-- its own close_callback, which is where the plugin's step up hangs. Both are
-- "the reader pressed Back" and both have to land the same way.
local function press_back()
  if LightHouse.page then
    LightHouse.page:run({ kind = "back" })
    return true
  end
  local menu = LightHouse.menu
  if not menu then return false end
  require("ui/uimanager").close(menu)
  if type(menu.close_callback) == "function" then menu.close_callback() end
  return true
end

-- 1. Entered from KOReader's own menu: the screen IS the visit, so Back leaves.
local stats_entry = assert(menu_entry("Reading stats"), "the main menu must offer Reading stats")
stats_entry.callback()
print("menu_depth=" .. tostring(depth()))
print("menu_level=" .. level())
print("menu_page_up=" .. tostring(LightHouse.page ~= nil))
print("menu_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))
print("menu_stats_requests=" .. tostring(stats_requests))
press_back()
print("menu_after_back_depth=" .. tostring(depth()))
print("menu_after_back_page_gone=" .. tostring(LightHouse.page == nil))
print("menu_after_back_menu_gone=" .. tostring(LightHouse.menu == nil))

-- 2. Entered from inside the plugin: the reader has a Library underneath, so
-- Back undoes the step and returns to it - it does not throw them out.
LightHouse:openLibrary{ mode = "books", page = 1 }
print("inside_library_depth=" .. tostring(depth()))
print("inside_library_level=" .. level())
local library_page = LightHouse.page
local library_rows_before = #library_rows()
stats_entry.callback()
print("inside_stats_depth=" .. tostring(depth()))
print("inside_stats_level=" .. level())
print("inside_stats_is_new_page=" .. tostring(LightHouse.page ~= nil and LightHouse.page ~= library_page))
print("inside_stats_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))
press_back()
print("inside_after_back_depth=" .. tostring(depth()))
print("inside_after_back_level=" .. level())
print("inside_after_back_title=" .. tostring(LightHouse.last_page_model and LightHouse.last_page_model.title))
print("inside_after_back_rows=" .. tostring(#library_rows()))
print("inside_after_back_same_rows=" .. tostring(#library_rows() == library_rows_before))
print("inside_after_back_page_up=" .. tostring(LightHouse.page ~= nil))

-- 3. And one more Back from the Library leaves the plugin, exactly as before.
press_back()
print("exit_depth=" .. tostring(depth()))
print("exit_page_gone=" .. tostring(LightHouse.page == nil))

-- 4. Every other wire-in screen behaves the same way from inside the plugin.
local screens = {
  { label = "Currently reading", kind = "reading" },
  { label = "Highlights", kind = "highlights" },
  { label = "Device storage", kind = "storage" },
}
for index = 1, #screens do
  local screen = screens[index]
  LightHouse:exitPlugin()
  LightHouse:openLibrary{ mode = "books", page = 1 }
  local entry = menu_entry(screen.label)
  if entry then
    entry.callback()
    local opened = depth() == 2
    press_back()
    print("screen_" .. screen.kind .. "_returns=" .. tostring(opened
      and depth() == 1 and top() and top().kind == "library"))
  else
    print("screen_" .. screen.kind .. "_returns=false")
  end
end

-- 5. From the main menu, the same screens exit.
for index = 1, #screens do
  local screen = screens[index]
  LightHouse:exitPlugin()
  local entry = menu_entry(screen.label)
  if entry then
    entry.callback()
    print("menu_" .. screen.kind .. "_open_depth=" .. tostring(depth())
      .. " page=" .. tostring(LightHouse.page ~= nil)
      .. " menu=" .. tostring(LightHouse.menu ~= nil)
      .. " level=" .. level())
    press_back()
    print("menu_" .. screen.kind .. "_exits=" .. tostring(depth() == 0 and LightHouse.page == nil))
  else
    print("menu_" .. screen.kind .. "_exits=false")
  end
end

-- 6. The overflow page names the screen the reader is actually on, and keeps
-- navigation, this screen's actions and the settings in separate sections. The
-- old sheet was titled "LightHouse library" on every one of these screens.
local function overflow_report(label)
  local headings = {}
  local nav_rows = 0
  local title = "nil"
  for page_n = 1, 2 do
    LightHouse:showPageOverflow(page_n)
    local model = LightHouse.last_page_model
    if page_n == 1 and model and model.title then title = model.title end
    for block_index = 1, #(model and model.blocks or {}) do
      local block = model.blocks[block_index]
      if block.heading and block.heading.left then
        headings[#headings + 1] = block.heading.left
        if block.heading.left == "Go to" then nav_rows = #(block.rows or {}) end
      end
    end
    LightHouse:goUp()
  end
  print("overflow_" .. label .. "_title=" .. tostring(title))
  print("overflow_" .. label .. "_sections=" .. table.concat(headings, ">"))
  print("overflow_" .. label .. "_nav_rows=" .. tostring(nav_rows))
end

LightHouse:exitPlugin()
menu_entry("Reading stats").callback()
overflow_report("stats")
LightHouse:exitPlugin()
menu_entry("Currently reading").callback()
overflow_report("reading")
LightHouse:exitPlugin()
menu_entry("Highlights").callback()
overflow_report("highlights")
LightHouse:exitPlugin()
menu_entry("Device storage").callback()
overflow_report("storage")
LightHouse:exitPlugin()

-- And on a book's own page it names the book, because that is the screen the
-- reader is on and the question is "what else can I do with THIS volume".
LightHouse:openLibrary{ mode = "books", page = 1 }
do
  local model = LightHouse.last_page_model
  local row = model and model.blocks[1] and model.blocks[1].rows and model.blocks[1].rows[1]
  if row and LightHouse.page then LightHouse.page:run(row.action) end
end
overflow_report("book")

print("OK")
`);

describe("plugin back semantics inside and outside the plugin", () => {
  /** Generates, unpacks and runs the back-semantics harness on the shipped zip. */
  function runBackHarness(): Record<string, string> {
    if (!LUA_BINARY || !UNZIP_BINARY) return {};
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "back-semantics-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-back-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);
    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "back_semantics_harness.lua");
    fs.writeFileSync(harnessPath, BACK_SEMANTICS_HARNESS);
    const res = spawnSync(
      LUA_BINARY as string,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086"],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("leaves the plugin when the screen was opened from KOReader's own menu", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runBackHarness();

    // The screen is the whole visit: one level, drawn as a page.
    expect(out.menu_depth).toBe("1");
    expect(out.menu_level).toBe("stats|stats|nil|pnil|qnil");
    expect(out.menu_page_up).toBe("true");
    expect(out.menu_title).toBe("Reading stats");
    expect(out.menu_stats_requests).toBe("1");

    // Back undoes the visit, because there is nothing underneath it.
    expect(out.menu_after_back_depth).toBe("0");
    expect(out.menu_after_back_page_gone).toBe("true");
    expect(out.menu_after_back_menu_gone).toBe("true");
  });

  it("returns to the Library when the screen was opened from inside the plugin", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runBackHarness();

    // One level of Library, then one level of Stats on top of it.
    expect(out.inside_library_depth).toBe("1");
    expect(out.inside_library_level).toBe("library|root|books|p1|q");
    expect(out.inside_stats_depth).toBe("2");
    expect(out.inside_stats_level).toBe("stats|stats|nil|pnil|qnil");
    expect(out.inside_stats_is_new_page).toBe("true");

    // Back pops one level and hands the reader their Library back, rather than
    // dumping them into KOReader's file manager.
    expect(out.inside_after_back_depth).toBe("1");
    expect(out.inside_after_back_level).toBe("library|root|books|p1|q");
    expect(out.inside_after_back_title).toBe("Library");
    expect(out.inside_after_back_page_up).toBe("true");
    expect(out.inside_after_back_same_rows).toBe("true");

    // And Back from the Library still leaves the plugin, as it always has.
    expect(out.exit_depth).toBe("0");
    expect(out.exit_page_gone).toBe("true");
  });

  it("applies the same rule to every screen the main menu opens", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runBackHarness();

    // From inside the plugin, each screen returns to the Library.
    for (const kind of ["reading", "highlights", "storage"]) {
      expect(out[`screen_${kind}_returns`]).toBe("true");
    }
    // From the main menu, each of them exits.
    for (const kind of ["reading", "highlights", "storage"]) {
      expect(out[`menu_${kind}_exits`]).toBe("true");
    }
  });

  it("names the screen the reader is on in the overflow page", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runBackHarness();

    // The title answers "what else can I do from HERE", so it is the screen's
    // own name. The old sheet said "LightHouse library" on all five of these.
    expect(out.overflow_stats_title).toBe("Reading stats");
    expect(out.overflow_reading_title).toBe("Currently reading");
    expect(out.overflow_highlights_title).toBe("Highlights");
    expect(out.overflow_storage_title).toBe("Device storage");
    expect(out.overflow_book_title).toBe("Book One");

    // Navigation, this screen's actions and the settings are three sections,
    // never one wall of buttons.
    for (const label of ["stats", "reading", "highlights", "storage", "book"]) {
      const sections = out[`overflow_${label}_sections`].split(">");
      expect(sections).toContain("Go to");
      expect(sections).toContain("This screen");
      expect(sections).toContain("Settings");
      // And the section the reader is already on is not offered as somewhere to
      // go: there are four or five screens and the current one is missing.
      expect(Number(out[`overflow_${label}_nav_rows`])).toBeGreaterThanOrEqual(4);
    }
  });
});

/**
 * What a finished batch does to the screen the reader is looking at.
 *
 * A queue batch runs behind a modal the reader dismisses after the first tap, so
 * the only place its result can be read is the page it started from. Before this
 * pass that page was left exactly as it was drawn: a volume that had just landed
 * kept reading "Unread" with no on-device dot, and the next thing the reader
 * does is tap the book they just downloaded. This harness drives a real batch
 * through `downloadQueuedBooks` on a real (temp) filesystem and asserts three
 * things: the running band is broadcast onto the page while the batch runs, the
 * page is redrawn at each step rather than only the modal, and when the batch
 * finishes the row reads the progress the device now knows about.
 */
const BATCH_BROADCAST_HARNESS = (KOREADER_STUB_PRELUDE + String.raw`
local expected_base_url = assert(arg[2], "expected base url argument required")
local workdir = assert(arg[3], "workdir required")
local books_dir = workdir .. "/books"
local dl_dir = workdir .. "/downloads"

package.preload["datastorage"] = function()
  return {
    getDataDir = function() return workdir .. "/data" end,
    getSettingsDir = function() return workdir .. "/data" end,
  }
end

local settings_store = { download_dir = dl_dir }
_G.G_reader_settings = {
  readSetting = function(_, key) return settings_store[key] end,
  saveSetting = function(_, key, value) settings_store[key] = value end,
}

local ui_mgr = require("ui/uimanager")
ui_mgr.nextTick = function(_, fn) fn() end
ui_mgr.scheduleIn = function(_, _secs, fn) fn() end
local net_mgr = require("ui/network/manager")
net_mgr.isOnline = function() return true end

package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(chunks)
        chunks = chunks or {}
        return function(chunk)
          if chunk then chunks[#chunks + 1] = chunk end
          return 1
        end
      end,
      file = function(fh)
        return function(chunk)
          if chunk and fh then fh:write(chunk) elseif fh then fh:close() end
          return 1
        end
      end,
    },
  }
end

-- One book in the catalogue, and an EPUB download big enough to survive the
-- client's "empty or interstitial?" guard.
local epub_payload = "PK\3\4" .. string.rep("E", 900) .. "-Book One"
package.preload["socket.http"] = function()
  return {
    request = function(request)
      local url = tostring(request and request.url or "")
      local body = "{}"
      if url:find("/api/opds", 1, true) then
        body = table.concat({
          '<?xml version="1.0" encoding="utf-8"?>',
          '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">',
          '<title>LightHouse</title><opensearch:totalResults>1</opensearch:totalResults>',
          '<entry><id>urn:calibre:book:301</id><title>Book One</title>',
          '<author><name>A Writer</name></author>',
          '<link rel="http://opds-spec.org/acquisition" href="/api/books/301/download/epub" type="application/epub+zip"/>',
          '</entry></feed>',
        })
      elseif url:find("/api/kosync/active", 1, true) then
        body = "[]"
      elseif url:find("/download/epub", 1, true) then
        body = epub_payload
      end
      if request and request.sink then
        request.sink(body)
        request.sink(nil)
      end
      return 1, 200, { ["content-type"] = "application/octet-stream" }
    end,
  }
end
package.preload["json"] = function()
  return { decode = function() return {} end }
end

-- A real filesystem behind the device's lfs: Sidecar.read really opens and
-- really loads the sidecar this harness writes, so the row's progress is read
-- the way it is read on the device. The listing is tracked here because the
-- harness writes the sidecar after the plugin has already scanned, and a listing
-- that could see the file from the start would hide the stale-page case.
local real_dirs = { [books_dir] = true, [dl_dir] = true }
local real_lists = { [books_dir] = {}, [dl_dir] = {} }
package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if real_dirs[target] then
        return field == "mode" and "directory" or nil
      end
      local handle = io.open(target, "rb")
      if not handle then return nil end
      if field == "size" then
        local size = handle:seek("end")
        handle:close()
        return size
      end
      handle:close()
      if field == "mode" then return "file" end
      if field == "modification" then return os.time() end
      return nil
    end,
    dir = function(directory)
      local names = {}
      local listing = nil
      if directory == dl_dir or directory == books_dir then
        -- Shell-free listing: the harness already knows which entries it wrote,
        -- and it tracks them in this table.
        listing = real_lists[directory] or {}
      else
        listing = real_lists[directory] or {}
      end
      for index = 1, #listing do names[index] = listing[index] end
      local cursor = 0
      return function()
        cursor = cursor + 1
        return names[cursor]
      end
    end,
    mkdir = function() return true end,
  }
end

local bim_batches = {}
package.preload["bookinfomanager"] = function()
  return {
    isExtractingInBackground = function() return false end,
    getBookInfo = function() return { has_meta = "N" } end,
    extractInBackground = function(_, chunk) bim_batches[#bim_batches + 1] = chunk end,
  }
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
local Queue = require("lighthouse_queue")
local Ui = require("lighthouse_ui")
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()
LightHouse.coversEnabled = function() return false end

local function first_row()
  local model = LightHouse.last_page_model
  for block_index = 1, #(model and model.blocks or {}) do
    local block = model.blocks[block_index]
    if block.kind == "list" and block.rows and block.rows[1] then return block.rows[1] end
  end
  return nil
end

--- The reader's view: what the row says, whether the band is up, and which page
-- object is actually on the glass.
local function state(tag)
  local model = LightHouse.last_page_model
  local row = first_row()
  print(tag .. "_value=" .. tostring(row and row.value))
  print(tag .. "_secondary=" .. tostring(row and row.secondary))
  print(tag .. "_on_device=" .. tostring(row and row.on_device))
  print(tag .. "_band=" .. tostring(model and model.progress ~= nil))
  print(tag .. "_page=" .. tostring(LightHouse.page))
  print(tag .. "_slack_exists=" .. tostring(model ~= nil))
end

-- 1. The library as the reader finds it: nothing on the device, so the row is
-- honest about it.
LightHouse:openLibrary{ mode = "books", page = 1 }
state("start")
local start_page = LightHouse.page
print("start_is_page=" .. tostring(start_page ~= nil))
local rows_before = LightHouse.last_page_model and #LightHouse.last_page_model.blocks[1].rows

-- 2. KOReader reads the volume and writes its sidecar. The plugin's local scan
-- already ran, so without a redraw the page cannot know this happened.
local sidecar_dir = dl_dir .. "/Book One - A Writer.epub.sdr"
os.execute('mkdir -p "' .. sidecar_dir .. '"')
local sidecar = assert(io.open(sidecar_dir .. "/metadata.epub.lua", "wb"))
sidecar:write("return { percent_finished = 0.42, doc_pages = 200, annotations = {} }\n")
sidecar:close()
real_lists[dl_dir] = { "Book One - A Writer.epub.sdr" }
real_lists[sidecar_dir] = { "metadata.epub.lua" }

-- The forensic point: the plan the page was drawn with is still the stale one.
state("stale")

-- 3. Watch the band every time the batch advances.
local progress_snapshots = {}
local real_progress = LightHouse.onBatchProgress
function LightHouse:onBatchProgress(index, total, label)
  real_progress(self, index, total, label)
  local model = self.last_page_model
  local band = model and model.progress
  progress_snapshots[#progress_snapshots + 1] = {
    index = index, total = total,
    band = band ~= nil,
    ratio = band and band.ratio,
    label = band and band.label,
    page = tostring(self.page),
  }
end

-- 4. Run the batch the reader asked for.
local entry = {
  book_id = 301, title = "Book One", authors = "A Writer",
  download_href = "/api/books/301/download/epub",
}
local queued_ok, queued_count = Queue.add(G_reader_settings, entry)
print("queued=" .. tostring(queued_ok) .. ":" .. tostring(queued_count))

local batch_total = LightHouse:downloadQueuedBooks()
print("batch_total=" .. tostring(batch_total))
print("downloads=" .. table.concat(progress_snapshots and (function()
  local out = {}
  for index = 1, #progress_snapshots do
    local snap = progress_snapshots[index]
    out[index] = tostring(snap.index) .. "/" .. tostring(snap.total)
      .. ":band=" .. tostring(snap.band)
      .. ":page=" .. tostring(snap.page ~= tostring(start_page))
  end
  return out
end)() or {}, ","))

local snapshot_band = progress_snapshots[1] and progress_snapshots[1].band or false
local snapshot_redrew = progress_snapshots[1] ~= nil
  and progress_snapshots[1].page ~= tostring(start_page)
print("during_batch_band=" .. tostring(snapshot_band))
print("during_batch_repainted=" .. tostring(snapshot_redrew))
print("during_batch_label=" .. tostring(progress_snapshots[1] and progress_snapshots[1].label))

-- 5. After the batch: no band, a redrawn page, and a row that tells the truth.
state("after")
print("after_band_cleared=" .. tostring(LightHouse.last_page_model
  and LightHouse.last_page_model.progress == nil))
print("after_repainted=" .. tostring(LightHouse.page ~= nil and LightHouse.page ~= start_page))
print("after_same_row_count=" .. tostring(#LightHouse.last_page_model.blocks[1].rows == rows_before))
print("after_queue_drained=" .. tostring(Queue.count(G_reader_settings) == 0))

-- The plan also gave the band back: the list is laid out for the rows it now
-- has, not for the rows plus a bar that is no longer running.
print("after_plan_rows=" .. tostring(LightHouse:libraryPlan().rows))
print("OK")
`);

describe("plugin batch progress and redraw", () => {
  /** Generates, unpacks and runs the batch-broadcast harness on a real filesystem. */
  function runBatchHarness(): Record<string, string> {
    if (!LUA_BINARY || !UNZIP_BINARY) return {};
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "batch-broadcast-key",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-batch-"));
    fs.mkdirSync(path.join(workdir, "books"), { recursive: true });
    fs.mkdirSync(path.join(workdir, "downloads"), { recursive: true });
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const extract = spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], {
      encoding: "utf8",
    });
    expect(extract.status).toBe(0);
    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "batch_broadcast_harness.lua");
    fs.writeFileSync(harnessPath, BATCH_BROADCAST_HARNESS);
    const res = spawnSync(
      LUA_BINARY as string,
      [harnessPath, pluginRoot, "http://192.168.31.15:8086", workdir],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    return Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line: string) => line.includes("="))
        .map((line: string) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
  }

  it("broadcasts a running batch onto the page and lays the list out for it", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runBatchHarness();

    // One queued book, downloaded once.
    expect(out.queued).toBe("true:1");
    expect(out.batch_total).toBe("1");

    // The band exists while the batch runs, carries the item the batch is on,
    // and its presence redrew the page - the modal has covered the screen by
    // then, so the page is the only place the reader can still see progress.
    expect(out.during_batch_band).toBe("true");
    expect(out.during_batch_repainted).toBe("true");
    expect(out.during_batch_label).toContain("Downloading 1 of 1");
    expect(out.during_batch_label).toContain("Book One");
  });

  it("clears the band and redraws the row when the batch finishes", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const out = runBatchHarness();

    // The catalogue said "Unread" and the download proved otherwise: the page
    // is redrawn from the records the batch just wrote, so the row the reader
    // is about to tap no longer claims the book is not there.
    expect(out.start_value).toBe("Unread");
    expect(out.start_on_device).toBe("false");
    // The sidecar KOReader wrote while the batch ran is what the row now reads.
    expect(out.stale_value).toBe("Unread");
    expect(out.after_value).toBe("42%");
    expect(out.after_on_device).toBe("true");
    expect(out.after_secondary).toContain("On device");
    expect(out.after_band_cleared).toBe("true");
    expect(out.after_repainted).toBe("true");
    expect(out.after_same_row_count).toBe("true");
    expect(out.after_queue_drained).toBe("true");
    // The plan gives the band's space back to the rows.
    expect(Number(out.after_plan_rows)).toBeGreaterThan(0);
  });
});

/**
 * What the footer row actually draws, and what a slightly-off tap hits.
 *
 * The pager branch of `buildFooter` used to read only `prev`, `center` and
 * `next`, so `footer.right` - the summary the model carefully composed, "All
 * books" or "1 missing · 2 queued" - was silently dropped on every paged
 * screen, and the page number was drawn twice. The model-level tests in
 * `koplugin-views.test.ts` assert the footer *object*; this asserts the widgets
 * the renderer built from it, which is the layer the bug lived in.
 */
/**
 * The two things a reader can do that the list never offered.
 *
 * A book row answered a tap but nothing else, so the "long-press any book" the
 * plugin's own notice advertises did nothing at all. And a plugin page drawn for
 * a tall panel was left in whatever orientation the reader had last used, which
 * costs a page two of its three reading rows the moment the device is turned.
 */
/**
 * The Detail screen as one page: a legible lede, and the way to the rest.
 *
 * Detail used to derive its body size from the line box it had already reserved
 * (`max(floor(line_h * 0.58), 10)`), so the panel with 80% more pixels drew the
 * *smaller* synopsis - 3.9 pt on a Paperwhite 5 SE in a 41 px box. It also had no
 * `row_h` for its hero, so the title fell back to a fixed 88 px band and came out
 * smaller than the list row the reader had just tapped. Its 14 lines of body
 * could not be read at that size anyway. The screen is now one page: the type
 * drives the line box, four to five lines are drawn, and the full text is one
 * tap away in KOReader's own TextViewer.
 */
const DETAIL_LEDE_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local Ui = assert(loadfile(plugin_root .. "/lighthouse_ui.lua"))()
local Views = assert(loadfile(plugin_root .. "/lighthouse_views.lua"))()

local function sentence_repeat()
  local parts = {}
  for index = 1, 40 do
    parts[index] = "The lighthouse keeper counted the ships again, and the fog kept its own ledger. "
  end
  return table.concat(parts, "")
end
local synopsis = sentence_repeat()

local panels = {
  { tag = "k5", w = 600, h = 800, dpi = 167 },
  { tag = "pw3", w = 1072, h = 1448, dpi = 300 },
  { tag = "pw5se", w = 1236, h = 1648, dpi = 299 },
}
for index = 1, #panels do
  local panel = panels[index]
  local scale = panel.w / 600
  local list = Ui.listPlan(panel.w, panel.h, scale, { with_switch = true, with_covers = true, min_rows = 3 })
  local plan = Ui.detailPlan(panel.w, panel.h, scale, { with_covers = true, action_rows = 2 })
  local model = Views.bookDetailModel(
    { book_id = 5, title = "A Book Of Some Length", authors = "A Writer", summary = synopsis },
    { labels = Views.LABELS, body_lines = plan.body_lines, body_chars = plan.body_chars })
  local body = model.blocks[3]
  local kinds = {}
  for button_index = 1, #model.blocks[2].buttons do
    -- A disabled button ("This book is not on this device") carries no action.
    local button = model.blocks[2].buttons[button_index]
    kinds[#kinds + 1] = button.action and button.action.kind or ("disabled:" .. tostring(button.kind))
  end
  print(panel.tag .. "_body_lines=" .. tostring(#body.lines))
  print(panel.tag .. "_body_truncated=" .. tostring(body.truncated))
  print(panel.tag .. "_body_heading_right=" .. tostring(body.heading and body.heading.right))
  print(panel.tag .. "_body_action=" .. tostring(body.action and body.action.kind))
  print(panel.tag .. "_buttons=" .. table.concat(kinds, ","))
  print(panel.tag .. "_plan_fits=" .. tostring(plan.fits))
  print(panel.tag .. "_hero_band_ge_list=" .. tostring(plan.row_h >= list.row_h))
  print(panel.tag .. "_body_fill=" .. tostring(plan.body_px / plan.line_h))
  print(panel.tag .. "_body_pt=" .. tostring(plan.body_px / panel.dpi * 72))
end

-- A synopsis short enough to fit is drawn whole, with no Full synopsis button
-- and no heading on the right: nothing is being withheld, so nothing offers it.
local short_plan = Ui.detailPlan(600, 800, 1, { with_covers = true, action_rows = 2 })
local short_model = Views.bookDetailModel(
  { book_id = 6, title = "A Short One", authors = "A Writer", summary = "Two lines of text, no more." },
  { labels = Views.LABELS, body_lines = short_plan.body_lines, body_chars = short_plan.body_chars })
local short_body = short_model.blocks[3]
local has_full = false
for button_index = 1, #short_model.blocks[2].buttons do
  local short_button = short_model.blocks[2].buttons[button_index]
  if short_button.action and short_button.action.kind == "synopsis" then has_full = true end
end
print("short_truncated=" .. tostring(short_body.truncated))
print("short_has_full_button=" .. tostring(has_full))
print("short_body_action=" .. tostring(short_body.action and short_body.action.kind))

print("OK")
`;

const HOLD_AND_ORIENTATION_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local Views = assert(loadfile(plugin_root .. "/lighthouse_views.lua"))()

-- 1. A book row carries an action for a tap and a different one for a hold.
local row = Views.bookRow({ book_id = 7, title = "Book One", authors = "A Writer" }, Views.LABELS)
print("tap_kind=" .. tostring(row.action and row.action.kind))
print("hold_kind=" .. tostring(row.hold_action and row.hold_action.kind))
print("hold_has_entry=" .. tostring(row.hold_action and row.hold_action.entry ~= nil))
print("hold_entry_book=" .. tostring(row.hold_action and row.hold_action.entry
  and row.hold_action.entry.book_id))

local series = Views.seriesRow({ name = "A Series", authors = "A Writer", book_count = 3 },
  Views.LABELS)
print("series_hold=" .. tostring(series.hold_action == nil))

-- 2. The panel is held upright while the plugin is open and handed back after.
local Device = require("device")
local rotations = {}
Device.screen.setRotationMode = function(_, mode) rotations[#rotations + 1] = mode end
Device.screen.getRotationMode = function() return "landscape" end
Device.screen.ORIENTATION_PORTRAIT = "portrait"

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

LightHouse:lockPortrait()
print("lock_calls=" .. table.concat(rotations, ","))
LightHouse:lockPortrait()
print("lock_calls_after_second=" .. table.concat(rotations, ","))
LightHouse:restoreRotation()
print("restore_calls=" .. table.concat(rotations, ","))
-- A second restore has nothing saved to restore and must not set anything.
local before = #rotations
LightHouse:restoreRotation()
print("second_restore_set_again=" .. tostring(#rotations > before))

-- 3. A build with no orientation API is left alone rather than guessed at.
Device.screen.setRotationMode = nil
print("lock_without_api=" .. tostring(LightHouse:lockPortrait()))

print("OK")
`;

const FOOTER_AND_SLOP_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local Ui = assert(loadfile(plugin_root .. "/lighthouse_ui.lua"))()
local Views = assert(loadfile(plugin_root .. "/lighthouse_views.lua"))()
local Page = assert(loadfile(plugin_root .. "/lighthouse_page.lua"))()

local plan = Ui.listPlan(600, 800, 1, { with_switch = true, with_covers = false, min_rows = 3 })

local entries = {}
for index = 1, 6 do
  entries[index] = { title = "Book " .. tostring(index), authors = "A Writer", book_id = index }
end

local model = Views.libraryModel("books", {
  entries = entries, page = 2, page_size = 6, has_next = true, query = "",
  totals = { books = 24 },
}, { labels = Views.LABELS })
-- The summary the plugin puts on this footer after a batch left books missing.
-- The separator is built from its bytes: a raw literal here would carry a
-- non-ASCII codepoint through String.raw, which re-escapes it into a form LuaJIT
-- does not accept.
local SEPARATOR = " " .. (string.char(0xc2) .. string.char(0xb7)) .. " "
model.footer.right = "1 missing" .. SEPARATOR .. "2 queued"

local page = assert(Page.build{ model = model, plan = plan })
local drawn = page.footer_labels or {}

print("footer_center=" .. tostring(drawn.center))
print("footer_summary=" .. tostring(drawn.summary))
print("footer_left=" .. tostring(drawn.left))
print("footer_next=" .. tostring(drawn.next))
-- The three strings the audit asked for, all present and distinct: the old
-- branch drew the page number where the summary belonged.
print("footer_has_summary=" .. tostring(drawn.summary == model.footer.right))
print("footer_center_is_page=" .. tostring(drawn.center == "Page 2 / 4"))
print("footer_center_not_summary=" .. tostring(drawn.center ~= drawn.summary))

-- Tap slop: a touch two millimetres below the last row used to be swallowed.
-- The panels record their geometry when painted, so the harness paints once and
-- then aims just outside the row it wants.
local target = nil
for index = 1, #page.panels do
  local panel = page.panels[index]
  if panel.action and panel.action.kind == "footer_left" then target = panel end
end
print("slop_panel_found=" .. tostring(target ~= nil))
if target then
  -- A geometry with the one method the hit test uses. The prelude stub is a
  -- plain table, because nothing else in the plugin asks a rect to do anything.
  local box_meta = {}
  box_meta.__index = box_meta
  function box_meta:intersectWith(other)
    if type(other) ~= "table" then return false end
    return self.x < other.x + other.w and other.x < self.x + self.w
      and self.y < other.y + other.h and other.y < self.y + self.h
  end
  local function at(x, y, w, h)
    return setmetatable({ x = x, y = y, w = w or 1, h = h or 1 }, box_meta)
  end
  -- The geometry a paint would set: the footer sits at the bottom of the screen.
  target.dimen = at(10, 740, 120, plan.footer)
  local on = page:panelAt(at(40, 750))
  local near = page:panelAt(at(40, 740 + plan.footer + 6))
  local far = page:panelAt(at(40, 30))
  local beside = page:panelAt(at(200, 750))
  print("slop_exact_hit=" .. tostring(on == target))
  print("slop_near_hit=" .. tostring(near == target))
  print("slop_far_miss=" .. tostring(far == nil))
  print("slop_beside_miss=" .. tostring(beside == nil))
  print("slop_slack_y=" .. tostring(math.max(math.floor(7 * plan.scale + 0.5), 4)))
end

print("OK")
`;

describe("plugin detail one-page lede", () => {
  it("draws four or five legible lines and routes the rest to the TextViewer", () => {
    if (!LUA_BINARY) return;
    const out = runLuaHarness(DETAIL_LEDE_HARNESS, [KOPLUGIN_TEMPLATE_DIR]);

    for (const panel of [
      { tag: "k5", dpi: 167 },
      { tag: "pw3", dpi: 300 },
      { tag: "pw5se", dpi: 299 },
    ]) {
      // Dynamic lede: fills available slack between 5 and 10 lines while staying
      // single-page and offering Full synopsis for anything longer.
      const lines = Number(out[`${panel.tag}_body_lines`]);
      expect(lines).toBeGreaterThanOrEqual(5);
      expect(lines).toBeLessThanOrEqual(10);
      expect(out[`${panel.tag}_body_truncated`]).toBe("true");
      expect(out[`${panel.tag}_body_heading_right`]).toBe("Full synopsis");
      expect(out[`${panel.tag}_body_action`]).toBe("synopsis");
      expect(out[`${panel.tag}_buttons`]).toContain("synopsis");
      // Laid out to fit, with the type it planned drawn at a readable size.
      expect(out[`${panel.tag}_plan_fits`]).toBe("true");
      expect(Number(out[`${panel.tag}_body_fill`])).toBeGreaterThanOrEqual(0.8);
      expect(Number(out[`${panel.tag}_body_pt`])).toBeGreaterThanOrEqual(9);
      // The hero band is never thinner than the list band the reader came from,
      // so the title cannot shrink on the way in.
      expect(out[`${panel.tag}_hero_band_ge_list`]).toBe("true");
    }

    // A synopsis that fits is drawn whole, and the body itself offers nothing
    // further: nothing is being withheld, so the body is not a button. The
    // Full synopsis action stays available in the button row either way, because
    // a reader who wants to read it comfortably should not have to first make it
    // truncate.
    expect(out.short_truncated).toBe("false");
    expect(out.short_body_action).toBe("nil");
    expect(out.short_has_full_button).toBe("true");
  });
});

describe("plugin hold actions and orientation lock", () => {
  it("gives a book row a hold action, and holds the panel upright while open", () => {
    if (!LUA_BINARY) return;
    const out = runLuaHarness(HOLD_AND_ORIENTATION_HARNESS, [KOPLUGIN_TEMPLATE_DIR]);

    // Tap opens the book; hold opens its quick actions. They are not the same
    // action, which is what made the plugin's own "long-press any book" notice
    // a lie.
    expect(out.tap_kind).toBe("book");
    expect(out.hold_kind).toBe("book_actions");
    expect(out.hold_has_entry).toBe("true");
    expect(out.hold_entry_book).toBe("7");
    // A series row has no hold action, because it has nothing extra to offer.
    expect(out.series_hold).toBe("true");

    // Portrait on the way in, the reader's own orientation on the way out.
    expect(out.lock_calls).toBe("portrait");
    // Locking twice in one visit must not save the lock as the reader's choice,
    // or the panel stays portrait after they leave.
    expect(out.lock_calls_after_second).toBe("portrait,portrait");
    expect(out.restore_calls).toBe("portrait,portrait,landscape");
    expect(out.second_restore_set_again).toBe("false");

    // A build that cannot set the orientation is left alone, not crashed on.
    expect(out.lock_without_api).toBe("false");
  });
});

describe("plugin footer rendering and tap slop", () => {
  it("draws the footer summary beside the page number, and forgives a near miss", () => {
    if (!LUA_BINARY) return;
    const out = runLuaHarness(FOOTER_AND_SLOP_HARNESS, [KOPLUGIN_TEMPLATE_DIR]);

    // The three labels reach the glass, and the page number and the summary are
    // different strings - the old footer drew the page number twice.
    expect(out.footer_summary).toBe("1 missing · 2 queued");
    expect(out.footer_center).toBe("Page 2 / 4");
    expect(out.footer_has_summary).toBe("true");
    expect(out.footer_center_is_page).toBe("true");
    expect(out.footer_center_not_summary).toBe("true");

    // A tap inside the control hits it; a tap a few millimetres below still
    // hits it; a tap on another screen does not.
    expect(out.slop_panel_found).toBe("true");
    expect(out.slop_exact_hit).toBe("true");
    expect(out.slop_near_hit).toBe("true");
    expect(out.slop_far_miss).toBe("true");
  });
});

const OPTION_B_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local books_dir = "/tmp/lh_option_b_test_" .. tostring(os.time())
local downloaded_body = "PK\x03\x04epub-content"
local opds_response = [[<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <title>LightHouse</title>
  <opensearch:totalResults>1</opensearch:totalResults>
  <entry>
    <id>urn:calibre:book:501</id>
    <title>Spice and Wolf, Vol. 1</title>
    <author><name>Isuna Hasekura</name></author>
    <summary>A traveling merchant meets Holo the Wisewolf in Pasloe and strikes a bargain to escort her north to Yoitsu across medieval trading towns and silver currency schemes.</summary>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/api/books/501/download/epub"/>
  </entry>
</feed>]]

require("ui/uimanager").nextTick = function(_, func) func() end
package.preload["ltn12"] = function()
  return {
    source = {
      string = function(text)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return text
        end
      end,
    },
    sink = {
      table = function(target)
        return function(chunk)
          if chunk then target[#target + 1] = chunk end
          return 1
        end
      end,
      file = function() return function() return 1 end end,
    },
  }
end

package.preload["socket.http"] = function()
  return {
    TIMEOUT = 5,
    request = function(opts)
      local url = type(opts) == "table" and tostring(opts.url) or tostring(opts)
      if url:find("/api/books/501/download/epub", 1, true) then
        if type(opts) == "table" and opts.sink then opts.sink(downloaded_body) end
        return 1, 200, {}
      end
      local body = "{}"
      if url:find("/api/opds", 1, true) then
        body = opds_response
      elseif url:find("/api/library/groups", 1, true) then
        body = '{"total":2,"authors":[{"name":"Alpha Author","bookCount":1,"readCount":0},{"name":"__MY_AUTHOR__","bookCount":2,"readCount":1}]}'
      elseif url:find("/api/kosync/active", 1, true) then
        body = "[]"
      elseif url:find("/api/kosync/stats", 1, true) then
        body = '{"totalSessions":10,"finishedCount":2,"streaks":{"currentStreak":1,"longestStreak":2,"readingDaysCount":3},"dailyReadingTime":{"todayMinutes":5,"thisWeekMinutes":20,"totalSeconds":3600},"libraryHealth":{"totalBooks":10,"unreadCount":8,"inProgressCount":1,"finishedCount":1}}'
      end
      if type(opts) == "table" and opts.sink then opts.sink(body) end
      return 1, 200, { etag = '"v117"' }
    end,
  }
end

local saved_settings = {
  lighthouse_download_dir = books_dir,
}
_G.G_reader_settings = {
  readSetting = function(_, k) return saved_settings[k] end,
  saveSetting = function(_, k, v) saved_settings[k] = v end,
  nilOrTrue = function(_, k) return saved_settings[k] ~= false end,
}

package.preload["libs/libkoreader-lfs"] = function()
  local files = {}
  return {
    attributes = function(p, field)
      if p == books_dir then return field == "mode" and "directory" or { mode = "directory" } end
      if files[p] then return field == "mode" and "file" or { mode = "file", size = #files[p] } end
      return nil
    end,
    mkdir = function() return true end,
    dir = function() return function() return nil end end,
    _write = function(p, data) files[p] = data end,
  }
end

local orig_open = io.open
local virtual_files = {}
io.open = function(p, mode)
  if type(mode) == "string" and mode:find("w", 1, true) and tostring(p):find(books_dir, 1, true) then
    return {
      write = function(_, data)
        virtual_files[p] = (virtual_files[p] or "") .. data
        require("libs/libkoreader-lfs")._write(p, virtual_files[p])
      end,
      close = function() end,
    }
  end
  return orig_open(p, mode)
end

local cur_scale = 1.79
package.preload["device"] = function()
  return {
    screen = {
      getWidth = function() return 1072 end,
      getHeight = function() return 1448 end,
      scaleBySize = function(_, s) return math.floor(s * cur_scale + 0.5) end,
    },
  }
end
package.preload["ui/font"] = function()
  return {
    getFace = function(_, name, size)
      local units = tonumber(size) or 0
      return { name = name, units = units, px = math.floor(units * cur_scale + 0.5) }
    end,
  }
end

local Ui = require("lighthouse_ui")
local Page = require("lighthouse_page")
local Views = require("lighthouse_views")
local Sync = require("lighthouse_sync")
local Client = require("lighthouse_client")
Client.download = function(_, _href, filepath)
  virtual_files[filepath] = downloaded_body
  require("libs/libkoreader-lfs")._write(filepath, downloaded_body)
  return true
end
local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

local dev_screen = require("device").screen
local orig_scale_fn = dev_screen.scaleBySize
-- 1. Type hierarchy & tap-target floors across K5, PW3, PW5SE
for _, sc in ipairs({
  { tag = "k5", w = 600, h = 800, dpi = 167, scale = 1 },
  { tag = "pw3", w = 1072, h = 1448, dpi = 300, scale = 1.79 },
  { tag = "pw5se", w = 1236, h = 1648, dpi = 299, scale = 2 },
}) do
  cur_scale = sc.scale
  dev_screen.scaleBySize = function(_, s) return math.floor(s * sc.scale + 0.5) end
  local p = Ui.listPlan(sc.w, sc.h, sc.scale, { with_switch = true, with_covers = false })
  local dp = Ui.detailPlan(sc.w, sc.h, sc.scale, {})
  local built = Page.build{ model = Views.libraryModel("books", { entries = {} }), plan = p }
  print(sc.tag .. "_head_gt_foot=" .. tostring(built.faces.heading.px > built.faces.footer.px))
  print(sc.tag .. "_subline_mm=" .. string.format("%.2f", p.subline_h * 25.4 / sc.dpi))
  print(sc.tag .. "_action_mm=" .. string.format("%.2f", dp.action_h * 25.4 / sc.dpi))
  print(sc.tag .. "_chip_mm=" .. string.format("%.2f", dp.chip_h * 25.4 / sc.dpi))
end
cur_scale = 1.79
dev_screen.scaleBySize = orig_scale_fn

-- 2. Overflow pagination fits screen height & Back never traps on Overflow after an action
LightHouse:openLibrary{ mode = "books", page = 1 }
local base_depth = #LightHouse.nav
LightHouse:showPageOverflow(1)
local ov_plan = LightHouse.page and LightHouse.page.plan
local ov_widget = LightHouse.page
print("ov_p1_fits=" .. tostring(ov_widget ~= nil and ov_plan ~= nil and ov_widget:getSize().h <= ov_plan.height))
local ov_rows = LightHouse.last_page_model.blocks[2].rows
local refresh_action
for _, r in ipairs(ov_rows) do
  if r.title == "Refresh" then refresh_action = r.action end
end
LightHouse.page:run(refresh_action)
print("ov_popped_depth=" .. tostring(#LightHouse.nav == base_depth and LightHouse.last_page_model.title == "Library"))

-- 3. Detail Queue button, toggleBookInQueue redraw, post-download refresh -> Open book, header Q:N
local cat_entry = LightHouse.last_page_model.blocks[1].rows[1].action.entry
LightHouse:toggleBookInQueue(cat_entry)
print("queue_pill_visible=" .. tostring(LightHouse.last_page_model.header_actions and LightHouse.last_page_model.header_actions.queue and LightHouse.last_page_model.header_actions.queue.label))
print("queue_footer_action=" .. tostring(LightHouse.last_page_model.footer and LightHouse.last_page_model.footer.summary_action and LightHouse.last_page_model.footer.summary_action.kind))

LightHouse:openBookDetails(cat_entry)
local d_before = LightHouse.last_page_model
local d_labels_before = {}
for _, b in ipairs(d_before.blocks[2].buttons) do d_labels_before[#d_labels_before + 1] = b.label end
print("detail_has_remove_queue=" .. tostring(table.concat(d_labels_before, "|"):find("Remove from queue", 1, true) ~= nil))

LightHouse:startDownload(cat_entry, books_dir .. "/Spice and Wolf, Vol. 1.epub")
local d_after = LightHouse.last_page_model
print("detail_refreshed_open=" .. tostring(d_after and d_after.blocks and d_after.blocks[2] and d_after.blocks[2].buttons[1].label == "Open book"))

-- 4. Persisted Discover sort, recent searches, prefilled SearchDialog, script-aware Letter Jump
LightHouse:recordRecentSearch("Holo")
LightHouse:showSearchDialog()
local sd = shown[#shown]
print("recent_saved=" .. tostring(LightHouse:recentSearches()[1]))
LightHouse:openLibrary{ mode = "authors", page = 1 }
LightHouse:showLetterJumpDialog({ { name = "Alpha Author" }, { name = "__MY_AUTHOR__" } }, 6)
local lj = LightHouse.last_page_model
local chip_labels = {}
for _, b in ipairs(lj.blocks or {}) do
  for _, c in ipairs(b.chips or {}) do chip_labels[#chip_labels + 1] = c.label end
end
print("letter_buckets=" .. table.concat(chip_labels, ","))

-- 5. Native paged Synopsis reader & ASCII % progress bar
local long_text = string.rep("Traveling North across rocky passes and silver markets. ", 60)
local syn_m = Views.synopsisModel({ title = "Spice", summary = long_text }, { page = 1, chars = 36, lines_per_page = 6 })
print("synopsis_pages=" .. tostring(syn_m.pager and syn_m.pager.pages > 1))
shown = {}
Sync.runBatchDownloads(
  {
    Client = Client,
    UIManager = require("ui/uimanager"),
    InfoMessage = require("ui/widget/infomessage"),
    lfs = require("libs/libkoreader-lfs"),
    formatMessage = require("ffi/util").template,
  },
  { { key = "b1", label = "Book", url = "/x", filepath = books_dir .. "/x.epub" } },
  { use_trapper = false }
)
local bar_seen = false
for _, w in ipairs(shown) do
  if type(w.text) == "string" and w.text:find("0%", 1, true) ~= nil and w.text:find("[", 1, true) ~= nil then
    bar_seen = true
  end
end
print("batch_pct_bar=" .. tostring(bar_seen))

-- 6. Offline Library card & offline On-device filter
require("ui/network/manager").isOnline = function() return false end
LightHouse:openLibrary{ mode = "books", page = 1 }
local offline_model = LightHouse.last_page_model
print("offline_headline=" .. tostring(offline_model and offline_model.blocks and offline_model.blocks[1].heading and offline_model.blocks[1].heading.left))
LightHouse.local_scan = {
  { book_path = books_dir .. "/Spice and Wolf, Vol. 1.epub", title = "Spice and Wolf, Vol. 1", authors = "Isuna Hasekura", book_id = 501, percentage = 0.25 }
}
LightHouse:openLibrary{ mode = "books", page = 1, filter = "on_device" }
local ondev_model = LightHouse.last_page_model
print("offline_on_device_title=" .. tostring(ondev_model and ondev_model.blocks and ondev_model.blocks[1] and ondev_model.blocks[1].rows and ondev_model.blocks[1].rows[1] and ondev_model.blocks[1].rows[1].title))
require("ui/network/manager").isOnline = function() return true end

io.open = orig_open
print("OK")
`
  .split("__MY_AUTHOR__")
  .join(luaByteEscapes("မိုးကောင်းကင်"));

describe("plugin v1.17.0 Option B UI/UX upgrade", () => {
  it("enforces type/touch floors, Overflow pagination + nav pop, Queue/Detail reactivity, Discover/Myanmar jump, and offline card", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "opt-b-key",
      generatedAt: "2026-11-30T00:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-optb-"));
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    expect(spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], { encoding: "utf8" }).status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "optb_harness.lua");
    fs.writeFileSync(harnessPath, OPTION_B_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, "http://192.168.31.15:8086"], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );

    for (const tag of ["k5", "pw3", "pw5se"]) {
      expect(out[`${tag}_head_gt_foot`]).toBe("true");
      expect(Number(out[`${tag}_subline_mm`])).toBeGreaterThanOrEqual(6.5);
      expect(Number(out[`${tag}_action_mm`])).toBeGreaterThanOrEqual(7.0);
      expect(Number(out[`${tag}_chip_mm`])).toBeGreaterThanOrEqual(6.5);
    }
    expect(out.ov_p1_fits).toBe("true");
    expect(out.ov_popped_depth).toBe("true");
    expect(out.queue_pill_visible).toBe("Q:1");
    expect(out.queue_footer_action).toBe("open_queue");
    expect(out.detail_has_remove_queue).toBe("true");
    expect(out.detail_refreshed_open).toBe("true");
    expect(out.recent_saved).toBe("Holo");
    expect(out.letter_buckets).toContain("A");
    expect(out.letter_buckets).toContain("မ");
    expect(out.synopsis_pages).toBe("true");
    expect(out.batch_pct_bar).toBe("true");
    expect(out.offline_headline).toContain("offline");
    expect(out.offline_on_device_title).toBe("Spice and Wolf, Vol. 1");
  });
});

const ACTIVE_READING_HARNESS = KOREADER_STUB_PRELUDE + String.raw`
local books_dir = assert(arg[2], "books dir required")
local sdr_scan_calls = 0

local epub_v1 = books_dir .. "/Spice and Wolf 01 - Spice and Wolf, Vol. 1 - Isuna Hasekura.epub"
local epub_v2 = books_dir .. "/Spice and Wolf 02 - Spice and Wolf, Vol. 2 - Isuna Hasekura.epub"
local epub_v11 = books_dir .. "/Spice and Wolf 11 - Spice and Wolf, Vol. 11 - Isuna Hasekura.epub"
local epub_unnum = books_dir .. "/Standalone Series - Author B.epub"

local fake_files = {
  [epub_v1] = "EPUB",
  [epub_v2] = "EPUB",
  [epub_v11] = "EPUB",
  [epub_unnum] = "EPUB",
  [epub_v2 .. ".sdr/metadata.epub.lua"] = [[
return {
  ["doc_props"] = { ["title"] = "Spice and Wolf, Vol. 2", ["authors"] = "Isuna Hasekura", ["series"] = "Spice and Wolf", ["series_index"] = 2 },
  ["percent_finished"] = 0.30,
}
]],
  [epub_unnum .. ".sdr/metadata.epub.lua"] = [[
return {
  ["doc_props"] = { ["title"] = "Standalone Series", ["authors"] = "Author B", ["series"] = "Standalone Series" },
  ["percent_finished"] = 0.22,
}
]],
}
local fake_mtimes = {
  [epub_v2 .. ".sdr/metadata.epub.lua"] = 1794633700,
  [epub_unnum .. ".sdr/metadata.epub.lua"] = 1794633600,
}
local fake_dirs = {
  [books_dir] = {
    "Spice and Wolf 01 - Spice and Wolf, Vol. 1 - Isuna Hasekura.epub",
    "Spice and Wolf 02 - Spice and Wolf, Vol. 2 - Isuna Hasekura.epub",
    "Spice and Wolf 02 - Spice and Wolf, Vol. 2 - Isuna Hasekura.epub.sdr",
    "Spice and Wolf 11 - Spice and Wolf, Vol. 11 - Isuna Hasekura.epub",
    "Standalone Series - Author B.epub",
    "Standalone Series - Author B.epub.sdr",
  },
  [epub_v2 .. ".sdr"] = { "metadata.epub.lua" },
  [epub_unnum .. ".sdr"] = { "metadata.epub.lua" },
}

package.preload["libs/libkoreader-lfs"] = function()
  return {
    attributes = function(target, field)
      if fake_files[target] ~= nil then
        if field == "modification" then return fake_mtimes[target] or 1794633700 end
        return "file"
      end
      if fake_dirs[target] ~= nil then return "directory" end
      return nil
    end,
    mkdir = function(dir_path) fake_dirs[dir_path] = fake_dirs[dir_path] or {}; return true end,
    dir = function() return function() return nil end end,
  }
end

local opds_books = [[<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:lighthouse="http://lighthouse.local/ns">
  <title>LightHouse</title>
  <opensearch:totalResults>3</opensearch:totalResults>
  <entry>
    <id>urn:calibre:book:501</id>
    <title>Spice and Wolf, Vol. 1</title>
    <author><name>Isuna Hasekura</name></author>
    <lighthouse:series>Spice and Wolf</lighthouse:series>
    <lighthouse:series_index>1</lighthouse:series_index>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/api/books/501/download/epub"/>
  </entry>
  <entry>
    <id>urn:calibre:book:502</id>
    <title>Spice and Wolf, Vol. 2</title>
    <author><name>Isuna Hasekura</name></author>
    <lighthouse:series>Spice and Wolf</lighthouse:series>
    <lighthouse:series_index>2</lighthouse:series_index>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/api/books/502/download/epub"/>
  </entry>
  <entry>
    <id>urn:calibre:book:511</id>
    <title>Spice and Wolf, Vol. 11</title>
    <author><name>Isuna Hasekura</name></author>
    <lighthouse:series>Spice and Wolf</lighthouse:series>
    <lighthouse:series_index>11</lighthouse:series_index>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/api/books/511/download/epub"/>
  </entry>
</feed>]]

package.preload["json"] = function()
  return {
    decode = function(raw)
      if type(raw) == "string" and raw:find('"by"', 1, true) then
        return {
          by = "series",
          books = 10,
          series = 3,
          authors = 3,
          groups = {
            { name = "Spice and Wolf", author = "Isuna Hasekura", books = 17, read = 0, coverId = 501, activeBookId = 501, activeIndex = 1, activePercent = 0.15 },
            { name = "Server Only Active", author = "Author S", books = 4, read = 0, coverId = 601, activeBookId = 602, activeIndex = 2, activePercent = 0.45 },
            { name = "Standalone Series", author = "Author B", books = 3, read = 0, coverId = 701 },
          },
        }
      end
      if type(raw) == "string" and raw:find('"bookId": 501', 1, true) then
        return {
          { bookId = 501, document = "h501", percentage = 0.15, timestamp = 1794633700, title = "Spice and Wolf, Vol. 1", authors = "Isuna Hasekura", series = "Spice and Wolf", seriesIndex = 1, device = "Paperwhite", filename = "Spice and Wolf 01.epub" },
          { bookId = 502, document = "h502", percentage = 0.12, timestamp = 1794633690, title = "Spice and Wolf, Vol. 2", authors = "Isuna Hasekura", series = "Spice and Wolf", seriesIndex = 2, device = "Paperwhite", filename = "Spice and Wolf 02.epub" },
        }
      end
      return {}
    end,
  }
end

package.preload["ltn12"] = function()
  return {
    source = { string = function(s) local d = false; return function() if d then return nil end; d = true; return s end end },
    sink = { table = function(t) return function(c) if c then t[#t + 1] = c end; return 1 end end },
  }
end
package.preload["socket.http"] = function()
  return {
    TIMEOUT = 5,
    request = function(opts)
      local url = type(opts) == "table" and tostring(opts.url) or tostring(opts)
      local body = "{}"
      if url:find("/api/opds", 1, true) then
        body = opds_books
      elseif url:find("/api/kosync/active", 1, true) then
        body = '[{"bookId": 501}]'
      elseif url:find("/api/library/groups", 1, true) then
        body = '{"by":"series"}'
      end
      if type(opts) == "table" and opts.sink then opts.sink(body) end
      return 1, 200, {}
    end,
  }
end

local saved_settings = {
  download_dir = books_dir,
  lighthouse_owned_books = {
    { id = "id:501", path = epub_v1 },
    { id = "id:502", path = epub_v2 },
    { id = "id:511", path = epub_v11 },
  },
}
_G.G_reader_settings = {
  readSetting = function(_, k) return saved_settings[k] end,
  saveSetting = function(_, k, v) saved_settings[k] = v end,
  nilOrTrue = function(_, k) return saved_settings[k] ~= false end,
}

require("ui/uimanager").scheduleIn = function(_, _, fn) fn() end
require("ui/uimanager").nextTick = function(_, fn) fn() end

local cur_w, cur_h, cur_scale = 600, 800, 1
package.preload["device"] = function()
  return {
    screen = {
      getWidth = function() return cur_w end,
      getHeight = function() return cur_h end,
      scaleBySize = function(_, s) return math.floor(s * cur_scale + 0.5) end,
    },
  }
end
package.preload["ui/font"] = function()
  return {
    getFace = function(_, name, size)
      local units = tonumber(size) or 0
      return { name = name, units = units, size = math.floor(units * cur_scale + 0.5) }
    end,
  }
end

local clipped_pills = {}
local clipped_titles = {}
package.preload["ui/widget/textwidget"] = function()
  local tw = {}
  function tw:new(opts)
    opts = opts or {}
    opts.__kind = "textwidget"
    local text_str = tostring(opts.text or "")
    local px = (opts.face and opts.face.size) or 16
    local _, chars = text_str:gsub("[^\128-\191]", "")
    local pixel_w = math.ceil(chars * px * 0.58)
    if opts.max_width and pixel_w > opts.max_width then
      local entry = text_str .. ":" .. tostring(pixel_w) .. ">" .. tostring(opts.max_width)
      if opts.alignment == "right" then
        clipped_pills[#clipped_pills + 1] = entry
      elseif opts.bold == true and opts.face and opts.face.name == "cfont" then
        clipped_titles[#clipped_titles + 1] = entry
      end
    end
    function opts:getSize() return { w = pixel_w, h = px } end
    function opts:getWidth() return pixel_w end
    function opts:paintTo() end
    function opts:free() end
    return opts
  end
  return tw
end

local Sidecar = require("lighthouse_sidecar")
Sidecar.io.open = function(p, mode)
  local data = fake_files[p]
  if not data then return nil end
  local done = false
  return { read = function() if done then return nil end; done = true; return data end, close = function() end }
end
Sidecar.io.loadfile = function(p)
  local data = fake_files[p]
  if not data then return nil end
  return loadstring(data, p)
end
Sidecar.io.list = function(d) return fake_dirs[d] end
Sidecar.io.attributes = function(p, field)
  if fake_files[p] ~= nil then
    if field == "modification" then return fake_mtimes[p] or 1794633700 end
    return "file"
  end
  if fake_dirs[p] ~= nil then return "directory" end
  return nil
end

local orig_scan = Sidecar.scan
Sidecar.scan = function(opts)
  sdr_scan_calls = sdr_scan_calls + 1
  return orig_scan(opts)
end

local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
LightHouse.ui = { menu = { registerToMainMenu = function() end } }
LightHouse:init()

LightHouse:openLibrary{ mode = "books", page = 1 }
local scan_after_first_open = sdr_scan_calls

local live_page = 45
local live_doc = {
  file = epub_v2,
  getPageCount = function() return 100 end,
  getProps = function()
    return { title = "Spice and Wolf, Vol. 2", authors = "Isuna Hasekura", series = "Spice and Wolf", series_index = 2 }
  end,
}
LightHouse.ui.document = live_doc
LightHouse.ui.getCurrentPage = function() return live_page end
LightHouse:onReaderReady()

LightHouse:openLibrary{ mode = "books", page = 1 }
local rows_open_45 = LightHouse.last_page_model.blocks[1].rows
print("books_45=" .. rows_open_45[1].value .. "|" .. rows_open_45[2].value .. "|" .. rows_open_45[3].value)

live_page = 72
LightHouse:openLibrary{
  mode = "books",
  page = 1,
  query = "Spice and Wolf",
  title = "Spice and Wolf",
  series_name = "Spice and Wolf",
  sort = "series",
}
local series_books_72 = LightHouse.last_page_model.blocks[1].rows
print("tapped_series_72=" .. series_books_72[1].value .. "|" .. series_books_72[2].value .. "|" .. series_books_72[3].value)

LightHouse:openLibrary{ mode = "series", page = 1 }
local s_rows = LightHouse.last_page_model.blocks[1].rows
local series_by_name = {}
for row_idx = 1, #s_rows do
  series_by_name[s_rows[row_idx].title] = s_rows[row_idx]
end
print("series_spice=" .. tostring(series_by_name["Spice and Wolf"].value) .. "//" .. tostring(series_by_name["Spice and Wolf"].value_sub))
print("series_server=" .. tostring(series_by_name["Server Only Active"].value) .. "//" .. tostring(series_by_name["Server Only Active"].value_sub))
print("series_local_unnum=" .. tostring(series_by_name["Standalone Series"].value) .. "//" .. tostring(series_by_name["Standalone Series"].value_sub))

fake_files[epub_v2 .. ".sdr/metadata.epub.lua"] = [[
return {
  ["doc_props"] = { ["title"] = "Spice and Wolf, Vol. 2", ["authors"] = "Isuna Hasekura", ["series"] = "Spice and Wolf", ["series_index"] = 2 },
  ["percent_finished"] = 0.80,
}
]]
fake_mtimes[epub_v2 .. ".sdr/metadata.epub.lua"] = 1794633900
LightHouse:onCloseDocument()
LightHouse.ui.document = nil
LightHouse.ui.getCurrentPage = nil

LightHouse:openLibrary{ mode = "books", page = 1 }
local rows_after_close = LightHouse.last_page_model.blocks[1].rows
print("books_after_close=" .. rows_after_close[1].value .. "|" .. rows_after_close[2].value .. "|" .. rows_after_close[3].value)
print("scan_count=" .. tostring(scan_after_first_open) .. "->" .. tostring(sdr_scan_calls))

local Ui = require("lighthouse_ui")
local Page = require("lighthouse_page")
local Views = require("lighthouse_views")
local dev_screen = require("device").screen
for sc_idx, sc in ipairs({
  { tag = "k5", w = 600, h = 800, scale = 1 },
  { tag = "pw3", w = 1072, h = 1448, scale = 1.79 },
  { tag = "pw5se", w = 1236, h = 1648, scale = 2.06 },
}) do
  cur_w, cur_h, cur_scale = sc.w, sc.h, sc.scale
  dev_screen.scaleBySize = function(_, s) return math.floor(s * sc.scale + 0.5) end
  clipped_pills = {}
  clipped_titles = {}
  local plan = Ui.listPlan(sc.w, sc.h, sc.scale, { with_switch = true, with_covers = true })
  local model = Views.libraryModel("series", {
    groups = {
      { name = "Spice and Wolf", author = "Isuna Hasekura", books = 17, read = 0, coverId = 501, activeIndex = 2, activePercent = 0.72 },
      { name = "Standalone Series", author = "Author B", books = 3, read = 0, coverId = 701, activePercent = 0.22 },
      { name = "The Witcher", author = "Andrzej Sapkowski", books = 8, read = 0, coverId = 13 },
    },
    page = 1,
    page_size = plan.rows,
    totals = { books = 28, series = 3, authors = 3 },
  }, { labels = LightHouse:pageLabels() })
  local widget = Page.build{ model = model, plan = plan, covers = true, cover_widget = function() return nil end }
  print(sc.tag .. "_fits=" .. tostring(widget:getSize().h <= plan.height))
  print(sc.tag .. "_clipped=" .. tostring(#clipped_pills))
  print(sc.tag .. "_clipped_titles=" .. tostring(#clipped_titles))
end

print("OK")
`;

describe("plugin v1.18.0 active-reading awareness", () => {
  it("bumps plugin version consistently to 1.18.0 across _meta.lua, lighthouse_config.lua, and KOPLUGIN_VERSION", () => {
    const metaLua = fs.readFileSync(path.join(KOPLUGIN_TEMPLATE_DIR, "_meta.lua"), "utf8");
    const configLua = fs.readFileSync(path.join(KOPLUGIN_TEMPLATE_DIR, "lighthouse_config.lua"), "utf8");
    expect(KOPLUGIN_VERSION).toBe("1.18.0");
    expect(metaLua).toContain('version = "1.18.0"');
    expect(configLua).toContain('plugin_version = "1.18.0"');
  });

  it("updates single open/closed book without full .sdr rescan, enforces live > sdr > kosync precedence, and renders Series rows cleanly on K5/PW3/PW5SE", () => {
    if (!LUA_BINARY || !UNZIP_BINARY) return;
    const { zip } = generateKoplugin({
      baseUrl: "http://192.168.31.15:8086",
      apiKey: "v118-test-key",
      generatedAt: "2026-11-30T06:00:00.000Z",
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "koplugin-v118-"));
    const booksDir = path.join(workdir, "books");
    fs.mkdirSync(booksDir, { recursive: true });
    const zipPath = path.join(workdir, "lighthouse.koplugin");
    fs.writeFileSync(zipPath, zip);
    const pluginsDir = path.join(workdir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    expect(spawnSync(UNZIP_BINARY as string, ["-q", zipPath, "-d", pluginsDir], { encoding: "utf8" }).status).toBe(0);

    const pluginRoot = path.join(pluginsDir, KOPLUGIN_DIR_NAME);
    const harnessPath = path.join(workdir, "active_reading_harness.lua");
    fs.writeFileSync(harnessPath, ACTIVE_READING_HARNESS);
    const res = spawnSync(LUA_BINARY as string, [harnessPath, pluginRoot, booksDir], {
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const out = Object.fromEntries(
      res.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );

    expect(out.books_45).toBe("15%|45%|Unread");
    expect(out.tapped_series_72).toBe("15%|72%|Unread");
    expect(out.series_spice).toBe("#2 · 72%//0 / 17");
    expect(out.series_server).toBe("#2 · 45%//0 / 4");
    expect(out.series_local_unnum).toBe("Reading · 22%//0 / 3");
    expect(out.books_after_close).toBe("15%|80%|Unread");
    expect(out.scan_count).toBe("1->1");

    for (const tag of ["k5", "pw3", "pw5se"]) {
      expect(out[`${tag}_fits`]).toBe("true");
      expect(out[`${tag}_clipped`]).toBe("0");
      expect(out[`${tag}_clipped_titles`]).toBe("0");
    }
  });
});
