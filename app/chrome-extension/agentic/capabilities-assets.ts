import { send, type BrowserDevTools } from './devtools';
import { BrowserError } from './protocol';

const styles = [
  'background-image',
  'border-image-source',
  'cursor',
  'list-style-image',
  'mask-image',
];
type AssetKind = 'font' | 'image' | 'other' | 'pdf' | 'script' | 'stylesheet' | 'video';
type AssetSource = {
  kind: 'attribute' | 'computedStyle' | 'resource';
  nodeId?: number;
  property?: string;
};
type Asset = { url: string; kind: AssetKind; name: string; sources: AssetSource[] };
type FrameTree = {
  frameTree: {
    frame: { id: string; loaderId: string; mimeType: string; url: string; urlFragment?: string };
  };
};
type Snapshot = {
  strings: string[];
  documents: {
    baseURL: number;
    nodes: { backendNodeId: number[]; nodeName: number[]; attributes: number[][] };
    layout: { nodeIndex: number[]; styles: number[][] };
  }[];
};

async function assetId(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes, 0, 8), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

function kindOf(url: URL, initiator?: string): AssetKind {
  const path = url.pathname.toLowerCase();
  if (/\.(avif|gif|ico|jpe?g|png|svg|webp)$/.test(path)) return 'image';
  if (/\.(mp4|mov|m4v|webm)$/.test(path)) return 'video';
  if (/\.(otf|ttf|woff2?)$/.test(path)) return 'font';
  if (/\.css$/.test(path)) return 'stylesheet';
  if (/\.m?js$/.test(path)) return 'script';
  if (/\.pdf$/.test(path)) return 'pdf';
  switch (initiator) {
    case 'css':
      return 'stylesheet';
    case 'font':
    case 'script':
    case 'video':
      return initiator;
    case 'img':
      return 'image';
    default:
      return 'other';
  }
}

function asset(url: URL, kind: AssetKind, source: AssetSource): Asset {
  const leaf = url.pathname.split('/').filter(Boolean).at(-1);
  return { url: url.href, kind, name: leaf ? leaf + url.hash : url.href, sources: [source] };
}

const attributes: Record<string, [string, AssetKind][]> = {
  img: [
    ['src', 'image'],
    ['srcset', 'image'],
  ],
  source: [
    ['src', 'video'],
    ['srcset', 'image'],
  ],
  video: [
    ['poster', 'image'],
    ['src', 'video'],
  ],
  script: [['src', 'script']],
  link: [['href', 'other']],
  use: [
    ['href', 'image'],
    ['xlink:href', 'image'],
  ],
};

function linkSources(assets: Map<string, Asset>, snapshot: Snapshot, pageUrl: string) {
  const doc = snapshot.documents[0];
  if (!doc) return;
  const { strings } = snapshot;
  const base = strings[doc.baseURL] || pageUrl;
  const link = (raw: string, kind: AssetKind, source: AssetSource) => {
    let url: URL;
    try {
      url = new URL(raw, base);
    } catch {
      return;
    }
    const observed = assets.get(url.href);
    if (!observed) return;
    observed.sources.push(source);
    if (observed.kind === 'other') observed.kind = kind;
  };
  doc.nodes.nodeName.forEach((token, index) => {
    const tag = strings[token].toLowerCase();
    if (!Object.hasOwn(attributes, tag)) return;
    const properties = attributes[tag];
    const fields = doc.nodes.attributes[index] ?? [];
    const attrs = new Map<string, string>();
    for (let i = 0; i < fields.length; i += 2)
      attrs.set(strings[fields[i]], strings[fields[i + 1]]);
    for (const [property, hint] of properties) {
      const raw = attrs.get(property);
      if (!raw) continue;
      const values =
        property === 'srcset' ? raw.split(',').map((part) => part.trim().split(/\s+/)[0]) : [raw];
      const kind =
        tag === 'link' && attrs.get('rel')?.split(/\s+/).includes('stylesheet')
          ? 'stylesheet'
          : hint;
      for (const value of values)
        link(value, kind, { kind: 'attribute', nodeId: doc.nodes.backendNodeId[index], property });
    }
  });
  doc.layout.nodeIndex.forEach((node, row) => {
    const nodeId = doc.nodes.backendNodeId[node];
    doc.layout.styles[row]?.forEach((token, index) => {
      for (const match of (strings[token] ?? '').matchAll(/url\((["']?)(.*?)\1\)/g)) {
        link(match[2].trim(), 'image', { kind: 'computedStyle', nodeId, property: styles[index] });
      }
    });
  });
}

export async function listPageAssets(
  tabId: number,
  devtools: BrowserDevTools,
  signal: AbortSignal,
) {
  return devtools.debuggerAction(tabId, signal, async ({ target }, active) => {
    const frame = async () =>
      (await send<FrameTree>(target, 'Page.getFrameTree', {}, active)).frameTree.frame;
    const initial = await frame();
    const pageUrl = initial.url + (initial.urlFragment ?? '');
    const observed = new Map<string, Asset>();
    let inlineSvgs: { id: string; name: string; markup: string }[] = [];
    if (initial.mimeType === 'application/pdf') {
      observed.set(pageUrl, asset(new URL(pageUrl), 'pdf', { kind: 'resource' }));
    } else {
      const [snapshot, [injection]] = await Promise.all([
        send<Snapshot>(target, 'DOMSnapshot.captureSnapshot', { computedStyles: styles }, active),
        chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'ISOLATED',
          func: () => ({
            resources: (
              performance.getEntriesByType('resource') as PerformanceResourceTiming[]
            ).map(({ name, initiatorType }) => ({ name, initiatorType })),
            svgs: Array.from(document.querySelectorAll('svg'), (svg, i) => ({
              markup: svg.outerHTML,
              name:
                svg.getAttribute('aria-label') ||
                svg.querySelector('title')?.textContent?.trim() ||
                svg.id ||
                'svg-' + (i + 1),
            })),
          }),
        }),
      ]);
      if (!injection?.result)
        throw new BrowserError('browser_page_error', 'Cannot read resources from this document.');
      for (const { name, initiatorType } of injection.result.resources) {
        const url = new URL(name);
        const source: AssetSource = { kind: 'resource', property: initiatorType };
        const existing = observed.get(url.href);
        const kind = kindOf(url, initiatorType);
        if (existing) {
          existing.sources.push(source);
          if (existing.kind === 'other') existing.kind = kind;
        } else observed.set(url.href, asset(url, kind, source));
      }
      linkSources(observed, snapshot, pageUrl);
      inlineSvgs = await Promise.all(
        injection.result.svgs.map(async (svg, i) => ({
          ...svg,
          id: await assetId(i + ':' + svg.markup),
        })),
      );
    }
    const current = await frame();
    if (
      current.id !== initial.id ||
      current.loaderId !== initial.loaderId ||
      current.url + (current.urlFragment ?? '') !== pageUrl
    )
      throw new BrowserError(
        'browser_page_error',
        'The document changed while listing page assets.',
      );
    const assets = await Promise.all(
      [...observed.values()].map(async (item) => ({ ...item, id: await assetId(item.url) })),
    );
    const byKind: Record<AssetKind, number> = {
      font: 0,
      image: 0,
      other: 0,
      pdf: 0,
      script: 0,
      stylesheet: 0,
      video: 0,
    };
    for (const item of assets) byKind[item.kind]++;
    return {
      assets,
      id: crypto.randomUUID(),
      inlineSvgs,
      pageUrl,
      summary: { byKind, inlineSvgCount: inlineSvgs.length, totalCount: assets.length },
    };
  });
}
