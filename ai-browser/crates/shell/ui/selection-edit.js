(function () {
  if (window.top !== window || window.__riverSelection) return;
  const snapshots = new Map();
  let latest = null;
  let sequence = 0;
  const prefix = Math.random().toString(36).slice(2);
  const secret = element => element?.type === 'password' ||
    /(?:^|\s)(?:cc-\S+|one-time-code|new-password|current-password)(?:\s|$)/i.test(element?.autocomplete || '');
  const control = element => element?.tagName === 'TEXTAREA' ||
    (element?.tagName === 'INPUT' && /^(text|search|url|tel|email)$/.test(element.type));
  const host = node => {
    let element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    if (!element?.isContentEditable) return null;
    while (element.parentElement?.isContentEditable) element = element.parentElement;
    return element;
  };
  const baseline = snapshot => snapshot.control ? snapshot.root.value : snapshot.root.innerHTML;
  const editable = snapshot => snapshot.root?.isConnected && !secret(snapshot.root) &&
    (snapshot.control ? !snapshot.root.readOnly && !snapshot.root.disabled : snapshot.root.isContentEditable);
  const valid = snapshot => editable(snapshot) && baseline(snapshot) === snapshot.baseline &&
    (snapshot.control || snapshot.range.startContainer === snapshot.startNode && snapshot.range.startOffset === snapshot.start &&
      snapshot.range.endContainer === snapshot.endNode && snapshot.range.endOffset === snapshot.end && snapshot.range.toString() === snapshot.text);
  const describe = snapshot => ({ selection_id: snapshot.id, text: snapshot.text,
    editable: !!editable(snapshot), stale: snapshot.root ? !valid(snapshot) : false,
    requires_save: snapshot.root?.hasAttribute('data-save-required') || false,
    rect: snapshot.rect });

  function capture() {
    const active = document.activeElement;
    if (secret(active)) { latest = null; return null; }
    const empty = () => { if (document.hasFocus()) latest = null; return null; };
    let snapshot;
    if (control(active)) {
      if (active.selectionStart == null || active.selectionStart >= active.selectionEnd) return empty();
      const start = active.selectionStart, end = active.selectionEnd;
      snapshot = { root: active, control: true, start, end, text: active.value.slice(start, end),
        rect: active.getBoundingClientRect() };
    } else {
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed || !selection.toString().trim()) return empty();
      const range = selection.getRangeAt(0);
      const root = host(range.startContainer);
      const blocked = root && [...root.querySelectorAll('[contenteditable="false"],input,textarea')]
        .some(element => range.intersectsNode(element));
      snapshot = { root: root && host(range.endContainer) === root && !blocked ? root : null,
        control: false, range: range.cloneRange(), startNode: range.startContainer, start: range.startOffset,
        endNode: range.endContainer, end: range.endOffset, text: selection.toString(), rect: range.getBoundingClientRect() };
    }
    if (!snapshot.text.trim()) return empty();
    const r = snapshot.rect;
    snapshot.rect = [r.left, r.top, r.width, r.height];
    snapshot.baseline = snapshot.root ? baseline(snapshot) : null;
    const sameRange = latest && (snapshot.control ? latest.start === snapshot.start && latest.end === snapshot.end :
      latest.range && latest.range.startContainer === snapshot.range.startContainer && latest.range.startOffset === snapshot.range.startOffset &&
      latest.range.endContainer === snapshot.range.endContainer && latest.range.endOffset === snapshot.range.endOffset);
    if (sameRange && latest.root === snapshot.root && latest.baseline === snapshot.baseline && latest.text === snapshot.text) {
      latest.rect = snapshot.rect;
      return describe(latest);
    }
    snapshot.id = `${prefix}-${++sequence}`;
    snapshots.set(snapshot.id, snapshot);
    while (snapshots.size > 16) snapshots.delete(snapshots.keys().next().value);
    latest = snapshot;
    return describe(snapshot);
  }

  function get() {
    const current = capture();
    if (current) return current;
    return latest ? describe(latest) : { selection_id: null, text: null, editable: false };
  }

  function replace(id, replacement) {
    const snapshot = snapshots.get(id);
    if (!snapshot) return { error: 'The selection expired; select the passage and get a new selection_id.' };
    if (!editable(snapshot)) return { error: 'The selection is not editable. Use an editable field or the document Source view.' };
    if (!valid(snapshot)) return { error: 'The editor changed after the selection was captured. Select the passage again.' };
    if (!snapshot.root.getClientRects().length) return { error: 'The selected editor is no longer visible.' };
    replacement = String(replacement).replace(/\r\n?/g, '\n');
    if (snapshot.root.tagName === 'INPUT' && replacement.includes('\n')) return { error: 'This field only accepts a single line.' };
    if (!snapshot.control && snapshot.range.toString() !== snapshot.text) return { error: 'The selected range changed; select it again.' };
    const result = { replaced: true, confirmed: true, requires_save: snapshot.root.hasAttribute('data-save-required'), saved: false };
    if (replacement === snapshot.text) { snapshots.delete(id); return result; }
    snapshot.root.focus({ preventScroll: true });
    if (snapshot.control) snapshot.root.setSelectionRange(snapshot.start, snapshot.end);
    else {
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(snapshot.range.cloneRange());
    }
    const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true,
      inputType: 'insertReplacementText', data: replacement });
    if (!snapshot.root.dispatchEvent(event)) return { error: 'The page cancelled the replacement.' };
    if (!valid(snapshot)) return { error: 'The page changed the editor before replacement; select the passage again.' };
    const selection = window.getSelection();
    if (snapshot.control ? document.activeElement !== snapshot.root || snapshot.root.selectionStart !== snapshot.start || snapshot.root.selectionEnd !== snapshot.end :
      !selection?.rangeCount || selection.getRangeAt(0).compareBoundaryPoints(Range.START_TO_START, snapshot.range) !== 0 ||
      selection.getRangeAt(0).compareBoundaryPoints(Range.END_TO_END, snapshot.range) !== 0) {
      return { error: 'The page moved the selection before replacement; select the passage again.' };
    }
    // Native insertion keeps the browser undo stack and emits the input event used by web frameworks.
    if (!document.execCommand('insertText', false, replacement)) return { error: 'The editor did not accept the replacement.' };
    snapshots.delete(id);
    if (snapshot.control) result.confirmed = snapshot.root.value ===
      snapshot.baseline.slice(0, snapshot.start) + replacement + snapshot.baseline.slice(snapshot.end);
    else result.confirmed = baseline(snapshot) !== snapshot.baseline;
    if (!result.confirmed) result.outcome = 'The page modified the value during input; inspect it before taking further action.';
    latest = null;
    return result;
  }

  Object.defineProperty(window, '__riverSelection', { value: Object.freeze({ capture, get, replace }) });
})();
