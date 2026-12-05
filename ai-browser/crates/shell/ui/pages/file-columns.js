export function createColumnResizer(table) {
  const headers = [...table.querySelectorAll('thead th')];
  const minimum = 48;
  let widths = null;
  let drag = null;
  const handles = [];

  function readWidths() {
    widths ??= headers.map(header => {
      const style = getComputedStyle(header).width;
      const fallback = parseFloat(style) * (style.endsWith('%') ? table.getBoundingClientRect().width / 100 : 1);
      return Math.max(minimum, Math.round(header.getBoundingClientRect().width || fallback || minimum));
    });
  }
  function apply() {
    let total = 0;
    headers.forEach((header, index) => {
      header.style.width = `${widths[index]}px`;
      handles[index].setAttribute('aria-valuenow', String(widths[index]));
      if (getComputedStyle(header).display !== 'none') total += widths[index];
    });
    table.style.setProperty('--details-width', `${total}px`);
  }
  function finish(event) {
    if (drag?.pointer !== event.pointerId) return;
    drag = null;
    table.ownerDocument.documentElement.classList.remove('resizing-columns');
  }
  for (const [index, header] of headers.entries()) {
    const handle = document.createElement('span');
    handle.className = 'column-resizer';
    handle.tabIndex = 0;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', `Resize ${header.querySelector('button').firstChild.textContent.trim()} column`);
    handle.setAttribute('aria-valuemin', String(minimum));
    handle.addEventListener('focus', () => handle.setAttribute('aria-valuenow', String(Math.round(header.getBoundingClientRect().width))));
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || drag) return;
      event.preventDefault();
      readWidths();
      drag = { pointer: event.pointerId, index, x: event.clientX, width: widths[index] };
      handle.setPointerCapture(event.pointerId);
      table.ownerDocument.documentElement.classList.add('resizing-columns');
    });
    handle.addEventListener('pointermove', event => {
      if (drag?.pointer !== event.pointerId || drag.index !== index) return;
      widths[index] = Math.max(minimum, Math.round(drag.width + event.clientX - drag.x));
      apply();
    });
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.addEventListener(name, finish);
    handle.addEventListener('click', event => event.stopPropagation());
    handle.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      readWidths();
      widths[index] = Math.max(minimum, widths[index] + (event.key === 'ArrowRight' ? 10 : -10));
      apply();
    });
    handles.push(handle);
    header.append(handle);
  }
  new ResizeObserver(() => { if (widths) apply(); }).observe(table.parentElement);
}
