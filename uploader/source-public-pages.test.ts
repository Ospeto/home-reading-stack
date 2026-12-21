import { expect, test } from 'bun:test';
import { GutenbergAdapter } from './sources/gutenberg';
import { InternetArchiveAdapter } from './sources/archive';

test('Gutenberg counts book positions before title filtering and carries book 25 past search navigation', async () => {
  const starts: number[] = [];
  const source = GutenbergAdapter({ http: async url => {
    const params = new URL(url).searchParams;
    expect(params.get('query')).toBe('a & b');
    const start = Number(params.get('start_index') || 1);
    starts.push(start);
    const rows = Array.from({ length: start === 1 ? 25 : 24 }, (_, i) => start + i);
    return new Response('<feed><entry><id>/ebooks/authors/search.opds/</id><title>Authors</title></entry>' +
      rows.map(id => '<entry><id>/ebooks/' + (id === 4 ? 'bad' : id) + '.opds</id><title>' + (id === 3 ? '' : id) + '</title></entry>').join('') + '</feed>');
  }});
  const first = await source.feedPage(' a & b ', 1);
  expect(first.nextPage).toBe(2);
  expect(first.items[0].cover).toBe('https://www.gutenberg.org/cache/epub/1/pg1.cover.medium.jpg');
  expect(first.items).toHaveLength(22);
  const second = await source.feedPage('a & b', 2);
  expect(second.nextPage).toBeNull();
  expect([...first.items, ...second.items].map(b => b.key)).toEqual(Array.from({ length: 48 }, (_, i) => String(i+1)).filter(k => k !== '3' && k !== '4'));
  expect((await source.feed('a & b')).map(b => b.key)).toEqual(first.items.map(b => b.key));
  expect(starts).toEqual([1, 25]);
});

test('Archive uses raw totals across a fully restricted page, preserves query and stops on last row', async () => {
  const pages: string[] = [];
  const source = InternetArchiveAdapter({ http: async url => {
    const params = new URL(url).searchParams;
    expect(params.get('rows')).toBe('24');
    expect(params.get('q')).toContain('title:"history"');
    const page = params.get('page')!;
    pages.push(page);
    const docs = Array.from({ length: page === '1' ? 24 : 1 }, (_, i) => ({ identifier: 'id-' + page + '-' + i,
      mediatype: 'texts', title: 'History', format: ['EPUB'], private: page === '1',
      licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/' }));
    return Response.json({ response: { numFound: 25, start: page === '1' ? 0 : 24, docs } });
  }});
  expect(await source.feedPage(' history ', 1)).toEqual({ items: [], nextPage: 2 });
  const second = await source.feedPage('history', 2);
  expect(second.nextPage).toBeNull();
  expect(second.items.map(b => b.cover)).toEqual(['https://archive.org/services/img/id-2-0']);
  expect(await source.feed('history')).toEqual([]);
  expect(pages).toEqual(['1','2']);
});
