import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runClassCensus } from "./index-class-census";

const ROOT = path.resolve(__dirname, "..");
const HTML = path.join(ROOT, "uploader", "index.html");
const html = fs.readFileSync(HTML, "utf8");
const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

describe("Sources UI static contract", () => {
  it("renders dynamic source controls and source feed panel while preserving LN controls", () => {
    expect(html).toContain('id="discoverSourceControls"');
    expect(html).toContain('id="sourceFeedPanel"');
    expect(html).toContain('id="sourceFeedState"');
    expect(html).toContain('id="sourceFeedGrid"');
    expect(html).toContain('id="discoverSource-lnori"');
    expect(html).toContain('id="discoverSource-elscione"');
    expect(html).toContain("/api/sources");
    expect(html).toContain("/feed?");
    expect(html).toContain("/import");
    expect(html).toContain("loadDiscoverSources");
    expect(html).toContain("loadSourceFeed");
    expect(html).toContain("setDiscoverSourceFilter");
    expect(html).toContain("renderSourceFeedCards");
    expect(html).toContain("importSourceBook");
  });

  it("leaves the public panel on All, novel selection, or removal of the active source", async () => {
    const code = html.slice(html.indexOf('async function loadDiscoverSources('), html.indexOf('function activeNovelSourceFilterIsValid(')) +
      html.slice(html.indexOf('async function setDiscoverSourceFilter('), html.indexOf('function renderDiscoverPagination('));
    const run = new Function('document', 'discoverFilter', 'discoverSourcesState', 'fetch', 'loadDiscoverFeed',
      "const tgHaptic = { light() {} }, isNovelSourceEntry = s => s.kind === 'novels';" +
      'function paintSegmentedGroup() {} function renderDiscoverSourceControls() {}' + code +
      "return action => action === 'refresh' ? loadDiscoverSources() : setDiscoverSourceFilter(action);");
    for (const action of ['all', 'elscione', 'refresh']) {
      const hidden = new Set(['discoverGrid']);
      const document = { getElementById: (id: string) => ({ classList: {
        add: () => hidden.add(id), remove: () => hidden.delete(id),
      } }) };
      const filter = { source: 'archive', page: 2 };
      const sources = [{ id: 'elscione', kind: 'novels' }];
      const loaded: string[] = [];
      await run(document, filter, { sources, requestSeq: 0, feedSeq: 0 },
        async () => ({ ok: true, json: async () => ({ sources }) }), () => loaded.push(filter.source))(action);
      expect([...hidden]).toEqual(['sourceFeedPanel']);
      expect(loaded).toEqual([action === 'elscione' ? action : 'all']);
    }
  });

  it("has loading, empty, retry and stale-response guards for source feeds", () => {
    expect(html).toContain("Loading catalog…");
    expect(html).toContain("No results found. Try another query");
    expect(html).toContain("Failed to load source catalog");
    expect(html).toContain("Retry");
    expect(html).toMatch(/discoverSourcesState\.feedSeq/);
    expect(html).toContain("if (seq !== discoverSourcesState.feedSeq) return;");
    expect(html).toContain("const novelRequestSeq = ++discoverSourcesState.feedSeq;");
  });

  it("renders untrusted source fields via escaping helpers and excludes non-novel imports", () => {
    expect(html).toContain("const title = escapeHtml(item.title || 'Untitled');");
    expect(html).toContain("const author = escapeHtml(item.author || 'Unknown author');");
    expect(html).toContain("const url = escapeHtml(item.url);");
    expect(html).toContain("const key = escapeHtml(item.key);");
    expect(html).toContain("isDiscovery ? ");
    expect(html).toContain('noopener noreferrer nofollow');
    expect(html).toContain("body: JSON.stringify({ key: key })");
    const importSlice = html.slice(html.indexOf("async function importSourceBook("), html.indexOf("function showDiscoverNovelGrid("));
    expect(importSlice).not.toContain("url:");
    expect(importSlice).toContain("body: JSON.stringify({ key: key })");
  });

  it("includes the built-in Sources guide tab and README source guide", () => {
    expect(html).toContain('id="guide-tab-sources"');
    expect(html).toContain('id="guide-sources"');
    expect(html).toContain("Discover Sources (On-Demand Public Catalogs)");
    expect(html).toContain("GET /api/sources");
    expect(html).toContain("POST /api/sources/&lt;id&gt;/import");
    expect(html).toContain("sources.json");
    expect(readme).toContain("Discover Sources");
    expect(readme).toContain("/api/sources");
    expect(readme).toContain("Standard Ebooks");
    expect(readme).toContain("Project Gutenberg OPDS");
    expect(readme).toContain("Open Library");
    expect(readme).toContain("Internet Archive");
    expect(readme).toContain("sources.json");
  });

  it("has no missing compiled utility classes after adding source UI", () => {
    const report = runClassCensus(html);
    expect(report.missing).toEqual([]);
  });

  it("keeps enabled source order and does not invent source choices after a failed /api/sources load", () => {
    const loader = html.slice(html.indexOf("async function loadDiscoverSources("), html.indexOf("function activeNovelSourceFilterIsValid("));
    expect(loader).not.toContain("[{ id: 'lnori'");
    expect(loader).toContain("discoverSourcesState.loaded = false;");
    expect(loader).toContain("discoverSourceRetry");
    expect(loader).toContain("Retry sources");
    const renderer = html.slice(html.indexOf("function renderDiscoverSourceControls("), html.indexOf("function sourceFeedLabelById("));
    const orderMap = renderer.indexOf("const allHtml = allSources.map");
    expect(orderMap).toBeGreaterThan(-1);
    expect(renderer).not.toContain("allSources.filter(isNovelSourceEntry)");
    expect(renderer).toContain("aria-pressed=");
    expect(html.slice(html.indexOf("async function setDiscoverSourceFilter("), html.indexOf("function showDiscoverNovelGrid(")).indexOf("renderDiscoverSourceControls();") < html.slice(html.indexOf("async function setDiscoverSourceFilter("), html.indexOf("function showDiscoverNovelGrid(")).indexOf("paintSegmentedGroup('discoverSource'")).toBe(true);
    expect(loader).toContain("if (!discoverSourcesState.sources.some(s => s.id === discoverFilter.source) && discoverFilter.source !== 'all')");
  });
});
