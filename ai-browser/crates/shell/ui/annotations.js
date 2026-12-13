(() => {
  if (globalThis.__riverPaper) return;
  const MAX_Y = 700000;
  const MAX_NOTES = 200;
  const TEXT_SIZE = 14, TEXT_LINE_HEIGHT = 1.35;
  let host, sheet, marks, margin, surface, resize;
  let pageZoom = 1, cover = 0, opacity = 100, rightEdge = null, dirtyPaper, rulerState;
  let visible = false, printing = false, frozenWidth, paperOverflow, drag, pendingEditor, selected, activeUrl;
  let notes = new Map(), dirty = new Map(), cards = new Map(), ranges = new Map(), media = new Map();
  const displayed = new Map(), imageDecodes = new WeakMap();
  let selectedCardId;
  let decodeRun = 0, decodeDeadline = 0, lastOrder = 0;
  const encoder = new TextEncoder();
  let tool = 'select', stroke, erased, hover, sequence = 0, imageImports = 0, imageReady = 'ready';
  let frameStyle, imageImportRun = 0, topLayerObserver, topLayerSpacer;
  const frameDocuments = new Set();
  let adaptive, adaptiveAuto = false, fitLayout, resumeFit;
  let color = '#172033', weight = 2, status = '', saveError = '', uiChanged = true, press, pageClicked = false;
  const tip = { set textContent(value) { status = value; uiChanged = true; } };
  let queued = false, anchorRefresh = 0;
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const html = () => document.documentElement;
  const viewportWidth = () => frozenWidth?.width || fitLayout?.width || html().clientWidth || innerWidth;
  // CSS pixels are already zoomed by the WebView; keep the note coordinate grid
  // stable as the responsive webpage's viewport changes under native zoom.
  const bodyWidth = () => frozenWidth?.grid || fitLayout?.grid || Math.round(viewportWidth() * pageZoom);
  const sourceWidth = () => frozenWidth?.source || fitLayout?.source || Math.max(viewportWidth(), document.body.scrollWidth);
  const sourceOverflows = width => sourceWidth() > width + Math.max(2, innerWidth - html().clientWidth + 2);
  const splitX = () => sourceWidth() * (1 - cover);
  const noteWidth = () => Math.min(290, Math.max(150, bodyWidth() * 0.26));
  const minPaperWidth = () => {
    let width = splitX() + 48;
    for (const note of notes.values()) {
      if (note.kind !== 'image' && note.kind !== 'ink' && !note.text) continue;
      const x = note.x * (note.absoluteX ? 1 : bodyWidth());
      width = Math.max(width, x + (note.w || noteWidth()));
    }
    return width;
  };
  const autoPaperWidth = () => {
    const source = sourceWidth();
    if (!adaptive) return source + bodyWidth() * 0.3;
    return Math.max(source, splitX() + 350, minPaperWidth());
  };
  const paperWidth = () => frozenWidth?.paper ??
    (rightEdge === null ? fitLayout?.paper ?? autoPaperWidth() : Math.max(rightEdge, minPaperWidth()));
  const key = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
  const paperStyle = `
    :host { all: initial; position:absolute!important; top:0!important; left:0!important;
      width:0!important; height:0!important; z-index:2147483647!important; pointer-events:none!important; }
    * { box-sizing:border-box; }
    .sheet { position:absolute; top:0; left:0; }
    .margin { position:absolute; top:0; bottom:0; background:#fffdf4; border-left:1px solid #d5cda9; pointer-events:auto; }
    .surface { position:absolute; inset:0; pointer-events:none; }
    .surface.texting { pointer-events:auto; cursor:text; }
    .surface.active { pointer-events:auto; cursor:crosshair; touch-action:none; }
    .surface.active ~ .note, .surface.active ~ .note * { pointer-events:none; }
    .mark { position:absolute; background:#ffd54b73; border-radius:2px; }
    .mark.underline { background:none; border-bottom:2px solid #c47911; }
    .note { position:absolute; padding:7px 10px 8px; border:1px solid #d5ba69; border-radius:4px;
      background:#fff1b1; color:#272417; font:${TEXT_SIZE}px/${TEXT_LINE_HEIGHT} system-ui,sans-serif; white-space:pre-wrap;
      overflow-wrap:anywhere; pointer-events:auto; cursor:default; touch-action:none; }
    .note.ink { background:none; border-color:transparent; padding:0; }
    .note.text { background:rgb(246 248 250 / 90%); border-color:transparent; border-radius:0; color:#242424; }
    :host(.texting) .note.text { cursor:text; }
    .note.text:is(:hover,:focus-within,.is-selected) { border-color:#a5b9ce; }
    .note.ink svg { display:block; width:100%; height:100%; overflow:visible; pointer-events:none; }
    .note.image canvas { display:block; width:100%; height:auto; pointer-events:none; }
    :host(.selecting) .note:is(.image,.ink) { cursor:move; }
    :host(.selecting) .note:is(.image,.ink):focus-within { outline:1px solid #737373; }
    .note:focus-visible { outline:2px solid #386fd4; }
    .quote { color:#69572e; font-size:11px; border-left:2px solid #b99847;
      padding-left:5px; margin-bottom:4px; max-height:3em; overflow:hidden; }
    .note-text { min-height:1em; }
    .grip, .corner, .object-corner { position:absolute; display:none; padding:0;
      width:22px; height:22px; z-index:1; color:#274270; background:#fff; }
    .grip { top:-10px; left:5px; cursor:grab; }
    .corner { right:-8px; bottom:-8px; cursor:nwse-resize; }
    .note.text > :is(.grip,.corner) { top:-12px; bottom:auto; height:12px;
      padding:0; border:1px solid #a5b9ce; border-radius:0; background:linear-gradient(#edf5fc,#d6e8f7); }
    .note.text > .grip { left:-1px; right:14px; width:auto; cursor:move; }
    .note.text > .grip::after { content:''; display:block; width:24px; height:4px; margin:auto;
      background:radial-gradient(#9cb5ca 1px,transparent 1px) 0 0/4px 4px; }
    .note.text > .corner { right:-1px; width:15px; cursor:ew-resize; border-left:0; }
    .note.text > .corner::after { content:'\\2194'; color:#6388aa; font:10px/10px system-ui,sans-serif; }
    :host(.selecting) .note:hover > button:not(.delete-action),
    :host(.selecting) .note:focus-within > button:not(.delete-action),
    :host(.selecting) .note.is-selected > button:not(.delete-action),
    :host(.texting) .note.text:hover > :is(.grip,.corner),
    :host(.texting) .note.text:focus-within > :is(.grip,.corner) { display:block; }
    .note > .object-corner { width:12px; height:12px; border:1px solid #737373;
      border-radius:0; background:#fff; z-index:3; }
    .note:not(:focus-within) > .object-corner, .surface.active ~ .note > .object-corner { display:none; }
    .object-corner.nw { top:0; left:0; cursor:nwse-resize; }
    .object-corner.n { top:0; left:calc(50% - 6px); cursor:ns-resize; }
    .object-corner.ne { top:0; right:0; cursor:nesw-resize; }
    .object-corner.w { top:calc(50% - 6px); left:0; cursor:ew-resize; }
    .object-corner.e { top:calc(50% - 6px); right:0; cursor:ew-resize; }
    .object-corner.sw { bottom:0; left:0; cursor:nesw-resize; }
    .object-corner.s { bottom:0; left:calc(50% - 6px); cursor:ns-resize; }
    .object-corner.se { bottom:0; right:0; cursor:nwse-resize; }
    :host(.print) .sheet { pointer-events:none; }
    .draft { position:absolute; inset:0; pointer-events:none; }
    button { font:inherit; border:1px solid #d9c79e; border-radius:4px; padding:4px 7px;
      background:#fff; color:#352809; cursor:pointer; }
    button:hover { background:#ffedb3; }
    .note > .delete-action { display:none; position:absolute; z-index:4;
      width:22px; height:22px; padding:0; line-height:1; font-size:16px;
      background:#fff; border:1px solid #a6a6a6; color:#242424; }
    :host(.selecting:not(.print)) .note.is-selected { z-index:3; }
    :host(.selecting:not(.print)) .note.is-selected > .delete-action:not([hidden]) { display:block; }
    .delete-action:hover, .delete-action:focus-visible { background:#ececec; }
    button[aria-pressed=true] { background:#ffdf83; }
    :host(.print) :is(.grip,.corner,.object-corner,.draft) { display:none!important; }
    :host(.print) .note { outline:none!important; }
    :host(.print) .note.text { border-color:transparent!important; }
    :host(.print) .note.ink { border-color:transparent!important; }
    @media print { :is(.grip,.corner,.object-corner,.draft) { display:none!important; } }
    .sheet, .margin, .note, .mark { print-color-adjust:exact; -webkit-print-color-adjust:exact; }
  `;

  function node(tag, name, text) {
    const el = document.createElement(tag);
    el.className = name;
    if (text) el.textContent = text;
    return el;
  }

  function visibleElement(element) {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility === 'visible';
  }

  function restoreAdaptive() {
    if (!adaptive) return;
    const {members, sheet: style, observer} = adaptive;
    observer?.disconnect();
    if (style) document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== style);
    for (const {element, attribute, previous} of members) {
      if (attribute && element.getAttribute(attribute) === '') {
        if (previous === null) element.removeAttribute(attribute);
        else element.setAttribute(attribute, previous);
      }
    }
    adaptive = null;
  }

  function clearFit(reflow = true) {
    if (!fitLayout) return;
    const state = fitLayout;
    fitLayout = null;
    const root = html(), style = root.style;
    if (style.getPropertyValue('width') === state.width + 'px' && style.getPropertyPriority('width') === 'important') {
      if (state.value) style.setProperty('width', state.value, state.priority);
      else style.removeProperty('width');
    }
    if (root.getAttribute('data-river-annotation-fit') === state.marker) {
      if (state.previous === null) root.removeAttribute('data-river-annotation-fit');
      else root.setAttribute('data-river-annotation-fit', state.previous);
    }
    if (reflow && adaptive) {
      restoreAdaptive();
      adaptiveLayout();
      if (adaptiveAuto) cover = adaptive ? clamp(1 - adaptive.left / sourceWidth(), 0, 1) : 0;
    }
    if (reflow) scheduleLayout();
  }

  function fitPaper() {
    clearFit();
    const root = html(), style = root.style;
    if (Math.ceil(paperWidth()) <= root.clientWidth && root.scrollWidth <= root.clientWidth) return;
    const marker = String(Math.max(0, innerWidth - root.clientWidth));
    fitLayout = {width:viewportWidth(), grid:bodyWidth(), source:sourceWidth(), paper:paperWidth(),
      value:style.getPropertyValue('width'), priority:style.getPropertyPriority('width'),
      marker, previous:root.getAttribute('data-river-annotation-fit')};
    root.setAttribute('data-river-annotation-fit', marker);
    style.setProperty('width', fitLayout.width + 'px', 'important');
    layout();
  }

  function adaptiveLayout() {
    if (adaptive || !('adoptedStyleSheets' in document) || scrollX ||
        sourceOverflows(viewportWidth())) return;
    const width = viewportWidth();
    const elements = [...document.body.querySelectorAll('*')];
    if (elements.length > 6000) return;
    const candidates = elements
      .map(element => ({element, rect:element.getBoundingClientRect()}))
      .filter(({rect}) => rect.width > 100 && rect.height > 0 && rect.width <= width - 100 &&
        rect.left >= 50 && width - rect.right >= 50 &&
        Math.abs(rect.left - (width - rect.right)) <= 16)
      .sort((a, b) => b.rect.width - a.rect.width);
    if (!candidates.length) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const text = [];
    let item;
    while ((item = walker.nextNode())) {
      if (text.length >= 10000) return;
      if (item.data.trim() && !item.parentElement?.closest('script,style,noscript,template')) text.push(item);
    }
    const meaningful = elements.filter(element =>
      element.matches('a,button,input,textarea,select,img,video,canvas,svg,iframe,frame,[contenteditable]'));
    const visible = visibleElement;
    const fixedElements = elements.filter(element => getComputedStyle(element).position === 'fixed' && visible(element));
    if (candidates.length > 1000) return;
    for (const {element, rect} of candidates) {
      if (element.scrollWidth > element.clientWidth + 2 || getComputedStyle(element).position === 'fixed') continue;
      let ancestor = element.parentElement, fixedAncestor = false;
      while (ancestor && ancestor !== document.body) {
        if (getComputedStyle(ancestor).position === 'fixed') { fixedAncestor = true; break; }
        ancestor = ancestor.parentElement;
      }
      if (fixedAncestor) continue;
      if (meaningful.some(other => !element.contains(other) && visible(other))) continue;
      if (text.some(other => !element.contains(other) && other.parentElement && visible(other.parentElement))) continue;
      if (fixedElements.some(other => element.contains(other))) continue;
      const shift = Math.max(0, rect.left - 50);
      const member = {element, attribute:null, previous:null};
      const state = {members:[member], left:rect.right - shift, sheet:null};
      if (shift > 0.5) {
        const style = getComputedStyle(element);
        const left = parseFloat(style.marginLeft), right = parseFloat(style.marginRight);
        if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
        const attribute = 'data-river-annotation-layout-' + key();
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(':is(#river-annotation-layout, [' + attribute + '])[' + attribute + '] {' +
          'margin-left:' + (left - shift) + 'px!important;margin-right:' + (right + shift) + 'px!important}');
        member.attribute = attribute;
        member.previous = element.getAttribute(attribute);
        state.sheet = sheet;
        element.setAttribute(attribute, '');
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        adaptive = state;
        const moved = element.getBoundingClientRect();
        if (Math.abs(moved.left - (rect.left - shift)) > 2 || Math.abs(moved.width - rect.width) > 2 ||
            sourceOverflows(width)) {
          restoreAdaptive();
          continue;
        }
        state.left = moved.right;
      } else {
        adaptive = state;
      }
      watchAdaptive(state);
      return;
    }

    const members = [];
    for (const candidate of candidates) {
      const {element} = candidate;
      if (members.some(member => member.element.contains(element))) continue;
      if (element.scrollWidth > element.clientWidth + 2 ||
          getComputedStyle(element).position === 'fixed' ||
          fixedElements.some(other => element.contains(other))) continue;
      const style = getComputedStyle(element);
      const left = parseFloat(style.marginLeft), right = parseFloat(style.marginRight);
      if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
      members.push({...candidate, left, right, attribute:null, previous:null});
    }
    const contains = element => members.some(member => member.element.contains(element));
    if (!members.length || meaningful.some(element => visible(element) && !contains(element)) ||
        text.some(node => node.parentElement && visible(node.parentElement) && !contains(node))) {
      return adaptiveRootLayout(candidates, elements, meaningful, text, fixedElements, width);
    }
    const right = Math.max(...members.map(member => member.rect.right));
    const shift = Math.max(0, Math.min(...members.map(member => member.rect.left - 50)));
    const state = {members, left:right - shift, sheet:null};
    if (shift > 0.5) {
      const sheet = new CSSStyleSheet();
      const rules = members.map(member => {
        member.attribute = 'data-river-annotation-layout-' + key();
        member.previous = member.element.getAttribute(member.attribute);
        member.element.setAttribute(member.attribute, '');
        return ':is(#river-annotation-layout, [' + member.attribute + '])[' + member.attribute + '] {' +
          'margin-left:' + (member.left - shift) + 'px!important;margin-right:' + (member.right + shift) + 'px!important}';
      });
      sheet.replaceSync(rules.join('\n'));
      state.sheet = sheet;
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      adaptive = state;
      if (members.some(member => {
        const moved = member.element.getBoundingClientRect();
        return Math.abs(moved.left - (member.rect.left - shift)) > 2 ||
          Math.abs(moved.width - member.rect.width) > 2;
      }) || sourceOverflows(width)) {
        restoreAdaptive();
        return adaptiveRootLayout(candidates, elements, meaningful, text, fixedElements, width);
      }
    } else adaptive = state;
    watchAdaptive(state);
  }

  function adaptiveRootLayout(candidates, elements, meaningful, text, fixedElements, width) {
    const reference = candidates.find(({element}) => {
      if (getComputedStyle(element).position === 'fixed') return false;
      return element.scrollWidth <= element.clientWidth + 2;
    });
    if (!reference) return;
    const target = Math.ceil(reference.rect.width + 100);
    if (target >= width - 40) return;
    const bounds = node => {
      if (node.nodeType === Node.ELEMENT_NODE) return node.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    };
    const items = [...meaningful.filter(visibleElement),
      ...text.filter(node => visibleElement(node.parentElement))]
      .map(node => ({node, rect:bounds(node)}))
      .filter(({rect}) => rect.width > 1 && rect.height > 1);
    const fixedPositions = fixedElements.map(element => ({element, rect:element.getBoundingClientRect()}));
    const state = {members:[], sheet:new CSSStyleSheet(), rootLayout:true};
    const rules = [];
    const add = (element, declaration) => {
      let member = state.members.find(item => item.element === element);
      if (!member) {
        const attribute = 'data-river-annotation-layout-' + key();
        member = {element, attribute, previous:element.getAttribute(attribute)};
        state.members.push(member);
        element.setAttribute(attribute, '');
      }
      rules.push(':is(#river-annotation-layout, [' + member.attribute + '])[' + member.attribute + '] {' + declaration + '}');
    };
    const update = () => state.sheet.replaceSync(rules.join('\n'));
    add(document.body, 'width:' + target + 'px!important');
    update();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, state.sheet];
    adaptive = state;
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      if (rect.width > target + 4 && rect.width >= width - 16) add(element, 'width:' + target + 'px!important');
    }
    update();
    const moved = reference.element.getBoundingClientRect();
    const shift = reference.rect.left - moved.left;
    if (shift < 1 || Math.abs(moved.width - reference.rect.width) > 2) {
      restoreAdaptive();
      return;
    }
    for (const element of elements) {
      if (element.getBoundingClientRect().width <= target + 4) continue;
      const style = getComputedStyle(element);
      const left = parseFloat(style.paddingLeft), rightPadding = parseFloat(style.paddingRight);
      const declarations = [];
      if (left > shift + 1) declarations.push('padding-left:' + (left - shift) + 'px!important');
      if (rightPadding > shift + 1) declarations.push('padding-right:' + (rightPadding - shift) + 'px!important');
      if (declarations.length) add(element, declarations.join(';'));
    }
    update();
    let right = moved.right;
    for (const {element, rect:original} of fixedPositions) {
      if (fixedElements.some(parent => parent !== element && parent.contains(element))) continue;
      const before = element.getBoundingClientRect();
      if (before.width >= target - 4) continue;
      const style = getComputedStyle(element);
      if (style.translate !== 'none') { restoreAdaptive(); return; }
      let left = original.left;
      if (original.left >= reference.rect.right) left = target + 10;
      else if (original.right > reference.rect.left) left -= shift;
      if (Math.abs(left - before.left) > 0.5) add(element, 'translate:' + (left - before.left) + 'px 0!important');
      right = Math.max(right, left + before.width);
    }
    update();
    for (const item of items) {
      const after = bounds(item.node);
      if (Math.abs(after.width - item.rect.width) > 2 || Math.abs(after.height - item.rect.height) > 2 ||
          after.left < -2) {
        restoreAdaptive();
        return;
      }
      right = Math.max(right, after.right);
    }
    if (right >= width - 10) { restoreAdaptive(); return; }
    state.left = right;
    watchAdaptive(state);
  }

  function watchAdaptive(state) {
      const visible = visibleElement;
      const contains = element => state.members.some(member => member.element.contains(element));
      state.observer = new MutationObserver(records => {
        if (adaptive !== state || printing) return;
        if (state.rootLayout) {
          const unsafe = records.some(record => {
            const nodes = record.type === 'characterData' ? [record.target.parentElement] : [...record.addedNodes];
            return nodes.some(node => {
              if (!node) return false;
              if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
              if (node?.nodeType !== Node.ELEMENT_NODE) return false;
              const children = node.querySelectorAll('*');
              if (children.length > 1000) return true;
              return [node, ...children].some(child => {
                if (!visible(child)) return false;
                const rect = child.getBoundingClientRect();
                return getComputedStyle(child).position === 'fixed' ||
                  child.matches('a,button,input,textarea,select,img,video,canvas,svg,iframe,frame,[contenteditable]') &&
                    (rect.left < -2 || rect.right > state.left + 2);
              });
            });
          });
          if (!unsafe && state.members.every(({element}) => element.isConnected)) return;
          clearFit(false);
          restoreAdaptive();
          if (adaptiveAuto) cover = 0;
          scheduleLayout();
          return;
        }
        const outside = records.some(record => !contains(record.target) &&
          (record.type === 'characterData' && record.target.data.trim() && visible(record.target.parentElement) ||
            [...record.addedNodes].some(added => added.nodeType === Node.ELEMENT_NODE ||
              added.nodeType === Node.TEXT_NODE && added.data.trim())));
        const fixed = records.some(record => [...record.addedNodes].some(added => {
          if (added.nodeType !== Node.ELEMENT_NODE || !contains(added)) return false;
          const children = added.querySelectorAll('*');
          return children.length > 1000 || [added, ...children].some(child =>
            getComputedStyle(child).position === 'fixed' && visible(child));
        }));
        if (state.members.some(({element}) => !element.isConnected || element.scrollWidth > element.clientWidth + 2) ||
            outside || fixed) {
          clearFit(false);
          restoreAdaptive();
          if (adaptiveAuto) cover = 0;
          scheduleLayout();
        }
      });
      state.observer.observe(document.body, {subtree:true, childList:true, characterData:true});
  }

  function drawPaper() {
    if (!host) {
      host = node('div', '');
      const shadow = host.attachShadow({ mode: 'closed' });
      if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function') {
        const style = new CSSStyleSheet();
        style.replaceSync(paperStyle);
        shadow.adoptedStyleSheets = [style];
      } else {
        shadow.append(node('style', '', paperStyle));
      }
      sheet = node('div', 'sheet');
      margin = node('div', 'margin');
      marks = node('div', 'marks');
      surface = node('div', 'surface');
      sheet.append(margin, marks, surface);
      shadow.append(sheet);
      sheet.addEventListener('pointerdown', e => {
        if (e.isTrusted && e.button === 0 && !e.target.closest('.note')) selectCard();
      });
      surface.addEventListener('click', e => {
        if (!e.isTrusted || tool !== 'text' || printing || !isTap(e)) return;
        e.preventDefault();
        e.stopPropagation();
        place(e);
      });
      surface.addEventListener('pointerdown', startStroke);
      surface.addEventListener('pointermove', moveStroke);
      surface.addEventListener('pointerup', e => stopStroke(e, true));
      surface.addEventListener('pointercancel', e => stopStroke(e, false));
      surface.addEventListener('lostpointercapture', e => stopStroke(e, false));
    }
    if (!host.isConnected) {
      if (!printing && !paperOverflow) {
        const style = html().style;
        paperOverflow = [style.getPropertyValue('overflow-x'), style.getPropertyPriority('overflow-x')];
        style.setProperty('overflow-x', 'auto', 'important');
      }
      html().append(host);
    }
    host.classList.toggle('print', printing);
    host.hidden = false;
    syncTopLayer();
    syncFrameDocuments();
    syncFrameHits();
    if (!topLayerObserver) {
      topLayerObserver = new MutationObserver(records => {
        if (records.some(record => record.type === 'attributes' || [...record.removedNodes].some(n => n === host || n.contains?.(host)))) syncTopLayer();
        if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(n => n.nodeType === Node.ELEMENT_NODE &&
          (n.matches('iframe,frame') || n.querySelector('iframe,frame'))))) syncFrameDocuments();
      });
      topLayerObserver.observe(document, {subtree:true, childList:true, attributes:true, attributeFilter:['open']});
    }
    if (!resize && typeof ResizeObserver === 'function') {
      resize = new ResizeObserver(scheduleLayout);
      resize.observe(html());
      if (document.body) resize.observe(document.body);
    }
    layout();
  }

  function setTool(value) {
    if (value !== 'select') selectCard();
    tool = value;
    host.classList.toggle('selecting', value === 'select');
    host.classList.toggle('texting', value === 'text');
    surface.classList.toggle('texting', value === 'text');
    surface.classList.toggle('active', value === 'ink' || value === 'erase');
    syncFrameHits();
    status = '';
    uiChanged = true;
  }

  function syncFrameHits() {
    if (!('adoptedStyleSheets' in document)) return;
    const active = visible && !printing && host?.isConnected && tool === 'text';
    const sheets = document.adoptedStyleSheets;
    // Let clicks over embedded documents reach the paper without intercepting text drags elsewhere.
    if (active && !sheets.includes(frameStyle)) {
      if (!frameStyle) {
        frameStyle = new CSSStyleSheet();
        frameStyle.replaceSync('iframe, frame { pointer-events: none !important; }');
      }
      document.adoptedStyleSheets = [...sheets, frameStyle];
    } else if (!active && sheets.includes(frameStyle)) {
      document.adoptedStyleSheets = sheets.filter(style => style !== frameStyle);
    }
  }

  function syncFrameDocuments() {
    const found = new Set();
    const walk = root => {
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot) walk(element.shadowRoot);
        if (!element.matches('iframe,frame')) continue;
        try {
          const doc = element.contentDocument;
          if (doc && !found.has(doc)) { found.add(doc); walk(doc); }
        } catch {}
      }
    };
    walk(document);
    for (const doc of frameDocuments) {
      if (!found.has(doc)) {
        doc.removeEventListener('scroll', scheduleLayout, true);
        doc.removeEventListener('selectionchange', rememberSelection);
        frameDocuments.delete(doc);
      }
    }
    for (const doc of found) if (!frameDocuments.has(doc)) {
      doc.addEventListener('scroll', scheduleLayout, {capture:true, passive:true});
      doc.addEventListener('selectionchange', rememberSelection);
      frameDocuments.add(doc);
    }
  }

  function syncTopLayer() {
    if (!host || typeof host.showPopover !== 'function') return;
    const roots = [document];
    for (let i = 0; i < roots.length; i++) {
      for (const element of roots[i].querySelectorAll('*')) if (element.shadowRoot) roots.push(element.shadowRoot);
    }
    let modals = [], popovers = [];
    try {
      for (const root of roots) {
        modals.push(...root.querySelectorAll('dialog:modal'));
        popovers.push(...root.querySelectorAll(':popover-open'));
      }
    } catch { return; }
    const modal = modals.at(-1);
    const topLayer = visible && !printing && (modal || popovers.some(item => item !== host));
    const parent = topLayer && modal ? modal : html();
    if (host.parentNode !== parent) {
      if (host.matches(':popover-open')) host.hidePopover();
      parent.append(host);
    }
    if (topLayer) {
      if (!topLayerSpacer) {
        topLayerSpacer = node('div', '');
        topLayerSpacer.style.cssText = 'position:absolute!important;left:0!important;top:0!important;visibility:hidden!important;pointer-events:none!important';
        html().append(topLayerSpacer);
        scheduleLayout();
      }
      host.setAttribute('popover', 'manual');
      for (const [name, value] of [['position','fixed'],['inset','auto'],['left',-scrollX + 'px'],['top',-scrollY + 'px'],
        ['margin','0'],['padding','0'],['border','0'],['background','transparent'],['overflow','visible']]) {
        host.style.setProperty(name, value, 'important');
      }
      if (!host.matches(':popover-open')) host.showPopover();
    } else {
      if (host.matches(':popover-open')) host.hidePopover();
      host.removeAttribute('popover');
      for (const name of ['position','inset','left','top','margin','padding','border','background','overflow']) host.style.removeProperty(name);
      topLayerSpacer?.remove();
      topLayerSpacer = null;
    }
  }

  function setPaper(nextCover, nextOpacity, commit = true, manual = false) {
    const minCover = manual && rightEdge !== null ? Math.max(0, 1 - (paperWidth() - 48) / sourceWidth()) : 0;
    cover = clamp(nextCover, minCover, 1);
    opacity = nextOpacity;
    if (manual) adaptiveAuto = false;
    if (commit) recordPaper();
    layout();
  }

  function recordPaper() {
    dirtyPaper = {revision:++sequence, value:[cover, opacity, adaptiveAuto, rightEdge]};
    uiChanged = true;
  }

  function setRightEdge(edge, commit = true) {
    rightEdge = edge === null ? null : clamp(edge, Math.min(minPaperWidth(), MAX_Y), MAX_Y);
    if (commit) recordPaper();
    layout();
  }

  function baseHeight() {
    const root = html();
    return Math.max(innerHeight, root.offsetHeight, document.body?.scrollHeight || 0,
      document.body?.offsetHeight || 0, document.body?.getBoundingClientRect().bottom + scrollY || 0);
  }

  function pageSize() {
    return { width: innerWidth, height: Math.max(html().scrollHeight, document.body.scrollHeight) };
  }

  function scheduleLayout() {
    if (queued || !host?.isConnected) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; if (host?.isConnected) layout(); });
  }

  function textNodes(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        return n.parentElement?.closest('script,style,noscript,textarea,input,[contenteditable=true]')
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    let text = '', n;
    while ((n = walker.nextNode()) && text.length < 400000) {
      nodes.push([n, text.length]);
      text += n.data;
    }
    return [text, nodes];
  }

  function anchor(note) {
    const cached = ranges.get(note.id);
    if (cached?.startContainer.isConnected && cached.endContainer.isConnected && cached.toString() === note.quote) return cached;
    if (!note.quote || !document.body) return null;
    let scope = document;
    if (Array.isArray(note.anchor?.frames)) {
      for (const frame of note.anchor.frames.slice(0, 16)) {
        try {
          for (const host of (frame.hosts || []).slice(0, 16)) scope = scope.querySelector(host)?.shadowRoot;
          const element = scope?.querySelector(frame.selector);
          scope = element?.contentDocument;
          if (!scope || scope.location.href !== frame.url) return null;
        } catch { return null; }
      }
    }
    if (Array.isArray(note.anchor?.hosts)) {
      for (const host of note.anchor.hosts.slice(0, 16)) {
        try { scope = scope.querySelector(host)?.shadowRoot; } catch { return null; }
        if (!scope) return null;
      }
    }
    let target;
    try { if (note.hint) target = scope.querySelector(note.hint); } catch {}
    for (const root of new Set([target, scope.nodeType === Node.DOCUMENT_NODE ? scope.body : scope])) {
      if (!root) continue;
      const [text, nodes] = textNodes(root);
      let at = text.indexOf(note.quote);
      if (at < 0) continue;
      if (text.indexOf(note.quote, at + 1) !== -1) {
        const saved = note.anchor;
        if (!saved || typeof saved.before !== 'string' || typeof saved.after !== 'string') continue;
        let best = -1, bestScore = -1, bestDistance = Infinity, tied = false;
        for (let i = at; i !== -1; i = text.indexOf(note.quote, i + 1)) {
          let score = 0;
          for (let n = 1; n <= saved.before.length && text[i - n] === saved.before[saved.before.length - n]; n++) score++;
          for (let n = 0; n < saved.after.length && text[i + note.quote.length + n] === saved.after[n]; n++) score++;
          const distance = root === target && Number.isSafeInteger(saved.offset) ? Math.abs(i - saved.offset) : Infinity;
          if (score > bestScore || score === bestScore && distance < bestDistance) {
            best = i; bestScore = score; bestDistance = distance; tied = false;
          } else if (score === bestScore && distance === bestDistance) tied = true;
        }
        if (tied || !bestScore && bestDistance !== 0) continue;
        at = best;
      }
      const end = at + note.quote.length;
      const first = nodes.find(([n, i]) => i <= at && i + n.length > at);
      const last = nodes.find(([n, i]) => i < end && i + n.length >= end);
      if (first && last) {
        const range = (root.ownerDocument || root).createRange();
        range.setStart(first[0], at - first[1]);
        range.setEnd(last[0], end - last[1]);
        ranges.set(note.id, range);
        return range;
      }
    }
    return null;
  }

  function selector(el) {
    if (el?.nodeType !== Node.ELEMENT_NODE) return '';
    const parts = [];
    const body = el?.ownerDocument?.body;
    while (el && el !== body && parts.length < 12) {
      if (el.id) { parts.unshift('#' + CSS.escape(el.id)); break; }
      let n = 1;
      for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) n++;
      parts.unshift(el.tagName.toLowerCase() + ':nth-child(' + n + ')');
      el = el.parentElement;
    }
    return parts.join('>').slice(0, 1000);
  }

  function selectionAnchor(range, target) {
    let root = target.getRootNode();
    const hosts = [];
    while (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && root.host) {
      if (root.mode !== 'open' || hosts.length >= 16) return;
      hosts.unshift(selector(root.host));
      root = root.host.getRootNode();
    }
    const frames = [];
    while (root !== document) {
      if (root.nodeType !== Node.DOCUMENT_NODE || frames.length >= 16) return;
      let frame;
      try { frame = root.defaultView?.frameElement; } catch { return; }
      if (!frame) return;
      let frameRoot = frame.getRootNode();
      const frameHosts = [];
      while (frameRoot.nodeType === Node.DOCUMENT_FRAGMENT_NODE && frameRoot.host) {
        if (frameRoot.mode !== 'open' || frameHosts.length >= 16) return;
        frameHosts.unshift(selector(frameRoot.host));
        frameRoot = frameRoot.host.getRootNode();
      }
      frames.unshift({selector:selector(frame), hosts:frameHosts, url:root.location.href});
      root = frameRoot;
    }
    const [text, nodes] = textNodes(target);
    const start = nodes.find(([node]) => node === range.startContainer);
    if (!start) return {hosts, frames};
    const at = start[1] + range.startOffset;
    const quote = range.toString();
    return {hosts, frames, offset:at, before:text.slice(Math.max(0, at - 64), at), after:text.slice(at + quote.length, at + quote.length + 64)};
  }

  function mappedRect(rect, range, clip = false) {
    let left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
    let doc = range.startContainer.ownerDocument;
    const clipAncestors = start => {
      let el = start?.nodeType === Node.ELEMENT_NODE ? start : start?.parentElement || start?.getRootNode().host;
      while (el) {
        const style = el.ownerDocument.defaultView.getComputedStyle(el);
        if (el !== el.ownerDocument.documentElement && el !== el.ownerDocument.scrollingElement &&
            /(auto|scroll|hidden|clip)/.test(style.overflowX + ' ' + style.overflowY)) {
          const bounds = el.getBoundingClientRect();
          const sx = el.offsetWidth ? bounds.width / el.offsetWidth : 1;
          const sy = el.offsetHeight ? bounds.height / el.offsetHeight : 1;
          const x = bounds.left + el.clientLeft * sx, y = bounds.top + el.clientTop * sy;
          if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { left = Math.max(left, x); right = Math.min(right, x + el.clientWidth * sx); }
          if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { top = Math.max(top, y); bottom = Math.min(bottom, y + el.clientHeight * sy); }
        }
        el = el.parentElement || el.getRootNode().host;
      }
    };
    if (clip) clipAncestors(range.commonAncestorContainer);
    while (doc && doc !== document) {
      let frame;
      try { frame = doc.defaultView?.frameElement; } catch { return null; }
      if (!frame) return null;
      const bounds = frame.getBoundingClientRect();
      const sx = frame.offsetWidth ? bounds.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight ? bounds.height / frame.offsetHeight : 1;
      const x = bounds.left + frame.clientLeft * sx, y = bounds.top + frame.clientTop * sy;
      left = x + left * sx; right = x + right * sx;
      top = y + top * sy; bottom = y + bottom * sy;
      if (clip) {
        left = Math.max(left, x); right = Math.min(right, x + frame.clientWidth * sx);
        top = Math.max(top, y); bottom = Math.min(bottom, y + frame.clientHeight * sy);
        clipAncestors(frame);
      }
      doc = frame.ownerDocument;
    }
    return {left, top, width:Math.max(0, right - left), height:Math.max(0, bottom - top)};
  }

  function layout(resolveAnchors = false) {
    if (!host?.isConnected) return;
    const width = bodyWidth();
    const source = sourceWidth();
    const full = paperWidth();
    const left = splitX();
    let height = baseHeight();
    margin.style.left = left + 'px';
    margin.style.width = (full - left) + 'px';
    margin.style.backgroundColor = 'rgb(255 253 244 / ' + opacity + '%)';
    positionRuler(left, full);
    sheet.style.width = Math.ceil(full) + 'px';
    marks.replaceChildren();
    for (const note of notes.values()) {
      const stored = ranges.get(note.id);
      const range = resolveAnchors ? anchor(note) :
        (stored?.startContainer.isConnected && stored.endContainer.isConnected ? stored : null);
      const rect = range && mappedRect(range.getBoundingClientRect(), range);
      const y = Math.max(0, rect?.height ? rect.top + scrollY + note.dy : note.y);
      const card = cards.get(note.id);
      if (card && drag?.card === card) {
        height = Math.max(height, drag.position.y + card.offsetHeight + 8);
      } else if (card) {
        const w = Math.min(full, note.w || noteWidth());
        card.style.width = w + 'px';
        card.style.height = note.kind === 'ink' ? note.h + 'px' : 'auto';
        if (note.kind === 'image') {
          card.querySelector('canvas').style.height = note.h ? note.h + 'px' : '';
        }
        card.style.left = clamp(note.x * (note.absoluteX ? 1 : width), 0, Math.max(0, full - w)) + 'px';
        card.style.top = y + 'px';
        height = Math.max(height, y + card.offsetHeight + 8);
      }
      if (range && note.mark !== 'none') {
        for (const original of Array.from(range.getClientRects()).slice(0, 128)) {
          const r = mappedRect(original, range, true);
          if (!r) continue;
          if (!r.width || !r.height) continue;
          const mark = node('span', 'mark ' + note.mark);
          Object.assign(mark.style, { left: r.left + scrollX + 'px', top: r.top + scrollY + 'px',
            width: r.width + 'px', height: r.height + 'px' });
          marks.append(mark);
        }
      }
    }
    sheet.style.height = Math.ceil(height) + 'px';
    if (topLayerSpacer) {
      topLayerSpacer.style.width = Math.ceil(full) + 'px';
      topLayerSpacer.style.height = Math.ceil(height) + 'px';
    }
    positionDelete();
    return { width: Math.ceil(Math.max(source, full)), height: Math.ceil(height) };
  }

  function selectCard(id) {
    cards.get(selectedCardId)?.classList.remove('is-selected');
    selectedCardId = id;
    cards.get(id)?.classList.add('is-selected');
    positionDelete();
  }

  function positionRuler(left, full) {
    if (printing) return;
    const next = {split:left, edge:full, scroll:scrollX, zoom:pageZoom};
    if (JSON.stringify(next) !== JSON.stringify(rulerState)) {
      rulerState = next;
      uiChanged = true;
    }
  }

  function positionDelete() {
    const card = cards.get(selectedCardId);
    if (!card || tool !== 'select' || printing) return;
    const button = card.querySelector('.delete-action');
    const {left, top, right, bottom} = card.getBoundingClientRect();
    button.hidden = right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight;
    if (button.hidden) return;
    const w = button.offsetWidth, h = button.offsetHeight;
    const above = top - h - (card.classList.contains('text') ? 14 : 2);
    const y = above >= 0 ? above : bottom + h + 2 <= innerHeight ? bottom + 2 : 2;
    button.style.left = clamp(right - w, 0, Math.max(0, innerWidth - w)) - left - card.clientLeft + 'px';
    button.style.top = clamp(y, 0, Math.max(0, innerHeight - h)) - top - card.clientTop + 'px';
  }

  function edit(note, existing, card = cards.get(note.id), caret, clickX) {
    if (printing) return;
    const r = card?.getBoundingClientRect();
    const width = Math.min(innerWidth, paperWidth(), note.w || noteWidth());
    const noteTop = r?.top ?? note.y - scrollY;
    const header = existing && (note.kind || 'text') === 'text' ? 12 : 0;
    pendingEditor = {
      note, existing, left: r?.left ?? clickX ?? clamp(note.x * (note.absoluteX ? 1 : bodyWidth()), 0, paperWidth() - width) - scrollX,
      top: noteTop - header, noteTop, width,
      height: Math.max(note.kind === 'image' ? 154 : 54, (r?.height || 0) + header),
      scrollX, scrollY, caret,
    };
    if (!existing && note.kind === 'text') {
      tip.textContent = '';
    }
  }

  function textCaret(card, event) {
    const text = card.querySelector('.note-text');
    if (!text || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    const root = card.getRootNode();
    const position = document.caretPositionFromPoint?.(event.clientX, event.clientY, {shadowRoots:[root]});
    const fallback = position && text.contains(position.offsetNode) ? null : document.caretRangeFromPoint?.(event.clientX, event.clientY);
    const hit = position && text.contains(position.offsetNode) ? [position.offsetNode, position.offset] :
      fallback && text.contains(fallback.startContainer) ? [fallback.startContainer, fallback.startOffset] : null;
    const range = document.createRange();
    if (hit) {
      range.selectNodeContents(text);
      range.setEnd(...hit);
      return range.toString().length;
    }
    const content = text.firstChild;
    if (!content || content.nodeType !== Node.TEXT_NODE) return;
    // Older WebKit versions retarget caret hit-testing to the closed shadow host.
    const segments = [];
    if (typeof Intl.Segmenter === 'function') {
      for (const part of new Intl.Segmenter(undefined, {granularity:'grapheme'}).segment(content.data)) segments.push(part.index);
    } else {
      let offset = 0;
      for (const char of content.data) { segments.push(offset); offset += char.length; }
    }
    segments.push(content.length);
    const rectAt = index => {
      range.setStart(content, segments[index]);
      range.collapse(true);
      return range.getBoundingClientRect();
    };
    const lowerBound = predicate => {
      let lo = 0, hi = segments.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (predicate(rectAt(mid))) hi = mid; else lo = mid + 1;
      }
      return lo;
    };
    const at = Math.min(lowerBound(rect => rect.bottom >= event.clientY), segments.length - 1);
    const distanceY = rect => Math.max(rect.top - event.clientY, event.clientY - rect.bottom, 0);
    let line = rectAt(at);
    if (at && distanceY(rectAt(at - 1)) < distanceY(line)) line = rectAt(at - 1);
    const first = lowerBound(rect => rect.top >= line.top);
    const last = lowerBound(rect => rect.top > line.top);
    let best, bestX = Infinity;
    for (let i = first; i < last; i++) {
      const rect = rectAt(i);
      const dx = Math.abs(rect.left - event.clientX);
      if (rect.height && dx < bestX) { best = segments[i]; bestX = dx; }
    }
    return best;
  }

  function fresh(x, y, extra = {}) {
    return { id: key(), x: clamp(x, 0, MAX_Y), absoluteX:true, y: clamp(y, 0, MAX_Y),
      dy: 0, order: lastOrder = Math.max(lastOrder + 1, Date.now()), kind: 'text',
      text: '', quote: '', hint: '', mark: 'none', ...extra };
  }

  function place(e) {
    const x = e.clientX + scrollX;
    if (rightEdge !== null && x >= paperWidth()) return;
    const width = noteWidth();
    const w = clamp(Math.min(innerWidth - e.clientX, paperWidth() - x), 96, width);
    const left = Math.min(x, Math.max(scrollX, scrollX + innerWidth - w),
      rightEdge === null ? Infinity : Math.max(0, paperWidth() - w));
    const note = fresh(left, e.clientY + scrollY - TEXT_SIZE * TEXT_LINE_HEIGHT / 2, { w });
    edit(note, false, undefined, undefined, e.clientX);
  }

  function rememberSelection() {
    if (!visible || printing) return;
    let view = window;
    try {
      while (view.document.activeElement?.matches('iframe,frame') && view.document.activeElement.contentWindow) {
        view = view.document.activeElement.contentWindow;
        void view.document;
      }
    } catch { return; }
    const selection = view.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!range.startContainer.parentElement?.closest('input,textarea,[contenteditable=true]') &&
        !range.endContainer.parentElement?.closest('input,textarea,[contenteditable=true]')) {
      selected = range.cloneRange();
    }
  }

  function fromSelection(mark) {
    rememberSelection();
    const quote = selected?.toString();
    if (!quote?.trim() || new TextEncoder().encode(quote).length > 4096) {
      tip.textContent = 'Select some text on the page first';
      return;
    }
    if (notes.size >= MAX_NOTES) { tip.textContent = 'This page has 200 annotations'; return; }
    const r = mappedRect(selected.getBoundingClientRect(), selected);
    if (!r?.height) return;
    const ancestor = selected.commonAncestorContainer;
    const target = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement || ancestor.getRootNode();
    const note = fresh(sourceWidth() * (1 - cover) + 16, r.top + scrollY, {
      quote, mark, hint: selector(target), anchor:selectionAnchor(selected, target),
    });
    ranges.set(note.id, selected.cloneRange());
    put(note);
  }

  function record(change) {
    dirty.set(change.id, { change, revision: ++sequence });
  }

  function sameNote(a, b) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
      keys.every(key => Object.prototype.hasOwnProperty.call(b, key) &&
        (a[key] === b[key] || a[key] && b[key] && typeof a[key] === 'object' &&
          typeof b[key] === 'object' && JSON.stringify(a[key]) === JSON.stringify(b[key])));
  }

  function put(note, redraw = true) {
    if (!notes.has(note.id) && notes.size >= MAX_NOTES) {
      tip.textContent = 'This page has 200 annotations';
      return false;
    }
    if (note.kind === 'image' && notes.get(note.id)?.image !== note.image) {
      let bytes = encoder.encode(JSON.stringify(note)).length;
      for (const [id, other] of notes) if (id !== note.id) bytes += encoder.encode(JSON.stringify(other)).length;
      if (bytes > 8 * 1024 * 1024) {
        tip.textContent = 'This page is full; remove an image before adding another';
        return false;
      }
    }
    notes.set(note.id, note);
    record(note);
    if (redraw) renderNotes();
    return true;
  }

  function remove(note, redraw = true) {
    if (!notes.delete(note.id)) return;
    if (selectedCardId === note.id) selectCard();
    ranges.delete(note.id);
    record({ id: note.id, removed: true });
    if (redraw) renderNotes();
  }

  function position(e) {
    return [clamp(e.clientX + scrollX, 0, paperWidth()), clamp(e.clientY + scrollY, 0, MAX_Y)];
  }

  function defaultPosition() {
    return [Math.min(sourceWidth() * (1 - cover) + 16, scrollX + innerWidth - 180), scrollY + 36];
  }

  async function importImage(file, [x, y]) {
    const url = activeUrl, run = imageImportRun;
    imageImports++;
    try {
      const { image, aspect } = await globalThis.__riverAnnotationImage(file);
      if (run !== imageImportRun || !visible || printing || activeUrl !== url || location.href !== url) return;
      insertImage({image, aspect}, x, y);
    } catch (error) {
      if (run === imageImportRun && activeUrl === url && visible) tip.textContent = error.message || 'Image could not be added';
    } finally { if (run === imageImportRun) imageImports--; }
  }

  function insertImage({image, aspect}, x, y) {
    const w = Math.min(290, Math.max(110, bodyWidth() * 0.26), Math.max(40, innerWidth - 16),
      Math.max(40, (innerHeight - 64) * aspect + 22));
    const canvasLimit = rightEdge === null ? Infinity : Math.max(0, paperWidth() - w);
    const note = fresh(Math.min(x, Math.max(scrollX, scrollX + innerWidth - w - 8), canvasLimit), y,
      { kind:'image', image, aspect, w });
    if (put(note)) {
      setTool('select');
      cards.get(note.id)?.focus({preventScroll:true});
    }
  }

  const svgNode = tag => document.createElementNS('http://www.w3.org/2000/svg', tag);
  function line(color, weight) {
    const line = svgNode('polyline');
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', weight);
    line.setAttribute('stroke-linecap', 'round');
    line.setAttribute('stroke-linejoin', 'round');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    return line;
  }

  function startStroke(e) {
    if (!e.isTrusted || e.button !== 0 || printing || stroke || erased) return;
    if (tool !== 'ink' && tool !== 'erase') return;
    e.preventDefault();
    surface.setPointerCapture(e.pointerId);
    if (tool === 'erase') {
      erased = { pointer: e.pointerId, previous: null, ids: new Set() };
      eraseAt(e);
    } else {
      const svg = svgNode('svg');
      svg.classList.add('draft');
      svg.setAttribute('width', sheet.offsetWidth);
      svg.setAttribute('height', sheet.offsetHeight);
      const path = line(color, weight);
      svg.append(path);
      sheet.append(svg);
      stroke = { pointer:e.pointerId, points:[position(e)], svg, path, color, weight };
    }
  }

  function eraseAt(e) {
    const [x,y] = position(e);
    const [fromX,fromY] = erased.previous || [x,y];
    erased.previous = [x,y];
    const steps = Math.min(24, Math.max(1, Math.ceil(Math.hypot(x - fromX, y - fromY) / 8)));
    for (const [id, card] of cards) {
      const note = notes.get(id);
      if (note?.kind !== 'ink' || erased.ids.has(id)) continue;
      const left = card.offsetLeft, top = card.offsetTop, w = card.offsetWidth, h = card.offsetHeight;
      if (Math.max(x, fromX) + 10 < left || Math.min(x, fromX) - 10 > left + w ||
          Math.max(y, fromY) + 10 < top || Math.min(y, fromY) - 10 > top + h) continue;
      const hit = note.points.some(([u,v], i) => {
        if (!i) return false;
        const [p,q] = note.points[i - 1];
        const x1 = left + p * w / 1000, y1 = top + q * h / 1000;
        const dx = (u - p) * w / 1000, dy = (v - q) * h / 1000;
        for (let j = 0; j <= steps; j++) {
          const a = fromX + (x - fromX) * j / steps - x1;
          const b = fromY + (y - fromY) * j / steps - y1;
          const t = clamp((a * dx + b * dy) / (dx * dx + dy * dy || 1), 0, 1);
          if (Math.hypot(a - t * dx, b - t * dy) <= 8 + note.weight / 2) return true;
        }
        return false;
      });
      if (hit) { erased.ids.add(id); card.style.visibility = 'hidden'; }
    }
  }

  function moveStroke(e) {
    if (!e.isTrusted) return;
    if (erased?.pointer === e.pointerId) { eraseAt(e); return; }
    if (stroke?.pointer !== e.pointerId) return;
    for (const event of [ ...(e.getCoalescedEvents?.() || []), e ]) {
      const p = position(event), last = stroke.points.at(-1);
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 1.2) continue;
      if (stroke.points.length === 1024) stroke.points = stroke.points.filter((_, n) => n % 2 === 0);
      stroke.points.push(p);
    }
    stroke.path.setAttribute('points', stroke.points.map(p => p.join(',')).join(' '));
  }

  function stopStroke(e, commit) {
    if (!e.isTrusted) return;
    if (erased?.pointer === e.pointerId) {
      if (commit) {
        eraseAt(e);
        for (const id of erased.ids) remove(notes.get(id), false);
      }
      erased = null;
      renderNotes();
      return;
    }
    if (stroke?.pointer !== e.pointerId) return;
    if (commit) moveStroke(e);
    const { points, svg, color, weight } = stroke;
    stroke = null;
    svg.remove();
    if (!commit) return;
    if (points.length === 1) points.push([points[0][0] + 0.8, points[0][1] + 0.8]);
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    const left = Math.min(...xs), top = Math.min(...ys);
    const w = Math.max(16, Math.max(...xs) - left), h = Math.max(16, Math.max(...ys) - top);
    if (w > 3000 || h > 3000) { tip.textContent = 'Draw a shorter stroke'; return; }
    put(fresh(left, top, { kind:'ink', w, h, color, weight,
      points:points.map(([x,y]) => [Math.round((x - left) * 1000 / w), Math.round((y - top) * 1000 / h)]) }));
  }

  function startDrag(e, note, card, corner) {
    if (!e.isTrusted || e.button !== 0 || printing ||
        (tool !== 'select' && !(tool === 'text' && (note?.kind || 'text') === 'text')) || drag ||
        !note || cards.get(note.id) !== card || !card.isConnected) return;
    e.stopPropagation();
    selectCard(note.id);
    card.setPointerCapture(e.pointerId);
    const canvas = note.kind === 'image' ? card.querySelector('canvas') : null;
    const {width:w, height:h} = card.getBoundingClientRect();
    const canvasBounds = canvas?.getBoundingClientRect();
    const left = parseFloat(card.style.left) || card.offsetLeft;
    const top = parseFloat(card.style.top) || card.offsetTop;
    drag = { id:note.id, card, pointer:e.pointerId, x:e.pageX, y:e.pageY, left, top,
      position:{x:left, y:top},
      w, h, canvasHeight:canvasBounds?.height, inset:canvasBounds ? w - canvasBounds.width : 0, moved:false };
    const move = event => {
      if (!event.isTrusted || drag?.card !== card || drag.pointer !== event.pointerId || !card.isConnected) return;
      const dx = event.pageX - drag.x, dy = event.pageY - drag.y;
      let x = drag.left, y = drag.top, width = drag.w;
      let height = canvas ? drag.canvasHeight : drag.h;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      drag.moved = true;
      if (corner) {
        const west = corner.endsWith('w'), north = corner.startsWith('n');
        const horizontal = west || corner.endsWith('e'), vertical = north || corner.startsWith('s');
        const dw = west ? -dx : dx;
        const dh = north ? -dy : dy;
        const maxWidth = Math.max(40, Math.min(3000, west ? drag.left + drag.w : paperWidth() - drag.left));
        width = horizontal ? clamp(drag.w + dw, 40, maxWidth) : drag.w;
        if (canvas) {
          if (vertical) height += dh;
          if (horizontal && vertical) {
            const ratio = (drag.w - drag.inset) / Math.max(1, drag.canvasHeight);
            const delta = Math.abs(dh * ratio) > Math.abs(dw) ? dh * ratio : dw;
            const min = Math.max(40, drag.inset + 16 * ratio);
            const max = Math.min(maxWidth, drag.inset + 3000 * ratio);
            width = clamp(drag.w + delta, Math.min(min, max), max);
            height = (width - drag.inset) / ratio;
          }
          height = clamp(height, 16, 3000);
          canvas.style.height = height + 'px';
        }
        card.style.width = width + 'px';
        if (note.kind === 'ink' && vertical) {
          height = clamp(drag.h + dh, 16, 3000);
          card.style.height = height + 'px';
        }
        if (west) x = Math.max(0, drag.left + drag.w - width);
        if (north) y = Math.max(0, drag.top + drag.h - card.getBoundingClientRect().height);
      } else {
        x = clamp(drag.left + dx, 0, Math.max(0, paperWidth() - drag.w));
        y = clamp(drag.top + dy, 0, MAX_Y);
      }
      card.style.left = x + 'px';
      card.style.top = y + 'px';
      positionDelete();
      drag.position = {x, y, width, height};
    };
    const finish = event => {
      if (drag?.card !== card || event && (!event.isTrusted || drag.pointer !== event.pointerId)) return;
      const current = notes.get(note.id);
      if (current && card.isConnected && event?.type === 'pointerup') {
        move(event);
      }
      if (current && card.isConnected && drag.moved && event?.type === 'pointerup') {
        const {x, y, width, height} = drag.position;
        const r = anchor(current)?.getBoundingClientRect();
        const geometry = {x, absoluteX:true, y, dy:r ? y - (r.top + scrollY) : current.dy};
        if (corner) {
          geometry.w = width;
          geometry.h = canvas || note.kind === 'ink' ? height : null;
        }
        const updated = {...current, ...geometry};
        if (put(updated, false) && displayed.get(note.id) === current) displayed.set(note.id, updated);
      }
      drag = null;
      card.removeEventListener('pointermove', move);
      card.removeEventListener('pointerup', finish);
      card.removeEventListener('pointercancel', finish);
      card.removeEventListener('lostpointercapture', finish);
      if (current && displayed.get(note.id) !== notes.get(note.id)) renderNotes();
      else layout();
    };
    drag.cancel = finish;
    card.addEventListener('pointermove', move);
    card.addEventListener('pointerup', finish);
    card.addEventListener('pointercancel', finish);
    card.addEventListener('lostpointercapture', finish);
  }

  async function paintImage(note, canvas) {
    // Decode bytes directly so the host page's img-src policy cannot block local notes.
    const bytes = Uint8Array.from(atob(note.image.split(',')[1]), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type:'image/png' }));
    try {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
    } finally { bitmap.close(); }
  }

  function renderNotes() {
    if (drag && !notes.has(drag.id)) drag.cancel();
    drawPaper();
    for (const [id, card] of cards) {
      if (drag?.card === card || notes.get(id) === displayed.get(id)) {
        card.style.visibility = '';
        continue;
      }
      card.remove();
      cards.delete(id);
      displayed.delete(id);
    }
    media.clear();
    for (const note of [...notes.values()].sort((a,b) => (a.order || 0) - (b.order || 0))) {
      const kind = note.kind || 'text';
      if (kind === 'text' && !note.text && (!note.quote || note.mark !== 'none')) continue;
      const current = cards.get(note.id);
      if (current) {
        if (imageDecodes.has(current)) media.set(note.id, imageDecodes.get(current));
        continue;
      }
      const card = node('div', 'note ' + kind);
      card.classList.toggle('is-selected', selectedCardId === note.id);
      card.tabIndex = 0;
      card.setAttribute('role', 'group');
      card.setAttribute('aria-label', ({ text:'Text annotation', image:'Image annotation', ink:'Ink stroke' })[kind]);
      if (note.quote) card.append(node('div', 'quote', note.quote));
      if (kind === 'image') {
        const canvas = node('canvas', '');
        canvas.style.aspectRatio = note.aspect;
        const decoded = paintImage(note, canvas).then(() => true, () => {
          if (canvas.isConnected && !printing) tip.textContent = 'Could not render a saved annotation image';
          return false;
        });
        media.set(note.id, decoded);
        imageDecodes.set(card, decoded);
        card.append(canvas);
      } else if (kind === 'ink') {
        const svg = svgNode('svg');
        svg.setAttribute('viewBox', '0 0 1000 1000');
        svg.setAttribute('preserveAspectRatio', 'none');
        const path = line(note.color, note.weight);
        path.setAttribute('points', note.points.map(point => point.join(',')).join(' '));
        svg.append(path);
        card.append(svg);
      }
      if (note.text) card.append(node('div', 'note-text', note.text));
      const handleFor = (css, label, corner) => {
        const handle = node('button', css);
        handle.type = 'button';
        handle.title = label;
        handle.setAttribute('aria-label', label);
        handle.addEventListener('pointerdown', e => startDrag(e, notes.get(note.id), card, corner));
        card.append(handle);
      };
      if (kind === 'text') {
        handleFor('grip', 'Move annotation');
        handleFor('corner', 'Resize annotation', 'e');
      } else {
        for (const [corner,label] of [['nw','top left'],['n','top'],['ne','top right'],['w','left'],
          ['e','right'],['sw','bottom left'],['s','bottom'],['se','bottom right']]) {
          handleFor('object-corner ' + corner, 'Resize annotation (' + label + ')', corner);
        }
        card.addEventListener('pointerdown', e => {
          if (tool !== 'select' || !e.isTrusted || e.button !== 0 || printing || e.target.closest('button')) return;
          card.focus({preventScroll:true});
          startDrag(e, notes.get(note.id), card);
        });
      }
      const open = e => {
        if (!e.isTrusted || drag?.moved || e.target.closest('button') || kind === 'ink') return;
        edit(notes.get(note.id), true, card, textCaret(card, e));
      };
      card.addEventListener(kind === 'image' ? 'dblclick' : 'click', e => {
        if (tool === 'text' && isTap(e)) open(e);
      });
      card.addEventListener('click', e => {
        if (tool === 'select' && isTap(e) && !e.target.closest('button')) card.focus({preventScroll:true});
      });
      card.addEventListener('focusin', () => {
        if (tool === 'select' && !printing) selectCard(note.id);
      });
      const deleteButton = node('button', 'delete-action', '\u00d7');
      deleteButton.type = 'button';
      deleteButton.title = 'Delete annotation';
      deleteButton.setAttribute('aria-label', deleteButton.title);
      deleteButton.addEventListener('click', e => {
        if (e.isTrusted && tool === 'select' && !printing) remove(notes.get(note.id));
      });
      card.append(deleteButton);
      card.addEventListener('keydown', e => {
        if (e.target !== card || !e.isTrusted || printing) return;
        if (tool === 'select' && (e.key === 'Delete' || e.key === 'Backspace')) {
          e.preventDefault();
          e.stopPropagation();
          remove(notes.get(note.id));
        }
        else if (tool === 'text' && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(e); }
      });
      cards.set(note.id, card);
      displayed.set(note.id, note);
      sheet.append(card);
    }
    let before = surface;
    for (const note of [...notes.values()].sort((a,b) => (a.order || 0) - (b.order || 0))) {
      const card = cards.get(note.id);
      if (card && drag?.card !== card && card !== before.nextSibling) before.after(card);
      if (card) before = card;
    }
    return layout(true);
  }

  function cancelInteractions() {
    pendingEditor = null;
    pageClicked = false;
    stroke?.svg.remove();
    stroke = null;
    for (const id of erased?.ids || []) {
      const card = cards.get(id);
      if (card) card.style.visibility = '';
    }
    erased = null;
    drag?.cancel();
    if (imageImports) {
      imageImportRun++;
      imageImports = 0;
    }
  }

  function detach() {
    selectCard();
    cancelInteractions();
    topLayerObserver?.disconnect();
    topLayerObserver = null;
    for (const doc of frameDocuments) {
      doc.removeEventListener('scroll', scheduleLayout, true);
      doc.removeEventListener('selectionchange', rememberSelection);
    }
    frameDocuments.clear();
    if (host?.matches(':popover-open')) host.hidePopover();
    host?.remove();
    topLayerSpacer?.remove();
    topLayerSpacer = null;
    clearFit(false);
    restoreAdaptive();
    if (paperOverflow) {
      if (paperOverflow[0]) html().style.setProperty('overflow-x', ...paperOverflow);
      else html().style.removeProperty('overflow-x');
      paperOverflow = null;
    }
    resize?.disconnect();
    resize = null;
    syncFrameHits();
    hover = null;
  }

  addEventListener('resize', () => {
    if (adaptive && !printing && !fitLayout) {
      restoreAdaptive();
      adaptiveLayout();
      if (adaptiveAuto) cover = adaptive ? clamp(1 - adaptive.left / sourceWidth(), 0, 1) : 0;
    }
    scheduleLayout();
  });
  addEventListener('scroll', () => {
    if (topLayerSpacer && host) {
      host.style.setProperty('left', -scrollX + 'px', 'important');
      host.style.setProperty('top', -scrollY + 'px', 'important');
    }
    scheduleLayout();
  }, { passive: true, capture: true });
  document.addEventListener('toggle', e => { if (e.target !== host && visible) syncTopLayer(); }, true);
  document.addEventListener('load', e => { if (visible && e.target.matches?.('iframe,frame')) syncFrameDocuments(); }, true);
  document.addEventListener('selectionchange', rememberSelection);
  document.addEventListener('pointermove', e => { if (visible && e.isTrusted) hover = position(e); }, true);
  addEventListener('pointerdown', e => {
    if (e.isTrusted && visible && e.button === 0) {
      press = [e.clientX, e.clientY];
      if (e.target !== host) selectCard();
    }
  }, true);
  const isTap = e => e.button === 0 && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
    press && Math.hypot(e.clientX - press[0], e.clientY - press[1]) < 5;
  addEventListener('click', e => {
    if (!e.isTrusted || !visible || printing || e.button !== 0) return;
    pageClicked = true;
    if ((tool !== 'text' && tool !== 'select') || e.target === host || !isTap(e)) return;
    if (rightEdge !== null && e.clientX + scrollX >= paperWidth()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (tool === 'text') place(e);
  }, true);
  document.addEventListener('paste', e => {
    if (!e.isTrusted || !visible || printing || e.target.closest?.('input,textarea,[contenteditable=true]')) return;
    const file = [...(e.clipboardData?.files || [])].find(file => file.type.startsWith('image/'));
    if (file) { e.preventDefault(); e.stopImmediatePropagation(); importImage(file, hover || defaultPosition()); }
  }, true);
  for (const type of ['dragover','drop']) document.addEventListener(type, e => {
    if (!e.isTrusted || !visible || printing || !e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (type === 'drop') {
      const file = [...e.dataTransfer.files].find(file => file.type.startsWith('image/'));
      if (file) importImage(file, position(e)); else tip.textContent = 'Drop an image file to add it to the paper';
    }
  }, true);
  document.addEventListener('keydown', e => {
    if (!e.isTrusted || !visible || printing) return;
    if (e.key === 'Escape' && (tool === 'ink' || tool === 'erase') && !stroke && !erased) setTool('text');
  });

  Object.defineProperty(globalThis, '__riverPaperAck', { value(revision) {
    for (const [id, entry] of dirty) if (entry.revision <= revision) dirty.delete(id);
    if (dirtyPaper?.revision <= revision) dirtyPaper = undefined;
    if (!dirty.size && !dirtyPaper && saveError) { saveError = ''; uiChanged = true; }
  } });
  Object.defineProperty(globalThis, '__riverPaperSaveFailed', { value() {
    if (dirty.size || dirtyPaper) { saveError = 'Changes not saved. Keep this page open while River retries.'; uiChanged = true; }
  } });
  Object.defineProperty(globalThis, '__riverPaperUnfit', { value() { clearFit(); } });
  Object.defineProperty(globalThis, '__riverPaperRuler', { value(kind, position, commit, scroll) {
    if (!visible || printing || !host?.isConnected) return;
    if (kind === 'split' && Number.isFinite(position)) {
      setPaper(1 - position / sourceWidth(), opacity, commit, true);
    } else if (kind === 'edge' && (position === null || Number.isFinite(position))) {
      setRightEdge(position, commit);
    }
    if (scroll) scrollBy({left:scroll, behavior:'instant'});
  } });

  Object.defineProperty(globalThis, '__riverPaper', { value(operation, url, saved, ack = 0, active = true, control, editorFree = true, paper, zoom = 1) {
    const finishingRoute = activeUrl === url && ['poll','hide','finish-hide'].includes(operation);
    if (location.href !== url && !finishingRoute || !html() || !document.body || document.contentType === 'application/pdf') {
      return { error: 'The web page changed or cannot be annotated' };
    }
    if (activeUrl && activeUrl !== url) {
      detach();
      visible = false;
      notes.clear();
      ranges.clear();
      dirty.clear();
      dirtyPaper = undefined;
      cover = 0;
      opacity = 100;
      rightEdge = null;
      selected = null;
    }
    activeUrl = url;
    if (ack) globalThis.__riverPaperAck(ack);
    if (pageZoom !== zoom && !printing) {
      pageZoom = zoom;
      scheduleLayout();
    }
    let size;
    const hide = operation === 'hide' || operation === 'finish-hide';
    if (hide) cancelInteractions();
    const hiding = hide && (dirty.size > 0 || !!dirtyPaper);
    const changes = [...dirty.values()].map(entry => entry.change);
    if (operation === 'measure' && (stroke || erased || drag || imageImports || pendingEditor)) {
      return { error:'Finish the current annotation before exporting' };
    }
    if (['show','measure','refresh','refresh-control'].includes(operation)) {
      const previous = notes;
      notes = new Map(saved.slice(0, MAX_NOTES).map(note => {
        const old = previous.get(note.id);
        return [note.id, old && sameNote(old, note) ? old : note];
      }));
      for (const note of notes.values()) lastOrder = Math.max(lastOrder, note.order || 0);
      for (const note of changes) {
        if (note.removed) notes.delete(note.id); else notes.set(note.id, note);
      }
      for (const id of ranges.keys()) if (!notes.has(id)) ranges.delete(id);
    }
    if (operation === 'show' || operation === 'measure') {
      if (operation === 'show' || !visible && notes.size) adaptiveLayout();
      if (!dirtyPaper) {
        [cover, opacity, , rightEdge = null] = paper || [0, 100];
        adaptiveAuto = !paper || paper[2] === true;
        if (adaptiveAuto) cover = adaptive ? clamp(1 - adaptive.left / sourceWidth(), 0, 1) : 0;
        uiChanged = true;
      }
    }
    if (operation === 'show') {
      visible = true;
      renderNotes();
      setTool('select');
      rememberSelection();
    } else if (operation === 'fit') {
      if (!visible || printing || stroke || erased || drag || imageImports || pendingEditor) {
        return { error:'Finish the current annotation before fitting the page' };
      }
      fitPaper();
    } else if (operation === 'control' || operation === 'refresh-control') {
      if (!visible || printing) return { error:'Open the annotation paper first' };
      if (operation === 'refresh-control') renderNotes();
      const [command, args] = control;
      if (['select','text','ink','erase'].includes(command)) {
        if (stroke || erased) return { error:'Finish the current stroke first' };
        setTool(command);
      } else if (command === 'color') { color = args.value; uiChanged = true; }
      else if (command === 'weight') { weight = args.value; uiChanged = true; }
      else if (command === 'opacity') setPaper(cover, args.value);
      else if (command === 'image') insertImage(args, ...defaultPosition());
      else if (command === 'clear') {
        cancelInteractions();
        for (const note of [...notes.values()]) remove(note, false);
        renderNotes();
      }
      else if (command === 'highlight' || command === 'underline') fromSelection(command);
    } else if (hide && !hiding) {
      const { scrollLeft, scrollTop } = document.scrollingElement || html();
      visible = false;
      detach();
      const root = document.scrollingElement || html();
      scrollTo({left:Math.min(scrollLeft, Math.max(0, root.scrollWidth - root.clientWidth)), top:scrollTop, behavior:'instant'});
    } else if (operation === 'measure' && !notes.size) {
      printing = true;
      resumeFit = fitLayout;
      detach();
      size = pageSize();
    } else if (operation === 'measure') {
      printing = true;
      const style = html().style;
      frozenWidth = { width:viewportWidth(), grid:bodyWidth(), source:sourceWidth(), paper:paperWidth(),
        value:style.getPropertyValue('width'), priority:style.getPropertyPriority('width') };
      style.setProperty('width', frozenWidth.width + 'px', 'important');
      size = renderNotes();
      if (media.size) {
        imageReady = 'waiting';
        decodeDeadline = Date.now() + 5000;
        const run = ++decodeRun;
        Promise.all(media.values()).then(results => {
          if (run === decodeRun) imageReady = results.every(Boolean) ? 'ready' : 'error';
        });
      }
    } else if (operation === 'check-pdf') {
      if (imageReady === 'error' || imageReady === 'waiting' && Date.now() > decodeDeadline) {
        return { error:'Could not render a saved image in the PDF' };
      }
      size = printing && notes.size ? layout(true) : pageSize();
    } else if (operation === 'restore') {
      if (frozenWidth) {
        if (frozenWidth.value) html().style.setProperty('width', frozenWidth.value, frozenWidth.priority);
        else html().style.removeProperty('width');
        frozenWidth = null;
      }
      printing = false;
      decodeRun++;
      imageReady = 'ready';
      if (visible) {
        if (resumeFit) {
          fitLayout = resumeFit;
          html().setAttribute('data-river-annotation-fit', fitLayout.marker);
          html().style.setProperty('width', fitLayout.width + 'px', 'important');
        }
        adaptiveLayout();
        if (adaptiveAuto && adaptive) cover = clamp(1 - adaptive.left / sourceWidth(), 0, 1);
        renderNotes();
      } else detach();
      resumeFit = null;
    } else if (operation === 'refresh' && visible) {
      renderNotes();
    } else if (operation === 'poll' && visible && !printing) {
      if (!host?.isConnected) renderNotes();
      if (Date.now() - anchorRefresh > 1200 && !drag && notes.size) {
        anchorRefresh = Date.now();
        layout(true);
      }
    }
    const edit = (operation === 'poll' || operation.endsWith('control')) && active && editorFree ? pendingEditor : undefined;
    if (edit) pendingEditor = null;
    const clickedOutside = operation === 'poll' && !editorFree && pageClicked;
    if (operation === 'poll') pageClicked = false;
    let bytes = 0, revision = 0;
    const batch = [];
    for (const entry of [...dirty.values()].sort((a,b) => a.revision - b.revision)) {
      bytes += encoder.encode(JSON.stringify(entry.change)).length;
      if (bytes > 750000) break;
      batch.push(entry.change);
      revision = entry.revision;
    }
    const changed = uiChanged;
    if (active && ['show','poll','control','refresh-control'].includes(operation)) uiChanged = false;
    const paperChange = dirtyPaper && (batch.length === dirty.size || dirtyPaper.revision <= revision) ? dirtyPaper : undefined;
    if (paperChange) revision = Math.max(revision, paperChange.revision);
    return { visible, hiding, changes:batch, revision:revision || undefined, edit, clickedOutside, more:batch.length < dirty.size,
      paper:paperChange?.value, opacity, mode:tool, status:saveError || status, color, weight, ui_changed:changed, ruler:rulerState,
      pending:printing && imageReady === 'waiting', ...size };
  } });
})();
