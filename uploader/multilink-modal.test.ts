import { expect, it } from 'bun:test';

const html = await Bun.file(import.meta.dir + '/index.html').text();

it('removes web and batch URL entry without intercepting pasted links', () => {
  for (const marker of ['quickLinkBtn','articleUrlInput','articleUrlsTextarea','openUrlModal','handleUrlIngest',"window.addEventListener('paste'"]) expect(html).not.toContain(marker);
});

it('Add keeps text, Markdown, file and novel intake', () => {
  expect(html).toContain('id="addMarkdown"');
  expect(html).toContain('onsubmit="handleTextIngest(event)"');
  expect(html).toContain("fetch('/api/ingest-text'");
  expect(html).toContain('JSON.stringify({ title, author, content })');
  expect(html).toContain('openLnoriModal()');
  expect(html).toContain('openUploadModal()');
});
