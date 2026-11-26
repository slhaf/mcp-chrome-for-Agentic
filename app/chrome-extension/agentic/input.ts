import { captureTab, send, type BrowserDevTools, type DebuggerTab } from './devtools';
import {
  clipboardAction,
  applyClipboardShortcut,
  focusElement,
  replaceValue,
  selectText,
  assertNode,
  type ClipboardItemData,
} from './input-edit';
import {
  clickPoint,
  clipboardShortcut,
  dragPath,
  moveOrScroll,
  sendKeys,
  type MouseButton,
} from './input-events';
import {
  accessibilityState,
  observeTab,
  snapshotTarget,
  visibleDom,
  type Observations,
} from './input-observe';
import {
  documents,
  focusedNode,
  onNode,
  pageError,
  pointerLocation,
  type DialogTarget,
  type InputDocument,
  type Point,
} from './input-target';

type Position = Point | number | string;
type InputAction =
  | { action: 'ax.capture'; mode: 'state' | 'screenshot' | 'both'; full: boolean }
  | { action: 'dom.snapshot' | 'clipboard.read' | 'clipboard.readText' }
  | { action: 'clipboard.write'; items: ClipboardItemData[] }
  | {
      action: 'click';
      position: Position;
      button: MouseButton;
      count: number;
      keys: string[];
      duration: number;
    }
  | { action: 'drag'; path: Point[]; keys: string[] }
  | { action: 'move'; position: Point; keys: string[] }
  | { action: 'scroll'; position: Point; deltaX: number; deltaY: number; keys: string[] }
  | { action: 'dom.scroll'; node?: string; deltaX: number; deltaY: number }
  | {
      action: 'ax.scroll';
      position: Point | number;
      direction: 'up' | 'down' | 'left' | 'right' | 'u' | 'd' | 'l' | 'r';
      pages: number;
    }
  | { action: 'press'; index: number | null; keys: string[]; duration: number }
  | { action: 'type'; index: number | null; text: string }
  | { action: 'value'; index: number; text: string }
  | {
      action: 'select';
      index: number;
      text: string;
      prefix: string;
      suffix: string;
      selectionType: 'text' | 'cursor_before' | 'cursor_after';
    }
  | { action: 'secondary'; index: number; name: string }
  | { action: 'paste'; index: number | null; text: string; format: 'text' | 'md' | 'html' };
export type InputCall = { op: 'input'; tabId: number } & InputAction;

const observations = new WeakMap<DebuggerTab, Observations>();

async function dialogAction(
  tab: DebuggerTab,
  views: Observations,
  call: InputCall,
  signal: AbortSignal,
) {
  const dialog = tab.dialog!;
  const id =
    call.action === 'click' && typeof call.position === 'number'
      ? call.position
      : 'index' in call
        ? call.index
        : null;
  let control: DialogTarget['control'] | undefined;
  if (id != null) {
    const ref = snapshotTarget(views, id);
    if (ref.kind !== 'dialog' || ref.dialogId !== dialog.id)
      throw pageError('The observed control does not belong to the open dialog.');
    control = ref.control;
  }
  if (call.action === 'value' || call.action === 'type') {
    if (dialog.type !== 'prompt' || (control && control !== 'prompt'))
      throw pageError('This dialog has no editable prompt at that index.');
    const previous =
      views.prompt?.dialogId === dialog.id ? views.prompt.value : (dialog.defaultValue ?? '');
    views.prompt = {
      dialogId: dialog.id,
      value: call.action === 'value' ? call.text : previous + call.text,
    };
    return;
  }
  let accept: boolean | undefined;
  if (call.action === 'click' && !call.duration && call.button === 'left' && !call.keys.length) {
    if (control === 'accept') accept = true;
    else if (control === 'dismiss') accept = false;
    else if (control === 'prompt') return;
  } else if (call.action === 'press' && !call.duration && call.keys.length === 1) {
    const key = call.keys[0].toLowerCase();
    if (key === 'enter' || key === 'return') accept = control !== 'dismiss';
    else if (key === 'escape' || key === 'esc') accept = false;
  }
  if (accept === undefined)
    throw pageError('An open JavaScript dialog requires a click on its buttons or Return/Escape.');
  await tab.handleDialog(
    dialog.id,
    accept,
    views.prompt?.dialogId === dialog.id ? views.prompt.value : undefined,
    signal,
  );
}

export async function runInput(
  call: InputCall,
  devtools: BrowserDevTools,
  signal: AbortSignal,
): Promise<unknown> {
  const tab = await devtools.open(call.tabId, signal);
  let views = observations.get(tab);
  if (!views) observations.set(tab, (views = observeTab()));
  const state = views;

  return tab.ordered(signal, async () => {
    if (!tab.dialog) await tab.whilePageAvailable(signal, (active) => tab.enableClipboard(active));
    const items = devtools.clipboard.items;
    if (call.action === 'clipboard.read') return items;
    if (call.action === 'clipboard.readText')
      return (
        items.flatMap((item) => item.entries).find((entry) => entry.mimeType === 'text/plain')
          ?.text ?? ''
      );
    if (call.action === 'clipboard.write') {
      devtools.clipboard.write(call.items);
      return null;
    }

    if (call.action === 'ax.capture') {
      const capture = async (active: AbortSignal) => {
        if (!tab.dialog) await tab.prepareAX(active);
        if (call.mode === 'screenshot' && tab.dialog)
          throw pageError(
            'The browser cannot capture the native JavaScript dialog as a page screenshot.',
          );
        const text =
          call.mode === 'screenshot'
            ? undefined
            : await accessibilityState(tab, state, call.full, active);
        const screenshot =
          call.mode === 'state' || tab.dialog
            ? undefined
            : await captureTab(tab.target, undefined, active);
        return { state: text, screenshot };
      };
      if (tab.dialog) return capture(signal);
      try {
        return await tab.whilePageAvailable(signal, capture);
      } catch (error) {
        if (tab.dialog && !signal.aborted) return capture(signal);
        throw error;
      }
    }
    if (tab.dialog) {
      await dialogAction(tab, state, call, signal);
      return null;
    }

    const perform = async (active: AbortSignal) => {
      if (call.action !== 'dom.snapshot') tab.noteInput();
      let pendingFrames: Promise<InputDocument[]> | undefined;
      const frames = () => (pendingFrames ??= documents(tab, active));
      const observed = async (id: number | string) => {
        const node = assertNode(snapshotTarget(state, id));
        const known = (await frames()).find(
          (f) => f.id === node.document.id && f.loaderId === node.document.loaderId,
        );
        if (!known) throw pageError('The observed element belongs to a previous document.');
        return node;
      };
      const locate = async (where: Position) => {
        if (typeof where === 'object') return where;
        return pointerLocation(await observed(where), await frames(), active);
      };
      const focus = async (index: number | null, editable: boolean) => {
        if (index === null) return;
        const node = await observed(index);
        await onNode(node, focusElement, [editable], active);
        return node;
      };
      switch (call.action) {
        case 'dom.snapshot':
          return visibleDom(tab, state, active);
        case 'click':
          await clickPoint(
            tab.target,
            await locate(call.position),
            call.button,
            call.count,
            call.keys,
            call.duration,
            active,
          );
          break;
        case 'drag':
          await dragPath(tab.target, call.path, call.keys, active);
          break;
        case 'move':
          await moveOrScroll(tab.target, call.position, call.keys, undefined, active);
          break;
        case 'scroll':
          await moveOrScroll(
            tab.target,
            call.position,
            call.keys,
            { x: call.deltaX, y: call.deltaY },
            active,
          );
          break;
        case 'dom.scroll':
        case 'ax.scroll': {
          const { cssVisualViewport: viewport } = await send<{
            cssVisualViewport: { clientWidth: number; clientHeight: number };
          }>(tab.target, 'Page.getLayoutMetrics', {}, active);
          const target =
            call.action === 'ax.scroll'
              ? call.position
              : (call.node ?? { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 });
          const point = await locate(target);
          let x = 0,
            y = 0;
          if (call.action === 'dom.scroll') {
            x = call.deltaX;
            y = call.deltaY;
          } else {
            const horizontal = ['left', 'right', 'l', 'r'].includes(call.direction);
            const size = horizontal
              ? 'width' in point
                ? Number(point.width)
                : viewport.clientWidth
              : 'height' in point
                ? Number(point.height)
                : viewport.clientHeight;
            const distance =
              Math.max(size, 100) *
              call.pages *
              (['left', 'up', 'l', 'u'].includes(call.direction) ? -1 : 1);
            if (horizontal) x = distance;
            else y = distance;
          }
          await moveOrScroll(tab.target, point, [], { x, y }, active);
          break;
        }
        case 'value': {
          const node = await observed(call.index);
          if (
            (await onNode<'done' | 'click'>(node, replaceValue, [call.text], active)) === 'click'
          ) {
            await clickPoint(tab.target, await locate(call.index), 'left', 1, [], 0, active);
            if (
              (await onNode<'done' | 'click'>(node, replaceValue, [call.text], active)) !== 'done'
            )
              throw pageError('The control did not retain the requested value.');
          }
          break;
        }
        case 'select':
          await onNode(
            await observed(call.index),
            selectText,
            [call.text, call.prefix, call.suffix, call.selectionType],
            active,
          );
          break;
        case 'secondary': {
          const node = await observed(call.index);
          if (!node.secondary || node.secondary !== call.name)
            throw pageError('This element did not expose the action ' + call.name + '.');
          await clickPoint(tab.target, await locate(call.index), 'left', 1, [], 0, active);
          break;
        }
        case 'type': {
          await focus(call.index, true);
          await send(tab.target, 'Input.insertText', { text: call.text }, active);
          break;
        }
        case 'paste': {
          const node =
            (await focus(call.index, true)) ?? (await focusedNode(tab, await frames(), active));
          const entries = [{ mimeType: 'text/plain', text: call.text }];
          if (call.format === 'html') entries.unshift({ mimeType: 'text/html', text: call.text });
          devtools.clipboard.write([{ entries }]);
          await clipboardAction(node, 'paste', [{ entries }], active);
          break;
        }
        case 'press': {
          const shortcut = clipboardShortcut(call.keys);
          if (shortcut && call.duration)
            throw pageError('Clipboard shortcuts cannot be held down.');
          const node = await focus(call.index, shortcut === 'paste' || shortcut === 'pastePlain');
          if (shortcut) {
            await applyClipboardShortcut(tab, devtools.clipboard, shortcut, active, node);
          } else {
            await sendKeys(tab.target, call.keys, call.duration, active);
          }
          break;
        }
      }
      return null;
    };
    try {
      return await tab.whilePageAvailable(signal, perform);
    } catch (error) {
      // A dispatched action may open a native dialog before CDP resolves the input command.
      // The next ax.write() must be able to publish that dialog in the same REPL call.
      if (
        tab.dialog &&
        !signal.aborted &&
        call.action !== 'dom.snapshot' &&
        typeof error === 'object' &&
        error &&
        'code' in error &&
        error.code === 'browser_js_dialog_open'
      )
        return null;
      throw error;
    }
  });
}
