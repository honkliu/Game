// Standalone, mocked-transport UI checks: node e2e\files.spec.mjs
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://127.0.0.1:4179';
const folder = 'C:\\Files';
const child = `${folder}\\Folder`;
const spacedParent = `${folder}\\An exceptionally long parent directory with more words`;
const spacedFolder = `${spacedParent}\\my directory`;
const malicious = '<img src=x onerror=alert(1)>.txt';
const literal = '<script>window.injected = true</script> & <img src=x onerror=alert(1)>';
const markdown = '# Local Markdown\n\n**Bold** and *italic* and ~~old~~.\n\n- First item\n- Second item\n\n| Name | Value |\n| --- | --- |\n| Example | 42 |\n\n> A quotation\n\n```python\nprint("hello")\n```\n\n![Local image](picture.png)\n\n![Remote image](https://example.com/image.png)\n\n[Related file](Folder/inside.txt)\n\n[Encoded file](Child%20%23%20%2B/note%20%23.txt)\n\n[Website](https://example.com/)\n\n[Jump to title](#local-markdown)\n\n[Unsafe link](javascript:alert(1))\n\n<script>window.markdownExecuted = true</script>\n\n<img src=x onerror="window.markdownExecuted=true">\n\n```text\nPartial';
const markdownMore = '\ncontinued\n```\n\n## More content\n\nLoaded from the next chunk.';
const richMarkdown = String.raw`# Rich Markdown

向量$x_i$和\(y^2\)。

$$
\frac{1}{n}\sum_{i=1}^n x_i^2
$$

<p align="center"><img src="images/part-2/neuron.png" alt="HTML neuron" onerror="window.imageExecuted=true"></p>

<img src="https://example.com/remote.png" alt="Remote HTML image">

\[
\begin{pmatrix}a & b\\c & d\end{pmatrix}
\]

` + '```mermaid\nflowchart LR\n A[输入] --> B[输出]\n```\n\n```mermaid\nsequenceDiagram\n Alice->>Bob: Hello\n```\n\n```mermaid\nnot a diagram\n```';
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u0AAAAASUVORK5CYII=';
const entry = (name, kind = 'file', viewer = 'text', base = folder) => ({
  name, path: `${base}\\${name}`, kind, viewer: kind === 'directory' ? null : viewer,
  extension: name.includes('.') ? name.split('.').pop() : '', size: kind === 'directory' ? null : 73,
  modified_ms: 1733000000000,
});
const items = [entry('Folder', 'directory'), entry(malicious), entry('picture.png', 'file', 'image'), entry('report.pdf', 'file', 'pdf'), entry('binary.bin', 'file', null)];
const gallery = 'C:\\Gallery';
const galleryFiles = count => Array.from({ length: count }, (_, index) => entry(`${String(index).padStart(3, '0')}${index === 1 ? '-corrupt' : index === 2 ? '-oversized' : ''}.png`, 'file', 'image', gallery));
let galleryItems = galleryFiles(8);
let galleryData = pixel;
let galleryGate = null;
let galleryActive = 0;
let galleryMax = 0;
let calls = [];
let statFailure = false;
let cellError = false;
let listFailure = false;
let saveFailure = false;
const creationFolder = 'C:\\Creation';
const createdItems = [];
const pasteFolder = 'C:\\Paste target';
const pastedItems = [];
let fileClipboard = [];
let pasteGate = null;
const mock = async args => {
  calls.push(args);
  switch (args.operation) {
    case 'roots': return { places: [{ name: 'Documents', path: 'C:\\Users\\Test\\Documents' }] };
    case 'stat': {
      if (statFailure) throw new Error('Access is denied.');
      if (/\.(md|markdown|py|ps1)$/i.test(args.path)) return entry(args.path.split('\\').pop());
      return items.find(item => item.path === args.path) || { name: args.path.split('\\').pop(), path: args.path, kind: 'directory' };
    }
    case 'list': {
      if (listFailure) throw new Error('Folder could not be read');
      if (args.path === spacedParent || args.path === spacedFolder) return {
        path: args.path, parent: args.path === spacedFolder ? spacedParent : folder,
        entries: args.path === spacedParent ? [entry('my directory', 'directory', null, spacedParent)] : [], total: args.path === spacedParent ? 1 : 0,
        next_offset: null, breadcrumbs: [{ name: 'C:', path: 'C:\\' }, { name: 'Files', path: folder },
          { name: spacedParent.split('\\').pop(), path: spacedParent }, ...(args.path === spacedFolder ? [{ name: 'my directory', path: spacedFolder }] : [])],
      };
      if (args.path === gallery) return { path: gallery, parent: 'C:\\', entries: galleryItems, total: galleryItems.length,
        next_offset: null, breadcrumbs: [{ name: 'C:', path: 'C:\\' }, { name: 'Gallery', path: gallery }] };
      const source = args.path === creationFolder ? createdItems : args.path === pasteFolder ? pastedItems : args.path === child ? [] : items;
      const available = source.filter(item => item.name.toLowerCase().includes(args.query.toLowerCase()));
      const sorted = [...available].sort((a, b) => {
        const key = args.sort === 'name' ? 'name' : args.sort === 'type' ? 'extension' : args.sort === 'modified' ? 'modified_ms' : 'size';
        return typeof a[key] === 'string' ? a[key].localeCompare(b[key]) : (a[key] || 0) - (b[key] || 0);
      });
      if (args.descending) sorted.reverse();
      // Short pages deliberately exercise the UI's server-provided next_offset.
      const batch = sorted.slice(args.offset, args.offset + 2);
      return { path: args.path, parent: args.path === child ? folder : 'C:\\', entries: batch, total: sorted.length,
        next_offset: args.offset + batch.length < sorted.length ? args.offset + batch.length : null,
        breadcrumbs: [{ name: 'C:', path: 'C:\\' }, { name: 'Files', path: folder }, ...(args.path === child ? [{ name: 'Folder', path: child }] : [])] };
    }
    case 'read': {
      if (args.path.endsWith('layout.md')) return { kind: 'text', text: '# Document\n\n' + 'A long paragraph with wrapping text. '.repeat(2000), next_offset: null, size: 72012, encoding: 'UTF-8' };
      if (args.path.endsWith('rich.md')) return { kind: 'text', text: richMarkdown, size: richMarkdown.length, next_offset: null, encoding: 'UTF-8' };
      if (args.path.startsWith(`${gallery}\\`)) {
        galleryActive++;
        galleryMax = Math.max(galleryMax, galleryActive);
        try {
          if (galleryGate) await galleryGate;
          if (args.path.includes('-oversized')) throw new Error('Image exceeds the 32 MiB limit');
          return { kind: 'image', data_url: args.path.includes('-corrupt') ? 'data:image/png;base64,AAAA' : galleryData };
        } finally { galleryActive--; }
      }
      return /\.(md|markdown)$/i.test(args.path) ? { kind: 'text', text: args.offset ? markdownMore : markdown, offset: args.offset,
      next_offset: args.offset ? null : 73, truncated: !args.offset, size: 2000, encoding: 'UTF-8' }
      : args.path.endsWith('.png') ? { kind: 'image', data_url: pixel, mime_type: 'image/png', size: 68 }
      : { kind: 'text', text: args.offset ? '\nMore literal text' : literal, offset: args.offset, next_offset: args.offset ? null : 73,
        truncated: !args.offset, size: 90, encoding: 'UTF-8' };
    }
    case 'create': {
      if (createdItems.some(item => item.name === args.name)) throw new Error('A file or folder with that name already exists');
      const item = entry(args.name, args.kind, 'text', args.path);
      createdItems.push(item);
      return item;
    }
    case 'write':
      if (saveFailure) throw new Error('The file changed on disk; your edits were not saved.');
      return { saved: true, revision: 'saved-revision', file_version: 'saved-version' };
    case 'clipboard': return { available: fileClipboard.length > 0 };
    case 'copy': fileClipboard = [items.find(item => item.path === args.path)]; return { path: args.path, clipboard: true };
    case 'paste':
      if (pasteGate) await pasteGate;
      if (!fileClipboard.length) throw new Error('The clipboard does not contain files or folders');
      for (const item of fileClipboard) pastedItems.push(entry(item.name, item.kind, item.viewer, args.path));
      return { path: args.path, aborted: false };
    case 'properties':
    case 'reveal': return { path: args.path, opened: true };
    case 'open':
      if (cellError && args.destination === 'cell') throw new Error('Open in cell requires a canvas');
      return { tab_id: 4, url: 'app://files' };
    default: throw new Error(`Unexpected operation: ${args.operation}`);
  }
};
const assets = new Map(await Promise.all(['files.html', 'files.css', 'files-loader.js', 'files.js', 'file-columns.js', 'file-image-previews.js', 'file-text-editor.js'].map(async name => [
  `/pages/${name}`, await readFile(fileURLToPath(new URL(`../crates/shell/ui/pages/${name}`, import.meta.url))),
])));
const pageContext = await readFile(new URL('../crates/shell/src/ai/page_context.js', import.meta.url), 'utf8');
const sidebar = new URL('../crates/shell/ui/sidebar/', import.meta.url);
for (const name of await readdir(sidebar)) {
  if (name.endsWith('.js')) assets.set(`/sidebar/${name}`, await readFile(new URL(name, sidebar)));
}
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1160, height: 800 } });
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
await context.exposeBinding('__filesMock', async (_source, args) => {
  const result = await mock(args);
  return result.kind === 'text' ? { ...result, file_version: 'read-version', revision: result.next_offset == null ? 'read-revision' : null } : result;
});
await context.addInitScript({ content: await readFile(new URL('../crates/shell/ui/selection-edit.js', import.meta.url), 'utf8') });
await context.exposeBinding('__imageStats', () => ({ active: galleryActive, max: galleryMax }));
let missingAsset = null;
let brokenMarkdown = false;
let markdownRequests = 0;
await context.route(`${origin}/**`, async route => {
  const pathname = new URL(route.request().url()).pathname;
  if (pathname === missingAsset) return route.fulfill({ status: 404, body: 'Not found' });
  if (pathname === '/sidebar/file-markdown.js') {
    markdownRequests++;
    if (brokenMarkdown) return route.fulfill({ contentType: 'text/javascript', body: 'import katex from "katex"; export const renderMarkdown = katex; export const renderDiagrams = katex;' });
  }
  if (pathname === '/sidebar/mcp.js') return route.fulfill({ contentType: 'text/javascript', body: 'export const bridge = () => ({ invoke: (tool, args) => { if (tool !== "shell_files") throw Error(tool); return window.__filesMock(args); } });' });
  const body = assets.get(pathname);
  if (!body) return route.fulfill({ status: 404, body: 'Not found' });
  await route.fulfill({ contentType: pathname.endsWith('.html') ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body });
});
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', error => pageErrors.push(error.message));
const go = async path => {
  calls = [];
  await page.goto(`${origin}/pages/files.html${path ? `?path=${encodeURIComponent(path)}` : ''}`);
  await page.locator('body:not(.opening)').waitFor();
  await page.locator('#loading').waitFor({ state: 'hidden' });
  await page.locator('#viewer[aria-busy="true"]').waitFor({ state: 'hidden' });
};
const last = operation => calls.filter(call => call.operation === operation).at(-1);
async function check(name, run) {
  await run();
  console.log(`PASS ${name}`);
}
try {
  await check('missing bundled modules show an actionable error instead of a blank page', async () => {
    missingAsset = '/sidebar/mcp.js';
    await go(folder);
    assert.equal(await page.locator('#error').isVisible(), true);
    assert.match(await page.locator('#error-message').textContent(), /Unable to load Files\. Rebuild and reinstall River\./);
    assert.equal(await page.locator('#status').textContent(), 'Unable to start Files');
    assert.deepEqual(calls, []);
    missingAsset = null;
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await page.locator('#entries tr').first().waitFor();
    assert.equal(await page.locator('#error').isVisible(), false);
  });
  await check('unbundled KaTeX cannot block folders, TXT or PDF; Markdown Source stays available', async () => {
    brokenMarkdown = true;
    const before = markdownRequests;
    try {
      await go(folder);
      assert.equal(await page.locator('#entries tr').count(), 2);
      await go(`${folder}\\plain.py`);
      assert.equal(await page.locator('#text-preview').inputValue(), literal);
      await go(`${folder}\\report.pdf`);
      assert.equal(last('open').destination, 'current');
      assert.equal(markdownRequests, before);
      await go(`${folder}\\README.md`);
      assert.equal(await page.locator('#error').isVisible(), true);
      assert.match(await page.locator('#error-message').textContent(), /Failed to resolve module specifier "katex"/);
      await page.getByRole('button', { name: 'Markdown source', exact: true }).click();
      assert.equal(await page.locator('#error').isVisible(), false);
      assert.equal(await page.locator('#text-preview').isVisible(), true);
      assert.equal(await page.locator('#text-preview').inputValue(), markdown);
      assert.equal(await page.locator('#text-controls').isVisible(), true);
    } finally { brokenMarkdown = false; }
  });
  await check('places and typed paths browse directly without sharing controls', async () => {
    await go();
    assert.equal(await page.locator('#welcome').isVisible(), true);
    assert.deepEqual(calls.map(call => call.operation), ['roots']);
    assert.equal(await page.locator('#roots, #approve-folder').count(), 0);
    await page.getByRole('navigation', { name: 'Places', exact: true }).getByRole('button', { name: 'Documents', exact: true }).click();
    await page.waitForURL(url => url.searchParams.get('path') === 'C:\\Users\\Test\\Documents');
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(last('list').path, 'C:\\Users\\Test\\Documents');
    await go();
    await page.getByRole('button', { name: 'Enter folder path', exact: true }).click();
    await page.getByLabel('Full folder path').fill(folder);
    await page.getByRole('button', { name: 'Go to folder', exact: true }).click();
    await page.waitForURL(url => url.searchParams.get('path') === folder);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(last('stat').path, folder);
  });
  await check('direct URL paths load immediately and OS errors remain retryable', async () => {
    await go('C:\\Another folder');
    assert.equal(last('list').path, 'C:\\Another folder');
    statFailure = true;
    await go('C:\\Restricted');
    assert.equal(await page.locator('#error-message').textContent(), 'Access is denied.');
    statFailure = false;
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await page.locator('#error').waitFor({ state: 'hidden' });
  });
  await check('spaced folder paths stay visible and clicking the path edits its complete value', async () => {
    await page.setViewportSize({ width: 720, height: 800 });
    try {
      await go(spacedFolder);
      const current = page.locator('#breadcrumbs [aria-current="location"]');
      assert.equal(await current.textContent(), 'my directory');
      assert.equal(await current.evaluate(button => {
        const range = document.createRange(); range.selectNodeContents(button);
        const text = range.getBoundingClientRect(), bar = button.parentElement.getBoundingClientRect();
        return text.left >= bar.left && text.right <= bar.right;
      }), true, 'the current folder name must not be clipped by its ancestors');
      await page.evaluate(() => { window.pathBar = document.querySelector('.address'); window.pathDocument = document; });
      await current.click();
      assert.equal(await page.locator('#path-form').isVisible(), true);
      assert.equal(await page.getByLabel('Full folder path').inputValue(), spacedFolder);
      assert.deepEqual(await page.locator('#path').evaluate(input => [input.selectionStart, input.selectionEnd]), [0, spacedFolder.length]);
      await page.getByLabel('Full folder path').fill(spacedParent);
      await page.getByLabel('Full folder path').press('Enter');
      await page.waitForURL(url => url.searchParams.get('path') === spacedParent);
      await page.locator('#loading').waitFor({ state: 'hidden' });
      assert.equal(last('stat').path, spacedParent);
      assert.equal(last('list').path, spacedParent);
      assert.equal(await page.locator('#path').inputValue(), spacedParent);
      assert.equal(await page.evaluate(() => window.pathBar === document.querySelector('.address') && window.pathDocument === document), true);
      await page.locator('#breadcrumbs').getByRole('button', { name: 'Files', exact: true }).click();
      await page.waitForURL(url => url.searchParams.get('path') === folder);
      await page.locator('#loading').waitFor({ state: 'hidden' });
      const bar = await page.locator('#breadcrumbs').boundingBox();
      await page.locator('#breadcrumbs').click({ position: { x: bar.width - 4, y: bar.height / 2 } });
      assert.equal(await page.getByLabel('Full folder path').inputValue(), folder);
      await page.getByLabel('Full folder path').fill('unfinished path');
      await page.getByLabel('Search filenames').click();
      assert.equal(await page.locator('#path-form').isVisible(), false);
      await page.locator('#breadcrumbs [aria-current="location"]').click();
      assert.equal(await page.getByLabel('Full folder path').inputValue(), folder);
      await page.keyboard.press('Escape');
    } finally { await page.setViewportSize({ width: 1160, height: 800 }); }
  });
  await check('literal filenames, pagination, sorting, search and keyboard selection', async () => {
    await go(folder);
    assert.equal(await page.locator('#entries tr').count(), 2);
    assert.equal(await page.locator('#entries img').count(), 0);
    assert.equal(await page.locator('.filename-text').first().textContent(), malicious);
    await page.locator('#file-list').focus();
    await page.keyboard.press('Home');
    assert.equal(await page.locator('#entry-0').getAttribute('aria-selected'), 'true');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('#entry-1').getAttribute('aria-selected'), 'true');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.locator('#entry-0').getAttribute('aria-selected'), 'true');
    await page.keyboard.press('End');
    assert.equal(await page.locator('#entry-1').getAttribute('aria-selected'), 'true');
    await page.getByRole('button', { name: 'Load more', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('#entries tr').length === 4);
    assert.equal(last('list').offset, 2);
    await page.getByRole('button', { name: 'Load more', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('#entries tr').length === 5);
    assert.equal(await page.locator('#load-more').isVisible(), false);
    await page.locator('[data-sort="size"]').click();
    await page.waitForFunction(() => document.querySelector('#loading').hidden);
    assert.equal(last('list').sort, 'size');
    await page.locator('[data-sort="size"]').click();
    await page.waitForFunction(() => document.querySelector('#loading').hidden);
    assert.equal(last('list').descending, true);
    await page.getByLabel('Search filenames').fill('picture');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('1 of 1'));
    assert.equal(last('list').query, 'picture');
    assert.equal(await page.locator('.filename-text').textContent(), 'picture.png');
    await page.getByRole('button', { name: 'Grid view', exact: true }).click();
    assert.equal(await page.locator('#grid').getAttribute('aria-pressed'), 'true');
    await page.getByLabel('Search filenames').fill('not found');
    await page.locator('#empty').waitFor();
    assert.equal(await page.locator('#empty-title').textContent(), 'No matching files');
  });
  await check('folders update in place, preserving chrome, view settings and Back/Forward history', async () => {
    await go(folder);
    await page.evaluate(() => { window.explorerNodes = ['.sidebar', '.toolbar', '.commandbar', '#places'].map(selector => document.querySelector(selector)); });
    const sameChrome = () => page.evaluate(() => window.explorerNodes?.every((node, index) => node.isConnected && node === document.querySelector(['.sidebar', '.toolbar', '.commandbar', '#places'][index])));
    await page.getByRole('button', { name: 'Grid view', exact: true }).click();
    await page.getByRole('combobox', { name: 'Sort by', exact: true }).selectOption('modified');
    await page.locator('#loading').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Descending order', exact: true }).click();
    await page.locator('#loading').waitFor({ state: 'hidden' });
    await page.getByLabel('Hidden items', { exact: true }).check();
    await page.locator('#loading').waitFor({ state: 'hidden' });
    await page.getByLabel('Search filenames').fill('Folder');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('1 of 1'));
    const opens = calls.filter(call => call.operation === 'open').length;
    await page.locator('#entries tr').dblclick();
    await page.waitForURL(url => url.searchParams.get('path') === child);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(calls.filter(call => call.operation === 'open').length, opens);
    assert.equal(await page.locator('#empty-title').textContent(), 'This folder is empty');
    assert.equal(await sameChrome(), true);
    assert.equal(await page.locator('#grid').getAttribute('aria-pressed'), 'true');
    assert.equal(last('list').query, '');
    assert.equal(last('list').sort, 'modified');
    assert.equal(last('list').descending, true);
    assert.equal(last('list').hidden, true);
    await page.locator('#file-list').focus();
    await page.keyboard.press('Alt+ArrowUp');
    await page.waitForURL(url => url.searchParams.get('path') === folder);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    await page.locator('#file-list').focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await page.waitForURL(url => url.searchParams.get('path') === child);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    await page.locator('#file-list').focus();
    await page.keyboard.press('Alt+ArrowRight');
    await page.waitForURL(url => url.searchParams.get('path') === folder);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(await sameChrome(), true);
    await page.locator('#refresh').click();
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(await sameChrome(), true);
    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await page.waitForURL(url => !url.searchParams.has('path'));
    assert.equal(await page.locator('#welcome').isVisible(), true);
    assert.equal(await sameChrome(), true);
    await page.locator('#back').click();
    await page.waitForURL(url => url.searchParams.get('path') === folder);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(await sameChrome(), true);
    assert.equal(calls.filter(call => call.operation === 'roots').length, 1);
    assert.equal(calls.some(call => call.operation === 'grant'), false);
    await page.locator('#file-list').focus();
    await page.keyboard.press('Control+l');
    assert.equal(await page.getByLabel('Full folder path').inputValue(), folder);
    assert.equal(await page.getByLabel('Full folder path').evaluate(input => input === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#path-form').isVisible(), false);
  });
  await check('details columns resize independently and retain widths across folders and layouts', async () => {
    await go(folder);
    const sizes = () => page.locator('#file-list thead th').evaluateAll(headers => headers.map(header => header.getBoundingClientRect().width));
    const before = await sizes();
    const lists = calls.filter(call => call.operation === 'list').length;
    const handle = page.getByRole('separator', { name: 'Resize Name column', exact: true });
    const grip = await handle.boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 160, grip.y + grip.height / 2, { steps: 5 });
    await page.mouse.up();
    const after = await sizes();
    assert(Math.abs(after[0] - before[0] - 160) < 2);
    for (let index = 1; index < before.length; index++) assert(Math.abs(after[index] - before[index]) < 2);
    assert.equal(calls.filter(call => call.operation === 'list').length, lists, 'resizing must not sort or reload');
    assert.equal(await page.locator('main').evaluate(main => main.scrollWidth > main.clientWidth), true);
    assert.equal(await page.locator('html').evaluate(root => root.classList.contains('resizing-columns')), false);
    const date = page.getByRole('separator', { name: 'Resize Date modified column', exact: true });
    await date.press('ArrowRight');
    assert(Math.abs((await sizes())[1] - after[1] - 10) < 2);
    await date.press('ArrowLeft');
    await page.getByLabel('Search filenames').fill('Folder');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('1 of 1'));
    await page.locator('#entries tr').filter({ hasText: 'Folder' }).dblclick();
    await page.waitForURL(url => url.searchParams.get('path') === child);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert(Math.abs((await sizes())[0] - after[0]) < 2);
    await page.getByRole('button', { name: 'Grid view', exact: true }).click();
    assert.equal(await page.locator('#file-list table').evaluate(table => table.getBoundingClientRect().width <= document.querySelector('main').clientWidth), true);
    await page.getByRole('button', { name: 'Details view', exact: true }).click();
    assert(Math.abs((await sizes())[0] - after[0]) < 2);
    await page.locator('[data-sort="name"]').click();
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(last('list').sort, 'name');
    assert.equal(last('list').descending, true);
  });
  await check('supported files open through host with explicit destinations and copy path', async () => {
    await go(folder);
    await page.getByLabel('Search filenames').fill('picture');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('1 of 1'));
    const row = page.locator('#entries tr');
    await row.dblclick();
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Opened'));
    assert.equal(last('open').destination, 'auto');
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open in new tab', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('new tab'));
    assert.equal(last('open').destination, 'tab');
    cellError = true;
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open in cell', exact: true }).click();
    await page.locator('#error').waitFor();
    assert.equal(last('open').destination, 'cell');
    assert.equal(await page.locator('#error-message').textContent(), 'Open in cell requires a canvas');
    cellError = false;
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copy path', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Path copied');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${folder}\\picture.png`);
    await page.locator('#file-list').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Opened'));
    assert.equal(last('open').destination, 'auto');
  });
  await check('background New creates folders and files, keeps collisions editable and selects paginated results', async () => {
    await go(creationFolder);
    const newMenu = async kind => {
      await page.locator('#listing').click({ button: 'right', position: { x: 8, y: 200 } });
      await page.locator('#context-new').click();
      await page.getByRole('menuitem', { name: kind, exact: true }).click();
      await page.locator('#create-name').waitFor();
    };
    await newMenu('Folder');
    await page.locator('#create-name').fill('Documents');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(last('create'), { operation: 'create', path: creationFolder, name: 'Documents', kind: 'directory' });
    assert.equal(await page.locator('#entries tr[aria-selected="true"] .filename-text').textContent(), 'Documents');
    await newMenu('Text document');
    assert.deepEqual(await page.locator('#create-name').evaluate(input => [input.selectionStart, input.selectionEnd]), [0, 17]);
    await page.locator('#create-name').fill('Documents');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#create-error').waitFor();
    assert.match(await page.locator('#create-error').textContent(), /already exists/);
    assert.equal(await page.locator('#create-dialog').isVisible(), true);
    await page.locator('#create-name').fill('Notes.txt');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    assert.equal(last('create').kind, 'file');
    await newMenu('Text document');
    await page.locator('#create-name').fill('Z last.txt');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#entries tr[aria-selected="true"] .filename-text').textContent(), 'Z last.txt');
    await newMenu('Text document');
    await page.locator('#create-name').fill('A first.txt');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    await newMenu('Text document');
    await page.locator('#create-name').fill('Z newest.txt');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    await page.locator('#load-more').click();
    await page.locator('#loading').waitFor({ state: 'hidden' });
    await page.locator('#load-more').click();
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#entries tr').count(), 5);
    assert.equal(await page.getByText('A first.txt', { exact: true }).count(), 1);
    assert.equal(await page.getByText('Z newest.txt', { exact: true }).count(), 1);
    const before = calls.filter(call => call.operation === 'create').length;
    await newMenu('Folder');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(calls.filter(call => call.operation === 'create').length, before);
  });
  await check('Properties targets files, folders and the current directory; New supports keyboard navigation', async () => {
    await go(creationFolder);
    for (const name of ['A first.txt', 'Documents']) {
      await page.locator('#entries tr').filter({ hasText: name }).click({ button: 'right' });
      assert.equal(await page.locator('#context-new').isVisible(), false);
      await page.getByRole('menuitem', { name: 'Properties', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Properties opened'));
      assert.equal(last('properties').path, `${creationFolder}\\${name}`);
    }
    await page.locator('#listing').click({ button: 'right', position: { x: 8, y: 200 } });
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.endsWith('Creation'));
    assert.equal(last('properties').path, creationFolder);
    await page.locator('#listing').click({ button: 'right', position: { x: 8, y: 200 } });
    await page.locator('#context-new').focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.getByRole('menuitem', { name: 'Folder', exact: true }).evaluate(button => button === document.activeElement), true);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.locator('#create-dialog').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
  });
  await check('file Copy/Paste supports menus, folders and shortcuts without intercepting text editing', async () => {
    fileClipboard = [];
    await go(pasteFolder);
    assert.equal(await page.locator('#paste-files').isDisabled(), true);
    await go(folder);
    await page.getByLabel('Search filenames').fill('picture');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('1 of 1'));
    await page.locator('#entries tr').click();
    await page.keyboard.press('Control+c');
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Copied'));
    assert.deepEqual(last('copy'), { operation: 'copy', path: `${folder}\\picture.png` });
    const copies = calls.filter(call => call.operation === 'copy').length;
    await page.getByLabel('Search filenames').focus();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    assert.equal(calls.filter(call => call.operation === 'copy').length, copies);
    await go(pasteFolder);
    await page.locator('#paste-files').waitFor({ state: 'visible' });
    await page.waitForFunction(() => !document.querySelector('#paste-files').disabled);
    let release;
    pasteGate = new Promise(resolve => { release = resolve; });
    await page.locator('#file-list').focus();
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => document.querySelector('#paste-files').disabled);
    await page.keyboard.press('Control+v');
    assert.equal(calls.filter(call => call.operation === 'paste').length, 1);
    release(); pasteGate = null;
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Copied to Paste target');
    assert.deepEqual(last('paste'), { operation: 'paste', path: pasteFolder });
    assert.equal(await page.getByText('picture.png', { exact: true }).count(), 1);
    await go(folder);
    await page.getByLabel('Search filenames').fill('Folder');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('1 of 1'));
    await page.locator('#entries tr').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Paste', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Copied to Folder');
    assert.equal(last('paste').path, child);
    await page.locator('#entries tr').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Copied Folder');
    assert.equal(last('copy').path, child);
    await go(pasteFolder);
    await page.locator('#listing').click({ button: 'right', position: { x: 8, y: 200 } });
    await page.getByRole('menuitem', { name: 'Paste', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Copied to Paste target');
    assert.equal(await page.getByText('Folder', { exact: true }).count() > 0, true);
    await page.getByLabel('Search filenames').focus();
    const pastes = calls.filter(call => call.operation === 'paste').length;
    await page.keyboard.press('Control+v');
    assert.equal(calls.filter(call => call.operation === 'paste').length, pastes);
    await go(`${folder}\\source.py`);
    await page.locator('#text-preview').focus();
    await page.keyboard.press('Control+c');
    await page.keyboard.press('Control+v');
    assert.equal(calls.some(call => call.operation === 'copy' || call.operation === 'paste'), false);
  });
  await check('text opens as a standalone document, preserving literal content and pagination', async () => {
    await go(`${folder}\\${malicious}`);
    assert.equal(await page.locator('#text-preview').inputValue(), literal);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.equal(await page.title(), malicious);
    assert.equal(await page.locator('#viewer-name').textContent(), malicious);
    for (const selector of ['.sidebar', '.toolbar', '.commandbar', 'footer']) assert.equal(await page.locator(selector).isVisible(), false);
    assert.equal(calls.some(call => call.operation === 'roots' || call.operation === 'list'), false);
    assert.equal(await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width === innerWidth), true);
    await page.getByRole('button', { name: 'Load more text', exact: true }).click();
    await page.locator('#read-more').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#text-preview').inputValue(), `${literal}\nMore literal text`);
    const wrapped = 'A long paragraph with spaces. '.repeat(300) + 'x'.repeat(500);
    const wideHeight = await page.locator('#text-preview').evaluate((element, value) => {
      element.value = value;
      return element.scrollHeight;
    }, wrapped);
    await page.setViewportSize({ width: 390, height: 844 });
    const narrow = await page.locator('#text-preview').evaluate(element => ({
      width: element.clientWidth, scrollWidth: element.scrollWidth, height: element.scrollHeight, value: element.value,
    }));
    assert(narrow.scrollWidth <= narrow.width + 1, 'Long paragraphs and words should not require horizontal scrolling');
    assert(narrow.height > wideHeight, 'Text should reflow as the viewport narrows');
    assert.equal(narrow.value, wrapped, 'Visual wrapping must not insert line breaks into the document');
    await page.setViewportSize({ width: 1160, height: 800 });
    await page.locator('#text-preview').evaluate((element, value) => element.value = value, `${literal}\nMore literal text`);
    await page.locator('#text-preview').focus();
    await page.keyboard.press('Alt+ArrowUp');
    await page.keyboard.press('Backspace');
    assert.equal(new URL(page.url()).searchParams.get('path'), `${folder}\\${malicious}`);
    assert.equal(await page.evaluate(() => {
      const event = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    }), false);
  });
  await check('Markdown previews formatting, local images and links without executing content', async () => {
    await go(`${folder}\\README.MD`);
    const preview = page.locator('#markdown-preview');
    assert.equal(await preview.isVisible(), true);
    assert.equal(await page.title(), 'README.MD');
    assert.equal(await page.locator('.sidebar').isVisible(), false);
    assert.equal(await page.locator('.toolbar').isVisible(), false);
    assert.equal(await page.locator('#text-preview').isVisible(), false);
    assert.equal(await preview.locator('h1').textContent(), 'Local Markdown');
    assert.equal(await preview.locator('strong').textContent(), 'Bold');
    assert.equal(await preview.locator('em').textContent(), 'italic');
    assert.equal(await preview.locator('del').textContent(), 'old');
    assert.equal(await preview.locator('ul li').count(), 2);
    assert.equal(await preview.locator('table tbody td').last().textContent(), '42');
    assert.equal(await preview.locator('pre code.language-python').textContent(), 'print("hello")\n');
    await page.waitForFunction(() => document.querySelector('#markdown-preview img[alt="Local image"]')?.naturalWidth > 0);
    if (process.env.FILES_SCREENSHOT) await page.screenshot({ path: process.env.FILES_SCREENSHOT.replace(/\.png$/, '-document.png') });
    assert.equal(await preview.locator('img[alt="Remote image"]').getAttribute('src'), null);
    assert.equal(await preview.locator('script, iframe, svg, [onerror]').count(), 0);
    assert.equal(await page.evaluate(() => window.markdownExecuted), undefined);
    assert.equal(await preview.getByText('Unsafe link', { exact: true }).getAttribute('href'), null);
    assert.equal(await preview.getByRole('link', { name: 'Website', exact: true }).getAttribute('target'), '_blank');
    await preview.getByRole('link', { name: 'Related file', exact: true }).click();
    assert.equal(last('open').path, `${child}\\inside.txt`);
    assert.equal(last('open').destination, 'auto');
    await preview.getByRole('link', { name: 'Encoded file', exact: true }).click();
    assert.equal(last('open').path, `${folder}\\Child # +\\note #.txt`);
    await preview.getByRole('link', { name: 'Jump to title', exact: true }).click();
    assert.equal(new URL(page.url()).searchParams.get('path'), `${folder}\\README.MD`);
  });
  await check('local replacements require complete loading and stay unsaved until Save, with native undo', async () => {
    await go(`${folder}\\${malicious}`);
    assert.equal(await page.locator('#text-preview').isEditable(), false);
    assert.equal(await page.locator('#save-text').isEnabled(), false);
    assert.deepEqual(await page.locator('.viewer-toolbar button:visible').allTextContents(), ['Undo', 'Save']);
    await page.locator('#read-more').click();
    await page.locator('#read-more').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#text-preview').isEditable(), true);
    const original = await page.locator('#text-preview').inputValue();
    const selected = await page.locator('#text-preview').evaluate(element => {
      element.focus(); element.setSelectionRange(element.value.indexOf('More'), element.value.indexOf('More') + 4);
      return window.__riverSelection.get();
    });
    assert.equal(selected.requires_save, true);
    const result = await page.evaluate(id => window.__riverSelection.replace(id, 'Revised'), selected.selection_id);
    assert.equal(result.confirmed, true);
    assert.equal(result.saved, false);
    assert.equal(calls.some(call => call.operation === 'write'), false);
    assert.equal(await page.locator('#edit-status').textContent(), 'Unsaved');
    assert.deepEqual(await page.locator('.viewer-toolbar button:visible').allTextContents(), ['Undo', 'Save']);
    assert((JSON.parse(await page.evaluate(`${pageContext}()`))).text.includes('Revised literal text'));
    await page.locator('#save-text').click();
    await page.waitForFunction(() => document.querySelector('#edit-status').textContent === 'Saved');
    assert.equal(await page.locator('.document-title #edit-status').textContent(), 'Saved');
    assert.equal(await page.locator('#text-controls #edit-status').count(), 0);
    assert.equal(await page.locator('#edit-status').evaluate(element => {
      const info = document.querySelector('#viewer-info').getBoundingClientRect();
      const status = element.getBoundingClientRect();
      return status.left >= info.right && Math.abs(status.top - info.top) < 2;
    }), true, 'Save status should follow the file metadata as inline text');
    assert.equal(last('write').expected, 'More');
    assert.equal(last('write').replacement, 'Revised');
    assert.equal(last('write').revision, 'read-revision');
    assert.equal(await page.title(), malicious);
    assert.equal(await page.locator('#save-text').isVisible(), true);
    assert.equal(await page.locator('#save-text').isEnabled(), false);
    await page.locator('#text-preview').press('Control+z');
    assert.equal(await page.locator('#text-preview').inputValue(), original);
    assert.equal(await page.locator('#edit-status').textContent(), 'Unsaved');
    await page.locator('#text-preview').press('Control+s');
    await page.waitForFunction(() => document.querySelector('#edit-status').textContent === 'Saved');
    assert.equal(last('write').revision, 'saved-revision');
  });
  await check('failed manual saves retain changes; rendered Markdown stays read-only and Source is editable', async () => {
    await go(`${folder}\\rich.md`);
    await page.locator('#markdown-preview h1').evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    });
    assert.equal((await page.evaluate(() => window.__riverSelection.get())).editable, false);
    await page.locator('#markdown-source').click();
    const selection = await page.locator('#text-preview').evaluate(element => {
      element.focus(); element.setSelectionRange(2, 6); return window.__riverSelection.get();
    });
    assert.equal((await page.evaluate(id => window.__riverSelection.replace(id, 'Better'), selection.selection_id)).confirmed, true);
    assert.deepEqual(await page.locator('.viewer-toolbar button:visible').allTextContents(), ['Preview', 'Source', 'Undo', 'Save']);
    for (const width of [390, 1160]) {
      await page.setViewportSize({ width, height: 800 });
      const layout = await page.locator('.viewer-toolbar').evaluate(toolbar => {
        const row = toolbar.getBoundingClientRect();
        return [...toolbar.querySelectorAll('button,.document-title')].filter(element => element.getClientRects().length).map(element => {
          const rect = element.getBoundingClientRect();
          return { middle: rect.top + rect.height / 2, rowMiddle: row.top + row.height / 2, right: rect.right, rowRight: row.right };
        });
      });
      assert(layout.every(item => Math.abs(item.middle - item.rowMiddle) < 2), 'File metadata and document actions should share one row');
      assert(layout.every(item => item.right <= item.rowRight + 1), 'Document controls should fit at narrow widths');
    }
    saveFailure = true;
    try {
      await page.locator('#save-text').click();
      await page.locator('#error-message').filter({ hasText: 'changed on disk' }).waitFor();
      assert.equal(await page.locator('#edit-status').textContent(), 'Unsaved');
      assert((await page.locator('#text-preview').inputValue()).startsWith('# Better Markdown'));
    } finally { saveFailure = false; }
    await page.locator('#save-text').click();
    await page.waitForFunction(() => document.querySelector('#edit-status').textContent === 'Saved');
  });
  await check('document header and buttons stay fixed across preview, source, edits, undo, save and errors', async () => {
    await go(`${folder}\\layout.md`);
    const geometry = () => page.locator('.viewer-toolbar').evaluate(toolbar => {
      const bounds = element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      return { header: bounds(toolbar), buttons: [...toolbar.querySelectorAll('button')].map(button => ({ id: button.id, ...bounds(button) })) };
    });
    const fixed = await geometry();
    const unchanged = async () => assert.deepEqual(await geometry(), fixed, 'Header and action positions must not change');
    await page.locator('#markdown-source').click();
    await unchanged();
    await page.locator('#text-preview').focus();
    assert.equal(await page.locator('#text-preview').evaluate(element => {
      const style = getComputedStyle(element);
      return style.outlineStyle === 'none' && style.boxShadow === 'none' && parseFloat(style.borderTopWidth) === 0;
    }), true, 'Focusing the editor must not add a native frame');
    await unchanged();
    const original = await page.locator('#text-preview').inputValue();
    await page.locator('#text-preview').press('End');
    await page.locator('#text-preview').pressSequentially(' edited');
    await unchanged();
    await page.locator('#undo-text').click();
    await unchanged();
    await page.locator('#text-preview').fill(original + '\nChanged');
    saveFailure = true;
    try {
      await page.locator('#save-text').click();
      await page.locator('#error-message').filter({ hasText: 'changed on disk' }).waitFor();
      await unchanged();
    } finally { saveFailure = false; }
    await page.locator('#save-text').click();
    await page.waitForFunction(() => document.querySelector('#edit-status').textContent === 'Saved');
    await unchanged();
    await page.locator('#markdown-rendered').click();
    await page.locator('main').evaluate(element => element.scrollTop = 500);
    await unchanged();
  });
  await check('generic browser extraction reads the visible document and pages Unicode text', async () => {
    const read = async (offset = 0, limit = 60000) => JSON.parse(await page.evaluate(`${pageContext}(${offset},${limit})`));
    await go(`${folder}\\README.MD`);
    const rendered = await read();
    assert(rendered.text.includes('Bold and italic and old.'));
    assert(!rendered.text.includes('**Bold**'));
    assert(!rendered.text.includes('Copy path'));
    await page.getByRole('button', { name: 'Markdown source', exact: true }).click();
    assert((await read()).text.includes('**Bold**'));
    const text = '\ud83d\ude00' + 'Long page text. '.repeat(5000) + 'End of document';
    await page.evaluate(text => {
      document.body.replaceChildren(Object.assign(document.createElement('article'), { textContent: text }));
    }, text);
    const first = await read();
    assert.equal(Array.from(first.text).length, 60000);
    assert.equal(first.next_offset, 60000);
    assert.equal(first.coverage.textChars, Array.from(text).length);
    const rest = await read(first.next_offset);
    assert.equal(first.text + rest.text, text);
    assert.equal(rest.next_offset, null);
    assert.equal(rest.coverage.scope, 'loaded_document');
  });
  await check('Markdown renders math, HTML images and Mermaid while keeping unsafe content inert', async () => {
    await go(`${folder}\\rich.md`);
    const preview = page.locator('#markdown-preview');
    assert.equal(await preview.locator('math').count(), 4);
    assert.equal(await preview.locator('math[display="block"]').count(), 2);
    assert.equal(await preview.locator('mfrac').count(), 1);
    await page.waitForFunction(() => document.querySelector('#markdown-preview img[alt="HTML neuron"]')?.naturalWidth > 0);
    assert(calls.some(call => call.operation === 'read' && call.path === `${folder}\\images\\part-2\\neuron.png`));
    assert.equal(await preview.locator('img[alt="Remote HTML image"]').getAttribute('src'), null);
    await page.waitForFunction(() => document.querySelectorAll('#markdown-preview img.mermaid-diagram').length === 2
      && [...document.querySelectorAll('#markdown-preview img.mermaid-diagram')].every(image => image.naturalWidth > 0));
    assert(decodeURIComponent(await preview.locator('.mermaid-diagram').first().getAttribute('src')).includes('输入'));
    await page.locator('.diagram-error').waitFor();
    assert.equal(await preview.locator('.diagram-error code').textContent(), 'not a diagram\n');
    assert.equal(await page.locator('.diagram-measure').count(), 0);
    assert.equal(await page.evaluate(() => window.imageExecuted), undefined);
    assert.equal(await preview.locator('script, iframe, svg, foreignObject, [onerror]').count(), 0);
    if (process.env.FILES_SCREENSHOT) await page.screenshot({ path: process.env.FILES_SCREENSHOT.replace(/\.png$/, '-rich.png') });
    await page.getByRole('button', { name: 'Markdown source', exact: true }).click();
    assert.equal(await page.locator('#text-preview').inputValue(), richMarkdown);
  });
  await check('Markdown source preserves exact chunks and other source files stay literal', async () => {
    await go(`${folder}\\guide.markdown`);
    await page.getByRole('button', { name: 'Markdown source', exact: true }).click();
    assert.equal(await page.locator('#text-preview').inputValue(), markdown);
    assert.equal(await page.locator('#markdown-preview').isVisible(), false);
    await page.getByRole('button', { name: 'Load more text', exact: true }).click();
    await page.locator('#read-more').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#text-preview').inputValue(), markdown + markdownMore);
    const reads = calls.filter(call => call.operation === 'read' && call.path.endsWith('.markdown')).length;
    await page.getByRole('button', { name: 'Markdown preview', exact: true }).click();
    assert.equal(await page.locator('#markdown-preview h2').textContent(), 'More content');
    assert.equal(await page.locator('#markdown-preview code.language-text').textContent(), 'Partial\ncontinued\n');
    assert.equal(calls.filter(call => call.operation === 'read' && call.path.endsWith('.markdown')).length, reads);
    for (const name of ['script.py', 'script.ps1']) {
      await go(`${folder}\\${name}`);
      assert.equal(await page.locator('#markdown-controls').isVisible(), false);
      assert.equal(await page.locator('#text-preview').inputValue(), literal);
    }
  });
  await check('Explorer layout uses compact rows, a navigation pane and working command buttons', async () => {
    await go(folder);
    const layout = await page.evaluate(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      return { toolbar: box('.toolbar'), sidebar: box('.sidebar'), listing: box('#listing'), row: box('#entries tr') };
    });
    assert(layout.toolbar.bottom <= layout.sidebar.top);
    assert(layout.sidebar.right <= layout.listing.left);
    assert(layout.row.height <= 32);
    assert.equal(await page.locator('#entries tr').first().locator('svg').count(), 1);
    await page.locator('#entry-0').click();
    await page.locator('#command-open').click();
    assert.equal(last('open').path, `${folder}\\${malicious}`);
    await page.locator('#copy-path').click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Path copied');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${folder}\\${malicious}`);
    await page.getByRole('button', { name: 'Grid view', exact: true }).click();
    await page.getByRole('combobox', { name: 'Sort by', exact: true }).selectOption('type');
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(last('list').sort, 'type');
    await page.getByRole('button', { name: 'Descending order', exact: true }).click();
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(last('list').descending, true);
    await page.getByRole('button', { name: 'Details view', exact: true }).click();
    if (process.env.FILES_SCREENSHOT) {
      await page.screenshot({ path: process.env.FILES_SCREENSHOT });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.screenshot({ path: process.env.FILES_SCREENSHOT.replace(/\.png$/, '-dark.png') });
      await page.emulateMedia({ colorScheme: 'light' });
    }
  });
  await check('Large icons uses browser image previews with bounded loads, caching and safe fallbacks', async () => {
    await go(gallery);
    assert.equal(calls.some(call => call.operation === 'read'), false);
    galleryData = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 240; canvas.height = 160;
      const context = canvas.getContext('2d');
      context.fillStyle = '#4583d5'; context.fillRect(0, 0, 240, 160);
      context.fillStyle = '#f6c55b'; context.fillRect(40, 30, 160, 100);
      return canvas.toDataURL();
    });
    let release;
    galleryGate = new Promise(resolve => { release = resolve; });
    await page.getByRole('button', { name: 'Grid view', exact: true }).click();
    await page.waitForFunction(async () => (await window.__imageStats()).active === 3);
    assert.equal(galleryMax, 3);
    galleryGate = null;
    release();
    await page.waitForFunction(() => document.querySelectorAll('#entries img.file-preview').length === 6);
    assert.equal(await page.locator('#entry-0 img').evaluate(image => image.naturalWidth), 240);
    assert.equal(await page.locator('#entry-0 img').getAttribute('src'), galleryData);
    assert.equal(await page.locator('#entry-0 img').evaluate(image => image.getBoundingClientRect().width <= 96), true);
    for (const index of [1, 2]) {
      assert.equal(await page.locator(`#entry-${index} img`).count(), 0);
      assert.equal(await page.locator(`#entry-${index} svg`).isVisible(), true);
    }
    assert.equal(await page.locator('#error').isVisible(), false);
    const validReads = () => calls.filter(call => call.operation === 'read' && call.path.startsWith(`${gallery}\\`) && !/-(corrupt|oversized)/.test(call.path)).length;
    const before = validReads();
    await page.getByRole('button', { name: 'Details view', exact: true }).click();
    assert.equal(await page.locator('#entries img').count(), 0);
    await page.getByRole('button', { name: 'Grid view', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('#entries img.file-preview').length === 6);
    assert.equal(validReads(), before);
    galleryItems[0].modified_ms++;
    await page.locator('#refresh').click();
    await page.waitForFunction(() => document.querySelectorAll('#entries img.file-preview').length === 6);
    assert.equal(validReads(), before + 1);
    if (process.env.FILES_SCREENSHOT) await page.screenshot({ path: process.env.FILES_SCREENSHOT.replace(/\.png$/, '-images.png') });
    galleryItems = galleryFiles(120);
    await page.locator('#refresh').click();
    await page.waitForFunction(() => document.querySelector('#entry-0 img')?.naturalWidth > 0);
    await page.waitForFunction(async () => (await window.__imageStats()).active === 0);
    assert.equal(calls.some(call => call.operation === 'read' && call.path === `${gallery}\\119.png`), false);
    await page.evaluate(() => { const main = document.querySelector('main'); main.scrollTop = main.scrollHeight; });
    await page.waitForFunction(() => document.querySelector('#entry-119 img')?.naturalWidth > 0);
    await page.waitForFunction(async () => (await window.__imageStats()).active === 0);
    assert.equal(await page.locator('#entry-0 img').count(), 0);
    assert.equal(galleryMax, 3);
    for (const item of galleryItems) item.modified_ms++;
    galleryGate = new Promise(resolve => { release = resolve; });
    await page.locator('#refresh').click();
    await page.waitForFunction(async () => (await window.__imageStats()).active === 3);
    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await page.waitForURL(url => !url.searchParams.has('path'));
    const readsAtHome = calls.filter(call => call.operation === 'read').length;
    galleryGate = null;
    release();
    await page.waitForFunction(async () => (await window.__imageStats()).active === 0);
    assert.equal(await page.locator('#welcome').isVisible(), true);
    assert.equal(await page.locator('#entries img').count(), 0);
    assert.equal(calls.filter(call => call.operation === 'read').length, readsAtHome);
  });
  await check('image preview zoom, PDF action, unsupported files and responsive layout', async () => {
    await go(`${folder}\\picture.png`);
    assert.equal(await page.locator('.sidebar').isVisible(), false);
    assert.equal(await page.title(), 'picture.png');
    await page.waitForFunction(() => document.querySelector('#image-preview').naturalWidth > 0);
    assert.equal(await page.locator('#image-preview').getAttribute('alt'), 'picture.png');
    await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
    assert.equal(await page.locator('#zoom-level').textContent(), '125%');
    await page.getByRole('button', { name: 'Fit', exact: true }).click();
    assert.equal(await page.locator('#zoom-level').textContent(), 'Fit');
    await page.getByRole('button', { name: '100%', exact: true }).click();
    assert.equal(await page.locator('#zoom-level').textContent(), '100%');
    await go(`${folder}\\report.pdf`);
    assert.equal(last('open').destination, 'current');
    assert.equal(last('open').path, `${folder}\\report.pdf`);
    await go(`${folder}\\binary.bin`);
    assert.equal(new URL(page.url()).searchParams.get('path'), folder);
    assert.equal(await page.locator('#entries tr[aria-selected="true"]').textContent().then(text => text.includes('binary.bin')), true);
    assert.equal(calls.some(call => call.operation === 'open' || call.operation === 'read'), false);
    await page.locator('#load-more').click();
    await page.waitForFunction(() => document.querySelectorAll('#entries tr').length >= 4);
    assert.equal(await page.locator('#entries tr').filter({ hasText: 'binary.bin' }).count(), 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await go(`${folder}\\README.MD`);
    assert.equal(await page.locator('.sidebar').isVisible(), false);
    assert.equal(await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width === innerWidth), true);
    await go(folder);
    assert.equal(await page.locator('.sidebar').isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 1160, height: 800 });
  });
  await check('explicit Windows Explorer actions target the file, folder or current directory', async () => {
    await go(`${folder}\\binary.bin`);
    await page.locator('#entries tr[aria-selected="true"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open in Windows Explorer', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Opened Windows Explorer'));
    assert.equal(last('reveal').path, `${folder}\\binary.bin`);
    await page.locator('#load-more').click();
    await page.locator('#entries').getByText('Folder', { exact: true }).first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open in Windows Explorer', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('for Folder'));
    assert.equal(last('reveal').path, child);
    await page.locator('#file-list').dispatchEvent('contextmenu', { clientX: 650, clientY: 400 });
    await page.getByRole('menuitem', { name: 'Open in Windows Explorer', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('for Files'));
    assert.equal(last('reveal').path, folder);
  });
  await check('list errors are retryable and parent breadcrumbs browse directly', async () => {
    listFailure = true;
    await go(folder);
    assert.equal(await page.locator('#error-message').textContent(), 'Folder could not be read');
    listFailure = false;
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('#entries tr').length === 2);
    await page.getByRole('navigation', { name: 'Breadcrumb', exact: true }).getByRole('button', { name: 'C:', exact: true }).click();
    await page.waitForURL(url => url.searchParams.get('path') === 'C:\\');
    await page.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(last('list').path, 'C:\\');
  });
  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
}
