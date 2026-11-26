// DOM reading and element references scoped to the extension's isolated world.
(() => {
  if (window.__agenticDom) return;

  const MAX_DEPTH = 30;
  const MAX_NODES = 4000;
  const MAX_LINE_LABEL = 100;
  const refs = new Map();
  const elementRefs = new WeakMap();
  let count = 0;

  /**
   * Infer ARIA-like role from element
   * @param {Element} el
   * @returns {string}
   */
  function inferRole(el) {
    const role = el.getAttribute('role')?.trim().split(/\s+/)[0];
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type') || '';
    const map = {
      a: 'link',
      button: 'button',
      input:
        type === 'submit' || type === 'button'
          ? 'button'
          : type === 'checkbox'
            ? 'checkbox'
            : type === 'radio'
              ? 'radio'
              : type === 'file'
                ? 'button'
                : 'textbox',
      select: 'combobox',
      textarea: 'textbox',
      h1: 'heading',
      h2: 'heading',
      h3: 'heading',
      h4: 'heading',
      h5: 'heading',
      h6: 'heading',
      img: 'image',
      nav: 'navigation',
      main: 'main',
      header: 'banner',
      footer: 'contentinfo',
      section: 'region',
      article: 'article',
      aside: 'complementary',
      form: 'form',
      table: 'table',
      ul: 'list',
      ol: 'list',
      li: 'listitem',
      label: 'label',
      summary: 'button',
    };
    return map[tag] || 'generic';
  }

  /**
   * Derive readable label for element
   * @param {Element} el
   * @returns {string}
   */
  function inferLabel(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'select') {
      const sel = /** @type {HTMLSelectElement} */ (el);
      const opt = sel.options[sel.selectedIndex];
      if (opt && opt.textContent) return opt.textContent.trim();
    }
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    const placeholder = el.getAttribute('placeholder');
    if (placeholder && placeholder.trim()) return placeholder.trim();
    const title = el.getAttribute('title');
    if (title && title.trim()) return title.trim();
    const alt = el.getAttribute('alt');
    if (alt && alt.trim()) return alt.trim();
    const label = el.labels?.[0]?.textContent?.trim();
    if (label) return label;
    if (tag === 'input') {
      const input = /** @type {HTMLInputElement} */ (el);
      const type = input.getAttribute('type') || '';
      const val = input.getAttribute('value');
      if (type === 'submit' && val && val.trim()) return val.trim();
      if (input.type !== 'password' && input.value && input.value.length < 50 && input.value.trim())
        return input.value.trim();
    }
    if (['button', 'a', 'summary'].includes(tag)) {
      let text = '';
      for (let i = 0; i < el.childNodes.length; i++) {
        const n = el.childNodes[i];
        if (n.nodeType === Node.TEXT_NODE) text += n.textContent || '';
      }
      if (text.trim()) return text.trim();
    }
    if (/^h[1-6]$/.test(tag)) {
      const t = el.textContent;
      if (t && t.trim()) return t.trim().substring(0, MAX_LINE_LABEL);
    }
    if (tag === 'img') {
      const src = el.getAttribute('src');
      if (src) {
        const file = src.split('/').pop()?.split('?')[0];
        return `Image: ${file}`;
      }
    }
    let agg = '';
    for (let i = 0; i < el.childNodes.length; i++) {
      const n = el.childNodes[i];
      if (n.nodeType === Node.TEXT_NODE) agg += n.textContent || '';
    }
    if (agg && agg.trim() && agg.trim().length >= 3) {
      const v = agg.trim();
      return v.length > 50 ? v.substring(0, 50) + '...' : v;
    }
    return '';
  }

  function normalizeText(value) {
    return (value || '').replace(/\s+/g, ' ').trim();
  }

  function explicitLabel(el) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const root = el.getRootNode();
      const name = normalizeText(
        labelledBy
          .trim()
          .split(/\s+/)
          .map((id) => root.getElementById(id)?.textContent || '')
          .join(' '),
      );
      if (name) return name;
    }
    const ariaLabel = normalizeText(el.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel;
    return normalizeText(
      Array.from(el.labels || [], (label) => {
        const text = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
        let name = '';
        while (text.nextNode()) {
          if (!el.contains(text.currentNode)) name += text.currentNode.textContent;
        }
        return name;
      }).join(' '),
    );
  }

  function accessibleName(el) {
    const label = explicitLabel(el);
    if (label) return label;
    const alt = normalizeText(el.getAttribute('alt'));
    if (alt) return alt;
    const tag = el.tagName.toLowerCase();
    if (['button', 'a', 'summary', 'label'].includes(tag) || el.getAttribute('role') === 'button') {
      const name = normalizeText(el.innerText || el.textContent);
      if (name) return name;
    }
    const title = normalizeText(el.getAttribute('title'));
    if (title) return title;
    return normalizeText(inferLabel(el));
  }

  function allElements() {
    const roots = [document];
    const elements = [];
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i];
      for (const element of root.querySelectorAll('*')) {
        elements.push(element);
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return elements;
  }

  function matchesFor(target) {
    if (target.ref !== undefined) {
      const element = refs.get(target.ref)?.deref();
      if (!element?.isConnected)
        throw new Error('This page reference is stale. Take a new DOM snapshot.');
      return [element];
    }
    if (target.selector !== undefined) {
      const roots = [document];
      const matches = [];
      for (let i = 0; i < roots.length; i++) {
        const root = roots[i];
        matches.push(...root.querySelectorAll(target.selector));
        for (const element of root.querySelectorAll('*')) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      return matches;
    }
    const elements = allElements();
    if (target.role !== undefined) {
      const role = target.role === 'img' ? 'image' : target.role;
      return elements.filter(
        (element) =>
          inferRole(element) === role &&
          (target.name === undefined || accessibleName(element) === normalizeText(target.name)),
      );
    }
    if (target.label !== undefined) {
      const label = normalizeText(target.label);
      return elements.filter((element) => explicitLabel(element) === label);
    }
    if (target.text !== undefined) {
      const text = normalizeText(target.text);
      return elements.filter((element) => {
        if (normalizeText(element.textContent) !== text) return false;
        for (const child of element.querySelectorAll('*')) {
          if (normalizeText(child.textContent) === text) return false;
        }
        return true;
      });
    }
    throw new Error('The locator must specify selector, ref, role, text, or label.');
  }

  function selectedMatches(target) {
    const matches = matchesFor(target);
    if (target.index === undefined) return matches;
    const match = matches[target.index];
    return match ? [match] : [];
  }

  function resolve(target, allowMissing = false) {
    const matches = selectedMatches(target);
    if (matches.length > 1) throw new Error('The locator matches more than one page element.');
    if (!matches.length && !allowMissing)
      throw new Error('The locator did not match any page element.');
    return matches[0];
  }

  function isVisible(element) {
    if (!element.isConnected || element.getClientRects().length === 0) return false;
    for (let current = element; current; ) {
      const style = getComputedStyle(current);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.opacity === '0'
      )
        return false;
      current = current.parentElement || current.getRootNode()?.host || null;
    }
    return true;
  }

  function isEnabled(element) {
    if (element.matches(':disabled')) return false;
    for (let current = element; current; ) {
      if (current.getAttribute('aria-disabled') === 'true') return false;
      current = current.parentElement || current.getRootNode()?.host || null;
    }
    return true;
  }

  function query(target, action) {
    if (action.type === 'count') return selectedMatches(target).length;
    const stateOnly = ['inspect', 'isVisible', 'isEnabled'].includes(action.type);
    const element = resolve(target, stateOnly);
    if (!element) {
      return action.type === 'inspect'
        ? { attached: false, visible: false, enabled: false }
        : false;
    }
    switch (action.type) {
      case 'textContent':
        return element.textContent;
      case 'innerText':
        return element.innerText ?? element.textContent ?? '';
      case 'getAttribute':
        return element.getAttribute(action.name);
      case 'isVisible':
        return isVisible(element);
      case 'isEnabled':
        return isEnabled(element);
      case 'inspect':
        return {
          attached: element.isConnected,
          visible: isVisible(element),
          enabled: isEnabled(element),
        };
      case 'setChecked': {
        if (!(element instanceof HTMLInputElement) || !['checkbox', 'radio'].includes(element.type))
          throw new Error('setChecked requires a checkbox or radio input.');
        if (!isVisible(element) || !isEnabled(element))
          throw new Error('setChecked requires a visible, enabled input.');
        if (element.checked === action.checked) return element.checked;
        if (element.type === 'radio' && !action.checked)
          throw new Error('A checked radio input cannot be unchecked directly.');
        element.click();
        if (element.checked !== action.checked)
          throw new Error('The input did not reach the requested checked state.');
        return element.checked;
      }
      case 'selectOption': {
        if (!(element instanceof HTMLSelectElement))
          throw new Error('selectOption requires a select element.');
        if (!isVisible(element) || !isEnabled(element))
          throw new Error('selectOption requires a visible, enabled select element.');
        if (!element.multiple && action.values.length > 1)
          throw new Error('A single-select element accepts only one value.');
        const wanted = new Set(action.values);
        const options = Array.from(element.options);
        const selected = options.filter((option) => wanted.has(option.value));
        if (action.values.some((value) => !options.some((option) => option.value === value)))
          throw new Error('One or more requested option values were not found.');
        if (
          selected.some(
            (option) => option.disabled || option.parentElement?.matches('optgroup:disabled'),
          )
        )
          throw new Error('A requested option is disabled.');
        const before = Array.from(element.selectedOptions, (option) => option.value);
        for (const option of options) option.selected = wanted.has(option.value);
        const values = Array.from(element.selectedOptions, (option) => option.value);
        if (
          before.length !== values.length ||
          before.some((value, index) => value !== values[index])
        ) {
          element.dispatchEvent(new Event('input', { bubbles: true }));
          element.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return values;
      }
      case 'bounds': {
        if (!isVisible(element))
          throw new Error('Element screenshots require a visible page element.');
        const rect = element.getBoundingClientRect();
        return {
          x: rect.left + window.scrollX,
          y: rect.top + window.scrollY,
          width: rect.width,
          height: rect.height,
        };
      }
      default:
        throw new Error(`Unsupported DOM query action: ${action.type}`);
    }
  }

  function snapshot(documentId) {
    for (const [ref, weak] of refs) {
      if (!weak.deref()?.isConnected) refs.delete(ref);
    }
    const lines = [];
    let visited = 0;

    function visit(element, depth, indent) {
      if (depth > MAX_DEPTH || ++visited > MAX_NODES) return;
      if (element.matches('script, style, template, noscript, [aria-hidden="true"]')) return;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.opacity === '0') return;
      const label = inferLabel(element).replace(/\s+/g, ' ').slice(0, MAX_LINE_LABEL);
      const role = inferRole(element);
      const shown = style.visibility === 'visible' && element.getClientRects().length > 0;
      const include =
        shown &&
        (role !== 'generic' || label || element.tabIndex >= 0 || element.isContentEditable);
      if (include) {
        let ref = elementRefs.get(element);
        if (!ref) {
          ref = `ref_${documentId}_${++count}`;
          elementRefs.set(element, ref);
        }
        refs.set(ref, new WeakRef(element));
        let line = `${'  '.repeat(indent)}- ${role}`;
        if (label) line += ` ${JSON.stringify(label)}`;
        line += ` [ref=${ref}]`;
        if (element.id) line += ` id=${JSON.stringify(element.id)}`;
        if (element.matches(':disabled, [aria-disabled="true"]')) line += ' disabled';
        if (element.matches(':checked')) line += ' checked';
        lines.push(line);
      }
      if (element instanceof HTMLSelectElement) return;
      const slots =
        element instanceof HTMLSlotElement ? element.assignedElements({ flatten: true }) : [];
      const children = slots.length ? slots : (element.shadowRoot ?? element).children;
      for (const child of children) {
        if (visited >= MAX_NODES) break;
        visit(child, depth + 1, include ? indent + 1 : indent);
      }
    }

    if (document.body) visit(document.body, 0, 0);
    if (visited >= MAX_NODES) lines.push('[Snapshot node limit reached]');
    return lines.join('\n');
  }

  window.__agenticDom = { snapshot, resolve, query };
})();
