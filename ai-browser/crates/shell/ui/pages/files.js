import { bridge } from '../sidebar/mcp.js';
import { createImagePreviews } from './file-image-previews.js';
import { createTextEditor } from './file-text-editor.js';
import { createColumnResizer } from './file-columns.js';

const shell = bridge({ events: false });
const $ = id => document.getElementById(id);
const fileCall = (operation, args = {}) => shell.invoke('shell_files', { operation, ...args });
const imagePreviews = createImagePreviews(path => fileCall('read', { path }), document.querySelector('main'));
const state = { path: new URLSearchParams(location.search).get('path'), parent: null,
  entries: [], selected: -1, sort: 'name', descending: false, query: '', hidden: false,
  next: null, total: 0, request: 0, navigation: 0, file: null, readNext: null, zoom: null, retry: null,
  markdown: false, source: false, text: '', images: new Map(), clipboard: false, pasting: false };
let searchTimer;
let menuEntry;
let createKind;
let creating = false;
let clipboardRequest = 0;
let textRender = 0;
let breadcrumbKey = '';
createColumnResizer(document.querySelector('#file-list table'));
const textEditor = createTextEditor($('text-preview'), {
  saveButton: $('save-text'), undoButton: $('undo-text'), status: $('edit-status'),
  onChange(text, dirty) {
    state.text = text;
    if (state.file) document.title = `${dirty ? '* ' : ''}${state.file.name}`;
  },
  write: args => fileCall('write', { path: state.path, ...args }),
});

const icons = {
  folder: '<path fill="#d99a25" stroke="none" d="M2 5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/><path fill="#ffd66b" stroke="none" d="M2 9a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/>',
  file: '<path fill="var(--bg)" stroke="#8c98a7" d="M5 2h9l5 5v15H5z"/><path stroke="#8c98a7" d="M14 2v6h5M8 12h8M8 15h8M8 18h6"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2" fill="var(--bg)" stroke="#7c9cab"/><circle cx="9" cy="9" r="2" fill="#edc965" stroke="none"/><path fill="#6baf85" stroke="none" d="m4 19 6-7 4 4 3-4 3 7z"/>',
  code: '<path fill="var(--bg)" stroke="#8c98a7" d="M5 2h9l5 5v15H5z"/><path stroke="#597bcb" d="m10 11-3 3 3 3m4-6 3 3-3 3"/>',
  pdf: '<path fill="var(--bg)" stroke="#8c98a7" d="M5 2h9l5 5v15H5z"/><path stroke="#ce4e48" d="m8 18 4-9 4 9m-7-3h6"/>',
  drive: '<path fill="var(--panel)" stroke="#8c98a7" d="m5 5-3 9v5h20v-5l-3-9z"/><path d="M3 14h18m-4 3h2"/>',
  home: '<path stroke="#6289c7" fill="var(--selected)" d="m3 11 9-8 9 8v10h-6v-7H9v7H3z"/>',
  desktop: '<rect x="2" y="3" width="20" height="14" rx="1" stroke="#5d91bd" fill="var(--selected)"/><path d="M12 17v4m-5 0h10"/>',
  documents: '<path stroke="#699ac4" d="M6 2h9l4 4v16H6zM9 10h7m-7 4h7m-7 4h5"/>',
  downloads: '<path stroke="#55a085" d="M12 2v13m-5-5 5 5 5-5M4 17v4h16v-4"/>',
  back: '<path d="M19 12H5m6-6-6 6 6 6"/>',
  forward: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  up: '<path d="M12 20V4m-6 6 6-6 6 6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2 6m2-13v7h-7"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 6 6"/>',
  details: '<path d="M3 5h2m3 0h13M3 12h2m3 0h13M3 19h2m3 0h13"/>',
  grid: '<path d="M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z"/>',
  open: '<path d="M9 5H4v15h15v-5M13 3h8v8m0-8L10 14"/>',
  copy: '<rect x="8" y="7" width="12" height="15" rx="1"/><path d="M15 7V2H3v15h5"/>',
  paste: '<path d="M8 5H5v17h14V5h-3M8 12h8m-8 4h8"/><rect x="8" y="2" width="8" height="5" rx="1"/>',
  sort: '<path d="M4 5h16M4 12h11M4 19h6"/>',
};
function iconElement(kind, className = '') {
  const icon = document.createElement('span');
  icon.className = `icon ${className}`;
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${icons[kind] || icons.file}</svg>`;
  return icon;
}
for (const element of document.querySelectorAll('[data-icon]')) element.append(iconElement(element.dataset.icon));

function showError(error, retry = null) {
  $('error-message').textContent = error instanceof Error ? error.message : String(error);
  $('error').hidden = false;
  $('retry').hidden = !retry;
  state.retry = retry;
}
function clearError() { $('error').hidden = true; state.retry = null; }
async function attempt(action) {
  clearError();
  try { await action(); } catch (error) { showError(error, action); }
}
function status(text) { $('status').textContent = text; }
function basename(path) { return path?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path || 'Files'; }
function parentPath(path) {
  const clean = path.replace(/[\\/]+$/, '');
  const index = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
  return index < 0 ? null : clean.slice(0, index === 0 || (index === 2 && clean[1] === ':') ? index + 1 : index);
}
function locationUrl(path) {
  const url = new URL('files.html', location.href);
  if (path) url.searchParams.set('path', path);
  return url.href;
}
async function navigate(path, { record = true, check = false } = {}) {
  const navigation = ++state.navigation;
  clearTimeout(searchTimer);
  if (path && check) {
    const entry = await fileCall('stat', { path });
    if (navigation !== state.navigation) return;
    if (entry.kind !== 'directory') return fileCall('open', { path: entry.path, destination: 'auto' });
    path = entry.path;
  }
  ++state.request;
  imagePreviews.show([]);
  state.path = path || null;
  state.parent = null;
  state.entries = [];
  state.next = null;
  state.total = 0;
  state.query = '';
  $('search').value = '';
  $('path').value = path || '';
  $('path-form').hidden = true;
  $('up').disabled = true;
  $('welcome').hidden = !!path;
  $('listing').hidden = !path;
  $('listing').setAttribute('aria-busy', 'false');
  $('loading').hidden = true;
  document.querySelector('main').scrollTop = 0;
  closeMenu();
  clearError();
  select(-1);
  if (record && location.href !== locationUrl(path)) history.pushState(null, '', locationUrl(path));
  updateLocations();
  document.title = path ? `${path} — Files` : 'Files';
  breadcrumbs([{ name: path || 'Files', path: path || '' }]);
  if (path) { await list(); refreshClipboard(); return; }
  $('search').disabled = true;
  for (const id of ['sort', 'sort-direction', 'details', 'grid', 'hidden-files']) $(id).disabled = true;
  status('Choose a folder to begin');
}
function userNavigate(path, check = false) { return attempt(() => navigate(path, { check })); }
function updateLocations() {
  for (const button of document.querySelectorAll('#places button, #home-locations button')) {
    const path = button.title;
    const current = path === state.path || (/^[a-z]:[\\/]|^\\\\/i.test(path) && path.toLowerCase() === state.path?.toLowerCase());
    if (current) button.setAttribute('aria-current', 'location');
    else button.removeAttribute('aria-current');
  }
  const home = document.querySelector('.brand');
  if (!state.path) home.setAttribute('aria-current', 'page');
  else home.removeAttribute('aria-current');
}
function editPath() {
  $('path-form').hidden = false;
  $('path').value = state.path || '';
  $('path').focus();
  $('path').select();
}
function renderLocations(locations) {
  const nav = $('places');
  nav.replaceChildren();
  const home = $('home-locations');
  home.replaceChildren();
  $('copy-path').disabled = !state.path;
  for (const id of ['sort', 'sort-direction', 'details', 'grid', 'hidden-files']) $(id).disabled = true;
  if (!state.path) document.querySelector('.brand').setAttribute('aria-current', 'page');
  for (const place of locations) {
    const kind = /^[a-z]:[\\/]?$/i.test(place.path) ? 'drive' : ({ Home: 'home', Desktop: 'desktop', Documents: 'documents', Downloads: 'downloads', Pictures: 'image' })[place.name] || 'folder';
    for (const destination of [nav, home]) {
      const button = document.createElement('button');
      button.className = 'place';
      button.title = place.path;
      const name = document.createElement('span');
      name.className = 'place-name';
      name.textContent = place.name;
      button.append(iconElement(kind, 'place-icon'), name);
      if (place.path === state.path) button.setAttribute('aria-current', 'location');
      button.addEventListener('click', () => userNavigate(place.path));
      destination.append(button);
    }
  }
  if (!locations.length) {
    const note = document.createElement('span');
    note.className = 'no-places';
    note.textContent = 'Enter a path to start';
    nav.append(note);
  }
}
function breadcrumbs(crumbs) {
  const key = JSON.stringify(crumbs);
  if (key === breadcrumbKey) return;
  breadcrumbKey = key;
  $('breadcrumbs').replaceChildren();
  for (const [index, crumb] of crumbs.entries()) {
    if (index) {
      const divider = document.createElement('span');
      divider.className = 'crumb-divider';
      divider.textContent = '›';
      divider.setAttribute('aria-hidden', 'true');
      $('breadcrumbs').append(divider);
    }
    const button = document.createElement('button');
    button.textContent = crumb.name;
    button.title = crumb.path;
    if (index === crumbs.length - 1) button.setAttribute('aria-current', 'location');
    button.addEventListener('click', () => index === crumbs.length - 1 ? editPath() : userNavigate(crumb.path));
    $('breadcrumbs').append(button);
  }
  $('breadcrumbs').scrollLeft = $('breadcrumbs').scrollWidth;
}
function bytes(size) {
  if (size == null) return '—';
  if (size < 1024) return `${size} B`;
  const unit = Math.min(Math.floor(Math.log(size) / Math.log(1024)), 4);
  return `${(size / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
}
function type(entry) {
  return entry.kind === 'directory' ? 'Folder' : entry.extension ? `${entry.extension.replace(/^\./, '').toUpperCase()} file` : entry.kind === 'file' ? 'File' : 'Other';
}
function modified(value) {
  if (value == null) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
function select(index) {
  state.selected = index >= 0 && index < state.entries.length ? index : -1;
  for (const [i, row] of [...$('entries').children].entries()) row.setAttribute('aria-selected', String(i === state.selected));
  const entry = state.entries[state.selected];
  $('command-open').disabled = !entry;
  $('copy-path').disabled = !entry && !state.path;
  updateClipboardButtons();
  $('selection-status').textContent = entry ? `Selected: ${entry.name}` : '';
  if (entry) {
    const id = `entry-${state.selected}`;
    $('file-list').setAttribute('aria-activedescendant', id);
    $(id)?.scrollIntoView({ block: 'nearest' });
  } else $('file-list').removeAttribute('aria-activedescendant');
}
async function open(entry, destination = 'auto') {
  if (!entry) return;
  if (entry.kind === 'directory' && destination === 'auto') return navigate(entry.path);
  if (entry.kind !== 'directory' && !entry.viewer) {
    if (destination === 'auto') {
      const parent = parentPath(entry.path);
      if (parent !== state.path) await navigate(parent);
      selectEntry(entry);
      return;
    }
  }
  await fileCall('open', { path: entry.path, destination });
  status(`Opened ${entry.name}${destination === 'cell' ? ' in a cell' : destination === 'tab' ? ' in a new tab' : ''}`);
}
function selectEntry(entry) {
  if (!state.entries.some(item => item.path === entry.path)) {
    state.entries.push(entry);
    state.total = Math.max(state.total, state.entries.length);
    if (state.entries.length >= state.total) state.next = null;
    renderEntries();
  }
  select(state.entries.findIndex(item => item.path === entry.path));
  status(`Selected ${entry.name}`);
}
function renderEntries() {
  const fragment = document.createDocumentFragment();
  for (const [index, entry] of state.entries.entries()) {
    const row = document.createElement('tr');
    row.id = `entry-${index}`;
    row.setAttribute('aria-selected', 'false');
    row.setAttribute('role', 'row');
    row.title = entry.path;
    const nameCell = document.createElement('td');
    const name = document.createElement('div');
    name.className = 'filename';
    const kind = entry.kind === 'directory' ? 'folder' : entry.viewer === 'image' ? 'image' : entry.viewer === 'pdf' ? 'pdf' : /^(py|ps1|js|ts|rs|sh|json|html|css)$/i.test(entry.extension) ? 'code' : 'file';
    const icon = iconElement(kind, `file-icon${kind === 'folder' ? ' folder' : ''}`);
    const text = document.createElement('span');
    text.className = 'filename-text';
    text.textContent = entry.name;
    name.append(icon, text);
    nameCell.append(name);
    row.append(nameCell);
    for (const text of [modified(entry.modified_ms), type(entry), entry.kind === 'directory' ? '' : bytes(entry.size)]) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    row.addEventListener('click', () => { select(index); $('file-list').focus({ preventScroll: true }); });
    row.addEventListener('dblclick', () => attempt(() => open(entry)));
    row.addEventListener('contextmenu', event => { event.preventDefault(); select(index); showMenu(entry, event.clientX, event.clientY); });
    fragment.append(row);
  }
  $('entries').replaceChildren(fragment);
  updateImagePreviews();
  select(state.selected);
  $('empty').hidden = state.entries.length !== 0;
  $('empty-title').textContent = state.query ? 'No matching files' : 'This folder is empty';
  $('empty-description').textContent = state.query ? 'Try another filename or clear your search.' : 'There’s nothing to display here.';
  $('load-more').hidden = state.next == null;
  status(`${state.entries.length.toLocaleString()} of ${state.total.toLocaleString()} items${state.query ? ' matching search' : ''}`);
}
function updateImagePreviews() {
  const targets = [];
  if ($('file-list').classList.contains('grid')) {
    for (const [index, entry] of state.entries.entries()) {
      if (entry.kind === 'file' && entry.viewer === 'image') targets.push({ entry, element: $(`entry-${index}`).querySelector('.file-icon') });
    }
  }
  imagePreviews.show(targets);
}
async function list(more = false) {
  const request = ++state.request;
  const selectedPath = state.entries[state.selected]?.path;
  $('listing').setAttribute('aria-busy', 'true');
  $('load-more').disabled = true;
  if (!more) { imagePreviews.show([]); $('loading').hidden = false; $('listing').hidden = true; }
  clearError();
  try {
    const result = await fileCall('list', { path: state.path, offset: more ? state.next : 0, limit: 200,
      sort: state.sort, descending: state.descending, query: state.query, hidden: state.hidden });
    if (request !== state.request) return;
    state.path = result.path;
    if (new URLSearchParams(location.search).get('path') !== result.path) history.replaceState(null, '', locationUrl(result.path));
    state.parent = result.parent;
    state.entries = more ? [...new Map([...state.entries, ...result.entries].map(entry => [entry.path, entry])).values()] : result.entries;
    state.next = result.next_offset;
    state.total = result.total;
    state.selected = state.entries.findIndex(entry => entry.path === selectedPath);
    $('heading').textContent = basename(result.path);
    $('location-subtitle').textContent = result.path;
    $('search').disabled = false;
    for (const id of ['sort', 'sort-direction', 'details', 'grid', 'hidden-files']) $(id).disabled = false;
    $('up').disabled = !state.parent;
    document.title = `${result.path} — Files`;
    $('path').value = result.path;
    updateLocations();
    breadcrumbs(result.breadcrumbs || [{ name: basename(result.path), path: result.path }]);
    renderEntries();
  } catch (error) {
    if (request !== state.request) return;
    showError(error, () => list(more));
    status('Could not load folder');
  } finally {
    if (request === state.request) {
      $('loading').hidden = true;
      $('listing').hidden = false;
      $('listing').setAttribute('aria-busy', 'false');
      $('load-more').disabled = false;
    }
  }
}
function imageZoom(value) {
  state.zoom = value;
  const image = $('image-preview');
  image.classList.toggle('actual-size', value != null);
  image.style.width = value == null ? '' : `${image.naturalWidth * value}px`;
  $('zoom-level').textContent = value == null ? 'Fit' : `${Math.round(value * 100)}%`;
}
function fileReference(reference) {
  const encoded = path => path.replace(/\\/g, '/').split('/').map(part => /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/');
  const fileUrl = path => `file://${path.startsWith('/') ? '' : '/'}${encoded(path)}`;
  const base = fileUrl(state.path.replace(/\\/g, '/'));
  const url = new URL(/^[a-z]:[\\/]/i.test(reference) ? fileUrl(reference) : reference.replace(/\\/g, '/'), base);
  if (url.protocol !== 'file:') return null;
  let path = (url.hostname ? `//${url.hostname}` : '') + decodeURIComponent(url.pathname);
  if (/^[a-z]:[\\/]|^\\\\/i.test(state.path)) path = path.replace(/^\/([a-z]:\/)/i, '$1').replace(/\//g, '\\');
  return path;
}
async function markdownImages(preview) {
  const images = [...preview.querySelectorAll('img[data-file-src]')];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, images.length) }, async () => {
    while (next < images.length) {
      const image = images[next++];
      if (!image.isConnected) continue;
      try {
        const path = fileReference(image.dataset.fileSrc);
        if (!path || /^(\\\\|\/\/)/.test(path)) throw new Error('Remote images are not loaded automatically.');
        if (!state.images.has(path)) state.images.set(path, fileCall('read', { path }));
        const result = await state.images.get(path);
        if (result.kind !== 'image' || !/^data:image\/[a-z0-9.+-]+[;,]/i.test(result.data_url)) throw new Error('No image preview available.');
        if (image.isConnected) image.src = result.data_url;
      } catch (error) { image.title = error instanceof Error ? error.message : String(error); }
    }
  }));
}
async function renderText() {
  const render = ++textRender;
  const preview = $('markdown-preview');
  const rendered = state.markdown && !state.source;
  $('text-preview').hidden = rendered;
  preview.hidden = !rendered;
  $('markdown-controls').hidden = !state.markdown;
  $('markdown-rendered').setAttribute('aria-pressed', String(!state.source));
  $('markdown-source').setAttribute('aria-pressed', String(state.source));
  if (!rendered) return;
  const { renderMarkdown, renderDiagrams } = await import('../sidebar/file-markdown.js');
  if (render !== textRender) return;
  const fragment = renderMarkdown(state.text);
  const anchors = new Set();
  for (const heading of fragment.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const slug = heading.textContent.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    let anchor = slug;
    for (let suffix = 1; anchors.has(anchor); suffix++) anchor = `${slug}-${suffix}`;
    anchors.add(anchor);
    heading.id = `markdown-${anchor}`;
  }
  for (const link of fragment.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href');
    if (/^(https?:)?\/\//i.test(href)) {
      if (href.startsWith('//')) link.setAttribute('href', `https:${href}`);
      link.target = '_blank'; link.rel = 'noopener noreferrer';
    }
  }
  preview.replaceChildren(fragment);
  void markdownImages(preview);
  void renderDiagrams(preview).catch(error => {
    for (const code of preview.querySelectorAll('code.language-mermaid')) code.title = String(error);
  });
}
async function readFile(more = false, limit = 65536) {
  const path = state.path, navigation = state.navigation;
  const request = ++state.request;
  $('read-more').disabled = true;
  $('viewer').setAttribute('aria-busy', 'true');
  try {
    const result = await fileCall('read', { path, offset: more ? state.readNext : 0, limit,
      ...(more && textEditor.version ? { file_version: textEditor.version } : {}) });
    if (path !== state.path || navigation !== state.navigation || request !== state.request) return false;
    if (result.kind === 'text') {
      state.text = more ? state.text + result.text : result.text;
      textEditor.load(state.text, result);
      document.title = state.file.name;
      state.readNext = result.next_offset;
      $('text-controls').hidden = false;
      $('read-more').hidden = state.readNext == null;
      $('viewer-info').textContent = `${bytes(result.size)} · ${result.encoding || 'Text'}${result.truncated ? ' · Partial preview' : ''}`;
      status(result.truncated ? 'Showing part of this file · Load more to continue' : 'File preview');
      await renderText();
    } else if (result.kind === 'image') {
      if (!/^data:image\/[a-z0-9.+-]+[;,]/i.test(result.data_url)) throw new Error('Invalid image preview data.');
      $('image-controls').hidden = false;
      $('image-stage').hidden = false;
      $('image-preview').alt = state.file.name;
      $('image-preview').src = result.data_url;
      $('viewer-info').textContent = `${bytes(result.size)} · ${result.mime_type}`;
      imageZoom(null);
      status('Image preview');
    } else throw new Error('No supported preview was returned.');
    return true;
  } finally {
    if (request === state.request) {
      $('read-more').disabled = false;
      $('viewer').setAttribute('aria-busy', 'false');
    }
  }
}
async function viewer(entry) {
  state.file = entry;
  document.body.classList.add('file-viewer');
  $('document-toolbar').hidden = false;
  document.body.classList.remove('opening');
  $('loading').hidden = true;
  state.markdown = entry.viewer === 'text' && /\.(md|markdown)$/i.test(entry.name);
  state.parent = parentPath(entry.path);
  $('up').disabled = !state.parent;
  $('viewer').hidden = false;
  $('heading').textContent = entry.name;
  $('heading').title = entry.name;
  $('location-subtitle').textContent = entry.path;
  document.title = entry.name;
  $('viewer-name').textContent = entry.name;
  $('viewer-name').title = entry.path;
  $('viewer-info').textContent = `${type(entry)} · ${bytes(entry.size)}`;
  if (entry.viewer === 'text' || entry.viewer === 'image') return readFile();
  $('unsupported').hidden = false;
  if (entry.viewer === 'pdf') {
    $('unsupported-title').textContent = 'Ready to open this PDF';
    $('unsupported-description').textContent = 'Open this file in the browser’s PDF viewer.';
    $('open-pdf').hidden = false;
  }
  status(entry.viewer === 'pdf' ? 'PDF document' : 'No preview available');
}
function updateClipboardButtons() {
  $('copy-files').disabled = state.file || !state.entries[state.selected];
  $('paste-files').disabled = state.file || !state.path || !state.clipboard || state.pasting;
  $('context-paste').disabled = !state.clipboard || state.pasting;
}
async function refreshClipboard() {
  if (state.file || !state.path) return;
  const request = ++clipboardRequest;
  let available = false;
  try { available = (await fileCall('clipboard')).available; } catch {}
  if (request !== clipboardRequest) return;
  state.clipboard = !!available;
  updateClipboardButtons();
}
async function copyEntry(entry) {
  if (!entry) return;
  await fileCall('copy', { path: entry.path });
  ++clipboardRequest;
  state.clipboard = true;
  updateClipboardButtons();
  status(`Copied ${entry.name}`);
}
async function pasteFiles(path = state.path) {
  if (!path || state.file || state.pasting) return;
  const viewPath = state.path;
  const navigation = state.navigation;
  const sameView = () => navigation === state.navigation && viewPath === state.path;
  state.pasting = true;
  updateClipboardButtons();
  status('Copying files…');
  try {
    const result = await fileCall('paste', { path });
    if (!sameView()) return;
    if (path === viewPath) { clearTimeout(searchTimer); state.query = ''; $('search').value = ''; }
    await list();
    if (sameView()) status(result.aborted ? 'Copy cancelled or incomplete' : `Copied to ${basename(path)}`);
  } catch (error) {
    if (sameView()) await list();
    throw error;
  } finally {
    state.pasting = false;
    updateClipboardButtons();
    refreshClipboard();
  }
}
function closeMenu(focus = false) {
  $('context-menu').hidden = true;
  $('new-menu').hidden = true;
  $('context-new').setAttribute('aria-expanded', 'false');
  if (focus) $('file-list').focus();
}
function showMenu(entry, x, y) {
  menuEntry = entry;
  const menu = $('context-menu');
  $('context-item-actions').hidden = !entry;
  $('context-background-actions').hidden = !!entry;
  $('context-paste').hidden = !!entry && entry.kind !== 'directory';
  updateClipboardButtons();
  refreshClipboard();
  $('new-menu').hidden = true;
  $('context-new').setAttribute('aria-expanded', 'false');
  menu.hidden = false;
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`;
  [...menu.querySelectorAll('button')].find(button => button.getClientRects().length)?.focus();
}
function showNewMenu(focus = true) {
  const menu = $('new-menu');
  const anchor = $('context-new').getBoundingClientRect();
  menu.hidden = false;
  $('context-new').setAttribute('aria-expanded', 'true');
  menu.style.left = `${Math.max(4, anchor.right + menu.offsetWidth < innerWidth ? anchor.right : anchor.left - menu.offsetWidth)}px`;
  menu.style.top = `${Math.max(4, Math.min(anchor.top, innerHeight - menu.offsetHeight - 4))}px`;
  if (focus) menu.querySelector('button').focus();
}
function newItem(kind) {
  if (!state.path || state.file) return;
  clearTimeout(searchTimer);
  createKind = kind;
  $('create-title').textContent = kind === 'directory' ? 'New folder' : 'New text document';
  $('create-name').value = kind === 'directory' ? 'New folder' : 'New Text Document.txt';
  $('create-error').hidden = true;
  $('create-dialog').showModal();
  $('create-name').focus();
  $('create-name').setSelectionRange(0, $('create-name').value.length - (kind === 'file' ? 4 : 0));
}

$('back').addEventListener('click', () => history.back());
$('forward').addEventListener('click', () => history.forward());
$('up').addEventListener('click', () => { if (state.parent) userNavigate(state.parent); });
$('refresh').addEventListener('click', () => attempt(async () => {
  ++state.navigation;
  if (state.path) return list();
  const result = await fileCall('roots');
  renderLocations(result.places);
}));
document.querySelector('.brand').addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  userNavigate(null);
});
addEventListener('popstate', () => {
  if (!state.file) attempt(() => navigate(new URLSearchParams(location.search).get('path'), { record: false }));
});
$('edit-path').addEventListener('click', editPath);
$('choose-path').addEventListener('click', editPath);
document.querySelector('.address').addEventListener('click', event => {
  if (!event.target.closest('button, input, form')) editPath();
});
$('path-form').addEventListener('focusout', event => {
  if ($('path-form').contains(event.relatedTarget)) return;
  $('path-form').hidden = true;
  $('path').value = state.path || '';
});
new ResizeObserver(() => { $('breadcrumbs').scrollLeft = $('breadcrumbs').scrollWidth; }).observe($('breadcrumbs'));
$('command-open').addEventListener('click', () => attempt(() => open(state.entries[state.selected])));
$('copy-files').addEventListener('click', () => {
  const entry = state.entries[state.selected];
  attempt(() => copyEntry(entry));
});
$('paste-files').addEventListener('click', () => {
  const path = state.path;
  attempt(() => pasteFiles(path));
});
$('copy-path').addEventListener('click', () => attempt(async () => {
  await navigator.clipboard.writeText(state.entries[state.selected]?.path || state.path);
  status('Path copied');
  refreshClipboard();
}));
$('path-form').addEventListener('submit', event => {
  event.preventDefault();
  const path = $('path').value.trim();
  if (path) userNavigate(path, true);
});
$('retry').addEventListener('click', () => { const retry = state.retry; if (retry) attempt(retry); });
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  state.query = $('search').value;
  searchTimer = setTimeout(() => list(), 180);
});
$('hidden-files').addEventListener('change', () => {
  state.hidden = $('hidden-files').checked;
  if (state.path && !state.file) list();
});
for (const button of document.querySelectorAll('[data-sort]')) button.addEventListener('click', () => {
  const sort = button.dataset.sort;
  state.descending = state.sort === sort ? !state.descending : false;
  state.sort = sort;
  $('sort').value = sort;
  $('sort-direction').setAttribute('aria-pressed', String(state.descending));
  $('sort-direction').replaceChildren(iconElement(state.descending ? 'down' : 'up'));
  for (const other of document.querySelectorAll('[data-sort]')) {
    const active = other === button;
    other.closest('th').setAttribute('aria-sort', active ? state.descending ? 'descending' : 'ascending' : 'none');
    other.querySelector('.sort-mark').textContent = active ? state.descending ? '↓' : '↑' : '';
  }
  if (state.path && !state.file) list();
});
$('sort').addEventListener('change', () => document.querySelector(`[data-sort="${$('sort').value}"]`).click());
$('sort-direction').addEventListener('click', () => document.querySelector(`[data-sort="${state.sort}"]`).click());
for (const mode of ['details', 'grid']) $(mode).addEventListener('click', () => {
  $('file-list').classList.toggle('grid', mode === 'grid');
  for (const name of ['details', 'grid']) $(name).setAttribute('aria-pressed', String(mode === name));
  updateImagePreviews();
});
$('load-more').addEventListener('click', () => { if (state.next != null) list(true); });
$('read-more').addEventListener('click', () => attempt(() => readFile(true)));
$('save-text').addEventListener('click', () => attempt(() => textEditor.save()));
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's' && !$('text-controls').hidden) {
    event.preventDefault();
    attempt(() => textEditor.save());
  }
});
for (const mode of ['rendered', 'source']) $(`markdown-${mode}`).addEventListener('click', () => {
  state.source = mode === 'source';
  attempt(renderText);
});
$('markdown-preview').addEventListener('click', event => {
  const link = event.target.closest('a[href]');
  if (!link) return;
  const href = link.getAttribute('href');
  if (/^https?:\/\//i.test(href)) return;
  event.preventDefault();
  attempt(async () => {
    if (href.startsWith('#')) {
      $('markdown-preview').querySelector(`#${CSS.escape(`markdown-${decodeURIComponent(href.slice(1))}`)}`)?.scrollIntoView();
      return;
    }
    const path = fileReference(href);
    if (!path) throw new Error('This link type is not supported.');
    await fileCall('open', { path, destination: 'auto' });
  });
});
$('open-pdf').addEventListener('click', () => attempt(() => open(state.file)));
$('zoom-in').addEventListener('click', () => imageZoom(Math.min(8, (state.zoom ?? fitScale()) * 1.25)));
$('zoom-out').addEventListener('click', () => imageZoom(Math.max(.05, (state.zoom ?? fitScale()) / 1.25)));
$('zoom-fit').addEventListener('click', () => imageZoom(null));
$('zoom-reset').addEventListener('click', () => imageZoom(1));
function fitScale() {
  const image = $('image-preview');
  return image.naturalWidth ? image.clientWidth / image.naturalWidth : 1;
}
$('image-preview').addEventListener('error', () => showError(new Error('This image could not be decoded.')));
$('listing').addEventListener('contextmenu', event => {
  if (event.target.closest('#entries tr')) return;
  event.preventDefault();
  select(-1);
  showMenu(null, event.clientX, event.clientY);
});
$('file-list').addEventListener('keydown', event => {
  if (event.target !== $('file-list')) return;
  const count = state.entries.length;
  const grid = $('file-list').classList.contains('grid');
  const columns = grid && count ? Math.max(1, Math.round($('entries').clientWidth / $('entries').firstElementChild.getBoundingClientRect().width)) : 1;
  let next = state.selected;
  switch (event.key) {
    case 'ArrowDown': next = state.selected < 0 ? 0 : Math.min(count - 1, next + columns); break;
    case 'ArrowUp': if (event.altKey) return; next = Math.max(0, next - columns); break;
    case 'ArrowRight': if (event.altKey || !grid) return; next = Math.min(count - 1, next + 1); break;
    case 'ArrowLeft': if (event.altKey || !grid) return; next = Math.max(0, next - 1); break;
    case 'Home': next = 0; break;
    case 'End': next = count - 1; break;
    case 'Enter': event.preventDefault(); attempt(() => open(state.entries[state.selected])); return;
    case 'ContextMenu':
    case 'F10': {
      if (event.key === 'F10' && !event.shiftKey) return;
      const entry = state.entries[state.selected];
      event.preventDefault();
      const rect = (entry ? $(`entry-${state.selected}`) : $('file-list')).getBoundingClientRect();
      showMenu(entry || null, rect.x + 30, rect.y + 20);
      return;
    }
    default: return;
  }
  event.preventDefault();
  if (count) select(next);
});
$('context-menu').addEventListener('click', event => {
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (!action) return;
  if (action === 'new') { showNewMenu(); return; }
  const entry = menuEntry;
  const pastePath = entry?.kind === 'directory' ? entry.path : state.path;
  closeMenu(true);
  if (action === 'new-folder' || action === 'new-file') { newItem(action === 'new-folder' ? 'directory' : 'file'); return; }
  attempt(async () => {
    if (action === 'copy-path') { await navigator.clipboard.writeText(entry.path); status('Path copied'); refreshClipboard(); }
    else if (action === 'copy') await copyEntry(entry);
    else if (action === 'paste') await pasteFiles(pastePath);
    else if (action === 'reveal') {
      const path = entry?.path || state.path;
      await fileCall('reveal', { path });
      status(`Opened Windows Explorer for ${basename(path)}`);
    }
    else if (action === 'properties') {
      const path = entry?.path || state.path;
      await fileCall('properties', { path });
      status(`Properties opened for ${basename(path)}`);
    }
    else await open(entry, action);
  });
});
$('context-new').addEventListener('pointerenter', () => showNewMenu(false));
$('create-cancel').addEventListener('click', () => $('create-dialog').close());
$('create-dialog').addEventListener('cancel', event => { if (creating) event.preventDefault(); });
$('create-dialog').addEventListener('close', () => $('file-list').focus({ preventScroll: true }));
$('create-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (creating) return;
  const path = state.path;
  const navigation = state.navigation;
  creating = true;
  $('create-error').hidden = true;
  $('create-submit').disabled = $('create-cancel').disabled = true;
  try {
    const item = await fileCall('create', { path, name: $('create-name').value, kind: createKind });
    if (navigation !== state.navigation || path !== state.path) { $('create-dialog').close(); return; }
    state.query = '';
    $('search').value = '';
    if (item.name.startsWith('.')) { state.hidden = true; $('hidden-files').checked = true; }
    await list();
    if (navigation !== state.navigation || path !== state.path) { $('create-dialog').close(); return; }
    if (!state.entries.some(entry => entry.path === item.path)) {
      state.entries.push(item);
      state.total = Math.max(state.total, state.entries.length);
      if (state.entries.length >= state.total) state.next = null;
      renderEntries();
    }
    $('create-dialog').close();
    select(state.entries.findIndex(entry => entry.path === item.path));
    status(`Created ${item.name}`);
  } catch (error) {
    $('create-error').textContent = error instanceof Error ? error.message : String(error);
    $('create-error').hidden = false;
    $('create-name').focus();
  } finally {
    creating = false;
    $('create-submit').disabled = $('create-cancel').disabled = false;
  }
});
$('context-menu').addEventListener('keydown', event => {
  const submenu = event.target.closest('#new-menu');
  if (!submenu && event.key === 'ArrowRight' && document.activeElement === $('context-new')) { event.preventDefault(); showNewMenu(); return; }
  if (submenu && (event.key === 'ArrowLeft' || event.key === 'Escape')) {
    event.preventDefault(); event.stopPropagation();
    $('new-menu').hidden = true;
    $('context-new').setAttribute('aria-expanded', 'false');
    $('context-new').focus();
    return;
  }
  const menu = submenu || $('context-menu');
  const buttons = [...menu.querySelectorAll('button')].filter(button => button.closest('[role="menu"]') === menu && button.getClientRects().length && !button.disabled);
  let index = buttons.indexOf(document.activeElement);
  if (event.key === 'ArrowDown') index = (index + 1) % buttons.length;
  else if (event.key === 'ArrowUp') index = (index + buttons.length - 1) % buttons.length;
  else if (event.key === 'Home') index = 0;
  else if (event.key === 'End') index = buttons.length - 1;
  else if (event.key === 'Escape' || event.key === 'Tab') { closeMenu(true); event.preventDefault(); return; }
  else return;
  event.preventDefault(); buttons[index].focus();
});
document.addEventListener('pointerdown', event => { if (!$('context-menu').contains(event.target)) closeMenu(); });
addEventListener('resize', () => closeMenu());
addEventListener('focus', refreshClipboard);
document.addEventListener('keydown', event => {
  if ($('create-dialog').open) return;
  const editing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target.isContentEditable;
  if (!editing && !state.file && !event.altKey && !event.shiftKey && (event.ctrlKey || event.metaKey)) {
    const key = event.key.toLowerCase();
    if (key === 'c' && state.entries[state.selected] && !getSelection()?.toString()) {
      const entry = state.entries[state.selected];
      event.preventDefault(); closeMenu(); attempt(() => copyEntry(entry)); return;
    }
    if (key === 'v' && state.path) {
      const path = state.path;
      event.preventDefault(); closeMenu(); attempt(() => pasteFiles(path)); return;
    }
  }
  if (!state.file && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') { event.preventDefault(); editPath(); }
  else if (event.key === 'Escape') {
    closeMenu();
    if (!$('path-form').hidden) { $('path-form').hidden = true; $('edit-path').focus(); }
  } else if (!editing) {
    if (event.altKey && event.key === 'ArrowLeft') { event.preventDefault(); history.back(); }
    else if (event.altKey && event.key === 'ArrowRight') { event.preventDefault(); history.forward(); }
    else if (!state.file && ((event.altKey && event.key === 'ArrowUp') || event.key === 'Backspace')) { event.preventDefault(); if (state.parent) userNavigate(state.parent); }
  }
});

async function initialize() {
  $('loading').hidden = false;
  try {
    let reveal = null;
    if (state.path) {
      const entry = await fileCall('stat', { path: state.path });
      if (entry.kind !== 'directory') {
        if (entry.viewer === 'pdf') {
          await fileCall('open', { path: entry.path, destination: 'current' });
          return;
        }
        if (entry.viewer) { await viewer(entry); return; }
        reveal = entry;
        state.path = parentPath(entry.path);
        history.replaceState(null, '', locationUrl(state.path));
      }
    }
    const result = await fileCall('roots');
    renderLocations(result.places);
    document.body.classList.remove('opening');
    if (!state.path) {
      $('welcome').hidden = false;
      breadcrumbs([{ name: 'Files', path: '' }]);
      status('Choose a folder to begin');
      return;
    }
    $('path').value = state.path;
    breadcrumbs([{ name: state.path, path: state.path }]);
    await list();
    if (reveal) selectEntry(reveal);
  } catch (error) { showError(error, () => location.reload()); status('Unable to open this location'); }
  finally { $('loading').hidden = true; document.body.classList.remove('opening'); if (!state.file && state.path) refreshClipboard(); }
}
initialize();
