import { send, type DebuggerTab } from './devtools';
import {
  documents,
  emptyState,
  indexedTarget,
  onNode,
  pageError,
  remoteValue,
  type CaptureState,
  type ElementTarget,
  type InputDocument,
} from './input-target';

interface AXValue {
  value?: string | boolean | number;
}
interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  description?: AXValue;
  value?: AXValue;
  properties?: Array<{ name: string; value: AXValue }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}
interface RareStrings {
  index?: number[];
  value?: number[];
}
interface DOMDocument {
  frameId: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  nodes: {
    parentIndex: number[];
    nodeName: number[];
    backendNodeId: number[];
    attributes?: number[][];
    inputValue?: RareStrings;
    textValue?: RareStrings;
    inputChecked?: { index: number[] };
    optionSelected?: { index: number[] };
  };
  layout: { nodeIndex: number[]; bounds: number[][]; styles?: number[][]; text?: number[] };
}
interface DOMSnapshot {
  strings: string[];
  documents: DOMDocument[];
}
export interface Observations {
  ax: CaptureState;
  dom: CaptureState;
  prompt?: { dialogId: string; value: string };
}

export function observeTab(): Observations {
  return { ax: emptyState(), dom: emptyState() };
}

const stateProperties = new Set([
  'checked',
  'disabled',
  'editable',
  'expanded',
  'focused',
  'hasPopup',
  'invalid',
  'level',
  'multiline',
  'multiselectable',
  'pressed',
  'readonly',
  'required',
  'selected',
  'valuemax',
  'valuemin',
  'valuetext',
]);
const flattenRoles = new Set(['generic', 'none', 'presentation', 'InlineTextBox']);
const formatText = (value: unknown) => JSON.stringify(String(value).replace(/\s+/g, ' ').trim());

function attributes(strings: string[], pairs: number[] = []) {
  const result = new Map<string, string>();
  for (let i = 0; i < pairs.length; i += 2) result.set(strings[pairs[i]], strings[pairs[i + 1]]);
  return result;
}

function renderAXNodes(
  previous: CaptureState,
  next: CaptureState,
  frame: InputDocument,
  nodes: AXNode[],
) {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const visited = new Set<string>();
  function render(node: AXNode, depth: number) {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    const role = String(node.role?.value ?? '');
    const name = node.name?.value;
    const props = (node.properties ?? []).filter((prop) => stateProperties.has(prop.name));
    const plain = flattenRoles.has(role) && !name && !props.some((prop) => prop.value.value);
    const visible = !node.ignored && role !== 'InlineTextBox' && !plain;
    if (visible) {
      const key =
        frame.id +
        '/' +
        frame.loaderId +
        '/' +
        (node.backendDOMNodeId ? 'dom-' + node.backendDOMNodeId : 'ax-' + node.nodeId);
      let label = role;
      if (name !== undefined && name !== '') label += ' ' + formatText(name);
      if (node.value?.value !== undefined && node.value.value !== '')
        label += ' value=' + formatText(node.value.value);
      if (node.description?.value && node.description.value !== name)
        label += ' description=' + formatText(node.description.value);
      const state = props
        .filter(
          (p) => p.value.value !== false && p.value.value !== '' && p.value.value !== undefined,
        )
        .map((p) => (p.value.value === true ? p.name : p.name + '=' + String(p.value.value)));
      if (state.length) label += ' [' + state.join(', ') + ']';
      let secondary: string | undefined;
      const expanded = props.find((p) => p.name === 'expanded')?.value.value;
      if (typeof expanded === 'boolean') {
        secondary = expanded ? 'Collapse' : 'Expand';
        label += ' (Secondary Actions: ' + secondary + ')';
      }
      if (node.backendDOMNodeId) {
        const id = indexedTarget(next, previous, key, {
          kind: 'node',
          document: frame,
          backendNodeId: node.backendDOMNodeId,
          secondary,
        });
        label = '[' + id + '] ' + label;
      }
      next.lines.set(key, '  '.repeat(depth) + label);
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) render(child, depth + Number(visible));
    }
  }
  for (const node of nodes) if (!visited.has(node.nodeId)) render(node, frame.parentId ? 1 : 0);
}

function renderDialog(
  tab: DebuggerTab,
  snapshot: CaptureState,
  previous: CaptureState,
  views: Observations,
) {
  const dialog = tab.dialog!;
  const prefix = 'dialog-' + dialog.id;
  snapshot.lines.set(prefix, 'alertdialog ' + formatText(dialog.message || dialog.type));
  const add = (control: 'accept' | 'dismiss' | 'prompt', label: string) => {
    const key = prefix + '-' + control;
    const id = indexedTarget(snapshot, previous, key, {
      kind: 'dialog',
      dialogId: dialog.id,
      control,
    });
    snapshot.lines.set(key, '  [' + id + '] ' + label);
  };
  if (dialog.type === 'prompt') {
    if (views.prompt?.dialogId !== dialog.id)
      views.prompt = { dialogId: dialog.id, value: dialog.defaultValue ?? '' };
    add('prompt', 'textbox "Response" value=' + formatText(views.prompt.value));
  }
  if (dialog.type !== 'alert')
    add('dismiss', dialog.type === 'beforeunload' ? 'button "Stay"' : 'button "Cancel"');
  add('accept', dialog.type === 'beforeunload' ? 'button "Leave"' : 'button "OK"');
}

export async function accessibilityState(
  tab: DebuggerTab,
  views: Observations,
  full: boolean,
  signal: AbortSignal,
): Promise<string> {
  const previous = views.ax;
  const next = emptyState();
  next.next = previous.next;
  const info = await chrome.tabs.get(tab.target.tabId);
  const header = 'Title: ' + (info.title ?? '') + '\nURL: ' + (info.url ?? '');
  if (tab.dialog) {
    next.documentKey = 'dialog-' + tab.dialog.id;
    renderDialog(tab, next, previous, views);
  } else {
    const frames = await documents(tab, signal);
    const main = frames.find((frame) => !frame.parentId);
    if (!main) throw pageError('The tab has no active document.');
    next.documentKey = main.id + '/' + main.loaderId;
    const trees = await Promise.all(
      frames.map((frame) =>
        send<{ nodes: AXNode[] }>(
          frame.target,
          'Accessibility.getFullAXTree',
          { frameId: frame.id },
          signal,
        ),
      ),
    );
    for (let i = 0; i < frames.length; i++) {
      renderAXNodes(previous, next, frames[i], trees[i].nodes);
    }
    views.prompt = undefined;
  }
  views.ax = next;
  if (full || next.documentKey !== previous.documentKey)
    return [header, ...next.lines.values()].join('\n');
  const changes: string[] = [];
  for (const [key, line] of previous.lines)
    if (!next.lines.has(key)) changes.push('- ' + line.trimStart());
  for (const [key, line] of next.lines) {
    if (line !== previous.lines.get(key))
      changes.push((previous.lines.has(key) ? '~ ' : '+ ') + line.trimStart());
  }
  return (
    header + '\n' + (changes.join('\n') || 'There has been no change in the accessibility tree.')
  );
}

const interactiveTags = new Set([
  'a',
  'area',
  'button',
  'input',
  'label',
  'select',
  'textarea',
  'summary',
  'option',
  'details',
]);
const interactiveRoles = new Set([
  'button',
  'checkbox',
  'combobox',
  'gridcell',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'scrollbar',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);
const outputAttrs = [
  'id',
  'name',
  'type',
  'role',
  'aria-label',
  'aria-expanded',
  'aria-checked',
  'placeholder',
  'href',
  'title',
  'alt',
];
function escapeMarkup(text: string) {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export async function visibleDom(tab: DebuggerTab, views: Observations, signal: AbortSignal) {
  const frames = await documents(tab, signal);
  const previous = views.dom,
    next = emptyState();
  next.next = previous.next;
  const targets = await tab.attachedTargets(signal);
  const snapshots = await Promise.all(
    targets.map((target) =>
      send<DOMSnapshot>(
        target,
        'DOMSnapshot.captureSnapshot',
        { computedStyles: ['visibility', 'opacity', 'pointer-events'] },
        signal,
      ),
    ),
  );
  const metrics = await send<{
    cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
  }>(tab.target, 'Page.getLayoutMetrics', {}, signal);
  const mainViewport = metrics.cssVisualViewport;
  const byFrame = new Map(frames.map((frame) => [frame.id, frame]));
  const lines: string[] = [];
  for (const snapshot of snapshots) {
    const { strings } = snapshot;
    for (const doc of snapshot.documents) {
      const frame = byFrame.get(strings[doc.frameId]);
      if (!frame) continue;
      const { nodes, layout } = doc;
      const viewport = frame.parentId
        ? await frameViewport(tab, frame, frames, signal)
        : {
            x: mainViewport.pageX,
            y: mainViewport.pageY,
            width: mainViewport.clientWidth,
            height: mainViewport.clientHeight,
          };
      if (!viewport || !viewport.width || !viewport.height) continue;
      const layoutRows = new Map(layout.nodeIndex.map((index, row) => [index, row]));
      const owners: Array<number | undefined> = [];
      const labels = new Map<number, string[]>();
      for (let i = 0; i < nodes.nodeName.length; i++) {
        const parent = nodes.parentIndex[i];
        owners[i] = owners[parent];
        if (parent >= 0 && owners[parent] === -1) continue;
        const tag = strings[nodes.nodeName[i]].toLowerCase();
        const attrs = attributes(strings, nodes.attributes?.[i]);
        if (
          attrs.get('aria-hidden') === 'true' ||
          attrs.has('hidden') ||
          (tag === 'input' && attrs.get('type') === 'hidden')
        ) {
          owners[i] = -1;
          continue;
        }
        const row = layoutRows.get(i);
        if (row === undefined) continue;
        if (tag === '#text') {
          const textIndex = layout.text?.[row],
            owner = owners[i];
          if (owner !== undefined && textIndex !== undefined && strings[textIndex])
            labels.get(owner)?.push(strings[textIndex]);
          continue;
        }
        const [x, y, w, h] = layout.bounds[row];
        const styles = (layout.styles?.[row] ?? []).map((n) => strings[n]);
        if (
          !w ||
          !h ||
          x >= viewport.x + viewport.width ||
          y >= viewport.y + viewport.height ||
          x + w <= viewport.x ||
          y + h <= viewport.y ||
          styles[0] === 'hidden' ||
          styles[1] === '0' ||
          styles[2] === 'none'
        )
          continue;
        if (
          !interactiveTags.has(tag) &&
          !interactiveRoles.has(attrs.get('role') ?? '') &&
          !attrs.has('onclick') &&
          !attrs.has('href') &&
          (attrs.get('contenteditable') ?? 'false') === 'false' &&
          Number(attrs.get('tabindex') ?? -1) < 0
        )
          continue;
        owners[i] = i;
        labels.set(i, []);
      }
      const values = new Map<number, string>();
      for (const entries of [nodes.inputValue, nodes.textValue]) {
        entries?.index?.forEach((index, row) =>
          values.set(index, strings[entries.value?.[row] ?? -1]),
        );
      }
      const checked = new Set(nodes.inputChecked?.index);
      const selected = new Set(nodes.optionSelected?.index);
      for (const [index, label] of labels) {
        const backendNodeId = nodes.backendNodeId[index];
        const key = frame.id + '/' + frame.loaderId + '/' + backendNodeId;
        const id = indexedTarget(next, previous, key, {
          kind: 'node',
          document: frame,
          backendNodeId,
        });
        const attrs = attributes(strings, nodes.attributes?.[index]);
        const markup = ['node_id=' + id];
        for (const name of outputAttrs) {
          const value = attrs.get(name);
          if (value) markup.push(name + '="' + escapeMarkup(value) + '"');
        }
        const value = values.get(index);
        if (value)
          markup.push(
            'value="' + escapeMarkup(attrs.get('type') === 'password' ? '<redacted>' : value) + '"',
          );
        if (checked.has(index)) markup.push('checked="true"');
        if (selected.has(index)) markup.push('selected="true"');
        if (attrs.has('disabled')) markup.push('disabled="true"');
        const tag = strings[nodes.nodeName[index]].toLowerCase();
        const text = escapeMarkup(label.join(' ')).slice(0, 160);
        lines.push(
          '<' + tag + ' ' + markup.join(' ') + (text ? '>' + text + '</' + tag + '>' : ' />'),
        );
      }
    }
  }
  views.dom = next;
  return lines.join('\n');
}

async function frameViewport(
  tab: DebuggerTab,
  frame: InputDocument,
  frames: InputDocument[],
  signal: AbortSignal,
) {
  const context = tab.mainContext(frame.target, frame.id);
  const parent = frames.find((item) => item.id === frame.parentId);
  if (!context || !parent) return;
  const { backendNodeId } = await send<{ backendNodeId: number }>(
    parent.target,
    'DOM.getFrameOwner',
    { frameId: frame.id },
    signal,
  );
  const parentBounds = await onNode<{
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    parentWidth: number;
    parentHeight: number;
  }>(
    { kind: 'node', document: parent, backendNodeId },
    function (this: Element) {
      const r = this.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        parentWidth: innerWidth,
        parentHeight: innerHeight,
      };
    },
    [],
    signal,
  );
  const raw = await send<{
    result: { value: { x: number; y: number; width: number; height: number } };
  }>(
    frame.target,
    'Runtime.evaluate',
    {
      expression: '({ x:scrollX, y:scrollY, width:innerWidth, height:innerHeight })',
      uniqueContextId: context,
      returnByValue: true,
    },
    signal,
  );
  const vp = remoteValue(raw);
  if (!parentBounds.width || !parentBounds.height) return;
  const left = (Math.max(0, -parentBounds.left) * vp.width) / parentBounds.width;
  const top = (Math.max(0, -parentBounds.top) * vp.height) / parentBounds.height;
  return {
    x: vp.x + left,
    y: vp.y + top,
    width: Math.max(
      0,
      vp.width * Math.min(1, (parentBounds.parentWidth - parentBounds.left) / parentBounds.width) -
        left,
    ),
    height: Math.max(
      0,
      vp.height *
        Math.min(1, (parentBounds.parentHeight - parentBounds.top) / parentBounds.height) -
        top,
    ),
  };
}

export function snapshotTarget(views: Observations, id: number | string): ElementTarget {
  const state = typeof id === 'number' ? views.ax : views.dom;
  const target = state.targets.get(Number(id));
  if (!target || (typeof id === 'string' && String(Number(id)) !== id))
    throw pageError('The observed element ' + id + ' is stale or missing.');
  return target;
}
