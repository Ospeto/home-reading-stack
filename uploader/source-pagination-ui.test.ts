import {expect,it} from 'bun:test';

const covers = {
  gutenberg:'https://www.gutenberg.org/cache/epub/1342/pg1342.cover.medium.jpg',
  archive:'https://archive.org/services/img/the-summer-i-turned-pretty-all-book',
};
const live = process.env.SOURCE_PUBLIC_COVERS === '1';
if (process.env.SOURCE_UI_BROWSER === '1') for (const width of [390,1280]) {
  it('catalog continuation and jackets '+width, async()=>{
    const {chromium}=await import(process.env.PLAYWRIGHT_PATH || 'playwright');
    const browser=await chromium.launch({channel:'chrome'});
    try {
      const page=await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'});
      page.setDefaultTimeout(5000);
      const calls:string[]=[], errors:string[]=[];
      page.on('pageerror',e=>errors.push(e.message));
      const sources=['gutenberg','archive','openlibrary'].map(id=>({id,label:id,kind:id==='openlibrary'?'discovery':'epub'}));
      let release:()=>void;
      const held=new Promise<void>(resolve=>release=resolve);
      await page.route('**/*',async route=>{
        const req=route.request(), u=new URL(req.url()), p=u.pathname;
        if(live && req.method()==='GET' && Object.values(covers).includes(req.url())) {
          const response=await route.fetch({maxRedirects:0,timeout:15000});
          if(response.status()!==200) {errors.push('cover '+response.status());return route.abort()}
          return route.fulfill({response});
        }
        if(u.hostname!=='fixture.invalid') return route.abort();
        if(p==='/') return route.fulfill({path:import.meta.dir+'/index.html',contentType:'text/html; charset=utf-8'});
        if(p.endsWith('/feed')) {
          const id=p.split('/')[3], q=u.searchParams.get('q')||'', n=Number(u.searchParams.get('page')||1);
          const tag=[id,q,n].join(':'); calls.push(tag);
          if(tag==='gutenberg::2' && calls.filter(c=>c===tag).length===1) return route.fulfill({status:429,headers:{'Retry-After':'2'}});
          if(tag==='gutenberg:held:2') await held;
          const keys = n===1 ? (q==='empty'?[]:['a','b','c','d','e','f'])
            : q==='red blue' && n===2 ? [] : ['a','g','g'];
          const items=keys.map(key=>({key,title:id+' '+(q||'browse')+' '+key,url:'https://example.org/'+key,author:'Fixture',cover:live && key==='a' && n===1 && (tag==='gutenberg::1' || tag==='archive:held:1') ? covers[id] : undefined}));
          return route.fulfill({json:{items,nextPage:n===1?2:q==='red blue' && n===2?3:null}});
        }
        return route.fulfill({json:p==='/api/sources'?{sources}:p==='/api/books'||p==='/api/kosync/active'?[]:{}});
      });
      await page.goto('https://fixture.invalid/');
      const el=s=>page.locator(s), grid=el('#sourceFeedGrid'),more=el('#sourceLoadMore');
      const wait=title=>grid.getByText(title,{exact:true}).first().waitFor();
      const search=async q=>{await el('#discoverSearchInput').fill(q);await wait('gutenberg '+q+' a')};
      const jacket=async id=>{
        const img=grid.locator('img').first();
        const info=await img.evaluate(async image=>{await image.decode();return {currentSrc:image.currentSrc,w:image.naturalWidth,h:image.naturalHeight}});
        if(live){
          console.log(JSON.stringify({width,id,...info}));
          expect(info.currentSrc).toBe(covers[id]);
          expect(info.w*info.h).toBeGreaterThan(0);
          if(process.env.SHOTS) await page.screenshot({path:process.env.SHOTS+'/'+id+'-'+width+'.png',animations:'disabled'});
        } else expect(info.currentSrc.startsWith('data:image/svg+xml')).toBe(true);
      };
      await el('#chip-discover').click(); await wait('gutenberg browse a');
      await jacket('gutenberg');
      expect(await page.getByRole('button',{name:'Load More',exact:true}).count()).toBe(1);
      expect((await more.boundingBox()).height).toBeGreaterThanOrEqual(48);
      const original=await grid.locator('button').first().elementHandle();
      await original.evaluate(button=>{button.textContent='Imported';button.disabled=true});
      await more.scrollIntoViewIfNeeded();
      const before=await page.evaluate(()=>scrollY);
      if(process.env.SHOTS) await page.screenshot({path:process.env.SHOTS+'/more-'+width+'.png'});
      await more.evaluate(button=>{button.click();button.click()});
      await more.getByText(/Retry in/).waitFor();
      expect(await more.isDisabled()).toBe(true);
      expect(calls.filter(c=>c==='gutenberg::2')).toHaveLength(1);
      expect(await grid.locator('h3').count()).toBe(6);
      await more.click(); await wait('gutenberg browse g');
      expect(calls.filter(c=>c==='gutenberg::2')).toHaveLength(2);
      expect(await grid.locator('h3').count()).toBe(7);
      expect(await original.evaluate(b=>b.isConnected && b.disabled && b.textContent==='Imported')).toBe(true);
      expect(await page.evaluate(()=>scrollY)).toBe(before);
      expect(await more.isVisible()).toBe(false);
      await search('red blue'); await more.click(); await more.click(); await wait('gutenberg red blue g');
      expect(calls).toContain('gutenberg:red blue:3');
      expect(calls).toContain('gutenberg:red blue:2');
      await el('#discoverSearchInput').fill('empty'); await grid.getByText(/No results/).waitFor();
      await more.click(); await wait('gutenberg empty g');
      expect(await grid.locator('h3').count()).toBe(2);
      await search('held');
      const pending=page.waitForRequest(r=>r.url().includes('page=2'));
      await more.click();await pending;
      await el('#discoverSource-archive').click();await wait('archive held a');
      const late=page.waitForResponse(r=>r.url().includes('page=2'));
      release();await late;await jacket('archive');
      expect(await grid.innerText()).not.toContain('gutenberg held g');
      await el('#discoverSource-openlibrary').click();await wait('openlibrary held a');
      await grid.getByText('Find EPUB').first().click();await wait('archive openlibrary held a a');
      expect(await more.isVisible()).toBe(false);
      expect(errors).toEqual([]);
    } finally {await browser.close()}
  },60000);
}
