export function createTextEditor(element, { saveButton, undoButton, status, onChange, write }) {
  let original = '', revision = null, version = null, complete = false, saving = false, saved = false;
  const dirty = () => element.value !== original;
  function update(notify = true) {
    saveButton.disabled = !complete || !dirty() || saving;
    undoButton.disabled = !complete || saving;
    status.textContent = saving ? 'Saving...' : dirty() ? 'Unsaved' : saved ? 'Saved' : '';
    element.toggleAttribute('data-save-required', true);
    if (notify) onChange(element.value, dirty());
  }
  element.addEventListener('input', update);
  undoButton.addEventListener('click', () => { element.focus(); document.execCommand('undo'); });
  addEventListener('beforeunload', event => {
    if (dirty() || saving) { event.preventDefault(); event.returnValue = ''; }
  });
  return {
    load(text, result) {
      element.value = text;
      original = element.value;
      revision = result.revision;
      version = result.file_version;
      complete = result.next_offset == null && !!revision;
      saved = false;
      element.readOnly = !complete;
      update(false);
    },
    async save() {
      if (saving || !dirty()) return;
      if (!complete) throw new Error('Load the complete document before saving.');
      const current = element.value;
      let start = 0, end = original.length, replacementEnd = current.length;
      while (start < end && start < replacementEnd && original[start] === current[start]) start++;
      if (start && /[\uD800-\uDBFF]/.test(original[start - 1])) start--;
      while (end > start && replacementEnd > start && original[end - 1] === current[replacementEnd - 1]) { end--; replacementEnd--; }
      if (end < original.length && /[\uDC00-\uDFFF]/.test(original[end])) { end++; replacementEnd++; }
      saving = true;
      update();
      try {
        const result = await write({ revision, start, end, expected: original.slice(start, end), replacement: current.slice(start, replacementEnd) });
        if (result.saved !== true) throw new Error('The file was not saved.');
        original = current;
        revision = result.revision;
        version = result.file_version;
        saved = true;
      } finally { saving = false; update(); }
    },
    get version() { return version; },
  };
}
