import type { DebuggerTab } from './devtools';
import type { SessionClipboard } from './input-clipboard';
import { documents, focusedNode, pageError, onNode, type NodeTarget } from './input-target';

export interface ClipboardItemData {
  presentationStyle?: 'unspecified' | 'inline' | 'attachment';
  entries: Array<{ mimeType: string; text?: string; base64?: string }>;
}

export function focusElement(this: Node, editable: boolean) {
  const el = this instanceof HTMLElement ? this : this.parentElement;
  if (!el || !el.isConnected || el.matches(':disabled, [aria-disabled=true]'))
    throw new Error('The observed control is unavailable.');
  if (
    editable &&
    !el.isContentEditable &&
    !(el instanceof HTMLTextAreaElement && !el.readOnly) &&
    !(
      el instanceof HTMLInputElement &&
      !el.readOnly &&
      ![
        'button',
        'checkbox',
        'color',
        'file',
        'hidden',
        'image',
        'radio',
        'range',
        'reset',
        'submit',
      ].includes(el.type)
    )
  )
    throw new Error('The observed control is not editable.');
  el.focus();
  if (
    (el.getRootNode() as Document | ShadowRoot).activeElement !== el &&
    !el.contains(document.activeElement)
  )
    throw new Error('The observed control could not be focused.');
}

export function replaceValue(this: HTMLElement, value: string): 'done' | 'click' {
  if (!this.isConnected || this.matches(':disabled, [aria-disabled=true]'))
    throw new Error('The control is unavailable.');
  const notify = () => {
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const boolean = () => {
    if (!['true', 'false', '0', '1'].includes(value))
      throw new Error('Expected true, false, 0 or 1.');
    return value === 'true' || value === '1';
  };
  if (this instanceof HTMLInputElement && (this.type === 'checkbox' || this.type === 'radio')) {
    const checked = boolean();
    const changed = this.checked !== checked || this.indeterminate;
    this.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')!.set!.call(
      this,
      checked,
    );
    if (this.type === 'checkbox') this.indeterminate = false;
    if (changed) notify();
    return 'done';
  }
  if (this instanceof HTMLSelectElement) {
    if (this.multiple) throw new Error('Choose options on a multi-select using a locator.');
    let option = [...this.options].find((item) => item.value === value);
    if (!option) {
      const matching = [...this.options].filter(
        (item) => item.label === value || item.text === value,
      );
      if (matching.length !== 1) throw new Error('The select option was missing or ambiguous.');
      option = matching[0];
    }
    if (option.matches(':disabled')) throw new Error('The option is disabled.');
    this.focus();
    if (!option.selected) {
      option.selected = true;
      notify();
    }
    return 'done';
  }
  if (this instanceof HTMLTextAreaElement || this instanceof HTMLInputElement) {
    if (
      this.readOnly ||
      (this instanceof HTMLInputElement &&
        ['file', 'button', 'image', 'reset', 'submit', 'hidden'].includes(this.type))
    )
      throw new Error('The control has no editable value.');
    this.focus();
    const keyboard =
      this instanceof HTMLTextAreaElement ||
      ['text', 'search', 'email', 'password', 'tel', 'number', 'url'].includes(this.type);
    const keyEvent = (type: string) =>
      this.dispatchEvent(
        new KeyboardEvent(type, { key: 'Unidentified', bubbles: true, composed: true }),
      );
    if (keyboard) {
      keyEvent('keydown');
      keyEvent('keypress');
    }
    const old = this.value;
    Object.getOwnPropertyDescriptor(
      this instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(this, value);
    if (this.value !== value) throw new Error('The control did not accept that value.');
    if (this.value !== old) notify();
    if (keyboard) keyEvent('keyup');
    return 'done';
  }
  if (this.isContentEditable) {
    this.focus();
    if (this.textContent !== value) {
      this.textContent = value;
      notify();
    }
    return 'done';
  }
  const role = this.getAttribute('role');
  if (role && ['tab', 'checkbox', 'switch', 'radio', 'option'].includes(role)) {
    const attr = role === 'tab' || role === 'option' ? 'aria-selected' : 'aria-checked';
    return this.getAttribute(attr) === String(boolean()) ? 'done' : 'click';
  }
  throw new Error('The element has no standard value setter.');
}

export function selectText(
  this: HTMLElement,
  needle: string,
  prefix: string,
  suffix: string,
  mode: string,
) {
  if (!this.isConnected || this.matches(':disabled'))
    throw new Error('The element is unavailable.');
  if (!needle) throw new Error('The text to select must not be empty.');
  const input =
    this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement ? this : undefined;
  const text = input?.value ?? this.textContent ?? '';
  const pattern = prefix + needle + suffix,
    first = text.indexOf(pattern);
  if (first < 0 || text.indexOf(pattern, first + 1) >= 0)
    throw new Error('The text to select was missing or ambiguous.');
  const offset = first + prefix.length;
  const start = mode === 'cursor_after' ? offset + needle.length : offset;
  const end = mode === 'text' ? start + needle.length : start;
  this.focus();
  if (input) {
    input.setSelectionRange(start, end);
    return;
  }
  const walker = document.createTreeWalker(this, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let length = 0,
    found = false;
  for (let child = walker.nextNode(); child; child = walker.nextNode()) {
    const next = length + (child.nodeValue ?? '').length;
    if (!found && start >= length && start <= next) {
      range.setStart(child, start - length);
      found = true;
    }
    if (found && end <= next) {
      range.setEnd(child, end - length);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    length = next;
  }
  throw new Error('The text selection is no longer available.');
}

// Executes in the focused document. A DataTransfer lets page clipboard handlers contribute MIME data
// without sending a native paste shortcut to the browser's operating-system clipboard.
async function transfer(
  this: HTMLElement,
  action: 'copy' | 'cut' | 'paste' | 'pastePlain',
  items: ClipboardItemData[],
): Promise<ClipboardItemData[] | null> {
  const dt = new DataTransfer();
  const selection = getSelection();
  const input =
    this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement ? this : undefined;
  if (action === 'copy' || action === 'cut') {
    const selected = input
      ? input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)
      : (selection?.toString() ?? '');
    const event = new ClipboardEvent(action, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clipboardData: dt,
    });
    const allowDefault = this.dispatchEvent(event);
    if (allowDefault) {
      if (input instanceof HTMLInputElement && input.type === 'password') return null;
      if (!selected) return null;
      dt.setData('text/plain', selected);
      if (!input && selection?.rangeCount) {
        const div = document.createElement('div');
        div.append(selection.getRangeAt(0).cloneContents());
        dt.setData('text/html', div.innerHTML);
      }
      if (action === 'cut' && (this.isContentEditable || (input && !input.readOnly)))
        document.execCommand('delete');
    }
    const entries: ClipboardItemData['entries'] = [];
    for (const type of dt.types)
      if (type !== 'Files') entries.push({ mimeType: type, text: dt.getData(type) });
    for (const file of dt.files) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let raw = '';
      for (let i = 0; i < bytes.length; i += 0x4000)
        raw += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
      entries.push({ mimeType: file.type, base64: btoa(raw) });
    }
    return [{ entries }];
  }
  const supplied = new Set<string>();
  for (const entry of items.flatMap((item) => item.entries)) {
    const type = entry.mimeType;
    if (supplied.has(type) || (action === 'pastePlain' && type !== 'text/plain')) continue;
    supplied.add(type);
    if (entry.text !== undefined) dt.setData(type, entry.text);
    else if (entry.base64 !== undefined) {
      const bytes = Uint8Array.from(atob(entry.base64), (c) => c.charCodeAt(0));
      if (type.startsWith('text/')) dt.setData(type, new TextDecoder().decode(bytes));
      else dt.items.add(new File([bytes], 'clipboard.' + (type.split('/')[1] ?? 'bin'), { type }));
    }
  }
  const allowDefault = this.dispatchEvent(
    new ClipboardEvent('paste', {
      bubbles: true,
      composed: true,
      cancelable: true,
      clipboardData: dt,
    }),
  );
  if (!allowDefault) return null;
  if (input?.readOnly || input?.disabled) return null;
  if (this.isContentEditable && action !== 'pastePlain' && dt.types.includes('text/html')) {
    document.execCommand('insertHTML', false, dt.getData('text/html'));
  } else if (
    this.isContentEditable &&
    action !== 'pastePlain' &&
    dt.files.length &&
    dt.files[0].type.startsWith('image/')
  ) {
    const image = items
      .flatMap((item) => item.entries)
      .find((entry) => entry.base64 !== undefined && entry.mimeType === dt.files[0].type);
    if (image)
      document.execCommand(
        'insertImage',
        false,
        'data:' + image.mimeType + ';base64,' + image.base64,
      );
  } else if (input || this.isContentEditable) {
    let plain = dt.getData('text/plain');
    if (!dt.types.includes('text/plain') && dt.types.includes('text/html')) {
      plain =
        new DOMParser().parseFromString(dt.getData('text/html'), 'text/html').body.textContent ??
        '';
    }
    if (plain) document.execCommand('insertText', false, plain);
  }
  return null;
}

export async function clipboardAction(
  node: NodeTarget,
  action: 'copy' | 'cut' | 'paste' | 'pastePlain',
  items: ClipboardItemData[],
  signal: AbortSignal,
) {
  return onNode<ClipboardItemData[] | null>(node, transfer, [action, items], signal);
}

export function assertNode(target: import('./input-target').ElementTarget): NodeTarget {
  if (target.kind !== 'node') throw pageError('This action requires a document element.');
  return target;
}

export async function applyClipboardShortcut(
  tab: DebuggerTab,
  clipboard: SessionClipboard,
  shortcut: 'copy' | 'cut' | 'paste' | 'pastePlain',
  signal: AbortSignal,
  target?: NodeTarget,
) {
  const destination = target ?? (await focusedNode(tab, await documents(tab, signal), signal));
  const copied = await clipboardAction(destination, shortcut, clipboard.items, signal);
  if (copied?.some((item) => item.entries.length)) clipboard.write(copied);
}
