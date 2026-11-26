// Pure-JS QuickJS runs under pages that prohibit WebAssembly compilation in their CSP.
import variant from '@jitl/quickjs-asmjs-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';

// This entrypoint is bundled as a standalone extension ISOLATED-world script.
// Only our own code sees native DOM objects; the caller runs entirely in QuickJS.
declare const READ_SCOPE_SOURCE: string;
const words = (names: string) => new Set(names.trim().split(/\s+/));
const nodeProps = words(
  'childNodes firstChild lastChild nextSibling nodeName name nodeType nodeValue publicId systemId isConnected ownerDocument parentElement parentNode previousSibling textContent',
);
const nodeMethods = words(
  'contains getRootNode hasChildNodes isEqualNode isSameNode compareDocumentPosition',
);
const elementProps = words(
  `attributes alt action allow as assignedSlot async autoplay autocomplete buffered checked children childElementCount caption cellIndex cells clientHeight clientLeft clientTop clientWidth classList className colSpan content controls crossOrigin currentTime dataset decoding defaultSelected defaultValue defer defaultMuted defaultPlaybackRate disabled dir download complete currentSrc duration elements ended enctype exportparts firstElementChild form formAction formEnctype formMethod formNoValidate formTarget height hash hidden fetchPriority host hostname href hreflang httpEquiv htmlFor id index innerHTML innerText lastElementChild labels label lang length loading loop list localName maxLength minLength media max method min multiple muted name namespaceURI noValidate naturalHeight naturalWidth nextElementSibling outerHTML offsetHeight offsetLeft offsetTop offsetWidth options open origin paused part pathname pattern playbackRate ping played placeholder port poster protocol previousElementSibling readOnly readyState referrerPolicy rel relList required role sandbox scrollHeight scrollLeft scrollTop scrollWidth rowIndex rows rowSpan sectionRowIndex selected selectedOptions selectedIndex selectionDirection selectionEnd selectionStart shadowRoot search seekable size sizes slot src srcdoc srcset step style tagName tabIndex tBodies tFoot tHead target text textTracks title type validationMessage validity value valueAsNumber audioTracks videoHeight videoTracks videoWidth width willValidate`,
);
const elementMethods = words(
  'assignedElements assignedNodes closest getAttribute getAttributeNames getAttributeNS getAttributeNode getBoundingClientRect getClientRects getElementsByClassName getElementsByTagName hasAttribute hasAttributeNS matches querySelector querySelectorAll scroll scrollBy scrollIntoView scrollTo',
);
const documentProps = words(
  'activeElement adoptedStyleSheets baseURI body characterSet children childElementCount compatMode contentType defaultView doctype documentElement documentURI firstElementChild fonts forms head hidden images lastElementChild lastModified links location readyState referrer scripts scrollingElement styleSheets title URL visibilityState',
);
const documentMethods = words(
  'elementFromPoint elementsFromPoint createRange getElementById getElementsByClassName getElementsByName getElementsByTagName querySelector querySelectorAll',
);
const fragmentProps = words(
  'activeElement adoptedStyleSheets childElementCount children firstElementChild host innerHTML lastElementChild mode styleSheets',
);
const fragmentMethods = words('getElementById querySelector querySelectorAll');
const windowProps = words(
  'CSS document location window self top visualViewport devicePixelRatio innerHeight innerWidth outerHeight outerWidth pageXOffset pageYOffset scrollX scrollY',
);
const windowMethods = words('getComputedStyle getSelection matchMedia scroll scrollBy scrollTo');
const listClasses = words(
  'NodeList HTMLCollection HTMLAllCollection HTMLFormControlsCollection RadioNodeList HTMLOptionsCollection NamedNodeMap DOMTokenList MediaList CSSRuleList StyleSheetList DOMRectList TextTrackList AudioTrackList VideoTrackList',
);
const extra: Record<string, [Set<string>, Set<string>]> = Object.fromEntries(
  Object.entries({
    Attr: ['name value localName namespaceURI ownerElement specified', ''],
    CSSStyleDeclaration: ['cssText length', 'getPropertyPriority getPropertyValue item'],
    CSSStyleSheet: [
      'cssRules disabled href media ownerNode ownerRule parentStyleSheet rules title type',
      '',
    ],
    CSSRule: [
      'conditionText cssRules cssText href keyText media name parentRule parentStyleSheet selectorText style styleSheet type',
      '',
    ],
    CSS: ['', 'escape supports'],
    DOMTokenList: ['length value', 'contains item toString'],
    MediaList: ['length mediaText', 'item toString'],
    NamedNodeMap: ['length', 'getNamedItem getNamedItemNS item'],
    MediaQueryList: ['matches media', ''],
    FontFaceSet: ['size status', 'check'],
    Location: ['hash host hostname href origin pathname port protocol search', 'toString'],
    Range: [
      'collapsed commonAncestorContainer endContainer endOffset startContainer startOffset',
      'cloneRange compareBoundaryPoints comparePoint getBoundingClientRect getClientRects intersectsNode isPointInRange selectNodeContents setEnd setStart toString',
    ],
    Selection: [
      'anchorNode anchorOffset focusNode focusOffset isCollapsed rangeCount type',
      'containsNode getRangeAt toString',
    ],
    VisualViewport: ['height offsetLeft offsetTop pageLeft pageTop scale width', ''],
    TimeRanges: ['length', 'start end'],
    ValidityState: [
      'badInput customError patternMismatch rangeOverflow rangeUnderflow stepMismatch tooLong tooShort typeMismatch valid valueMissing',
      '',
    ],
    TextTrack: ['kind label language mode id', ''],
    AudioTrack: ['enabled id kind label language', ''],
    VideoTrack: ['selected id kind label language', ''],
    URL: [
      'hash host hostname href origin password pathname port protocol search searchParams username',
      'toString toJSON',
    ],
    URLSearchParams: ['size', 'get getAll has toString'],
  }).map(([key, [props, methods]]) => [key, [words(props), words(methods)]]),
);
const mutators = words(
  'click focus blur append appendChild prepend remove removeChild replaceChild replaceChildren before after setAttribute removeAttribute toggleAttribute insertAdjacentHTML insertAdjacentElement dispatchEvent addEventListener write writeln open submit requestSubmit play pause setProperty removeProperty setNamedItem removeNamedItem add delete toggle replace',
);
const protectedField = (node: Element) =>
  node.matches(
    'input[type="password" i],input[autocomplete~="current-password" i],input[autocomplete~="new-password" i],input[autocomplete~="one-time-code" i]',
  );
const denied = () => {
  throw new TypeError('The page evaluation scope is read-only.');
};
let interpreter: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;

type Native = Record<string, any>;
type Kind = { type: string; name: string; list: boolean };
type Argument = { ref: number } | { val: unknown };
interface Request {
  id: string;
  method: string;
  source: string;
  callable: boolean;
  arg?: unknown;
  timeout: number;
}
const active = new Map<string, AbortController>();

function kindOf(value: object): Kind {
  let name = Object.prototype.toString.call(value).slice(8, -1);
  let type = name;
  if (value === window) type = 'Window';
  else if (value === CSS) type = 'CSS';
  else if (value instanceof Document) type = 'Document';
  else if (value instanceof Element) type = 'Element';
  else if (value instanceof DocumentFragment) type = 'Fragment';
  else if (value instanceof Attr) type = 'Attr';
  else if (value instanceof Node) type = 'Node';
  else if (value instanceof CSSStyleDeclaration) type = 'CSSStyleDeclaration';
  else if (value instanceof CSSRule) type = 'CSSRule';
  return { type, name, list: listClasses.has(name) };
}

function bridge(selected: Element[]) {
  const ids = new WeakMap<object, number>();
  const refs: { owner: Native; kind: Kind }[] = [];
  function wrap(value: any): any {
    if (value === undefined || typeof value === 'function') return { tag: 'undefined' };
    if (typeof value === 'number' && !Number.isFinite(value))
      return { tag: 'number', value: String(value) };
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return { tag: 'array', items: value.map(wrap) };
    if (
      value instanceof DOMRectReadOnly ||
      Object.prototype.toString.call(value) === '[object DOMRectReadOnly]'
    ) {
      return { tag: 'record', value: value.toJSON() };
    }
    if (value instanceof DOMStringMap) return { tag: 'record', value: { ...value } };
    const kind = kindOf(value);
    if (
      !kind.list &&
      !['Window', 'Document', 'Element', 'Node', 'Fragment'].includes(kind.type) &&
      !extra[kind.type]
    )
      return { tag: 'undefined' };
    let ref = ids.get(value);
    if (ref === undefined) {
      ref = refs.length;
      refs.push({ owner: value, kind });
      ids.set(value, ref);
    }
    return { tag: 'ref', ref, ...kind };
  }
  function access(id: number, key: string, argv?: Argument[]) {
    const {
      owner,
      kind: { type, list },
    } = refs[id];
    if (key === 'toJSON') {
      if (argv === undefined) return { tag: 'method' };
      if (type === 'Element')
        return {
          tag: 'record',
          value: { tagName: owner.tagName, id: owner.id, textContent: owner.textContent },
        };
      if (type === 'Node')
        return {
          tag: 'record',
          value: {
            nodeName: owner.nodeName,
            nodeType: owner.nodeType,
            textContent: owner.textContent,
          },
        };
      if (type === 'Location') return owner.href;
      return null;
    }
    const method = argv !== undefined;
    const numeric = /^\d+$/.test(key);
    const isNode = ['Node', 'Attr', 'Element', 'Document', 'Fragment'].includes(type);
    const ownRules = extra[type];
    const allowedProp =
      (isNode && nodeProps.has(key)) ||
      (type === 'Window' && windowProps.has(key)) ||
      (type === 'Document' && documentProps.has(key)) ||
      (type === 'Fragment' && fragmentProps.has(key)) ||
      (type === 'Element' && (elementProps.has(key) || /^aria[A-Z]\w+$/.test(key))) ||
      (list && (key === 'length' || numeric)) ||
      ownRules?.[0].has(key) ||
      (type === 'CSSStyleDeclaration' && typeof owner[key] === 'string');
    const allowedMethod =
      (isNode && nodeMethods.has(key)) ||
      (type === 'Window' && windowMethods.has(key)) ||
      (type === 'Document' && documentMethods.has(key)) ||
      (type === 'Fragment' && fragmentMethods.has(key)) ||
      (type === 'Element' && elementMethods.has(key)) ||
      (list && (key === 'item' || key === 'namedItem')) ||
      ownRules?.[1].has(key);
    if (method) {
      if (!allowedMethod || typeof owner[key] !== 'function') return denied();
      const args = argv.map((a) => ('ref' in a ? refs[a.ref].owner : a.val));
      if (
        type === 'Element' &&
        (key === 'getAttribute' || key === 'getAttributeNS' || key === 'getAttributeNode') &&
        String(args.at(-1)).toLowerCase() === 'value' &&
        protectedField(owner as Element)
      )
        return null;
      let result = owner[key](...args);
      // Range endpoints are locally adjustable for measurements; never expose
      // the live selection's Range to a caller.
      if (type === 'Selection' && key === 'getRangeAt') result = result.cloneRange();
      return wrap(result);
    }
    if (allowedMethod && typeof owner[key] === 'function') return { tag: 'method' };
    if (!allowedProp) return mutators.has(key) ? { tag: 'blocked' } : { tag: 'undefined' };
    if (type === 'Window' && (key === 'self' || key === 'top' || key === 'window'))
      return wrap(window);
    if (type === 'Document' && key === 'defaultView') return wrap(window);
    if (type === 'Element') {
      if ((key === 'value' || key === 'defaultValue') && protectedField(owner as Element))
        return '';
      if (key === 'innerHTML' || key === 'outerHTML') {
        const element = owner as Element;
        if (
          protectedField(element) ||
          element.querySelector('input[type="password" i],input[autocomplete]')
        ) {
          const clone = document.implementation.createHTMLDocument('').importNode(element, true);
          for (const input of [clone, ...clone.querySelectorAll('input')])
            if (protectedField(input)) input.removeAttribute('value');
          return clone[key];
        }
      }
    }
    if (
      type === 'Attr' &&
      owner.name?.toLowerCase() === 'value' &&
      owner.ownerElement &&
      protectedField(owner.ownerElement) &&
      ['value', 'nodeValue', 'textContent'].includes(key)
    )
      return '';
    // Cross-origin stylesheet rules have the browser's normal origin check.
    try {
      return wrap(owner[key]);
    } catch (error) {
      if (
        error instanceof DOMException &&
        error.name === 'SecurityError' &&
        (key === 'rules' || key === 'cssRules')
      )
        return wrap([]);
      throw error;
    }
  }
  return {
    access,
    window: wrap(window),
    selected: wrap(selected),
    url: (input: string, base?: string) => wrap(new URL(input, base)),
    params: (input: string) => wrap(new URLSearchParams(input)),
  };
}

function errorMessage(context: QuickJSContext, handle: QuickJSHandle) {
  const error = context.dump(handle);
  return error?.message ?? String(error);
}

async function evaluate(request: Request, selected: Element[]) {
  const controller = new AbortController();
  active.set(request.id, controller);
  const deadline = performance.now() + request.timeout;
  interpreter ??= newQuickJSWASMModuleFromVariant(variant);
  const timers = new Map<number, { at: number; fn: QuickJSHandle }>();
  let context: QuickJSContext | undefined;
  try {
    const module = await interpreter;
    controller.signal.throwIfAborted();
    context = module.newContext();
    const ctx = context;
    const { runtime } = ctx;
    runtime.setMemoryLimit(64 * 1024 * 1024);
    runtime.setMaxStackSize(1024 * 1024);
    runtime.setInterruptHandler(() => controller.signal.aborted || performance.now() >= deadline);
    const dom = bridge(selected);
    const helper = ctx.newFunction('read', (op, body) => {
      const args = JSON.parse(ctx.getString(body));
      const cmd = ctx.getString(op);
      const result =
        cmd === 'url'
          ? dom.url(args[0], args[1])
          : cmd === 'params'
            ? dom.params(args[0])
            : dom.access(args[0], args[1], args[2]);
      return ctx.newString(JSON.stringify(result));
    });
    let next = 0;
    const timer = ctx.newFunction('timer', (delay, fn) => {
      const id = ++next;
      timers.set(id, { at: performance.now() + Math.max(0, ctx.getNumber(delay)), fn: fn.dup() });
      return ctx.newNumber(id);
    });
    const clear = ctx.newFunction('clear', (handle) => {
      const id = ctx.getNumber(handle);
      timers.get(id)?.fn.dispose();
      timers.delete(id);
    });
    const factory = ctx.unwrapResult(ctx.evalCode(READ_SCOPE_SOURCE));
    const seed = ctx.newString(
      JSON.stringify({
        window: dom.window,
        selected: dom.selected,
        mode: request.method,
        arg: request.arg,
      }),
    );
    try {
      ctx
        .unwrapResult(ctx.callFunction(factory, ctx.undefined, helper, timer, clear, seed))
        .dispose();
    } finally {
      factory.dispose();
      seed.dispose();
      helper.dispose();
      timer.dispose();
      clear.dispose();
    }
    const promise = ctx.unwrapResult(
      ctx.evalCode(
        `(async () => {const fn=(\n${request.source}\n);return JSON.stringify(${request.callable ? 'await fn(...__args)' : 'await fn'});})()`,
        'page-evaluate.js',
      ),
    );
    try {
      for (;;) {
        controller.signal.throwIfAborted();
        const now = performance.now();
        if (now >= deadline) throw new Error('Read-only page evaluation timed out.');
        const jobs = runtime.executePendingJobs();
        if (jobs.error) {
          try {
            throw new Error(errorMessage(ctx, jobs.error));
          } finally {
            jobs.error.dispose();
          }
        }
        const state = ctx.getPromiseState(promise);
        if (state.type === 'fulfilled') {
          try {
            return ctx.typeof(state.value) === 'undefined'
              ? null
              : JSON.parse(ctx.getString(state.value));
          } finally {
            state.value.dispose();
          }
        }
        if (state.type === 'rejected') {
          try {
            throw new Error(errorMessage(ctx, state.error));
          } finally {
            state.error.dispose();
          }
        }
        const task = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!task || task[1].at > now) {
          // Yield to page changes, user timers and cancellation while the guest awaits.
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(deadline - now, (task?.[1].at ?? Infinity) - now, 100)),
          );
          continue;
        }
        timers.delete(task[0]);
        try {
          ctx.unwrapResult(ctx.callFunction(task[1].fn, ctx.undefined)).dispose();
        } finally {
          task[1].fn.dispose();
        }
      }
    } finally {
      promise.dispose();
    }
  } finally {
    for (const { fn } of timers.values()) fn.dispose();
    context?.dispose();
    active.delete(request.id);
  }
}
Object.assign(globalThis, {
  __agenticReadScope: { evaluate, cancel: (id: string) => active.get(id)?.abort() },
});
