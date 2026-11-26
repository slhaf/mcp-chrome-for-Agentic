import { send, waitForSignal } from './devtools';
import { pageError, type Target, type Point } from './input-target';

export type MouseButton = 'left' | 'middle' | 'right' | 'back' | 'forward';
interface Key {
  key: string;
  code: string;
  vk: number;
  bit?: number;
  location?: number;
}
const modifierKeys: Record<string, Key> = {
  alt: { key: 'Alt', code: 'AltLeft', vk: 18, bit: 1, location: 1 },
  control: { key: 'Control', code: 'ControlLeft', vk: 17, bit: 2, location: 1 },
  meta: { key: 'Meta', code: 'MetaLeft', vk: 91, bit: 4, location: 1 },
  shift: { key: 'Shift', code: 'ShiftLeft', vk: 16, bit: 8, location: 1 },
};
const aliases: Record<string, string> = {
  ctrl: 'control',
  ctl: 'control',
  super: 'meta',
  win: 'meta',
  command: 'meta',
  cmd: 'meta',
  option: 'alt',
  return: 'enter',
  esc: 'escape',
  del: 'delete',
  ins: 'insert',
  spacebar: 'space',
  left: 'arrowleft',
  right: 'arrowright',
  up: 'arrowup',
  down: 'arrowdown',
  prior: 'pageup',
  next: 'pagedown',
  pgup: 'pageup',
  pgdn: 'pagedown',
  page_up: 'pageup',
  page_down: 'pagedown',
  backspace: 'backspace',
  back_space: 'backspace',
  caps_lock: 'capslock',
  scroll_lock: 'scrolllock',
  num_lock: 'numlock',
  print: 'printscreen',
  iso_left_tab: 'tab',
  plus: '+',
  minus: '-',
  equal: '=',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
  semicolon: ';',
  apostrophe: "'",
  grave: '`',
  bracketleft: '[',
  bracketright: ']',
};
const special: Record<string, [string, number]> = {
  enter: ['Enter', 13],
  tab: ['Tab', 9],
  escape: ['Escape', 27],
  space: [' ', 32],
  backspace: ['Backspace', 8],
  delete: ['Delete', 46],
  insert: ['Insert', 45],
  arrowup: ['ArrowUp', 38],
  arrowdown: ['ArrowDown', 40],
  arrowleft: ['ArrowLeft', 37],
  arrowright: ['ArrowRight', 39],
  home: ['Home', 36],
  end: ['End', 35],
  pageup: ['PageUp', 33],
  pagedown: ['PageDown', 34],
  capslock: ['CapsLock', 20],
  scrolllock: ['ScrollLock', 145],
  numlock: ['NumLock', 144],
  pause: ['Pause', 19],
  printscreen: ['PrintScreen', 44],
  contextmenu: ['ContextMenu', 93],
};
const punctuation: Record<string, [string, number]> = {
  ';': ['Semicolon', 186],
  '=': ['Equal', 187],
  ',': ['Comma', 188],
  '-': ['Minus', 189],
  '.': ['Period', 190],
  '/': ['Slash', 191],
  '`': ['Backquote', 192],
  '[': ['BracketLeft', 219],
  '\\': ['Backslash', 220],
  ']': ['BracketRight', 221],
  "'": ['Quote', 222],
};
const shifted: Record<string, string> = Object.fromEntries(
  Array.from('!@#$%^&*()_+{}|:"<>?~', (c, i) => [c, "1234567890-=[]\\;',./`"[i]]),
);
const numpad: Record<string, [string, string, number]> = {
  enter: ['Enter', 'Enter', 13],
  decimal: ['.', 'Decimal', 110],
  delete: ['Delete', 'Decimal', 46],
  add: ['+', 'Add', 107],
  subtract: ['-', 'Subtract', 109],
  multiply: ['*', 'Multiply', 106],
  divide: ['/', 'Divide', 111],
  home: ['Home', '7', 36],
  end: ['End', '1', 35],
  left: ['ArrowLeft', '4', 37],
  right: ['ArrowRight', '6', 39],
  up: ['ArrowUp', '8', 38],
  down: ['ArrowDown', '2', 40],
  prior: ['PageUp', '9', 33],
  next: ['PageDown', '3', 34],
  insert: ['Insert', '0', 45],
  begin: ['Clear', '5', 12],
};

function keyDefinition(token: string): Key {
  const lower = token.toLowerCase();
  let name = lower.replace(/(?:_([lr])|(left|right))$/, (match) =>
    /^(control|ctrl|meta|super|alt|shift)(?:_|left|right)/.test(lower) ? '' : match,
  );
  name = aliases[name] ?? name;
  const modifier = modifierKeys[name];
  if (modifier)
    return /(_r|right)$/i.test(token)
      ? { ...modifier, code: modifier.key + 'Right', location: 2 }
      : modifier;
  const kp = /^(?:kp_|numpad)(\w+)$/.exec(name);
  if (kp) {
    if (/^\d$/.test(kp[1]))
      return { key: kp[1], code: 'Numpad' + kp[1], vk: 96 + Number(kp[1]), location: 3 };
    const mapped = numpad[kp[1]];
    if (mapped) return { key: mapped[0], code: 'Numpad' + mapped[1], vk: mapped[2], location: 3 };
  }
  const fn = /^f([1-9]|1\d|2[0-4])$/.exec(name);
  if (fn) return { key: 'F' + fn[1], code: 'F' + fn[1], vk: 111 + Number(fn[1]) };
  if (special[name]) {
    const [key, vk] = special[name];
    return { key, code: key === ' ' ? 'Space' : key, vk };
  }
  const char = token.length === 1 ? token : name;
  if (Array.from(char).length !== 1) throw pageError('Unrecognized key ' + token);
  const base = shifted[char] ?? char;
  if (/^[a-z]$/i.test(base))
    return { key: char, code: 'Key' + base.toUpperCase(), vk: base.toUpperCase().charCodeAt(0) };
  if (/^\d$/.test(base)) return { key: char, code: 'Digit' + base, vk: base.charCodeAt(0) };
  const key = punctuation[base];
  return { key: char, code: key?.[0] ?? '', vk: key?.[1] ?? 0 };
}

function chord(names: string[]) {
  const keys = names
    .flatMap((name) => {
      if (name === '+' || name === ' ') return [name];
      return name
        .trim()
        .split('+')
        .map((key) => key.trim());
    })
    .map(keyDefinition);
  if (keys.filter((key) => !key.bit).length > 1)
    throw pageError('A combination accepts at most one non-modifier key.');
  return [...keys.filter((key) => key.bit), ...keys.filter((key) => !key.bit)];
}

export function clipboardShortcut(
  names: string[],
): 'copy' | 'cut' | 'paste' | 'pastePlain' | undefined {
  const keys = chord(names);
  const mods = keys.reduce((sum, k) => sum | (k.bit ?? 0), 0);
  const key = keys.find((k) => !k.bit)?.key.toLowerCase();
  if (((mods === 2 || mods === 4) && key === 'c') || (mods === 2 && key === 'insert'))
    return 'copy';
  if (((mods === 2 || mods === 4) && key === 'x') || (mods === 8 && key === 'delete')) return 'cut';
  if (((mods === 2 || mods === 4) && key === 'v') || (mods === 8 && key === 'insert'))
    return 'paste';
  if ((mods === 10 || mods === 12) && key === 'v') return 'pastePlain';
}

async function hold(seconds: number, signal: AbortSignal) {
  if (!seconds) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await waitForSignal(
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, seconds * 1000);
      }),
      signal,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function withKeys(
  target: Target,
  names: string[],
  signal: AbortSignal,
  action: (modifiers: number) => Promise<void>,
) {
  const held: Key[] = [];
  let modifiers = 0;
  try {
    for (const key of chord(names)) {
      if (key.bit) modifiers |= key.bit;
      if (modifiers & 8 && /^[a-z]$/.test(key.key)) key.key = key.key.toUpperCase();
      const printable =
        !(modifiers & 7) && (Array.from(key.key).length === 1 || key.key === 'Enter');
      const text = printable ? (key.key === 'Enter' ? '\r' : key.key) : undefined;
      await send(
        target,
        'Input.dispatchKeyEvent',
        {
          type: printable ? 'keyDown' : 'rawKeyDown',
          key: key.key,
          code: key.code,
          windowsVirtualKeyCode: key.vk,
          modifiers,
          location: key.location ?? 0,
          isKeypad: key.location === 3,
          text,
        },
        signal,
      );
      held.push(key);
    }
    await action(modifiers);
  } finally {
    for (const key of held.reverse()) {
      if (key.bit) modifiers &= ~key.bit;
      await chrome.debugger
        .sendCommand(target, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: key.key,
          code: key.code,
          windowsVirtualKeyCode: key.vk,
          modifiers,
          location: key.location ?? 0,
          isKeypad: key.location === 3,
        })
        .catch(() => {});
    }
  }
}

export async function sendKeys(
  target: Target,
  keys: string[],
  duration: number,
  signal: AbortSignal,
) {
  await withKeys(target, keys, signal, () => hold(duration, signal));
}
const mouseMask: Record<MouseButton, number> = {
  left: 1,
  right: 2,
  middle: 4,
  back: 8,
  forward: 16,
};

export async function clickPoint(
  target: Target,
  point: Point,
  button: MouseButton,
  count: number,
  keys: string[],
  duration: number,
  signal: AbortSignal,
) {
  await withKeys(target, keys, signal, async (modifiers) => {
    await send(
      target,
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', ...point, modifiers },
      signal,
    );
    for (let i = 1; i <= count; i++) {
      const params = { x: point.x, y: point.y, button, modifiers, clickCount: i };
      await send(
        target,
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', ...params, buttons: mouseMask[button] },
        signal,
      );
      try {
        await hold(duration, signal);
      } finally {
        // The mouse must be released even if a held-click REPL was cancelled.
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          ...params,
          buttons: 0,
        });
      }
    }
  });
}

export async function dragPath(target: Target, path: Point[], keys: string[], signal: AbortSignal) {
  await withKeys(target, keys, signal, async (modifiers) => {
    let position = path[0];
    await send(
      target,
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', ...position, modifiers },
      signal,
    );
    await send(
      target,
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', ...position, button: 'left', buttons: 1, clickCount: 1, modifiers },
      signal,
    );
    try {
      for (position of path.slice(1)) {
        await send(
          target,
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', ...position, button: 'left', buttons: 1, modifiers },
          signal,
        );
      }
    } finally {
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        ...position,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        modifiers,
      });
    }
  });
}

export async function moveOrScroll(
  target: Target,
  point: Point,
  keys: string[],
  delta: Point | undefined,
  signal: AbortSignal,
) {
  await withKeys(target, keys, signal, async (modifiers) => {
    await send(
      target,
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x: point.x, y: point.y, modifiers },
      signal,
    );
    if (delta)
      await send(
        target,
        'Input.dispatchMouseEvent',
        { type: 'mouseWheel', x: point.x, y: point.y, deltaX: delta.x, deltaY: delta.y, modifiers },
        signal,
      );
  });
}
