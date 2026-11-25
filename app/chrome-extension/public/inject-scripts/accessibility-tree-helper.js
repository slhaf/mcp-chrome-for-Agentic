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

  function resolve(target) {
    if (target.ref !== undefined) {
      const element = refs.get(target.ref)?.deref();
      if (!element?.isConnected)
        throw new Error('This page reference is stale. Take a new DOM snapshot.');
      return element;
    }
    const roots = [document];
    let match;
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i];
      for (const element of root.querySelectorAll(target.selector)) {
        if (match) throw new Error('The locator matches more than one page element.');
        match = element;
      }
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    if (!match) throw new Error('The locator did not match any page element.');
    return match;
  }

  window.__agenticDom = { snapshot, resolve };
})();
