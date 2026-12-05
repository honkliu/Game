// Local file explorer, native viewers and the shared MCP filesystem interface.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { launch, listen, run, sleep } from './harness.mjs';

const reservation = await listen((_req, res) => res.end());
const debugPort = reservation.port;
await new Promise(resolve => reservation.server.close(resolve));
const app = await launch({ debugPort, withProvider: false, captureOutput: true });
const browserWindow = Number((await promisify(execFile)('powershell', ['-NoProfile', '-NonInteractive', '-Command',
  `(Get-Process -Id ${app.child.pid}).MainWindowHandle.ToInt64()`], { encoding: 'utf8' })).stdout.trim());
const folder = path.join(app.profile, 'Local files # +');
fs.mkdirSync(path.join(folder, 'Child'), { recursive: true });
const text = path.join(folder, 'literal & # +.txt');
const literal = '<script>window.localFileExecuted = true</script>\nLocal document';
fs.writeFileSync(text, literal);
fs.writeFileSync(path.join(folder, 'Child', 'inside.txt'), 'Child document');
const image = path.join(folder, 'pixel.png');
fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u0AAAAASUVORK5CYII=', 'base64'));
const markdown = path.join(folder, 'README.md');
const markdownText = '# Local Markdown\n\n**Formatted document**\n\n| Name | Value |\n| --- | --- |\n| Test | 42 |\n\n![Pixel](pixel.png)\n\n<p align="center"><img src="pixel.png" alt="HTML pixel"></p>\n\nInline $x_i^2$ and display:\n\n$$\n\\frac{1}{n}\\sum_{i=1}^{n} x_i\n$$\n\n```mermaid\nflowchart LR\n A[Input] --> B[Output]\n```\n\n[Related file](Child/inside.txt)\n\n<script>window.markdownExecuted = true</script>';
fs.writeFileSync(markdown, markdownText);
const unsupported = path.join(folder, 'unsupported.bin');
fs.writeFileSync(unsupported, Buffer.from([0, 1, 2]));
const pdf = path.join(folder, 'local.pdf');
const stream = 'BT /F1 24 Tf 72 700 Td (Local file PDF) Tj ET';
const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
let document = '%PDF-1.4\n';
const offsets = objects.map((object, index) => {
  const offset = document.length;
  document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  return offset;
});
const xref = document.length;
document += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
fs.writeFileSync(pdf, document);

const info = JSON.parse(fs.readFileSync(path.join(app.data, 'shell-api.json'), 'utf8'));
let session;
let requestId = 0;
async function rpc(method, params = {}) {
  const response = await fetch(info.url, { method: 'POST', headers: {
    Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', ...(session ? { 'Mcp-Session-Id': session } : {}),
  }, body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }), signal: AbortSignal.timeout(20000) });
  assert.equal(response.status, 200);
  session = response.headers.get('mcp-session-id') || session;
  const body = await response.json();
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  return body.result;
}
async function external(args) {
  const result = await rpc('tools/call', { name: 'shell_files', arguments: args });
  if (result.isError) throw new Error(result.content.map(item => item.text || '').join('\n'));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}
const waitFor = async (fn, description) => {
  const end = Date.now() + 12000;
  while (Date.now() < end) { if (await fn()) return; await sleep(50); }
  throw new Error(description);
};
const filesPages = () => app.ctx.pages().filter(page => /\/pages\/files\.html/.test(page.url()));
const localPage = file => filesPages().find(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === file.toLowerCase());
async function typeAddress(value, local = value) {
  const address = app.shell.locator('#omnibox');
  await app.invoke('shell_ui', { operation: 'shortcut', name: 'focus_omnibox' });
  await address.fill(value);
  await app.shell.waitForFunction(title => document.querySelector('#omnibox-dropdown .dropdown-title')?.textContent === title, `Open ${local}`);
  assert.equal(await app.shell.locator('#omnibox-dropdown .dropdown-row').count(), 1);
  await address.press('Enter');
}
async function revealInWindowsExplorer(target) {
  const directory = fs.statSync(target).isDirectory();
  const expected = directory ? target : path.dirname(target);
  const ready = path.join(app.profile, `explorer-ready-${++requestId}`);
  const script = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
$before = @($shell.Windows() | ForEach-Object { $_.HWND })
$expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(expected).toString('base64')}'))
[IO.File]::WriteAllText('${ready.replaceAll("'", "''")}', 'ready')
$deadline = [DateTime]::UtcNow.AddSeconds(12)
while ([DateTime]::UtcNow -lt $deadline) {
  foreach ($window in @($shell.Windows())) {
    if ($before -contains $window.HWND) { continue }
    try { $actual = $window.Document.Folder.Self.Path } catch { continue }
    if ($actual -ne $expected) { continue }
    $selected = @($window.Document.SelectedItems() | ForEach-Object { $_.Path })
    if (${directory ? '$false' : '$true'} -and $selected.Count -eq 0) { Start-Sleep -Milliseconds 100; continue }
    try {
      @{ path = $actual; selected = $selected } | ConvertTo-Json -Compress
      return
    } finally { $window.Quit() }
  }
  Start-Sleep -Milliseconds 100
}
throw 'The requested private fixture did not appear in a new Windows Explorer window'
`;
  const pending = promisify(execFile)('powershell', ['-STA', '-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: 20000, encoding: 'utf8' });
  let failure;
  pending.catch(error => { failure = error; });
  await waitFor(() => fs.existsSync(ready) || failure, 'Explorer observation did not start');
  if (failure) throw new Error(failure.stderr || failure.message);
  assert.equal((await external({ operation: 'reveal', path: target })).opened, true);
  const { stdout } = await pending.catch(error => { throw new Error(error.stderr || error.message); });
  const result = JSON.parse(stdout);
  assert.equal(result.path.toLowerCase(), expected.toLowerCase());
  if (!directory) assert(result.selected.some(file => file.toLowerCase() === target.toLowerCase()));
}
async function closeTestDialog(name) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
public class TestProperties {
  delegate bool EnumProc(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int length);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);
  public static string Close(string name, uint pid, IntPtr owner) {
    var deadline = DateTime.UtcNow.AddSeconds(12);
    string seen = "none";
    while (DateTime.UtcNow < deadline) {
      string found = null;
      EnumWindows((window, data) => {
        var title = new StringBuilder(512);
        GetWindowTextW(window, title, title.Capacity);
        if (!IsWindowVisible(window) || title.ToString().IndexOf(name, StringComparison.OrdinalIgnoreCase) < 0) return true;
        uint process; GetWindowThreadProcessId(window, out process);
        seen = title + " (process " + process + ", owner " + GetWindow(window, 4) + ", expected owner " + owner + ")";
        bool owned = process == pid;
        var parent = window;
        for (int i = 0; i < 10 && parent != IntPtr.Zero; i++) {
          parent = GetWindow(parent, 4);
          if (parent == owner) owned = true;
        }
        if (!owned || window == owner) return true;
        found = title.ToString();
        if (!PostMessageW(window, 0x10, IntPtr.Zero, IntPtr.Zero)) throw new Exception("Cannot close test dialog");
        return false;
      }, IntPtr.Zero);
      if (found != null) return found;
      Thread.Sleep(100);
    }
    throw new Exception("No matching dialog owned by the test browser appeared; matching windows: " + seen);
  }
}
'@
$name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(name).toString('base64')}'))
[TestProperties]::Close($name, ${app.child.pid}, [IntPtr]${browserWindow})
`;
  const { stdout } = await promisify(execFile)('powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: 20000, encoding: 'utf8' }).catch(error => { throw new Error(error.stderr || error.message); });
  return stdout.trim();
}
let explorer;
let explorerTab;
let failed;
async function preserveClipboard() {
  const ready = path.join(app.profile, 'clipboard-ready');
  const stop = path.join(app.profile, 'clipboard-stop');
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.IO;
using System.Threading;
using System.Windows.Forms;
public class ClipboardGuard {
  public static void Run(string root, string ready, string stop) {
    var saved = new DataObject();
    var original = Clipboard.GetDataObject();
    if (original != null) foreach (string format in original.GetFormats(false)) {
      var value = original.GetData(format, false);
      var stream = value as MemoryStream;
      if (stream != null) value = new MemoryStream(stream.ToArray());
      if (value != null) saved.SetData(format, false, value);
    }
    try {
      File.WriteAllText(ready, "ready");
      var end = DateTime.UtcNow.AddSeconds(90);
      while (!File.Exists(stop) && DateTime.UtcNow < end) { Application.DoEvents(); Thread.Sleep(20); }
    } finally {
      var files = Clipboard.GetFileDropList();
      bool ours = files.Count > 0;
      foreach (string file in files) ours &= file.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
      if (ours) Clipboard.SetDataObject(saved, true);
    }
  }
}
'@
[ClipboardGuard]::Run('${app.profile.replaceAll("'", "''")}', '${ready.replaceAll("'", "''")}', '${stop.replaceAll("'", "''")}')
`;
  const pending = promisify(execFile)('powershell', ['-STA', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 100000 });
  let failure;
  pending.catch(error => { failure = error; });
  await waitFor(() => fs.existsSync(ready) || failure, 'clipboard preservation did not start');
  if (failure) throw new Error(failure.stderr || failure.message);
  return async () => { fs.writeFileSync(stop, 'stop'); await pending.catch(error => { throw new Error(error.stderr || error.message); }); };
}

async function windowsClipboard(script) {
  const result = await promisify(execFile)('powershell', ['-STA', '-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -AssemblyName System.Windows.Forms; ${script}`], { timeout: 10000, encoding: 'utf8' });
  return result.stdout.trim();
}
try {
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'files-regression', version: '1' } });
  await fetch(info.url, { method: 'POST', headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json', 'Mcp-Session-Id': session },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  failed = await run([
    ['MCP discovers file operations and reads local files before any UI setup', async () => {
      const tools = await rpc('tools/list');
      const tool = tools.tools.find(tool => tool.name === 'shell_files');
      assert(tool);
      assert(!tool.inputSchema.properties.operation.enum.includes('grant'));
      assert(Array.isArray((await external({ operation: 'roots' })).places));
      assert.equal((await external({ operation: 'read', path: text })).text, literal);
      const result = await external({ operation: 'open', destination: 'tab' });
      explorerTab = result.tab_id;
      explorer = await app.pageWith(/\/pages\/files\.html$/);
      assert(explorer);
      await explorer.waitForFunction(() => !!window.__shell);
      await explorer.evaluate(() => window.__shell.ready);
      await assert.rejects(explorer.evaluate(() => window.__shell.invoke('shell_tab', { operation: 'list' })), /not available in Files/);
    }],
    ['Files and MCP directly list and read files in different directories', async () => {
      const listing = await external({ operation: 'list', path: folder, limit: 2 });
      assert.equal(listing.entries[0].kind, 'directory');
      assert.equal(listing.next_offset, 2);
      assert.equal((await external({ operation: 'read', path: text })).text, literal);
      const other = path.join(app.profile, 'outside.txt');
      fs.writeFileSync(other, 'File in another directory');
      assert.equal((await external({ operation: 'read', path: other })).text, 'File in another directory');
      const fromUi = await explorer.evaluate(p => window.__shell.invoke('shell_files', { operation: 'read', path: p }), other);
      assert.equal(fromUi.text, 'File in another directory');
      assert.equal(await explorer.getByRole('navigation', { name: 'Approved folders' }).count(), 0);
      const revealed = await external({ operation: 'open', path: unsupported, destination: 'tab' });
      await waitFor(() => !!localPage(folder), 'unsupported file did not reveal its parent');
      await localPage(folder).locator('#entries tr[aria-selected="true"]').filter({ hasText: 'unsupported.bin' }).waitFor();
      assert.equal(await localPage(folder).locator('.sidebar').isVisible(), true);
      await app.invoke('shell_tab', { operation: 'close', tab_id: revealed.tab_id });
    }],
    ['folder explorer loads with encoded paths and file text is literal in a new tab', async () => {
      const result = await external({ operation: 'open', path: folder, destination: 'tab' });
      explorerTab = result.tab_id;
      await waitFor(() => filesPages().some(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === folder.toLowerCase()), 'folder explorer did not open');
      explorer = filesPages().find(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === folder.toLowerCase());
      await explorer.getByText('Child', { exact: true }).first().waitFor();
      assert.equal(await explorer.locator('.sidebar').isVisible(), true);
      await explorer.getByRole('button', { name: 'Grid view', exact: true }).click();
      await explorer.waitForFunction(() => [...document.querySelectorAll('#entries img.file-preview')].some(image => image.complete && image.naturalWidth > 0));
      const preview = explorer.locator('#entries tr').filter({ hasText: 'pixel.png' }).locator('img.file-preview');
      assert.equal(await preview.evaluate(image => image.naturalWidth), 1);
      assert.match(await preview.getAttribute('src'), /^data:image\/png;base64,/);
      await explorer.getByRole('button', { name: 'Details view', exact: true }).click();
      assert.equal(await explorer.locator('#entries img').count(), 0);
      await explorer.evaluate(() => { window.explorerNodes = ['.sidebar', '.toolbar', '.commandbar'].map(selector => document.querySelector(selector)); });
      await explorer.getByText('Child', { exact: true }).first().dblclick();
      await explorer.waitForURL(url => url.searchParams.get('path')?.toLowerCase() === path.join(folder, 'Child').toLowerCase());
      await explorer.getByText('inside.txt', { exact: true }).waitFor();
      assert.equal(await explorer.evaluate(() => window.explorerNodes?.every(node => node.isConnected)), true);
      await waitFor(async () => {
        const tab = (await app.invoke('shell_tab', { operation: 'list' })).tabs.find(tab => tab.tab_id === explorerTab);
        return tab && new URL(tab.url).searchParams.get('path')?.toLowerCase() === path.join(folder, 'Child').toLowerCase();
      }, 'native tab URL did not follow in-place folder navigation');
      await explorer.locator('#back').click();
      await explorer.waitForURL(url => url.searchParams.get('path')?.toLowerCase() === folder.toLowerCase());
      assert.equal(await explorer.evaluate(() => window.explorerNodes?.every(node => node.isConnected)), true);
      await explorer.getByText(path.basename(text), { exact: true }).dblclick();
      await waitFor(() => filesPages().some(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === text.toLowerCase()), 'text viewer did not open');
      const page = filesPages().find(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === text.toLowerCase());
      await page.waitForFunction(() => document.querySelector('#text-preview')?.value.includes('Local document'));
      assert.equal(await page.title(), path.basename(text));
      assert.equal(await page.locator('.sidebar').isVisible(), false);
      assert.equal(await page.evaluate(() => window.localFileExecuted), undefined);
      assert((await app.invoke('shell_tab', { operation: 'list' })).tabs.some(tab => tab.tab_id === explorerTab));
    }],
    ['New file and folder persist, MCP creation never overwrites, and Properties uses native Windows dialogs', async () => {
      await app.invoke('shell_tab', { operation: 'activate', tab_id: explorerTab });
      const create = async (kind, name) => {
        await explorer.locator('#listing').click({ button: 'right', position: { x: 8, y: 300 } });
        await explorer.locator('#context-new').click();
        await explorer.getByRole('menuitem', { name: kind, exact: true }).click();
        await explorer.locator('#create-name').fill(name);
        await explorer.getByRole('button', { name: 'Create', exact: true }).click();
        await explorer.locator('#create-dialog').waitFor({ state: 'hidden' });
        assert.equal(await explorer.locator('#entries tr[aria-selected="true"] .filename-text').textContent(), name);
      };
      const name = `native-properties-${app.child.pid}.txt`;
      const directory = `Created folder ${app.child.pid}`;
      await create('Text document', name);
      assert.equal(fs.readFileSync(path.join(folder, name), 'utf8'), '');
      await create('Folder', directory);
      assert(fs.statSync(path.join(folder, directory)).isDirectory());
      const created = await external({ operation: 'create', path: folder, name: 'MCP note.txt', kind: 'file' });
      assert.equal(created.kind, 'file');
      fs.writeFileSync(created.path, 'Do not overwrite');
      await assert.rejects(external({ operation: 'create', path: folder, name: 'MCP note.txt', kind: 'file' }), /already exists/i);
      assert.equal(fs.readFileSync(created.path, 'utf8'), 'Do not overwrite');
      await explorer.locator('#entries tr').filter({ hasText: name }).click({ button: 'right' });
      await explorer.getByRole('menuitem', { name: 'Properties', exact: true }).click();
      try {
        assert((await closeTestDialog(name.replace(/\.txt$/, ''))).includes(name.replace(/\.txt$/, '')));
      } catch (error) {
        console.error(await explorer.evaluate(() => ({ error: document.querySelector('#error-message').textContent, status: document.querySelector('#status').textContent })));
        throw error;
      }
      await explorer.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Properties opened'));
      const pending = external({ operation: 'properties', path: path.join(folder, directory) });
      const dialog = await closeTestDialog(directory);
      assert(dialog.includes(directory));
      assert.equal((await pending).opened, true);
    }],
    ['Copy/Paste interoperates with the Windows clipboard, duplicates files and recursively copies folders', async () => {
      const restore = await preserveClipboard();
      try {
        await app.invoke('shell_tab', { operation: 'activate', tab_id: explorerTab });
        await explorer.getByText('Child', { exact: true }).first().click({ button: 'right' });
        await explorer.getByRole('menuitem', { name: 'Copy', exact: true }).click();
        await explorer.waitForFunction(() => document.querySelector('#status').textContent === 'Copied Child');
        const systemPaths = JSON.parse(await windowsClipboard('ConvertTo-Json -Compress -InputObject @([System.Windows.Forms.Clipboard]::GetFileDropList())'));
        if (!systemPaths.length) console.error({ available: await external({ operation: 'clipboard' }), formats: await windowsClipboard('[System.Windows.Forms.Clipboard]::GetDataObject().GetFormats() | ConvertTo-Json -Compress') });
        assert.deepEqual(systemPaths.map(p => p.toLowerCase()), [path.join(folder, 'Child').toLowerCase()]);
        await explorer.locator('#listing').click({ button: 'right', position: { x: 8, y: 450 } });
        await explorer.getByRole('menuitem', { name: 'Paste', exact: true }).click();
        await explorer.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Copied to '));
        const duplicate = fs.readdirSync(folder).find(name => name !== 'Child' && name.startsWith('Child') && fs.statSync(path.join(folder, name)).isDirectory());
        assert(duplicate, 'same-folder paste did not make a duplicate');
        assert.equal(fs.readFileSync(path.join(folder, duplicate, 'inside.txt'), 'utf8'), 'Child document');
        const destination = path.join(folder, 'Paste destination');
        fs.mkdirSync(destination);
        const copied = await external({ operation: 'copy', path: text });
        assert.equal(copied.clipboard, true);
        assert.equal((await external({ operation: 'clipboard' })).available, true);
        assert.equal((await external({ operation: 'paste', path: destination })).aborted, false);
        assert.equal(fs.readFileSync(path.join(destination, path.basename(text)), 'utf8'), literal);
        fs.writeFileSync(path.join(destination, path.basename(text)), 'Keep the destination');
        const collision = external({ operation: 'paste', path: destination });
        collision.catch(() => {});
        await closeTestDialog('Replace or Skip Files');
        assert.equal((await collision).aborted, true);
        assert.equal(fs.readFileSync(path.join(destination, path.basename(text)), 'utf8'), 'Keep the destination');
        await windowsClipboard(`$files = New-Object System.Collections.Specialized.StringCollection; [void]$files.Add('${path.join(folder, 'Child').replaceAll("'", "''")}'); [System.Windows.Forms.Clipboard]::SetFileDropList($files)`);
        assert.equal((await external({ operation: 'paste', path: destination })).aborted, false);
        assert.equal(fs.readFileSync(path.join(destination, 'Child', 'inside.txt'), 'utf8'), 'Child document');
        await assert.rejects(external({ operation: 'paste', path: path.join(folder, 'Child') }), /cannot be copied into itself/i);
        assert.equal(fs.readFileSync(path.join(folder, 'Child', 'inside.txt'), 'utf8'), 'Child document');
      } finally { await restore(); }
    }],
    ['Markdown renders locally with source toggle, images and relative file links', async () => {
      await external({ operation: 'open', path: markdown, destination: 'tab' });
      await waitFor(() => filesPages().some(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === markdown.toLowerCase()), 'Markdown viewer did not open');
      const page = filesPages().find(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === markdown.toLowerCase());
      await page.locator('#markdown-preview h1').waitFor();
      assert.equal(await page.title(), 'README.md');
      for (const selector of ['.sidebar', '.toolbar', '.commandbar', 'footer']) assert.equal(await page.locator(selector).isVisible(), false);
      assert.equal(await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width === innerWidth), true);
      assert.equal(await page.locator('#markdown-preview h1').textContent(), 'Local Markdown');
      assert.equal(await page.locator('#markdown-preview table tbody td').last().textContent(), '42');
      await page.waitForFunction(() => document.querySelector('#markdown-preview img')?.naturalWidth > 0);
      await page.waitForFunction(() => document.querySelector('#markdown-preview img[alt="HTML pixel"]')?.naturalWidth > 0);
      assert.equal(await page.locator('#markdown-preview math').count(), 2);
      assert.equal(await page.locator('#markdown-preview mfrac').count(), 1);
      await page.waitForFunction(() => document.querySelector('#markdown-preview img.mermaid-diagram')?.naturalWidth > 0);
      assert.equal(await page.evaluate(() => window.markdownExecuted), undefined);
      await page.getByRole('button', { name: 'Markdown source', exact: true }).click();
      assert.equal(await page.locator('#text-preview').inputValue(), markdownText);
      await page.getByRole('button', { name: 'Markdown preview', exact: true }).click();
      await page.getByRole('link', { name: 'Related file', exact: true }).click();
      await waitFor(() => filesPages().some(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === path.join(folder, 'Child', 'inside.txt').toLowerCase()), 'relative Markdown link did not open');
    }],
    ...(process.env.FILES_REAL_MARKDOWN ? [['reported Markdown paper renders native math and every local HTML image', async () => {
      const source = process.env.FILES_REAL_MARKDOWN;
      await external({ operation: 'open', path: source, destination: 'tab' });
      await waitFor(() => filesPages().some(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === source.toLowerCase()), 'reported Markdown did not open');
      const page = filesPages().find(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === source.toLowerCase());
      await page.waitForFunction(() => document.querySelectorAll('#markdown-preview math').length > 20
        && document.querySelectorAll('#markdown-preview img').length === 6
        && [...document.querySelectorAll('#markdown-preview img')].every(image => image.naturalWidth > 0));
      assert.equal(await page.locator('#markdown-preview .katex-error').count(), 0);
      assert.equal(await page.locator('#markdown-preview mfrac').count() > 0, true);
      assert.equal(await page.locator('#markdown-preview math').first().evaluate(math => math.getBoundingClientRect().height > 0), true);
      if (process.env.FILES_REAL_SCREENSHOT) await page.screenshot({ path: process.env.FILES_REAL_SCREENSHOT });
      await page.getByRole('button', { name: 'Markdown source', exact: true }).click();
      assert.equal(await page.locator('#text-preview').inputValue(), fs.readFileSync(source, 'utf8').replace(/\r\n?/g, '\n'));
    }]] : []),
    ['browser reading and live selection context work for rendered local content without source fallback', async () => {
      const previous = new Set(filesPages());
      const opened = await external({ operation: 'open', path: markdown, destination: 'tab' });
      await waitFor(() => filesPages().some(page => !previous.has(page) && new URL(page.url()).searchParams.get('path')?.toLowerCase() === markdown.toLowerCase()), 'local document did not open');
      const read = await app.invoke('shell_page_read', { tab_id: opened.tab_id });
      assert(read.text.includes('Formatted document'));
      assert(!read.text.includes('**Formatted document**'));
      assert(!read.text.includes('Copy path'));
      assert.equal(read.next_offset, null);
      assert.equal(read.coverage.scope, 'loaded_document');
      await waitFor(async () => {
        const context = await app.invoke('shell_agent', { operation: 'context_get' });
        return context.page.tab_id === opened.tab_id && context.content?.chars > 0;
      }, 'local page context remained empty');
      const page = filesPages().find(page => !previous.has(page) && new URL(page.url()).searchParams.get('path')?.toLowerCase() === markdown.toLowerCase());
      await page.evaluate(() => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector('#markdown-preview p'));
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      });
      await waitFor(async () => (await app.invoke('shell_agent', { operation: 'context_get' })).page.selection?.includes('Formatted document'), 'local rendered selection was not available');
      await assert.rejects(app.invoke('shell_page_click', { tab_id: opened.tab_id, selector: '#markdown-source' }), /not a readable page/);
    }],
    ['generic browser text paging reads beyond the first page without losing Unicode', async () => {
      const content = '\ud83d\ude00' + 'Rendered browser text. '.repeat(4000) + 'Last line';
      const server = await listen((_request, response) => {
        response.setHeader('content-type', 'text/html; charset=utf-8');
        response.end(`<article>${content}</article>`);
      });
      try {
        const opened = await app.invoke('shell_tab', { operation: 'open', url: `http://127.0.0.1:${server.port}` });
        const first = await app.invoke('shell_page_read', { tab_id: opened.tab_id, limit: 60000 });
        assert.equal(Array.from(first.text).length, 60000);
        assert.equal(first.next_offset, 60000);
        const rest = await app.invoke('shell_page_read', { tab_id: opened.tab_id, offset: first.next_offset });
        assert.equal(first.text + rest.text, content);
        assert.equal(rest.next_offset, null);
        await app.invoke('shell_tab', { operation: 'close', tab_id: opened.tab_id });
      } finally { await new Promise(resolve => server.server.close(resolve)); }
    }],
    ['images decode in a viewer and PDFs open in the native browser viewer', async () => {
      await external({ operation: 'open', path: image, destination: 'tab' });
      await waitFor(() => filesPages().some(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === image.toLowerCase()), 'image viewer did not open');
      const page = filesPages().find(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === image.toLowerCase());
      try {
        await page.waitForFunction(() => [...document.images].some(image => image.complete && image.naturalWidth > 0), null, { timeout: 10000 });
      } catch (error) {
        console.error(await page.evaluate(() => ({ text: document.body.innerText, images: [...document.images].map(image => ({ complete: image.complete, width: image.naturalWidth, source: image.src.slice(0, 100) })) })));
        throw error;
      }
      const opened = await external({ operation: 'open', path: pdf, destination: 'tab' });
      assert.equal(opened.url, pathToFileURL(pdf).href);
      const pdfPage = await app.pageWith(/local\.pdf$/);
      assert(pdfPage);
      await pdfPage.waitForLoadState('domcontentloaded');
      const read = await app.invoke('shell_page_read', { tab_id: opened.tab_id, limit: 5 });
      assert.equal(read.text, 'Local');
      const rest = await app.invoke('shell_page_read', { tab_id: opened.tab_id, offset: read.next_offset });
      assert((read.text + rest.text).includes('Local file PDF'));
    }],
    ['automatic canvas opening preserves the explorer and explicit cells return their IDs', async () => {
      const canvas = await app.invoke('shell_canvas', { operation: 'open', cols: 2, rows: 1 });
      const source = await external({ operation: 'open', path: folder, destination: 'cell', canvas_id: canvas.canvas_id, cell: 0 });
      const opened = await external({ operation: 'open', path: text, tab_id: source.tab_id });
      assert.equal(opened.canvas_id, canvas.canvas_id);
      assert.equal(opened.cell, 1);
      assert.notEqual(opened.tab_id, source.tab_id);
      const state = await app.invoke('shell_canvas', { operation: 'state_get' });
      assert.equal(state.cells[0].tab_id, source.tab_id);
      const layered = await external({ operation: 'open', path: image, tab_id: source.tab_id });
      assert.equal(layered.cell, 1);
      await app.invoke('shell_tab', { operation: 'close', tab_id: layered.tab_id });
      assert.equal((await app.invoke('shell_canvas', { operation: 'state_get' })).cells[1].tab_id, opened.tab_id);
      await assert.rejects(external({ operation: 'open', path: text, destination: 'cell', canvas_id: canvas.canvas_id, cell: 20 }), /outside/i);
    }],
    ['typed local paths navigate the current cell and its readable address follows focus', async () => {
      const source = process.env.FILES_LOCAL_ADDRESS || markdown;
      const canvas = await app.invoke('shell_canvas', { operation: 'open', cols: 2, rows: 1 });
      const left = await external({ operation: 'open', path: folder, destination: 'cell', canvas_id: canvas.canvas_id, cell: 0 });
      const right = await external({ operation: 'open', path: text, destination: 'cell', canvas_id: canvas.canvas_id, cell: 1 });
      await app.invoke('shell_canvas', { operation: 'cell_focus', canvas_id: canvas.canvas_id, cell: 0 });
      await typeAddress(`"${source}"`, source);
      await waitFor(() => !!localPage(source), 'address input did not open local Markdown');
      await localPage(source).locator('#markdown-preview h1').first().waitFor();
      const sourceContent = await app.invoke('shell_page_read', { tab_id: left.tab_id });
      assert(sourceContent.text.includes(await localPage(source).locator('#markdown-preview h1').first().innerText()));
      assert.equal(sourceContent.next_offset, null);
      if (process.env.FILES_LOCAL_SELECTION) {
        const selected = process.env.FILES_LOCAL_SELECTION;
        assert(sourceContent.text.includes(selected));
        await localPage(source).evaluate(text => {
          const paragraph = [...document.querySelectorAll('p')].find(paragraph => paragraph.textContent.includes(text));
          if (!paragraph) throw new Error('The requested text was not rendered');
          const range = document.createRange(); range.selectNodeContents(paragraph);
          const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
        }, selected);
        await waitFor(async () => (await app.invoke('shell_agent', { operation: 'context_get' })).page.selection?.includes(selected), 'reported document selection was not available');
      }
      let state = await app.invoke('shell_canvas', { operation: 'state_get' });
      assert.equal(state.cells[0].tab_id, left.tab_id);
      assert.equal(state.cells[1].tab_id, right.tab_id);
      await waitFor(async () => (await app.shell.locator('#omnibox').inputValue()).toLowerCase() === source.toLowerCase(), 'Markdown address was not readable')
        .catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await app.shell.locator('#omnibox').inputValue())}`); });
      await app.invoke('shell_ui', { operation: 'shortcut', name: 'focus_omnibox' });
      await app.invoke('shell_canvas', { operation: 'cell_focus', canvas_id: canvas.canvas_id, cell: 1 });
      await waitFor(async () => (await app.shell.locator('#omnibox').inputValue()).toLowerCase() === text.toLowerCase(), 'cell focus retained the old address');
      await typeAddress(unsupported);
      await waitFor(() => filesPages().some(page => new URL(page.url()).searchParams.get('path')?.toLowerCase() === folder.toLowerCase()
        && page !== localPage(source)), 'unsupported address did not reveal its directory');
      await waitFor(async () => (await app.shell.locator('#omnibox').inputValue()).toLowerCase() === folder.toLowerCase(), 'unsupported address did not become the directory address')
        .catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await app.shell.locator('#omnibox').inputValue())}`); });
      const missing = path.join(folder, 'does-not-exist.zip');
      await typeAddress(missing);
      await waitFor(() => !!localPage(missing), 'missing local path was not handled locally');
      await localPage(missing).locator('#error').waitFor({ state: 'visible' });
      assert.notEqual(await localPage(missing).locator('#error').innerText(), '');
      await typeAddress(pathToFileURL(pdf).href, pdf);
      await waitFor(async () => (await app.invoke('shell_canvas', { operation: 'state_get' })).cells[1].url === pathToFileURL(pdf).href, 'PDF address did not reach the native viewer');
      await waitFor(async () => (await app.shell.locator('#omnibox').inputValue()).toLowerCase() === pdf.toLowerCase(), 'PDF did not show a readable local address');
      assert(await app.pageWith(/local\.pdf$/));
      state = await app.invoke('shell_canvas', { operation: 'state_get' });
      assert.equal(state.cells[1].tab_id, right.tab_id);
      await assert.rejects(external({ operation: 'open', path: text, destination: 'current', canvas_id: canvas.canvas_id }), /cannot specify/i);
    }],
    ['explicit Windows Explorer actions open folders and select files without launching them', async () => {
      await assert.rejects(external({ operation: 'reveal', path: path.join(folder, 'missing.zip') }), /cannot|not|os error/i);
      for (const target of [unsupported, path.join(folder, 'Child'), folder]) await revealInWindowsExplorer(target);
    }],
    ['Files is available from the shell without relaxing ordinary web navigation', async () => {
      assert.equal(await app.shell.locator('#new-files').count(), 1);
      const result = await rpc('tools/call', { name: 'shell_tab', arguments: { operation: 'open', url: pathToFileURL(text).href } });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /http/i);
    }],
    ['request-only Files views reconnect when the native MCP listener changes', async () => {
      const previous = new Set(filesPages());
      const current = await app.invoke('shell_settings', { operation: 'river_mcp_get' });
      const updated = await app.invoke('shell_settings', { operation: 'river_mcp_apply', value: { port: current.active_port, token: `${current.token}-files-test` } });
      info.token = updated.token;
      session = undefined;
      await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'files-reconnected', version: '1' } });
      await fetch(info.url, { method: 'POST', headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json', 'Mcp-Session-Id': session },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      await waitFor(async () => {
        const pages = filesPages().filter(page => !previous.has(page));
        if (pages.length !== previous.size) return false;
        return await Promise.all(pages.map(page => page.evaluate(async p => {
          if (!window.__shell) return false;
          return (await window.__shell.invoke('shell_files', { operation: 'stat', path: p })).viewer === 'text';
        }, text).catch(() => false))).then(values => values.every(Boolean));
      }, 'Files views did not reconnect');
      assert.equal((await external({ operation: 'stat', path: text })).viewer, 'text');
    }],
    ['closing the browser releases webviews before the window event loop exits', async () => {
      const closed = new Promise(resolve => app.child.once('close', (code, signal) => resolve({ code, signal })));
      await app.invoke('shell_window', { operation: 'close' }).catch(() => {});
      const result = await Promise.race([closed, sleep(12000).then(() => { throw new Error('browser did not shut down'); })]);
      assert.equal(result.code, 0, app.output());
      assert.equal(result.signal, null);
      assert.doesNotMatch(app.output(), /Failed to unregister class|panicked at/);
    }],
  ]);
} finally {
  if (session) await fetch(info.url, { method: 'DELETE', headers: { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': session } }).catch(() => {});
  if (app.child.exitCode === null && app.child.signalCode === null) app.child.kill();
  await app.close();
}
process.exitCode = failed ? 1 : 0;
