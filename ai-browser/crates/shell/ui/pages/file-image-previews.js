export function createImagePreviews(read, root) {
  const cache = new Map();
  const records = new WeakMap();
  let cachedBytes = 0;
  let generation = 0;
  let active = 0;
  let targets = [];
  let queue = [];

  function reset(target) {
    target.element.querySelector('img')?.remove();
    target.element.classList.remove('has-preview');
  }
  function remember(key, data) {
    const bytes = data.length * 2;
    if (bytes > 16 * 1024 * 1024) return;
    if (cache.has(key)) {
      cachedBytes -= cache.get(key).bytes;
      cache.delete(key);
    }
    cache.set(key, { data, bytes });
    cachedBytes += bytes;
    while (cache.size > 32 || cachedBytes > 16 * 1024 * 1024) {
      const oldest = cache.keys().next().value;
      cachedBytes -= cache.get(oldest).bytes;
      cache.delete(oldest);
    }
  }
  function current(target) {
    return target.generation === generation && target.visible && target.element.isConnected;
  }
  async function load(target) {
    const key = JSON.stringify([target.entry.path, target.entry.modified_ms, target.entry.size]);
    let data = cache.get(key)?.data;
    if (!data) {
      const result = await read(target.entry.path);
      if (result.kind !== 'image' || !/^data:image\/[a-z0-9.+-]+[;,]/i.test(result.data_url)) throw new Error('No image preview');
      data = result.data_url;
    }
    if (!current(target)) return;
    const image = new Image();
    image.className = 'file-preview';
    image.alt = '';
    image.draggable = false;
    image.decoding = 'async';
    image.src = data;
    await image.decode();
    remember(key, data);
    if (!current(target)) return;
    target.element.append(image);
    target.element.classList.add('has-preview');
  }
  function pump() {
    while (active < 3 && queue.length) {
      const target = queue.shift();
      target.queued = false;
      if (!current(target)) continue;
      active++;
      target.loading = true;
      void load(target).catch(() => { target.failed = true; }).finally(() => {
        target.loading = false;
        active--;
        pump();
      });
    }
  }
  const observer = new IntersectionObserver(changes => {
    for (const change of changes) {
      const target = records.get(change.target);
      if (!target || target.generation !== generation) continue;
      target.visible = change.isIntersecting;
      if (!target.visible) { reset(target); continue; }
      if (target.loading || target.queued || target.failed || target.element.classList.contains('has-preview')) continue;
      target.queued = true;
      queue.push(target);
    }
    pump();
  }, { root, rootMargin: '120px' });

  return {
    show(items) {
      generation++;
      observer.disconnect();
      for (const target of targets) reset(target);
      queue = [];
      targets = items.map(item => ({ ...item, generation, visible: false, queued: false, loading: false, failed: false }));
      for (const target of targets) {
        records.set(target.element, target);
        observer.observe(target.element);
      }
    },
  };
}
