(request, documentToken, zoom, previousWidth) => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const root = document.documentElement;
    const marker = root.getAttribute('data-river-annotation-fit');
    const gutter = marker === null ? NaN : Number(marker);
    const viewport = Number.isFinite(gutter) && gutter >= 0
      ? Math.floor(window.innerWidth - gutter) : root.clientWidth;
    const width = Math.max(root.scrollWidth, document.body?.scrollWidth || 0);
    if (viewport <= 1 || width <= viewport) return;
    window.ipc.postMessage(JSON.stringify({
      page: 'fit_width',
      request,
      document_token: documentToken,
      width: viewport,
      limited: viewport <= previousWidth,
      factor: zoom * (viewport - 1) / width,
    }));
  }));
}
