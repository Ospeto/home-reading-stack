import {expect,it} from 'bun:test';

const series = {title:'The Apothecary Diaries',source:'lnori',url:'https://lnori.com/series/1/example',volume:14,missing:[3,4,12.5,14],newVolumes:[14],updatedAt:null};
const other = {title:'Classroom of the Elite · Year 2',source:'elscione',url:'https://server.elscione.com/example',volume:9.5,missing:[],newVolumes:[],updatedAt:1700000000000};
const sample = {items:[series,other],tracked:[series],checkedAt:1700100000000,staleSources:[],alertsEnabled:false};

if(process.env.SOURCE_UI_BROWSER==='1') for(const width of [390,1280]) {
  it('Latest Updates is independent of catalog search and pagination '+width,async()=>{
    const {chromium}=await import(process.env.PLAYWRIGHT_PATH||'playwright');
    const browser=await chromium.launch({channel:'chrome'});
    try {
      const page=await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'});
      page.setDefaultTimeout(3500);
      const errors:string[]=[], writes:string[]=[], feeds:URL[]=[];
      page.on('pageerror',e=>errors.push(e.message));
      let release!:()=>void, finish!:()=>void;
      const initial=new Promise<void>(r=>release=r), manual=new Promise<void>(r=>finish=r);
      let checks=0, enabled=['standardebooks','lnori','elscione'];
      await page.route('**/*',async route=>{
        const req=route.request(),u=new URL(req.url()),p=u.pathname;
        if(u.hostname!=='fixture.invalid')return route.abort();
        if(req.method()!=='GET') writes.push(req.method()+' '+p);
        if(p==='/')return route.fulfill({path:import.meta.dir+'/index.html',contentType:'text/html; charset=utf-8'});
        if(p==='/api/sources')return route.fulfill({json:{sources:enabled.map(id=>({id,label:id,kind:id==='standardebooks'?'epub':'novels'}))}});
        if(p==='/api/discover/latest'){
          if(++checks===1) await initial;
          return route.fulfill({json:{...sample,items:[],tracked:[],checkedAt:null}});
        }
        if(p==='/api/discover/latest/refresh'){
          if(writes.length===1){await manual;return route.fulfill({json:sample})}
          if(writes.length===2)return route.fulfill({json:{...sample,staleSources:['lnori'],items:[{...other,volume:10}],tracked:[],alertsEnabled:true}});
          if(writes.length===3)return route.fulfill({status:503,body:'private upstream detail'});
          return route.fulfill({json:{...sample,items:[{...series,title:'A <b>literal</b> title'}],tracked:[]}});
        }
        if(p.endsWith('/feed')){
          feeds.push(u);
          const key=u.searchParams.get('page')||'1';
          return route.fulfill({json:p==='/api/discover/feed'?{novels:[]}:{items:[{key,title:'Catalog '+key,url:'https://example.org/'+key}],nextPage:key==='1'?2:null}});
        }
        return route.fulfill({json:p==='/api/books'||p==='/api/kosync/active'?[]:{}});
      });
      const el=s=>page.locator(s), latest=el('#latestUpdates'), refresh=latest.getByRole('button',{name:'Refresh',exact:true});
      const shot=async name=>{if(process.env.SHOTS)await page.screenshot({path:process.env.SHOTS+'/'+name+'-'+width+'.png',animations:'disabled'})};
      await page.goto('https://fixture.invalid/');await el('#chip-discover').click();
      await el('#sourceLoadMore').waitFor();
      expect(await latest.isVisible()).toBe(true);
      expect(checks).toBe(1);
      const searched=page.waitForResponse(r=>r.url().includes('q=olive'));
      await el('#discoverSearchInput').fill('olive');
      await searched;
      await el('#sourceLoadMore').click();await el('#sourceFeedGrid').getByText('Catalog 2').waitFor();
      await refresh.evaluate(b=>{b.click();b.click()});
      await page.waitForFunction(()=>document.getElementById('latestRefresh').disabled);
      finish();await latest.getByText(/The Apothecary/).first().waitFor();
      const late=page.waitForResponse(r=>r.url().endsWith('/latest'));release();await late;
      await latest.locator('summary').click();
      const content=await latest.innerText();
      for(const text of ['Latest Updates','Lnori','Elsci.one','Year 2','Vol 9.5','New · Vol 14','Older gaps · Vols 3-4, 12.5','Last checked','Alerts off'])expect(content).toContain(text);
      const published=await page.evaluate(()=>new Date(1700000000000).toLocaleDateString());
      expect(content).toContain('Elsci.one · Vol 9.5 · '+published);
      expect(content).not.toContain('Lnori · Vol 14 ·');
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.evaluate(()=>scrollTo(0,0));await shot('latest');
      await refresh.click();await latest.getByText(/Lnori.*stale/i).first().waitFor();
      expect(await latest.innerText()).toContain('Vol 10');
      expect(await latest.innerText()).toContain('Alerts on');
      expect(await latest.innerText()).toContain('Older gaps');
      await refresh.click();await latest.getByText(/could not refresh/i).waitFor();
      expect(await latest.innerText()).toContain('Vol 10');
      expect(await latest.innerText()).toContain('Lnori · stale');
      expect(await latest.innerText()).not.toContain('private upstream');
      expect(await el('#discoverSearchInput').inputValue()).toBe('olive');
      expect(await el('#sourceFeedGrid h3').count()).toBe(2);
      expect(feeds).toHaveLength(3);
      await shot('stale');
      const routed=page.waitForResponse(r=>r.url().includes('/api/discover/feed?'));
      await refresh.click();await latest.getByText('A <b>literal</b> title',{exact:true}).click();
      await routed;
      await page.waitForFunction(()=>document.getElementById('discoverSource-lnori').getAttribute('aria-pressed')==='true');
      expect(feeds.at(-1)?.searchParams.get('q')).toBe('A <b>literal</b> title');
      expect(feeds.at(-1)?.searchParams.get('source')).toBe('lnori');
      expect(writes).toEqual(Array(4).fill('POST /api/discover/latest/refresh'));
      await page.reload();await el('#chip-discover').click();await latest.getByText(/No verified updates/).waitFor();
      enabled=['standardebooks'];await page.reload();await el('#chip-discover').click();await el('#sourceLoadMore').waitFor();
      expect(await latest.isVisible()).toBe(false);
      expect(checks).toBe(2);
      expect(errors).toEqual([]);
    }finally{await browser.close()}
  },30000);
}
