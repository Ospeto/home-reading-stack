import { expect, it } from 'bun:test';

const raw = '_[Volume 20/44] Downloading EPUB..._\n*DanMachi - Vol 8.5 \\[Part 1\\] A\\_B\\* C <em>test</em>.epub*';
const plain = '[Volume 20/44] Downloading EPUB...\nDanMachi - Vol 8.5 [Part 1] A_B* C <em>test</em>.epub';
const targetUrl = 'https://lnori.com/series/1/example';
const volume = {phase:'volume',index:4,total:12,status:raw.replace('20/44','4/12'),data:{action:'downloading'},runId:'run',targetUrl};
const complete = {phase:'complete',data:{seriesTitle:'A_B*C',importedCount:12,totalCount:12}};

if (process.env.SOURCE_UI_BROWSER === '1') for (const width of [390,1280]) {
  for (const mode of ['Discover','stream','resume']) it(mode+' plain novel status '+width, async()=>{
    const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
    const browser = await chromium.launch({channel:'chrome'});
    try {
      const page = await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'});
      page.setDefaultTimeout(6000);
      const errors:string[] = [];
      page.on('pageerror',e=>errors.push(e.message));
      let polls=0, resume=false;
      const novel = {id:'dan',title:'DanMachi',source:'elscione',sourceUrls:{elscione:'https://server.elscione.com/dan'},volumeCount:20,missingVolumeCount:12};
      await page.route('**/*',route=>{
        const url = new URL(route.request().url()), path=url.pathname;
        if(url.hostname!=='fixture.invalid') return route.abort();
        if(path==='/') return route.fulfill({path:import.meta.dir+'/index.html',contentType:'text/html; charset=utf-8'});
        if(path==='/api/discover/progress/job') return route.fulfill({json:++polls===1 ? {phase:'volume',percent:45,statusText:raw} : {phase:'complete',summary:'*Finished 12/12*'}});
        if(path==='/api/discover/novel/dan') return route.fulfill({json:{novel}});
        if(path==='/api/lnori/ingest') {
          const manifest={phase:'manifest',total:12,status:'_Fetching A_B_C..._'};
          const inspecting={...volume,status:'_[Volume 4/12] Inspecting..._\n`A\\_B`'};
          return route.fulfill({contentType:'application/x-ndjson',body:[manifest,inspecting,volume,complete].map(v=>JSON.stringify(v)).join('\n')+'\n'});
        }
        if(path==='/api/lnori/progress' && resume) return route.fulfill({json:++polls<=2 ? {active:true,state:volume} : {active:false,state:{...complete,completedData:complete.data}}});
        return route.fulfill({json:path==='/api/books'||path==='/api/kosync/active'?[]:path==='/api/sources'?{sources:[{id:'elscione',label:'Elsci.one',kind:'novels'}]}:path==='/api/discover/feed'?{novels:[novel]}:{}});
      });
      await page.goto('https://fixture.invalid/');
      const text=(id:string)=>page.locator('#'+id).textContent();
      if(mode==='Discover') {
        await page.locator('#chip-discover').click();
        await page.locator('.discover-card').first().waitFor();
        await page.evaluate(async ({novel,raw})=>{
          saveStoredActiveDiscoverDownload('dan',{jobId:'job',percent:21,statusText:raw.replace('\n',' ')});
          await syncActiveDiscoverDownloads();
          renderDiscoverCards([novel]);
          populateDiscoverModal(novel);
          openModalAnimated('discoverModal',false);
        },{novel,raw});
        const statuses = async()=>Promise.all(['cardProgressText-dan','discoverModalProgressStatus'].map(text));
        const restored = await statuses();
        await page.waitForFunction(()=>document.getElementById('discoverModalProgressPct').textContent==='45%');
        if(process.env.SHOTS) await page.screenshot({path:process.env.SHOTS+'/novel-discover-'+width+'.png'});
        expect(await statuses()).toEqual([plain,plain]);
        expect(restored).toEqual([plain,plain].map(s=>s.replace('\n',' ')));
        expect(await text('cardProgressPct-dan')).toBe('45%');
        expect(await page.locator('#cardProgressText-dan em').count()).toBe(0);
        await page.waitForFunction(()=>document.getElementById('toastMessage').textContent.includes('Finished'));
        expect(await text('toastMessage')).toBe('Finished 12/12');
      } else {
        resume=mode==='resume';
        await page.evaluate(async ({targetUrl,resume})=>{
          window.seen=[];
          new MutationObserver(records=>{for(const r of records) if(r.target.id==='lnoriActiveStatusText') for(const node of r.addedNodes) window.seen.push(node.textContent)}).observe(document.body,{childList:true,subtree:true});
          await openLnoriModal(targetUrl);
          if(!resume) await handleLnoriIngest(null);
        },{targetUrl,resume});
        if(resume){
          await page.waitForFunction(()=>document.getElementById('lnoriActiveStatusText')?.textContent.includes('Downloading'));
          expect(await text('lnoriProgressCounter')).toBe('Volume 4 of 12 (25%)');
          if(process.env.SHOTS) await page.screenshot({path:process.env.SHOTS+'/direct-'+width+'.png'});
        }
        const seen=await page.evaluate(()=>window.seen);
        expect(seen).toContain(plain.replace('20/44','4/12'));
        if(resume) expect(seen.filter(s=>s.includes('Downloading')).length).toBe(2);
        else {
          expect(seen).toContain('Fetching A_B_C...');
          expect(seen).toContain('[Volume 4/12] Inspecting...\nA_B');
        }
        await page.waitForFunction(()=>document.getElementById('lnoriIngestStatus').textContent.includes('Successfully'));
        expect(await text('lnoriIngestStatus')).toContain('A_B*C');
      }
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  },15000);
}
