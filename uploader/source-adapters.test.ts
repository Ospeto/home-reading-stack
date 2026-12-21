import { describe, it, expect } from 'bun:test';
import { StandardEbooksAdapter } from './sources/standardebooks';
import { GutenbergAdapter } from './sources/gutenberg';
import { InternetArchiveAdapter } from './sources/archive';
import { OpenLibraryAdapter } from './sources/openlibrary';
import { publicUrl, sourceFetch } from './sources/helpers';

const response = (body: string) => new Response(body);
const json = (data: unknown) => response(JSON.stringify(data));
const cc = 'https://creativecommons.org/';
const licenseurl = cc + 'publicdomain/zero/1.0/';
const metadata = { identifier: 'open-book', title: 'Open Book', licenseurl, collection: ['opensource'], mediatype: 'texts' };
const file = { name: 'Book One.epub', format: 'EPUB' };

describe('public adapters', () => {
  it('uses search docs, trending works, contact, pacing and cache without lending actions', async () => {
    const sent: number[] = [];
    const adapter = OpenLibraryAdapter({ contact: 'ops@example.org', http: async (url, init) => {
      sent.push(performance.now());
      expect(new Headers(init?.headers).get('user-agent')).toContain('ops@example.org');
      if (url.includes('/trending/')) return json({ works: [{ key: '/works/OL2W', title: 'Trending' }] });
      expect(new URL(url).searchParams.get('q')).toBe('self help');
      return json({ docs: [{ key: '/works/OL1W', title: 'Đắc Nhân Tâm', author_name: ['Dale Carnegie'], cover_i: 123 }, { key: '/works/../evil', title: 'Bad' }] });
    } });
    const rows = await adapter.feed('self help');
    expect(rows).toEqual([{ key: '/works/OL1W', title: 'Đắc Nhân Tâm', author: 'Dale Carnegie', url: 'https://openlibrary.org/works/OL1W', cover: 'https://covers.openlibrary.org/b/id/123-M.jpg' }]);
    expect(await adapter.feed('self help')).toEqual(rows);
    expect((await adapter.feed(''))[0].key).toBe('/works/OL2W');
    expect(sent).toHaveLength(2);
    expect(sent[1] - sent[0]).toBeGreaterThanOrEqual(995);
    expect(adapter.resolve).toBeUndefined();
  });

  it('paces an Open Library redirect as another request', async () => {
    const sent: number[] = [];
    const adapter = OpenLibraryAdapter({ http: async () => {
      sent.push(performance.now());
      if (sent.length === 1) return new Response('', { status: 302, headers: { location: '/trending/day.json' } });
      return json({ works: [] });
    } });
    await adapter.feed('');
    expect(sent[1] - sent[0]).toBeGreaterThanOrEqual(995);
  });

  it('filters Archive results by explicit rights, format, collections and restriction flags', async () => {
    const row = { ...metadata, format: ['EPUB'] };
    const bad = [{ private: true }, { access_restricted_item: true }, { 'access-restricted': '1' }, { is_dark: true }, { collection: 'printdisabled' }, { licenseurl: undefined }, { rights: cc + 'licenses/by-nc/4.0/' }, { format: ['PDF'] }, { identifier: '../bad' }];
    const adapter = InternetArchiveAdapter({ http: async url => {
      const q = new URL(url).searchParams.get('q');
      for (const term of ['format:EPUB', '-access-restricted-item:*', '-access-restricted:*', '-is_dark:*', 'licenseurl:', licenseurl]) expect(q).toContain(term);
      expect(new URL(url).searchParams.getAll('fl[]')).toContain('format');
      return json({ response: { docs: [row, ...bad.map((v,i) => ({ ...row, identifier: 'bad-' + i, ...v }))] } });
    } });
    expect((await adapter.feed('open')).map(b => b.key)).toEqual(['open-book']);
  });

  it('rechecks current Archive metadata and resolves only safe public filenames from the same item', async () => {
    let current: unknown;
    let calls = 0;
    const adapter = InternetArchiveAdapter({ http: async url => {
      calls++;
      expect(url).toBe('https://archive.org/metadata/open-book');
      return json(current);
    } });
    for (const id of ['../bad', 'https://evil.test/book.epub', 'a/b']) await expect(adapter.resolve(id)).rejects.toThrow();
    expect(calls).toBe(0);
    for (const path of ['publicdomain/zero/1.0/', 'publicdomain/mark/1.0/', 'licenses/by/4.0/', 'licenses/by-sa/4.0/']) {
      current = { metadata: { ...metadata, licenseurl: cc + path }, files: [{ ...file, name: 'hidden.epub', private: 'true' }, file] };
      expect(await adapter.resolve('open-book')).toBe('https://archive.org/download/open-book/Book%20One.epub');
    }
    for (const patch of [{ identifier: 'other' }, { licenseurl: '' }, { licenseurl: cc+'licenses/by-nc/4.0/' }, { licenseurl: licenseurl+'extra' }, { rights: 'All rights reserved' }, { collection: ['inlibrary'] }, { 'access-restricted-item': true }, { private: 'yes' }]) {
      current = { metadata: { ...metadata, ...patch }, files: [file] };
      await expect(adapter.resolve('open-book')).rejects.toThrow();
    }
    for (const files of [[], [{ ...file, private: true }], [{ ...file, name: '../bad.epub' }], [{ ...file, format: 'PDF' }], [{ ...file, accessRestricted: true }]]) {
      current = { metadata, files };
      await expect(adapter.resolve('open-book')).rejects.toThrow();
    }
    current = { metadata, files: [file], is_dark: true };
    await expect(adapter.resolve('open-book')).rejects.toThrow();
  });

  it('reads public Standard Ebooks pages including translators and follows only declared downloads', async () => {
    const key = 'ebooks/author/title/translator';
    const adapter = StandardEbooksAdapter({ http: async url => {
      expect(url.startsWith('https://standardebooks.org/ebooks')).toBe(true);
      if (url.endsWith('.epub')) return response('<meta http-equiv="refresh" content="0; url=/' + key + '/downloads/title.epub?download-token=fixture" />');
      return response(url.endsWith(key) ? '<a href="https://evil.test/x.epub">bad</a><a href="/'+key+'/downloads/title.epub">download</a>' : '<a href="/'+key+'">Title &amp; More</a>');
    } });
    expect((await adapter.feed('title'))[0]).toMatchObject({ key, title: 'Title & More' });
    expect(await adapter.resolve(key)).toBe('https://standardebooks.org/'+key+'/downloads/title.epub?download-token=fixture');
    await expect(adapter.resolve('https://evil.test/book.epub')).rejects.toThrow();
  });

  it('rejects foreign Standard refresh destinations', async () => {
    const adapter = StandardEbooksAdapter({ http: async url => response(url.endsWith('.epub')
      ? '<meta http-equiv="refresh" content="0; url=https://evil.test/book.epub" />'
      : '<a href="/ebooks/a/b/downloads/book.epub">Download</a>') });
    await expect(adapter.resolve('ebooks/a/b')).rejects.toThrow();
  });

  it('uses Gutenberg OPDS search and same-book declared EPUB without leaking EPUB as cover', async () => {
    const requested: string[] = [];
    const link = (path: string) => '<link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="https://www.gutenberg.org/'+path+'"/>';
    const adapter = GutenbergAdapter({ http: async url => {
      requested.push(url);
      const detail = url.endsWith('1342.opds');
      return response('<feed><entry><id>'+(detail ? 'urn:gutenberg:1342:3' : 'https://www.gutenberg.org/ebooks/1342.opds')+'</id><title>Pride</title><content type="text">Jane Austen</content>'+ (detail ? link('cache/epub/12/pg12.epub')+link('ebooks/1342.epub3.images') : '') + '</entry></feed>');
    } });
    const rows = await adapter.feed('pride');
    expect(rows[0]).toMatchObject({ key: '1342', author: 'Jane Austen' });
    expect(rows[0].cover).toBeUndefined();
    expect(await adapter.feed('pride')).toEqual(rows);
    expect(new URL(requested[0]).searchParams.get('query')).toBe('pride');
    expect(await adapter.resolve('1342')).toBe('https://www.gutenberg.org/ebooks/1342.epub3.images');
    expect(requested).toHaveLength(2);
    await expect(adapter.resolve('../1342')).rejects.toThrow();
  });

  it('rejects foreign redirects, insecure URLs, malformed data and oversized bodies', async () => {
    const allowedHosts = ['standardebooks.org'];
    for (const url of ['http://standardebooks.org/', 'https://evil.test/', 'https://127.0.0.1/']) expect(publicUrl(url, allowedHosts)).toBeUndefined();
    await expect(sourceFetch('https://standardebooks.org/', { allowedHosts }, async () => new Response('', { status: 302, headers: { location: 'https://evil.test/' } }))).rejects.toThrow();
    await expect(sourceFetch('https://standardebooks.org/', { allowedHosts, maxBytes: 10 }, async () => response('x'.repeat(11)))).rejects.toThrow('too large');
    await expect(InternetArchiveAdapter({ http: async () => json({}) }).feed('')).rejects.toThrow();
    await expect(OpenLibraryAdapter({ http: async () => json({ works: [] }) }).feed('query')).rejects.toThrow();
  });
});
