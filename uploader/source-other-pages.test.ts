import {expect,it} from 'bun:test';
import {StandardEbooksAdapter} from './sources/standardebooks';
import {OpenLibraryAdapter} from './sources/openlibrary';

it('Standard preserves native page boundaries and validates next links',async()=>{
  const calls:string[]=[];
  const source=StandardEbooksAdapter({http:async url=>{
    const params=new URL(url).searchParams;
    const q=params.get('query')||'', page=params.get('page')||'1';
    calls.push(q+':'+page);
    const next=q==='bad'?'https://example.org/ebooks?page=2&query=bad':q==='jump'?'/ebooks?page=4&query=jump':'/ebooks?page=2'+(q?'&amp;query='+encodeURIComponent(q):'');
    return new Response('<a href="/ebooks/author/title-'+page+'">Book</a>'+(page==='1'?'<a href="'+next+'" rel="next">Next</a>':''));
  }});
  for(const q of ['', 'two words']) {
    const first=await source.feedPage(q,1);
    expect(first.nextPage).toBe(2);
    expect(await source.feed(' '+q+' ')).toEqual(first.items);
    const second=await source.feedPage(q,2);
    expect(second.items.map(i=>i.key)).toEqual(['ebooks/author/title-2']);
    expect(second.nextPage).toBeNull();
  }
  expect(calls).toEqual([':1',':2','two words:1','two words:2']);
  for (const q of ['bad','jump']) expect((await source.feedPage(q,1)).nextPage).toBeNull();
});

it('keeps the coauthored Standard Ebooks entry from the second love search page',async()=>{
  const key='ebooks/william-wordsworth_samuel-taylor-coleridge/lyrical-ballads';
  const source=StandardEbooksAdapter({http:async()=>new Response('<a href="/'+key+'">Lyrical Ballads</a>')});
  const page=await source.feedPage('love',2);
  expect(page.items.map(item=>item.key)).toEqual([key]);
  expect(page.items[0].author).toBe('william wordsworth, samuel taylor coleridge');
});

it('Standard never truncates an oversized native listing',async()=>{
  const source=StandardEbooksAdapter({http:async()=>new Response(Array.from({length:25},(_,i)=>'<a href="/ebooks/a/b-'+i+'">Title</a>').join(''))});
  await expect(source.feedPage('',1)).rejects.toThrow(/limit/);
});

const work=(n:number)=>({key:'/works/OL'+n+'W',title:'Work '+n});
it('Open Library search uses upstream start and total before filtering',async()=>{
  const calls:number[]=[];
  const source=OpenLibraryAdapter({http:async url=>{
    const params=new URL(url).searchParams;
    expect(params.get('q')).toBe('two words');
    expect(params.get('limit')).toBe('8');
    const page=Number(params.get('page')||1); calls.push(page);
    return Response.json({start:8*(page-1),numFound:9,docs:page===1?[work(1),...Array(7).fill({})]:[work(9)]});
  }});
  const first=await source.feedPage('two words',1);
  expect(first.items).toHaveLength(1);
  expect(first.nextPage).toBe(2);
  expect(await source.feed(' two words ')).toEqual(first.items);
  const last=await source.feedPage('two words',2);
  expect(last.nextPage).toBeNull();
  expect(last.items[0].key).toBe('/works/OL9W');
  expect(calls).toEqual([1,2]);
  expect(source.resolve).toBeUndefined();
});

it('Open Library trending validates the next native page once even after filtering',async()=>{
  const calls:number[]=[];
  const source=OpenLibraryAdapter({http:async url=>{
    const page=Number(new URL(url).searchParams.get('page')||1); calls.push(page);
    return Response.json({works:page===1?[{},...Array.from({length:19},(_,i)=>work(i+2))]:page===2?[work(21)]:[]});
  }});
  const first=await source.feedPage('',1);
  expect(first.items).toHaveLength(19);
  expect(first.nextPage).toBe(2);
  const second=await source.feedPage('',2);
  expect(second.items[0].key).toBe('/works/OL21W');
  expect(second.nextPage).toBeNull();
  expect(calls).toEqual([1,2]);
},8000);
