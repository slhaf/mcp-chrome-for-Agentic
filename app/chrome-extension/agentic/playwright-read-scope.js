(function install(read, schedule, cancel, seed) {
  const cache = new Map(),
    handles = new WeakMap();
  const denied = () => {
    throw new TypeError('The page evaluation scope is read-only.');
  };
  const { window: root, selected, mode, arg } = JSON.parse(seed);
  const host = (op, args) => JSON.parse(read(op, JSON.stringify(args)));
  const argument = (value) => (handles.has(value) ? { ref: handles.get(value) } : { val: value });
  const timer = (fn, delay = 0, ...args) => {
    if (typeof fn !== 'function') throw new TypeError('setTimeout requires a callback');
    return schedule(Number(delay) || 0, () => fn(...args));
  };
  const safeConsole = Object.freeze(
    Object.fromEntries(['log', 'warn', 'info', 'error', 'debug'].map((name) => [name, () => {}])),
  );
  function unwrap(value) {
    if (value === null || typeof value !== 'object') return value;
    if (value.tag === 'undefined') return undefined;
    if (value.tag === 'number') return Number(value.value);
    if (value.tag === 'array') return Object.freeze(value.items.map(unwrap));
    if (value.tag === 'record') return Object.freeze(value.value);
    const { ref, type, name, list } = value;
    if (cache.has(ref)) return cache.get(ref);
    const call = (key, args) => unwrap(host('access', [ref, key, args.map(argument)]));
    const view = new Proxy(Object.create(null), {
      get(_, key) {
        if (key === Symbol.toStringTag) return name;
        if (key === Symbol.iterator && list)
          return function* () {
            const size = view.length;
            for (let i = 0; i < size; i++) yield view[i];
          };
        if (typeof key !== 'string') return undefined;
        if (type === 'Window') {
          if (key === 'setTimeout') return timer;
          if (key === 'clearTimeout') return cancel;
          if (key === 'console') return safeConsole;
        }
        if (
          list &&
          [
            'entries',
            'forEach',
            'keys',
            'values',
            'map',
            'filter',
            'find',
            'some',
            'every',
            'slice',
          ].includes(key)
        ) {
          return (...args) => Array.prototype[key].apply(Array.from(view), args);
        }
        if (key === 'constructor') return globalThis[name];
        const result = host('access', [ref, key]);
        if (result?.tag === 'method') return (...args) => call(key, args);
        if (result?.tag === 'blocked') return denied;
        return unwrap(result);
      },
      set: denied,
      deleteProperty: denied,
      defineProperty: denied,
      setPrototypeOf: denied,
      preventExtensions: denied,
    });
    handles.set(view, ref);
    cache.set(ref, view);
    return view;
  }
  const window = unwrap(root);
  Object.assign(globalThis, {
    window,
    self: window,
    top: window,
    document: window.document,
    location: window.location,
    CSS: window.CSS,
    visualViewport: window.visualViewport,
    console: safeConsole,
    setTimeout: timer,
    clearTimeout: cancel,
    getComputedStyle: window.getComputedStyle,
    getSelection: window.getSelection,
    matchMedia: window.matchMedia,
    scroll: window.scroll,
    scrollBy: window.scrollBy,
    scrollTo: window.scrollTo,
  });
  for (const key of [
    'devicePixelRatio',
    'innerHeight',
    'innerWidth',
    'outerHeight',
    'outerWidth',
    'pageXOffset',
    'pageYOffset',
    'scrollX',
    'scrollY',
  ]) {
    Object.defineProperty(globalThis, key, { get: () => window[key] });
  }
  // Expose DOM type checks and the constants used by read-only inspection.
  function nativeType(name, test, constants = {}) {
    const ctor = function () {
      throw new TypeError('Illegal constructor');
    };
    Object.defineProperty(ctor, Symbol.hasInstance, {
      value: (obj) => handles.has(obj) && test(obj),
    });
    Object.assign(ctor, constants);
    Object.defineProperty(ctor, 'name', { value: name });
    globalThis[name] = Object.freeze(ctor);
  }
  nativeType('Node', (obj) => typeof obj.nodeType === 'number', {
    ELEMENT_NODE: 1,
    ATTRIBUTE_NODE: 2,
    TEXT_NODE: 3,
    COMMENT_NODE: 8,
    DOCUMENT_NODE: 9,
    DOCUMENT_TYPE_NODE: 10,
    DOCUMENT_FRAGMENT_NODE: 11,
  });
  nativeType('Element', (obj) => obj.nodeType === 1);
  nativeType(
    'HTMLElement',
    (obj) => obj.nodeType === 1 && obj.namespaceURI === 'http://www.w3.org/1999/xhtml',
  );
  nativeType('Document', (obj) => obj.nodeType === 9);
  nativeType('DocumentFragment', (obj) => obj.nodeType === 11);
  for (const name of [
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLAnchorElement',
    'HTMLImageElement',
    'HTMLDivElement',
    'HTMLSpanElement',
    'HTMLIFrameElement',
    'HTMLFormElement',
    'SVGElement',
    'NodeList',
    'HTMLCollection',
  ]) {
    nativeType(name, (obj) => obj[Symbol.toStringTag] === name);
  }
  nativeType('Range', (obj) => obj[Symbol.toStringTag] === 'Range', {
    START_TO_START: 0,
    START_TO_END: 1,
    END_TO_END: 2,
    END_TO_START: 3,
  });
  nativeType('CSSRule', (obj) => typeof obj.cssText === 'string', {
    STYLE_RULE: 1,
    CHARSET_RULE: 2,
    IMPORT_RULE: 3,
    MEDIA_RULE: 4,
    FONT_FACE_RULE: 5,
    PAGE_RULE: 6,
    KEYFRAMES_RULE: 7,
    KEYFRAME_RULE: 8,
    NAMESPACE_RULE: 10,
    SUPPORTS_RULE: 12,
  });
  globalThis.URL = function (input, base) {
    return unwrap(
      host('url', base === undefined ? [String(input)] : [String(input), String(base)]),
    );
  };
  globalThis.URLSearchParams = function (input) {
    return unwrap(host('params', [input ?? '']));
  };
  const nodes = unwrap(selected);
  Object.defineProperty(globalThis, 'arg', { value: arg });
  if (mode === 'evaluateOne') Object.defineProperty(globalThis, 'element', { value: nodes[0] });
  if (mode === 'evaluateAll') Object.defineProperty(globalThis, 'elements', { value: nodes });
  Object.defineProperty(globalThis, '__args', {
    value: mode === 'evaluate' ? [arg] : [mode === 'evaluateOne' ? nodes[0] : nodes, arg],
  });
});
