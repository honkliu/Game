// Loaded in the paper's isolated world and the trusted note editor.
(() => {
  if (globalThis.__riverAnnotationImage) return;
  Object.defineProperty(globalThis, '__riverAnnotationImage', { value: async file => {
    if (!file || file.size > 24 * 1024 * 1024 ||
        !/^image\/(?:png|jpeg|webp|gif|bmp|avif|x-ms-bmp)$/.test(file.type)) {
      throw new Error('Choose a PNG, JPEG, WebP, GIF, BMP, or AVIF image under 24 MB');
    }
    const bitmap = await createImageBitmap(file);
    try {
      const aspect = bitmap.width / bitmap.height;
      if (aspect < 0.02 || aspect > 50) throw new Error('The image is too narrow or too wide');
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Images are unavailable in this browser');
      let scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
      for (let i = 0; i < 12; i++, scale *= 0.82) {
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const image = canvas.toDataURL('image/png');
        if (image.length <= 384000) return { image, aspect };
      }
      throw new Error('This image could not fit in the annotation');
    } finally { bitmap.close(); }
  } });
})();
