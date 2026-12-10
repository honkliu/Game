import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { expect, it, vi } from 'vitest';

const root = resolve(process.cwd(), '..', '..', '..', 'MoonShot', 'Service', 'web');
const html = readFileSync(resolve(root, 'index.html'), 'utf8');
const script = readFileSync(resolve(root, 'app.js'), 'utf8');
function portal(markdown = true, search = '', initialRecord?: unknown) {
  const page = new DOMParser().parseFromString(html, 'text/html');
  const body = (record: unknown, contentType = 'application/json') => ({
    kind: contentType === 'application/json' ? 'memory' : 'file', content_type: contentType + '; charset=utf-8',
    content: contentType !== 'application/json' && typeof record === 'string' ? record : JSON.stringify(record, null, 2),
  });
  let response = body(initialRecord ?? null);
  const scope = {
    document: page, window: { addEventListener() {} }, location: { search }, URLSearchParams, NodeFilter,
    history: { replaceState: vi.fn() },
    fetch: vi.fn(async (_url: string) => ({ ok: true, json: async () => response })),
    marked: markdown ? marked : undefined,
    DOMPurify: markdown ? DOMPurify(window) : undefined,
    renderDocument: undefined as ((preview: ReturnType<typeof body>) => void) | undefined,
    showDocument: undefined as ((hit: { document_id: string; source: string; format: string }) => Promise<void>) | undefined,
  };
  runInNewContext(script, scope);
  return {
    page, fetch: scope.fetch, replaceState: scope.history.replaceState,
    json: page.querySelector<HTMLAnchorElement>('#record-json')!,
    md: page.querySelector<HTMLAnchorElement>('#record-md')!,
    content: page.querySelector('#document-content')!,
    render: (record: unknown) => scope.renderDocument!(body(record)),
    async open(record: unknown, selectedFormat = 'md', contentType = 'application/json') {
      response = body(record, contentType);
      await scope.showDocument!({ document_id: '42', source: 'memory:original +/revision', format: selectedFormat });
    },
  };
}

it('renders Markdown in arbitrary nested properties and arrays without known field names or kinds', () => {
  const view = portal();
  view.render({ category: 'custom', payload: [{ prose: '# Article\n\n**Formatted**\n\n| Part | Status |\n|---|---|\n| Page | Saved |' }], other: [false, null, 42] });
  expect(view.content.querySelector('h1')?.textContent).toBe('Article');
  expect(view.content.querySelector('strong')?.textContent).toBe('Formatted');
  expect(view.content.querySelector('table td')?.textContent).toBe('Page');
  expect([...view.content.querySelectorAll('[data-field="other"] .structured-value')].map(node => node.textContent)).toEqual(['false', 'null', '42']);
  expect(view.content.textContent).not.toContain('Raw JSON');
});

it('opens every object, array and long value, including deeply nested and empty containers', () => {
  const view = portal();
  const complete = '# Complete article\n\n' + 'Long original content. '.repeat(4000);
  view.render({ nested: [{ deeper: { article: complete, emptyObject: {}, emptyArray: [] } }] });
  const branches = [...view.content.querySelectorAll<HTMLDetailsElement>('details.structured-branch')];
  expect(branches).toHaveLength(7);
  expect(branches.every(branch => branch.open)).toBe(true);
  expect(view.content.querySelector('[data-field="article"] p')?.textContent).toBe('Long original content. '.repeat(4000));
  expect(view.content.querySelector('[data-field="nested"]')?.parentElement?.querySelector('summary')?.textContent).toBe('nested[1 item]');
  expect(view.content.querySelector('[data-field="emptyObject"]')?.parentElement?.querySelector('summary')?.textContent).toBe('emptyObject{0 properties}');
  expect(view.content.querySelector('[data-field="emptyArray"]')?.parentElement?.querySelector('summary')?.textContent).toBe('emptyArray[0 items]');
});

it('keeps short values inline but gives multiline and block Markdown a separate expanded branch', () => {
  const view = portal();
  view.render({ short: '**Inline** text', heading: '# A heading', multiline: 'First paragraph.\n\nSecond paragraph.', empty: '', number: 7, nil: null });
  expect(view.content.querySelector('[data-field="short"]')?.parentElement?.className).toBe('structured-leaf');
  expect(view.content.querySelector('[data-field="short"] strong')?.textContent).toBe('Inline');
  for (const field of ['heading', 'multiline']) {
    expect(view.content.querySelector(`[data-field="${field}"]`)?.parentElement?.tagName).toBe('DETAILS');
    expect(view.content.querySelector(`[data-field="${field}"]`)?.classList.contains('structured-block')).toBe(true);
  }
  expect(view.content.querySelector('[data-field="heading"] h1')?.textContent).toBe('A heading');
  expect(view.content.querySelector('[data-field="empty"]')?.getAttribute('data-type')).toBe('string');
  expect(view.content.querySelector('[data-field="number"]')?.getAttribute('data-type')).toBe('number');
  expect(view.content.querySelector('[data-field="nil"]')?.getAttribute('data-type')).toBe('null');
});

it('renders conversation answers and tool strings the same way regardless of schema or file extension', () => {
  const view = portal();
  view.render({ value: {
    kind: 'conversation_turn', question: 'Read the **release notes**.',
    answer: '## Results\n\n```rust\nlet done = true;\n```',
    tools: [{ arguments: { path: 'notes.bin' }, result: { arbitrary_content: '# Full original\n\n' + 'evidence '.repeat(4000) } }],
  } });
  expect(view.content.querySelector('[data-field="question"] strong')?.textContent).toBe('release notes');
  expect(view.content.querySelector('[data-field="answer"] h2')?.textContent).toBe('Results');
  expect(view.content.querySelector('code.language-rust')?.textContent).toBe('let done = true;\n');
  expect(view.content.querySelector('[data-field="arbitrary_content"] h1')?.textContent).toBe('Full original');
  expect(view.content.querySelector('[data-field="arbitrary_content"] p')?.textContent).toBe('evidence '.repeat(4000));
  expect(view.content.textContent).not.toContain('Raw JSON');
  expect(view.content.textContent).not.toContain('Result JSON');
});

it('renders saved article text and preserves its complete original record under JSON', async () => {
  const view = portal();
  const note = { key: 'saved-page', revision: 6, namespace: ['memory'], value: {
    kind: 'note', site: 'example.test', text: '# Saved article\n\n**Original content**',
  } };
  await view.open(note);
  expect(view.content.querySelector('h1')?.textContent).toBe('Saved article');
  expect(view.content.querySelector('strong')?.textContent).toBe('Original content');
  view.json.click();
  expect(view.content.textContent).toBe(JSON.stringify(note, null, 2));
  view.md.click();
  expect(view.content.querySelector('strong')?.textContent).toBe('Original content');
});

it('sanitizes Markdown and treats property labels as text at every depth', () => {
  const view = portal();
  view.render({ '<img src=x onerror=alert(1)>': [{ arbitrary: '<script>alert(1)</script>\n\n![tracker](https://tracker.invalid/image)\n\n<a href="javascript:alert(1)" onclick="alert(1)">unsafe</a>\n\n**Safe**' }] });
  expect(view.content.querySelector('script,img,[onclick],[onerror]')).toBeNull();
  expect(view.content.querySelector('a[href^="javascript:"]')).toBeNull();
  expect(view.content.querySelector('strong')?.textContent).toBe('Safe');
  expect([...view.content.querySelectorAll('.structured-key')].some(node => node.textContent === '<img src=x onerror=alert(1)>')).toBe(true);
});

it('keeps content readable without Markdown libraries', () => {
  const view = portal(false);
  const prose = '**Offline answer**\n\nSecond paragraph.';
  view.render({ arbitrary: prose });
  expect(view.content.querySelector('[data-field="arbitrary"]')?.textContent).toBe(prose);
});

it('offers only JSON and MD links and preserves selected-format share links', async () => {
  const view = portal();
  const original = { arbitrary: '**Formatted content**' };
  await view.open(original);
  expect([...view.page.querySelectorAll('.preview-bar a')].filter(link => !(link as HTMLAnchorElement).hidden).map(link => link.textContent)).toEqual(['JSON', 'MD']);
  expect(view.page.querySelector('.preview-bar select')).toBeNull();
  expect(view.page.querySelector('#download-record')).toBeNull();
  expect(view.md.getAttribute('aria-current')).toBe('true');
  view.json.click();
  expect(view.json.getAttribute('aria-current')).toBe('true');
  expect(view.md.getAttribute('aria-current')).toBe('false');
  expect(view.content.textContent).toBe(JSON.stringify(original, null, 2));
  const shared = new URL(view.json.getAttribute('href')!, 'http://shennong.test');
  expect(shared.searchParams.get('format')).toBe('json');
  expect(shared.searchParams.get('source')).toBe('memory:original +/revision');
  expect(view.replaceState).toHaveBeenLastCalledWith(null, '', view.json.getAttribute('href'));
  view.md.click();
  expect(view.content.querySelector('strong')?.textContent).toBe('Formatted content');
  expect(view.replaceState).toHaveBeenLastCalledWith(null, '', view.md.getAttribute('href'));
});

it.each(['md', 'json'])('reopens arbitrary records in the shared %s format', async format => {
  const original = { arbitrary: '**Shared content**' };
  const params = new URLSearchParams({ document: '42', source: 'memory:original +/revision', format });
  const view = portal(true, '?' + params, original);
  await vi.waitFor(() => expect(view[format as 'json' | 'md'].getAttribute('aria-current')).toBe('true'));
  expect(view.fetch).toHaveBeenCalledWith('/v1/documents/42?source=memory%3Aoriginal%20%2B%2Frevision');
  if (format === 'json') expect(JSON.parse(view.content.textContent!)).toEqual(original);
  else expect(view.content.querySelector('strong')?.textContent).toBe('Shared content');
});

it('keeps the existing viewer for non-JSON documents', async () => {
  const view = portal();
  await view.open({ arbitrary: '**Content**' });
  await view.open('Ordinary text file', 'md', 'text/plain');
  expect(view.json.hidden).toBe(true);
  expect(view.md.hidden).toBe(true);
  expect(view.content.textContent).toBe('Ordinary text file');
  expect(view.page.querySelector<HTMLAnchorElement>('#open-link')!.hidden).toBe(false);
});
