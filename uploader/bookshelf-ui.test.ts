import { expect, it } from 'bun:test';

if (process.env.SOURCE_UI_BROWSER === '1') for (const width of [390,1280,320,768]) {
  it('full bookshelf and Discover at ' + width, async () => {
    const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
    const browser = await chromium.launch({ channel: 'chrome' });
    try {
      const page = await browser.newPage({ viewport:{width,height:844}, serviceWorkers:'block' });
      page.setDefaultTimeout(2500);
      const errors: string[] = [], requests: string[] = [];
      page.on('pageerror', e => { errors.push(e.message); console.error(e.stack); });
      const textPosts: unknown[] = [];
      const books = ['The Odyssey','Pride and Prejudice','The Wind in the Willows','စာအုပ်စင်','The Secret Garden','Emma','Walden','The Waves'].map((title,i) => ({ id:i+1,title,authors:['Homer','Jane Austen','Kenneth Grahame','စာရေးသူ','Frances Burnett','Jane Austen','Henry Thoreau','Virginia Woolf'][i],formats:['EPUB'],tags:[],cover:false }));
      let progress = [1,2,3,4,5,6,99].map((bookId,i)=>({bookId,percentage:i===5 ? .99 : .38,timestamp:i+1}));
      progress.push({bookId:5,percentage:1,timestamp:10});
      const sources = ['elscione','lnori','standardebooks','gutenberg','openlibrary','archive'].map((id,i)=>({id,label:['Elsci.one','Lnori','Standard Ebooks','Project Gutenberg','Open Library','Internet Archive'][i],kind:i<2?'novels':i===4?'discovery':'epub'}));
      let partial = true, offline = false, importStatus = 200;
      await page.route('**/*', route => {
        const req = route.request(), u = new URL(req.url()), p = u.pathname;
        if(u.hostname !== 'fixture.invalid') return route.abort();
        if(p === '/') return route.fulfill({path:import.meta.dir+'/index.html',contentType:'text/html; charset=utf-8'});
        requests.push(p+u.search);
        if(p === '/api/sources/archive/feed' && partial) return route.fulfill({status:503});
        if(p==='/api/ingest-text') {
          textPosts.push(req.postDataJSON());
          return route.fulfill({json:{success:true,title:'Notes',bookId:10}});
        }
        if(p==='/api/library/facets') return route.fulfill({json:{authors:[],tags:[],series:[],formats:[]}});
        if(offline && (p === '/api/books' || p.endsWith('/feed'))) return route.abort();
        if(p.endsWith('/import') && importStatus !== 200) return route.fulfill({status:importStatus,headers:{'Retry-After':'30'},body:''});
        if(p.endsWith('/import')) return route.fulfill({json:{ok:true,result:{success:true,duplicate:false,bookId:12}}});
        const items = books.map(b=>({title:b.title,author:b.authors,key:String(b.id),url:'https://example.org/'}));
        const json = p === '/api/books' ? books : p === '/api/kosync/active' ? progress : p === '/api/sources' ? {sources} : p === '/api/discover/feed' ? {items:[]} : p.endsWith('/feed') ? {items} : {};
        return route.fulfill({json});
      });
      const el = (s:string) => page.locator(s);
      const shot = async (name:string) => {
        if(process.env.SHOTS && [390,1280].includes(width)) await page.screenshot({path:process.env.SHOTS+'/'+name+'-'+width+'.png',animations:'disabled'});
      };
      const cols = (s:string) => el(s).evaluate(e=>getComputedStyle(e).gridTemplateColumns.split(' ').length);
      await page.goto('https://fixture.invalid/');
      await el('#libraryGridView .book-card').first().waitFor();
      await shot(process.env.BEFORE?'before':'shelf');
      expect(errors).toEqual([]);
      expect(await el('#quickLinkBtn,#articleUrlInput').count()).toBe(0);
      expect(await cols('#libraryGridView')).toBe(width===320?2:width===390?3:width===768?4:6);
      expect(await el('#continueShelf').innerText()).toContain('စာအုပ်စင်');
      await el('#continueNext').click();
      expect(await el('#continueShelf').innerText()).toContain('The Wind');
      await el('#continueOpen').click(); await el('#bookDetailModal').waitFor();
      await page.evaluate('closeBookDetailModal()');
      progress=progress.slice(0,1); await page.evaluate('loadKosync()');
      expect(await el('#continueNext').isVisible()).toBe(false);
      progress=[]; await page.evaluate('loadKosync()');
      expect(await el('#continueShelf').isVisible()).toBe(false);
      await el('#shelfMore summary').click(); await el('#storageBtn').waitFor(); await el('#shelfMore summary').click();
      await el('#shelfAdd').click(); await el('#addMarkdown').click(); await el('#textIngestContentInput').fill('# sample');
      await el('#textIngestTitleInput').fill('Notes'); await el('#textIngestBtn').click();
      await el('#textIngestStatus').getByText('Text Ingested Successfully').waitFor();
      expect(textPosts).toEqual([{title:'Notes',author:'',content:'# sample'}]);
      await page.evaluate('closeTextModal()');
      if (width<768) await el('#shelfSearch').click();
      await el('#searchInputDesktop').fill('not-on-the-shelf');
      await el('#libraryGridView').getByText('Clear filters').click();
      expect(await el('#libraryGridView .book-card').count()).toBe(8);
      await el('#capsuleFilterBtn').click(); await el('#chip-series').waitFor();
      await el('#tableBtn').click(); await el('#libraryTableView').waitFor();
      await el('#gridBtn').click(); await page.evaluate('closeFilterDrawer()');
      await el('#chip-discover').click(); await el('#sourceFeedGrid button').first().waitFor();
      expect(requests.filter(s=>s.includes('/feed'))).toEqual(['/api/sources/standardebooks/feed']);
      await shot('discover');
      expect(await cols('#sourceFeedGrid')).toBe(width<768?2:width===768?4:5);
      expect(await el('#discoverSourceControls button').count()).toBe(6);
      expect(await cols('#discoverSourceControls')).toBe(width===1280?6:width===768?3:2);
      expect(await el('#discoverSourceControls button').evaluateAll(buttons=>buttons.every(b=>b.clientHeight>=46))).toBe(true);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await el('#discoverSearchInput').fill('Odyssey'); await el('#discoverSource-openlibrary').click();
      await el('#sourceFeedGrid').getByText('Find EPUB').first().click();
      await el('#sourceFeedState button').click({trial:true}); partial=false;
      await el('#sourceFeedState button').click(); await el('#sourceFeedGrid button').nth(8).waitFor();
      expect(requests.filter(s=>s.includes('gutenberg/feed')).length).toBe(1);
      expect(requests).toContain('/api/sources/openlibrary/feed?q=Odyssey');
      await el('#sourceFeedGrid button').nth(8).click(); await el('#sourceFeedGrid').getByText('Imported').waitFor();
      expect(requests).toContain('/api/sources/archive/import');
      importStatus=429;
      await el('#sourceFeedGrid button').first().click();
      await el('#sourceFeedGrid').getByText(/Retry in 30/).waitFor();
      expect(await el('#sourceFeedGrid button').first().isDisabled()).toBe(true);
      importStatus=401;
      await el('#sourceFeedGrid button').nth(1).click();
      await el('#sourceFeedGrid').getByText('Reconnect',{exact:true}).waitFor();
      offline=true;
      await page.evaluate('loadBooks()');
      expect(await el('#libraryNotice').textContent()).toContain('Cached');
      await el('#discoverSource-openlibrary').click();
      await el('#sourceFeedState').getByText(/Cached/).waitFor();
      offline=false;
      await el('#discoverSource-lnori').click(); await el('#discoverTabTrending').waitFor();
      await el('#shelfHome').click(); await el('#libraryGridView').waitFor();
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 30000);
}
