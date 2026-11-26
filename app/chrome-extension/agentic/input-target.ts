import { send, type DebuggerTab } from './devtools';
import { BrowserError } from './protocol';

export type Target = chrome.debugger.DebuggerSession;
export interface Point {
  x: number;
  y: number;
}
interface Frame {
  id: string;
  loaderId: string;
  parentId?: string;
  url: string;
}
interface FrameTree {
  frame: Frame;
  childFrames?: FrameTree[];
}
export interface InputDocument extends Frame {
  target: Target;
}

export function pageError(message: string) {
  return new BrowserError('browser_page_error', message);
}

export async function documents(tab: DebuggerTab, signal: AbortSignal): Promise<InputDocument[]> {
  const targets = await tab.attachedTargets(signal);
  const trees = await Promise.all(
    targets.map(async (target) => ({
      target,
      ...(await send<{ frameTree: FrameTree }>(target, 'Page.getFrameTree', {}, signal)),
    })),
  );
  const byFrame = new Map<string, InputDocument>();
  for (const { target, frameTree } of trees) {
    const pending = [frameTree];
    for (const branch of pending) {
      byFrame.set(branch.frame.id, { ...branch.frame, target });
      if (branch.childFrames) pending.push(...branch.childFrames);
    }
  }
  return [...byFrame.values()];
}

export interface NodeTarget {
  kind: 'node';
  document: InputDocument;
  backendNodeId: number;
  secondary?: string;
}
export interface DialogTarget {
  kind: 'dialog';
  dialogId: string;
  control: 'accept' | 'dismiss' | 'prompt';
}
export type ElementTarget = NodeTarget | DialogTarget;

export interface CaptureState {
  next: number;
  ids: Map<string, number>;
  targets: Map<number, ElementTarget>;
  lines: Map<string, string>;
  documentKey?: string;
}

export function emptyState(): CaptureState {
  return { next: 1, ids: new Map(), targets: new Map(), lines: new Map() };
}

export function indexedTarget(
  next: CaptureState,
  previous: CaptureState,
  key: string,
  target: ElementTarget,
): number {
  const id = previous.ids.get(key) ?? next.next++;
  next.ids.set(key, id);
  next.targets.set(id, target);
  return id;
}

interface RemoteValue<T> {
  result: { value: T };
  exceptionDetails?: { text: string; exception?: { description?: string } };
}

export function remoteValue<T>(reply: RemoteValue<T>): T {
  if (reply.exceptionDetails)
    throw pageError(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  return reply.result.value;
}

export async function onNode<T>(
  node: NodeTarget,
  fn: Function,
  args: unknown[],
  signal: AbortSignal,
): Promise<T> {
  const { target } = node.document;
  const group = 'agentic-input-' + crypto.randomUUID();
  const { object } = await send<{ object: { objectId: string } }>(
    target,
    'DOM.resolveNode',
    { backendNodeId: node.backendNodeId, objectGroup: group },
    signal,
  );
  try {
    const reply = await send<RemoteValue<T>>(
      target,
      'Runtime.callFunctionOn',
      {
        objectId: object.objectId,
        functionDeclaration: fn.toString(),
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      },
      signal,
    );
    return remoteValue(reply);
  } finally {
    await chrome.debugger
      .sendCommand(target, 'Runtime.releaseObjectGroup', { objectGroup: group })
      .catch(() => {});
  }
}

// This function runs in the node's document, including same-process and out-of-process frames.
function inspectPoint(this: Node) {
  if (!this.isConnected) throw new Error('The observed element is no longer connected.');
  const element = this instanceof Element ? this : this.parentElement;
  if (!element) throw new Error('The observed element has no visible position.');
  const range = document.createRange();
  range.selectNodeContents(this);
  const rects = this instanceof Element ? element.getClientRects() : range.getClientRects();
  const scope = element.getRootNode() as Document | ShadowRoot;
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0,
    top = viewport?.offsetTop ?? 0;
  const right = left + (viewport?.width ?? innerWidth),
    bottom = top + (viewport?.height ?? innerHeight);
  for (const rect of rects) {
    const minX = Math.max(left, rect.left),
      maxX = Math.min(right, rect.right);
    const minY = Math.max(top, rect.top),
      maxY = Math.min(bottom, rect.bottom);
    if (maxX <= minX || maxY <= minY) continue;
    for (const fraction of [0.5, 0.25, 0.75]) {
      const x = minX + fraction * (maxX - minX),
        y = (minY + maxY) / 2;
      const hit = scope.elementFromPoint(x, y);
      if (
        hit &&
        (element.contains(hit) || (element.tagName === 'SLOT' && hit.assignedSlot === element))
      )
        return {
          x,
          y,
          width: Math.min(rect.width, innerWidth),
          height: Math.min(rect.height, innerHeight),
        };
    }
  }
  throw new Error('The observed element is covered or outside the viewport.');
}

export async function pointerLocation(
  node: NodeTarget,
  frames: InputDocument[],
  signal: AbortSignal,
) {
  const current = frames.find((frame) => frame.id === node.document.id);
  if (!current || current.loaderId !== node.document.loaderId)
    throw pageError('The observed document changed.');
  await send(
    current.target,
    'DOM.scrollIntoViewIfNeeded',
    { backendNodeId: node.backendNodeId },
    signal,
  );
  const result = await onNode<Point & { width: number; height: number }>(
    node,
    inspectPoint,
    [],
    signal,
  );
  let frame = current;
  while (frame.parentId) {
    const parent = frames.find((item) => item.id === frame.parentId);
    if (!parent) throw pageError('The containing frame is no longer present.');
    const { backendNodeId } = await send<{ backendNodeId: number }>(
      parent.target,
      'DOM.getFrameOwner',
      { frameId: frame.id },
      signal,
    );
    const owner: NodeTarget = { kind: 'node', backendNodeId, document: parent };
    const transformed = await onNode<Point>(
      owner,
      function (this: HTMLIFrameElement, point: Point) {
        if (!this.isConnected || !this.offsetWidth || !this.offsetHeight)
          throw new Error('The containing frame is not visible.');
        const rect = this.getBoundingClientRect();
        const scaleX = rect.width / this.offsetWidth,
          scaleY = rect.height / this.offsetHeight;
        const x = rect.x + (this.clientLeft + point.x) * scaleX;
        const y = rect.y + (this.clientTop + point.y) * scaleY;
        const scope = this.getRootNode() as Document | ShadowRoot;
        if (scope.elementFromPoint(x, y) !== this)
          throw new Error('The containing frame is covered or outside the viewport.');
        return { x, y };
      },
      [result],
      signal,
    );
    result.x = transformed.x;
    result.y = transformed.y;
    frame = parent;
  }
  return result;
}

// Used by virtual clipboard shortcuts because the focused element may be in a child frame.
export function onActiveElement(this: Window) {
  if (!document.hasFocus()) return null;
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement
    ? null
    : element;
}

export async function focusedNode(
  tab: DebuggerTab,
  frames: InputDocument[],
  signal: AbortSignal,
): Promise<NodeTarget> {
  for (const frame of frames) {
    const contextId = tab.mainContext(frame.target, frame.id);
    if (!contextId) continue;
    const group = 'agentic-focus-' + crypto.randomUUID();
    const { result } = await send<{ result: { objectId?: string } }>(
      frame.target,
      'Runtime.evaluate',
      {
        expression: '(' + onActiveElement.toString() + ')()',
        uniqueContextId: contextId,
        objectGroup: group,
      },
      signal,
    );
    if (!result.objectId) continue;
    try {
      const { node } = await send<{ node: { backendNodeId: number } }>(
        frame.target,
        'DOM.describeNode',
        { objectId: result.objectId },
        signal,
      );
      return { kind: 'node', document: frame, backendNodeId: node.backendNodeId };
    } finally {
      await chrome.debugger
        .sendCommand(frame.target, 'Runtime.releaseObjectGroup', { objectGroup: group })
        .catch(() => {});
    }
  }
  throw pageError('The tab has no focused document.');
}
