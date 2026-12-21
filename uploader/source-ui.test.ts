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
    expect(html).toContain('id="novelTools"');
    expect(html).toContain('All novels');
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
      "const currentView='discover', getStoredItem=()=>null, setStoredItem=()=>{}, discoverSearchDebounceTimer=0;" +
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
      expect(loaded).toEqual([action === 'all' ? 'all' : 'elscione']);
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
    expect(html).toContain('importSourceBook(provider.id, item.key, button)');
    expect(html).not.toContain('onclick="importSourceBook(');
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
    expect(loader).toContain("sources.find(s => s.id === remembered) || sources.find(s => s.id === 'standardebooks') || sources[0]");
  });
});
// Run SOURCE_UI_BROWSER=1 bun test ./source-ui.test.ts with local Playwright and Chrome.
if (process.env.SOURCE_UI_BROWSER === '1') {
  for (const width of [390, 1280]) it('public catalog actions at ' + width, async () => {
    const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
    const browser = await chromium.launch({ channel: 'chrome' });
    try {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      page.setDefaultTimeout(2000);
      const part = (start: string, end: string) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
      const body = part('<style>', '</style>') + '</style>' + part('<div id="sourceFeedPanel"', '<!-- Discover Card Grid') +
        '<script>const discoverSourcesState={feedSeq:0,sources:[{id:"openlibrary",kind:"discovery"},{id:"gutenberg",kind:"epub"},{id:"archive",kind:"epub"}]}; function showToast(){} function loadBooks(){}' +
        part('function escapeXml(', 'function getCoverPlaceholderDataUri(') + part('function setHtml(', 'function svgIcon(') + part('function sourceFeedLabelById(', 'async function setDiscoverSourceFilter(') + '</script>';
      const title = "A & B's <em>Book</em>";
      const key = "x');alert(1);//";
      const feeds: string[] = [], posts: string[] = [];
      let result: any = { success: true, bookId: 7, duplicate: true };
      let stage = '', unavailable = false;
      await page.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url()), id = url.pathname.split('/')[3];
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
        if (url.pathname.endsWith('/import')) {
          posts.push(id + ':' + req.postData());
          if (stage === 'lost') return route.abort();
          if (stage === 'mismatch') return route.fulfill({status:409,json:{ok:false,stage:'Calibre',error:'Catalog mismatch. Check the library before retrying.'}});
          if (stage) return route.fulfill({status: 502, json: {ok:false, stage, error:'https://private.invalid/?secret=hidden'}});
          return route.fulfill({json:{ok:true,result}});
        }
        if (url.pathname.endsWith('/feed')) {
          if (url.search) feeds.push(id + ':' + url.searchParams.get('q'));
          if (unavailable && id === 'archive') return route.fulfill({status:503});
          return route.fulfill({json:{items:[{key:url.search ? key : "normal",title,url:'https://example.org/',source:'wrong'}]}});
        }
        return route.abort();
      });
      await page.goto('https://fixture.invalid/');
      const load = (id: string) => page.evaluate(id => (window as any).loadSourceFeed(id), id);
      const grid = page.locator('#sourceFeedGrid');
      const click = (label: string) => grid.getByRole('button',{name:label,exact:true}).first().click();
      const wait = (label: string) => grid.getByText(label,{exact:true}).first().waitFor();
      await load('gutenberg');
      await click('Import');
      await page.waitForFunction(() => document.querySelector('button')?.textContent !== 'Importing…');
      expect(await grid.locator('button').innerText()).toBe('Already in Library');
      await load('archive');
      for (const bookId of [null, undefined, 0, -1, 1.5, '7']) {
        result = {success:true,duplicate:false,bookId};
        await click(bookId === null ? 'Import' : 'Retry');
        await wait('Retry');
        expect(await grid.innerText()).toContain('Calibre');
      }
      for (stage of ['Download','EPUB Validation','Calibre','lost']) {
        await click('Retry');
        await wait('Retry');
        expect(await grid.innerText()).toContain(stage === 'lost' ? 'status unknown' : stage);
        expect(await grid.innerText()).not.toContain('private.invalid');
      }
      stage = 'mismatch'; await click('Retry'); await wait('Retry');
      expect(await grid.innerText()).toContain('Catalog mismatch');
      stage = ''; result = {success:true,duplicate:false,bookId:8};
      await click('Retry'); await wait('Imported');
      posts.length = 0;
      await load('openlibrary');
      await wait('Discovery Only · No direct EPUB');
      expect(await grid.locator('em').count()).toBe(0);
      await click('Find EPUB');
      await wait('Import');
      expect(feeds.sort()).toEqual(['archive:'+title,'gutenberg:'+title]);
      expect(posts).toEqual([]);
      expect(await grid.locator('button').count()).toBe(2);
      for (const i of [0,1]) await grid.locator('button').nth(i).click();
      await grid.getByText('Imported',{exact:true}).nth(1).waitFor();
      expect(posts.sort()).toEqual(['archive','gutenberg'].map(id => id + ':' + JSON.stringify({key})));
      unavailable = true;
      await load('openlibrary'); await click('Find EPUB'); await wait('Import');
      expect(await page.locator('#sourceFeedState').innerText()).toContain('archive');
      expect(await grid.locator('button').count()).toBe(1);
      feeds.length = 0;
      await page.evaluate('discoverSourcesState.sources.pop(); void 0');
      await load('openlibrary'); await click('Find EPUB'); await wait('Import');
      expect(feeds).toEqual(['gutenberg:' + title]);
      await page.evaluate('Promise.all([findSourceEpub("late"), loadSourceFeed("openlibrary")])');
      await wait('Find EPUB');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    } finally { await browser.close(); }
  }, 20000);
}
