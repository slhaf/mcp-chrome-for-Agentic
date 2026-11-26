import {
  captureTab,
  send,
  type BrowserDevTools,
  type DebuggerTab,
  waitForSignal,
} from './devtools';
import { clickPoint, clipboardShortcut, sendKeys, type MouseButton } from './input-events';
import { applyClipboardShortcut } from './input-edit';
import { navigation, pause, type LoadState } from './playwright-navigation';
import { BrowserError, type Rect } from './protocol';

type Method =
  | 'domSnapshot'
  | 'evaluate'
  | 'evaluateAll'
  | 'evaluateOne'
  | 'count'
  | 'allTextContents'
  | 'innerText'
  | 'textContent'
  | 'getAttribute'
  | 'isVisible'
  | 'isEnabled'
  | 'click'
  | 'dblclick'
  | 'setChecked'
  | 'screenshot'
  | 'fill'
  | 'press'
  | 'type'
  | 'selectOption'
  | 'waitFor'
  | 'waitForTimeout'
  | 'waitForURL'
  | 'waitForLoadState'
  | 'armNavigation'
  | 'awaitNavigation'
  | 'endNavigation';

export interface PlaywrightCall {
  op: 'playwright';
  tabId: number;
  method: Method;
  frames?: string[];
  selector?: string;
  state?: string;
  timeout?: number;
  value?: string;
  source?: string;
  callable?: boolean;
  arg?: unknown;
  checked?: boolean;
  button?: MouseButton;
  modifiers?: string[];
  force?: boolean;
  options?: Array<{ value?: string; valueOrLabel?: string; label?: string; index?: number }>;
}

interface Frame {
  frameId: number;
  parentFrameId: number;
  documentId: string;
}
interface Point {
  x: number;
  y: number;
}
type Result<T> = { value: T } | { retry: string };
type InjectedResult<T> = Result<T> | { error: string };
interface FrameStep {
  document: Frame;
  selector: string;
  index: number;
}
interface PageEngine {
  run(req: unknown): Promise<InjectedResult<unknown>>;
}

async function inDocument<T>(
  tabId: number,
  frame: Frame,
  operation: object,
  signal: AbortSignal,
): Promise<Result<T>> {
  const target = { tabId, documentIds: [frame.documentId] };
  const invoke = () =>
    chrome.scripting.executeScript({
      world: 'ISOLATED',
      target,
      injectImmediately: true,
      args: [operation],
      func: (req: object) => {
        const globals = globalThis as unknown as {
          __agenticPlaywright?: PageEngine;
          __agenticReadScope?: object;
        };
        if (!globals.__agenticPlaywright) return 'engine' as const;
        if (
          'method' in req &&
          ['evaluate', 'evaluateOne', 'evaluateAll'].includes(req.method as string) &&
          !globals.__agenticReadScope
        )
          return 'readonly' as const;
        return globals.__agenticPlaywright.run(req);
      },
    });
  signal.throwIfAborted();
  try {
    let [result] = await waitForSignal(invoke(), signal);
    while (result && typeof result.result === 'string') {
      await waitForSignal(
        chrome.scripting.executeScript({
          target,
          world: 'ISOLATED',
          injectImmediately: true,
          files:
            result.result === 'engine'
              ? ['inject-scripts/playwright-engine.js', 'inject-scripts/playwright.js']
              : ['inject-scripts/playwright-readonly.js'],
        }),
        signal,
      );
      signal.throwIfAborted();
      [result] = await waitForSignal(invoke(), signal);
    }
    if (!result?.result) return { retry: 'the document changed before the operation ran' };
    const outcome = result.result as InjectedResult<T>;
    if ('error' in outcome) throw new BrowserError('browser_page_error', outcome.error);
    return outcome;
  } catch (error) {
    signal.throwIfAborted();
    if (
      !(error instanceof BrowserError) &&
      /no (?:frame|document)|frame (?:was |has been )?removed|frame with id|document (?:was |has been )?unloaded/i.test(
        String(error),
      )
    ) {
      return { retry: 'the selected frame is navigating' };
    }
    throw error;
  }
}

async function childFrame(
  tabId: number,
  parent: Frame,
  index: number,
  frames: Frame[],
  signal: AbortSignal,
) {
  const children = frames.filter((frame) => frame.parentFrameId === parent.frameId);
  const positions = await Promise.all(
    children.map(async (frame) => {
      const [found] = await waitForSignal(
        chrome.scripting.executeScript({
          target: { tabId, documentIds: [frame.documentId] },
          world: 'ISOLATED',
          injectImmediately: true,
          func: () => {
            for (let i = 0; i < window.parent.length; i++)
              if (window.parent.frames[i] === window) return i;
            return -1;
          },
        }),
        signal,
      ).catch((error) => {
        signal.throwIfAborted();
        if (/frame|document|access/i.test(String(error))) return [];
        throw error;
      });
      return found?.result === index ? frame : undefined;
    }),
  );
  return positions.find(Boolean);
}

async function resolveFrames(call: PlaywrightCall, scroll: boolean, signal: AbortSignal) {
  const frames =
    (await chrome.webNavigation.getAllFrames({ tabId: call.tabId }))?.filter(
      (f) => f.documentLifecycle === 'active',
    ) ?? [];
  let document: Frame | undefined = frames.find((f) => f.frameId === 0);
  const path: FrameStep[] = [];
  if (!document) return { retry: 'waiting for the tab document' } as const;
  for (const selector of call.frames ?? []) {
    const location = await inDocument<{ index: number }>(
      call.tabId,
      document,
      { method: 'frame', selector, scroll },
      signal,
    );
    if ('retry' in location) return location;
    const index = location.value.index;
    const child = await childFrame(call.tabId, document, index, frames, signal);
    if (!child) return { retry: 'waiting for the selected iframe document' } as const;
    path.push({ document, selector, index });
    document = child;
  }
  return { document, path, frames };
}

async function rootPoint(
  tabId: number,
  point: Point,
  path: FrameStep[],
  force: boolean,
  signal: AbortSignal,
): Promise<Result<Point>> {
  for (const parent of path.toReversed()) {
    const result = await inDocument<Point>(
      tabId,
      parent.document,
      {
        method: 'framePoint',
        selector: parent.selector,
        index: parent.index,
        point,
        force,
      },
      signal,
    );
    if ('retry' in result) return result;
    point = result.value;
  }
  return { value: point };
}

interface Snapshot {
  text: string;
  frames: Array<{ ref: string; index: number }>;
}

async function snapshot(
  tabId: number,
  document: Frame,
  frames: Frame[],
  signal: AbortSignal,
): Promise<Result<string>> {
  const result = await inDocument<Snapshot>(
    tabId,
    document,
    { method: 'snapshot', refPrefix: document.frameId ? 'f' + document.frameId : '' },
    signal,
  );
  if ('retry' in result) return result;
  const parts = new Map<string, string>();
  await Promise.all(
    result.value.frames.map(async ({ ref, index }) => {
      const child = await childFrame(tabId, document, index, frames, signal);
      if (!child) return;
      const part = await snapshot(tabId, child, frames, signal).catch((error) => {
        signal.throwIfAborted();
        if (/cannot access|cannot be scripted/i.test(String(error))) return undefined;
        throw error;
      });
      if (part && 'value' in part) parts.set(ref, part.value);
    }),
  );
  return {
    value: result.value.text
      .split('\n')
      .map((line) => {
        const match = /^(\s*).*\[ref=([^\]]+)\]/.exec(line);
        const included = match && parts.get(match[2]);
        return included
          ? line.replace(/:$/, '') +
              ':\n' +
              included
                .split('\n')
                .map((s) => match[1] + '  ' + s)
                .join('\n')
          : line;
      })
      .join('\n'),
  };
}

interface ActionData {
  input?: 'click' | 'fill' | 'press' | 'type';
  point?: Point;
}
const pointer = new Set<Method>(['click', 'dblclick', 'setChecked', 'screenshot']);
const ordered = new Set<Method>([...pointer, 'press', 'fill', 'type', 'selectOption']);

async function execute(
  call: PlaywrightCall,
  devtools: BrowserDevTools,
  signal: AbortSignal,
  deadline: number,
  session?: DebuggerTab,
): Promise<Result<unknown>> {
  const { tabId, method } = call;
  const scope = await resolveFrames(call, pointer.has(method), signal);
  if ('retry' in scope) {
    if (method === 'count') return { value: 0 };
    if (method === 'allTextContents') return { value: [] };
    if (method === 'isVisible' || method === 'isEnabled') return { value: false };
    if (method === 'waitFor' && (call.state === 'detached' || call.state === 'hidden'))
      return { value: null };
    return { retry: scope.retry! };
  }
  const { document, path, frames } = scope;
  if (method === 'domSnapshot') return snapshot(tabId, document, frames, signal);
  if (method === 'evaluate' || method === 'evaluateOne' || method === 'evaluateAll') {
    const id = crypto.randomUUID();
    const cancel = () => {
      void chrome.scripting
        .executeScript({
          target: { tabId, documentIds: [document.documentId] },
          world: 'ISOLATED',
          injectImmediately: true,
          args: [id],
          func: (key: string) =>
            (
              globalThis as unknown as { __agenticReadScope?: { cancel(key: string): void } }
            ).__agenticReadScope?.cancel(key),
        })
        .catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await inDocument(
        tabId,
        document,
        { ...call, id, timeout: Math.max(1, deadline - performance.now()) },
        signal,
      );
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  const response = await inDocument<unknown>(tabId, document, call, signal);
  if ('retry' in response) return response;
  if (method === 'screenshot') {
    const rect = response.value as Rect;
    const corner = await rootPoint(tabId, { x: rect.x, y: rect.y }, path, true, signal);
    const end = await rootPoint(
      tabId,
      { x: rect.x + rect.width, y: rect.y + rect.height },
      path,
      true,
      signal,
    );
    if ('retry' in corner) return corner;
    if ('retry' in end) return end;
    const offset = await inDocument<Point>(
      tabId,
      path[0]?.document ?? document,
      { method: 'scrollOffset' },
      signal,
    );
    if ('retry' in offset) return offset;
    const clip = {
      x: corner.value.x + offset.value.x,
      y: corner.value.y + offset.value.y,
      width: end.value.x - corner.value.x,
      height: end.value.y - corner.value.y,
    };
    return { value: await captureTab(session!.target, { clip }, signal, 'jpeg') };
  }
  const action = response.value as ActionData | undefined;
  if (!action?.input) return response;
  if (action.input === 'click') {
    const point = await rootPoint(tabId, action.point!, path, !!call.force, signal);
    if ('retry' in point) return point;
    const mods = (call.modifiers ?? []).map((key) =>
      key === 'ControlOrMeta' ? (navigator.platform.includes('Mac') ? 'Meta' : 'Control') : key,
    );
    await clickPoint(
      session!.target,
      point.value,
      call.button ?? 'left',
      method === 'dblclick' ? 2 : 1,
      mods,
      0,
      signal,
    );
    if (method === 'setChecked') {
      const checked = await inDocument<boolean>(
        tabId,
        document,
        { method: 'inspectChecked', selector: call.selector },
        signal,
      );
      if (!('value' in checked) || checked.value !== call.checked)
        throw new BrowserError(
          'browser_page_error',
          'Clicking the control did not change its checked state.',
        );
    }
  } else {
    const text = call.value!;
    const tab = session!;
    if (action.input === 'fill') {
      if (text) await send(tab.target, 'Input.insertText', { text }, signal);
      else await sendKeys(tab.target, ['Delete'], 0, signal);
    } else if (action.input === 'press') {
      const shortcut = clipboardShortcut([text]);
      if (shortcut) await applyClipboardShortcut(tab, devtools.clipboard, shortcut, signal);
      else await sendKeys(tab.target, [text], 0, signal);
    } else {
      for (const char of text) {
        if (char.charCodeAt(0) > 127)
          await send(tab.target, 'Input.insertText', { text: char }, signal);
        else
          await sendKeys(
            tab.target,
            [char === '\n' ? 'Enter' : char === '\t' ? 'Tab' : char],
            0,
            signal,
          );
      }
    }
  }
  return { value: null };
}

export async function runPlaywright(
  call: PlaywrightCall,
  devtools: BrowserDevTools,
  signal: AbortSignal,
): Promise<unknown> {
  const { tabId, method } = call;
  signal.throwIfAborted();
  const timeout = call.timeout ?? 10_000;
  if (method === 'waitForTimeout') {
    await pause(timeout, signal);
    return null;
  }
  if (method.endsWith('Navigation'))
    return navigation(
      method,
      tabId,
      call.value,
      call.state as LoadState,
      timeout,
      devtools,
      signal,
    );
  const limit = new AbortController();
  const deadline = timeout ? performance.now() + timeout : Infinity;
  let reason = '';
  const timer = timeout
    ? setTimeout(
        () =>
          limit.abort(
            new BrowserError(
              'browser_wait_timeout',
              `Playwright ${method} timed out${reason ? ' while ' + reason : ''}.`,
            ),
          ),
        timeout,
      )
    : undefined;
  const active = AbortSignal.any([signal, limit.signal]);
  try {
    return await devtools.pageAction(tabId, active, async (current) => {
      if (method === 'waitForURL' || method === 'waitForLoadState') {
        return navigation(
          method,
          tabId,
          call.value,
          call.state as LoadState,
          timeout,
          devtools,
          current,
        );
      }
      for (;;) {
        // Resolve the live element, focus it and deliver the input as one tab
        // operation. A retry releases the queue so other actions can make it ready.
        const attempt = ordered.has(method)
          ? await devtools.debuggerAction(tabId, current, (tab, inputSignal) =>
              execute(call, devtools, inputSignal, deadline, tab),
            )
          : await execute(call, devtools, current, deadline);
        if ('value' in attempt) return attempt.value;
        reason = attempt.retry;
        await pause(50, current);
      }
    });
  } finally {
    clearTimeout(timer);
  }
}
