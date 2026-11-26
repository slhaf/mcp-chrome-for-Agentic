(function (rpc) {
  const info = {
    management: 'Organize windows, tabs and tab groups for user-requested browser organization.',
    viewport: 'Set an explicit browser viewport for responsive or device-size testing.',
    pageAssets: 'List assets already observed in the current page state.',
    webmcp:
      'Fetch page-defined WebMCP tools bound to the current document, then call them through the returned object.',
  };
  const namespaces = {
    windows: ['create', 'get', 'getAll', 'getCurrent', 'getLastFocused', 'update'],
    tabs: ['get', 'group', 'move', 'query', 'remove', 'ungroup', 'update'],
    tabGroups: ['get', 'move', 'query', 'update'],
  };
  const usage = {
    management: [
      'const management = await browser.capabilities.get("management");',
      'Use Chrome API arguments and numeric Chrome IDs. Find matching tabs before changing the requested layout.',
      'windows.get(id, options?), getAll(options?), getCurrent(options?) and getLastFocused(options?) inspect windows. Set {populate:true} to include their tabs.',
      'windows.create(options?) opens a blank window or moves the existing unpinned options.tabId into it. windows.update(id, options) focuses, resizes or arranges a normal window.',
      'tabs.query(query) and tabs.get(id) inspect tabs. tabs.update(id, {pinned?, autoDiscardable?}) changes their presentation.',
      'tabs.group({tabIds, groupId?, createProperties?}) groups tabs within one window. tabs.ungroup(ids) removes them from their group.',
      'tabs.move(ids, {index, windowId?}), tabGroups.move(id, {index, windowId?}) and tabs.remove(ids) operate on the requested tabs or groups. Tab moves require affected windows to be free of shared groups.',
      'tabGroups.query(query), tabGroups.get(id) and tabGroups.update(id, {title?, color?, collapsed?}) inspect and change group presentation.',
      'await management.getAuditTrail() returns {changes}, newest first. Each change includes namespace, method, args, createdAt, before and any resulting ID.',
    ].join('\n'),
    viewport: [
      'const viewport = await browser.capabilities.get("viewport");',
      'await viewport.set({width: 800, height: 600}) applies CSS pixel dimensions to the active task tab, or the next tab acquired if there is no active task tab.',
      'await viewport.reset() restores the browser sizing. Reset temporary overrides before finishing unless the user asked to keep them.',
    ].join('\n'),
    pageAssets: [
      'const pageAssets = await tab.capabilities.get("pageAssets");',
      'await pageAssets.list() returns {id, pageUrl, assets, inlineSvgs, summary} for the current rendered document. Load lazy content or change the UI state first if it matters to the task.',
      'Each asset has an id, kind, name, url and sources. Sources report the resource initiator or referring DOM attribute or computed style, with its backend nodeId when available.',
      'Inline SVGs include id, name and markup. summary contains byKind, totalCount and inlineSvgCount.',
    ].join('\n'),
    webmcp: [
      'const webmcp = await tab.capabilities.get("webmcp");',
      'const tools = await webmcp.fetchTools();',
      'Print tools.description() to inspect the callable names and input schemas. Call await tools.call(name, input, {timeoutMs}) using a name from that snapshot. The timeout options are optional.',
      'Fetch again after navigation or a registration change. Each returned object remains bound to those exact registrations.',
    ].join('\n'),
  };

  function collection(tabId) {
    const request = (action, fields) => rpc({ op: 'capability', tabId, action, ...fields });
    async function list() {
      const ids = await request('list');
      return ids.map((id) => ({ id, description: info[id] }));
    }

    return Object.freeze({
      list,
      async get(id) {
        const supported = (await list()).find((capability) => capability.id === id);
        if (!supported) throw new Error('Capability is not available: ' + id);
        const cap = {
          id,
          info: Object.freeze(supported),
          documentation: async () => usage[id],
        };
        if (id === 'management') {
          for (const [section, names] of Object.entries(namespaces)) {
            const methods = {};
            for (const method of names) {
              methods[method] = async (...args) => {
                const result = await request('manage', { section, method, args });
                return result ?? undefined;
              };
            }
            cap[section] = Object.freeze(methods);
          }
          cap.getAuditTrail = () => request('audit');
        } else if (id === 'viewport') {
          cap.set = async (size) => {
            await request('viewport.set', { width: size?.width, height: size?.height });
          };
          cap.reset = async () => {
            await request('viewport.reset');
          };
        } else if (id === 'pageAssets') {
          cap.list = () => request('assets.list');
        } else if (id === 'webmcp') {
          cap.fetchTools = async () => {
            const registrations = await request('webmcp.fetch');
            const descriptions = registrations.map((tool) => ({
              name: tool.callName,
              title: tool.title,
              description: tool.description,
              inputSchema: tool.inputSchema,
              annotations: tool.annotations,
              origin: tool.origin,
              pageUrl: tool.pageUrl,
            }));
            const description = descriptions.length
              ? 'WebMCP tools available in this document:\n' +
                JSON.stringify(descriptions, null, 2) +
                '\nCall tools.call(name, input) to invoke one.'
              : 'No WebMCP tools are available in this document.';
            return Object.freeze({
              description: () => description,
              async call(name, input, options) {
                const registration = registrations.find((tool) => tool.callName === name.trim());
                if (!registration)
                  throw new Error('Tool is unavailable in this snapshot. Call fetchTools() again.');
                return request('webmcp.call', {
                  documentId: registration.documentId,
                  handle: registration.callName,
                  input,
                  timeoutMs: options?.timeoutMs,
                });
              },
            });
          };
        }
        return Object.freeze(cap);
      },
    });
  }

  return { browser: collection(), tab: collection };
});
