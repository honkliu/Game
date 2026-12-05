import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import katex from 'katex';

const purifier = DOMPurify(window);
const escape = (text: string) => text.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]!);
purifier.addHook('uponSanitizeAttribute', (node, attribute) => {
  if (node.nodeName === 'IMG' && attribute.attrName === 'src') {
    node.setAttribute('data-file-src', attribute.attrValue);
    attribute.keepAttr = false;
  }
  if (attribute.attrName === 'href' && node.nodeName.toLowerCase() !== 'a') attribute.keepAttr = false;
});

// Chromium lays out MathML. Remove TeX annotations before sanitizing so they
// cannot be unwrapped into duplicate visible text; Source keeps the exact TeX.
const math = (text: string, display: boolean) => `<span class="${display ? 'math-display' : 'math-inline'}">${katex.renderToString(text, {
  displayMode: display, output: 'mathml', throwOnError: false, trust: false,
}).replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/g, '')}</span>`;

const markdown = new Marked({ gfm: true });
markdown.use({ extensions: [{
  name: 'mathBlock', level: 'block',
  start: text => text.search(/\$\$|\\\[/),
  tokenizer(text) {
    const match = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(text);
    if (match) return { type: 'mathBlock', raw: match[0], text: (match[1] ?? match[2]!).trim() };
  },
  renderer: token => `${math(token.text, true)}\n`,
}, {
  name: 'mathInline', level: 'inline',
  start: text => text.search(/\$|\\\(/),
  tokenizer(text) {
    const match = /^\\\(([\s\S]+?)\\\)/.exec(text)
      ?? /^\$(?!\$)([^\s$`](?:\\.|[^\\$`])*?[^\s\\$`]|[^\s$`])\$(?!\d)/.exec(text);
    if (match) return { type: 'mathInline', raw: match[0], text: match[1]! };
  },
  renderer: token => math(token.text, false),
}], renderer: {
  // Resolve images through the file service, never the privileged asset origin.
  image: token => `<img data-file-src="${escape(token.href)}" alt="${escape(token.text)}">`,
} });

export function renderMarkdown(text: string): DocumentFragment {
  const html = markdown.parse(text, { async: false });
  return purifier.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true },
    FORBID_TAGS: ['style', 'form', 'button', 'input', 'textarea', 'select', 'audio', 'video', 'source', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['style', 'id', 'name', 'src', 'srcset', 'poster', 'action', 'formaction'],
    RETURN_DOM_FRAGMENT: true,
  });
}

let diagrams: Promise<typeof import('mermaid')['default']> | undefined;
let diagramId = 0;
export async function renderDiagrams(root: HTMLElement): Promise<void> {
  const blocks = [...root.querySelectorAll<HTMLElement>('pre > code.language-mermaid')];
  if (!blocks.length) return;
  diagrams ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
      theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default',
      htmlLabels: false, flowchart: { htmlLabels: false },
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'themeCSS', 'htmlLabels', 'flowchart'],
    });
    return mermaid;
  });
  const mermaid = await diagrams;
  for (const code of blocks) {
    if (!code.isConnected) continue;
    const container = document.createElement('div');
    container.className = 'diagram-measure';
    document.body.append(container);
    try {
      const { svg } = await mermaid.render(`file-diagram-${++diagramId}`, code.textContent ?? '', container);
      if (!code.isConnected) continue;
      const clean = purifier.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['foreignObject', 'image', 'a', 'script'], FORBID_ATTR: ['href', 'xlink:href'], RETURN_DOM_FRAGMENT: true });
      const diagram = clean.querySelector('svg');
      if (!diagram) throw new Error('No diagram was generated');
      const image = document.createElement('img');
      image.className = 'mermaid-diagram';
      image.alt = 'Mermaid diagram';
      const bounds = diagram.getAttribute('viewBox')?.split(/[\s,]+/).map(Number);
      if (bounds?.length === 4 && bounds[2]! > 0 && bounds[3]! > 0) {
        image.width = Math.ceil(bounds[2]!); image.height = Math.ceil(bounds[3]!);
      }
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(diagram))}`;
      code.parentElement?.replaceWith(image);
    } catch (error) {
      code.parentElement?.classList.add('diagram-error');
      code.title = error instanceof Error ? error.message : String(error);
    } finally { container.remove(); }
  }
}
