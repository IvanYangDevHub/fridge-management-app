// @vitest-environment jsdom
/// <reference types="vite/client" />
import { expect, test } from 'vitest';
import indexHtml from '../index.html?raw';
import manifestText from '../public/manifest.webmanifest?raw';
import styles from './styles.css?raw';
import favicon from '../public/favicon.png?inline';
import appleTouchIcon from '../public/apple-touch-icon.png?inline';
import icon192 from '../public/icon-192.png?inline';
import icon512 from '../public/icon-512.png?inline';

const pageColor = '#f4f7f1';

test('the web app manifest opens 鮮日子 standalone at / in the page color with 192 and 512 icons', () => {
  expect(JSON.parse(manifestText)).toEqual({
    id: '/',
    name: '鮮日子',
    short_name: '鮮日子',
    description: '把冰箱裡的每一份新鮮，好好記下來。',
    lang: 'zh-Hant',
    dir: 'ltr',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    theme_color: pageColor,
    background_color: pageColor,
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    ],
  });
  // The launch color is the page background, so opening the app never flashes another color.
  expect(styles).toMatch(new RegExp(`--bg:\\s*${pageColor}`));
});

test('index.html links the manifest and icons and sets the theme color and iOS standalone meta', () => {
  const head = new DOMParser().parseFromString(indexHtml, 'text/html').head;
  const meta = (name: string) => head.querySelectorAll(`meta[name="${name}"]`);
  const only = (name: string) => { expect(meta(name)).toHaveLength(1); return meta(name)[0].getAttribute('content'); };
  expect(only('referrer')).toBe('no-referrer');
  expect(only('viewport')).toBe('width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content');
  expect(only('theme-color')).toBe(pageColor);
  expect(meta('theme-color')[0].hasAttribute('media')).toBe(false);
  expect(only('mobile-web-app-capable')).toBe('yes');
  expect(only('apple-mobile-web-app-capable')).toBe('yes');
  expect(only('apple-mobile-web-app-status-bar-style')).toBe('default');
  expect(only('apple-mobile-web-app-title')).toBe('鮮日子');
  const links = [...head.querySelectorAll('link')].map((link) => ({
    rel: link.getAttribute('rel'), href: link.getAttribute('href'), sizes: link.getAttribute('sizes'), type: link.getAttribute('type'),
  }));
  expect(links).toEqual([
    { rel: 'manifest', href: '/manifest.webmanifest', sizes: null, type: null },
    { rel: 'icon', href: '/favicon.png', sizes: '64x64', type: 'image/png' },
    { rel: 'apple-touch-icon', href: '/apple-touch-icon.png', sizes: '180x180', type: null },
  ]);
  expect(head.querySelector('title')?.textContent).toBe('鮮日子 | 冰箱管理');
});

/** Reads a PNG's size, color type and chunk names from a base64 data URL. */
function png(dataUrl: string) {
  const [prefix, base64] = dataUrl.split(',');
  expect(prefix).toBe('data:image/png;base64');
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks: string[] = [];
  for (let offset = 8; offset < bytes.length; offset += 12 + view.getUint32(offset)) {
    chunks.push(String.fromCharCode(...bytes.slice(offset + 4, offset + 8)));
  }
  return { width: view.getUint32(16), height: view.getUint32(20), bitDepth: bytes[24], colorType: bytes[25], chunks, size: bytes.length };
}

test.each([
  ['favicon.png', favicon, 64, 10_000],
  ['apple-touch-icon.png', appleTouchIcon, 180, 40_000],
  ['icon-192.png', icon192, 192, 45_000],
  ['icon-512.png', icon512, 512, 250_000],
])('%s is a square, opaque 8-bit RGB PNG of the expected size', (_name, dataUrl, side, maxBytes) => {
  const image = png(dataUrl);
  expect(image.chunks[0]).toBe('IHDR');
  expect(image.chunks.at(-1)).toBe('IEND');
  expect([image.width, image.height]).toEqual([side, side]);
  // Color type 2 is RGB without alpha; a tRNS chunk would still add transparency, which iOS fills with black.
  expect(image.colorType).toBe(2);
  expect(image.bitDepth).toBe(8);
  expect(image.chunks).not.toContain('tRNS');
  expect(image.size).toBeLessThanOrEqual(maxBytes);
});

/** The bodies of every `@media (<media>)` block. */
function mediaBlocks(media: string) {
  const blocks: string[] = [];
  const header = `@media (${media}) {`;
  for (let start = styles.indexOf(header); start >= 0; start = styles.indexOf(header, start + 1)) {
    let depth = 1;
    let end = start + header.length;
    for (; depth; end++) depth += styles[end] === '{' ? 1 : styles[end] === '}' ? -1 : 0;
    blocks.push(styles.slice(start + header.length, end - 1));
  }
  return blocks.join('\n');
}

/** The declarations of the first rule whose selector list is exactly `selector`, optionally inside a given @media. */
function rule(selector: string, media?: string) {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scope = media ? mediaBlocks(media) : styles;
  const match = new RegExp(`(?:^|[{}\\n])\\s*${escape(selector)}\\s*\\{([^}]*)\\}`).exec(scope);
  expect(match, selector).not.toBeNull();
  return match![1].replace(/\s+/g, ' ').trim();
}
const declaration = (selector: string, property: string, media?: string) =>
  new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]*)`).exec(rule(selector, media))?.[1].trim();

test('the safe-area insets are named once, falling back to 0', () => {
  for (const [name, side] of [['sat', 'top'], ['sar', 'right'], ['sab', 'bottom'], ['sal', 'left']]) {
    expect(styles).toContain(`--${name}: env(safe-area-inset-${side}, 0px);`);
  }
});

test.each([
  ['.topbar', 'padding', 'var(--sat) max(var(--s4), var(--sar)) 0 max(var(--s4), var(--sal))'],
  ['.skip-link:focus', 'top', 'calc(env(safe-area-inset-top) + var(--s2))'],
  ['.main', 'padding', 'var(--s2) max(var(--s4), var(--sar)) calc(var(--tabbar-h) + var(--sab) + var(--s5)) max(var(--s4), var(--sal))'],
  ['.main.has-fab', 'padding-bottom', 'calc(var(--tabbar-h) + var(--sab) + var(--fab) + var(--s6))'],
  ['.tabbar', 'height', 'calc(var(--tabbar-h) + env(safe-area-inset-bottom))'],
  ['.tabbar', 'padding-bottom', 'env(safe-area-inset-bottom)'],
  ['.tabbar', 'padding-left', 'var(--sal)'],
  ['.tabbar', 'padding-right', 'var(--sar)'],
  ['.tabbar', 'background', 'var(--surface)'],
  ['.fab', 'right', 'calc(var(--s4) + var(--sar))'],
  ['.fab', 'bottom', 'calc(var(--tabbar-h) + env(safe-area-inset-bottom) + var(--s4))'],
  ['.toast', 'inset', 'auto calc(var(--s4) + var(--sar)) calc(var(--tabbar-h) + var(--sab) + var(--s3)) calc(var(--s4) + var(--sal))'],
  ['.conflict-notice', 'inset', 'calc(var(--sat) + var(--s3)) calc(var(--s3) + var(--sar)) auto calc(var(--s3) + var(--sal))'],
  ['.inventory-tools', 'top', 'var(--sat)'],
  ['.inventory-tools', 'margin', 'calc(-1 * var(--s2)) calc(-1 * var(--s4)) var(--s3)'],
  ['.inventory-tools', 'padding', 'var(--s2) var(--s4)'],
  ['.sheet-head', 'padding', '0 max(var(--s4), var(--sar)) 0 max(var(--s4), var(--sal))'],
  ['.sheet-body', 'padding', 'var(--s4) max(var(--s4), var(--sar)) var(--s4) max(var(--s4), var(--sal))'],
  ['.sheet-form > .sheet-body', 'padding', 'var(--s3) max(var(--s4), var(--sar)) var(--s3) max(var(--s4), var(--sal))'],
  ['.sheet-foot', 'padding', 'var(--s3) max(var(--s4), var(--sar)) calc(var(--s3) + var(--sheet-safe-bottom, env(safe-area-inset-bottom))) max(var(--s4), var(--sal))'],
  ['.sheet-form > .sheet-foot', 'padding-block', 'var(--s2) calc(var(--s2) + var(--sheet-safe-bottom, env(safe-area-inset-bottom)))'],
  ['.sheet.keyboard-open', '--sheet-safe-bottom', '0px'],
  ['.app-shell', 'width', 'min(100% - 32px - var(--sal) - var(--sar), 640px)'],
  ['.app-shell', 'padding', 'calc(env(safe-area-inset-top) + 42px) 0 calc(70px + var(--sab))'],
])('%s keeps %s clear of the safe area', (selector, property, value) => {
  expect(declaration(selector, property)).toBe(value);
});

test('phone sheets stop below the status bar, with or without the keyboard, and are unchanged without a top safe area', () => {
  const belowStatusBar = 'calc(100dvh - var(--sat) - min(var(--s2), var(--sat)))';
  expect(declaration('.sheet, .sheet-frame, .sheet-form', 'max-height', 'max-width: 959px')).toBe(`min(92dvh, ${belowStatusBar})`);
  expect(declaration('.sheet.keyboard-open, .sheet.keyboard-open .sheet-frame, .sheet.keyboard-open .sheet-form', 'max-height', 'max-width: 959px'))
    .toBe(`min(var(--keyboard-max-height), ${belowStatusBar})`);
  // The phone rules come after the base ones, so they win at the same specificity.
  expect(styles.indexOf('min(92dvh,')).toBeGreaterThan(styles.indexOf('max-height: var(--keyboard-max-height); }'));
  expect(declaration('.sheet-frame, .sheet-form', 'max-height', 'min-width: 960px')).toBe('100dvh');
});

test('on phones a page-colored strip covers the status bar for content scrolling under it', () => {
  const strip = rule('.shell::before', 'max-width: 959px');
  expect(strip).toContain("content: ''");
  expect(strip).toContain('position: fixed');
  expect(strip).toContain('inset: 0 0 auto');
  expect(strip).toContain('height: var(--sat)');
  expect(strip).toContain('background: var(--bg)');
  // Above the sticky inventory tools (z-index 10), below the tab bar, "+", menus, sheets and notices.
  expect(Number(/z-index:\s*(\d+)/.exec(strip)![1])).toBeGreaterThan(Number(declaration('.inventory-tools', 'z-index')));
  expect(Number(/z-index:\s*(\d+)/.exec(strip)![1])).toBeLessThan(Number(declaration('.tabbar', 'z-index')));
});

test('the service worker precaches only the app shell, keeps the #37 manifest and never answers API calls', async () => {
  const { default: config } = await import('../vite.config.ts?raw');
  // vite-plugin-pwa: an update waits for "更新"; the app registers the worker itself and owns the update prompt.
  expect(config).toMatch(/registerType:\s*'prompt'/);
  expect(config).toMatch(/injectRegister:\s*false/);
  // public/manifest.webmanifest stays the only manifest (no generated one, no second <link>).
  expect(config).toMatch(/manifest:\s*false/);
  expect(config).toMatch(/globPatterns:\s*\['\*\*\/\*\.\{html,js,css,webmanifest,png\}'\]/);
  expect(config).toMatch(/runtimeCaching:\s*\[\]/);
  expect(config).toMatch(/navigateFallbackDenylist:\s*\[\/\^\\\/api\\\//);
  // Workbox checks pathname + search for navigation requests.
  const rules = /navigateFallbackDenylist:\s*\[([^\]]+)\]/.exec(config)![1]
    .split(',').map((literal) => new RegExp(literal.trim().slice(1, -1)));
  const excluded = (path: string) => rules.some((rule) => rule.test(path));
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server',
    '/oauth/register', '/oauth/token', '/oauth/revoke']) {
    expect(config).toContain(`'${path}': 'http://localhost:3000'`);
    for (const suffix of ['', '?a=b', '/mcp']) expect(excluded(path + suffix)).toBe(true);
  }
  expect(excluded('/.well-known/openid-configuration')).toBe(true);
  expect(excluded('/oauth/authorize?state=abc')).toBe(false);
  const mcp = /^\/mcp(\/|\?|$)/;
  expect(config).toContain(mcp.toString());
  expect('/mcp').toMatch(mcp);
  expect('/mcp?session=123').toMatch(mcp);
  expect('/mcp/x').toMatch(mcp);
  expect('/mcp/x?y=1').toMatch(mcp);
  expect('/mcpfoo').not.toMatch(mcp);
  expect(config).not.toMatch(/googleapis|accounts\.google|gsi/);
});

test('the offline bar and the update prompt sit between the existing layers (§0)', () => {
  const z = (selector: string, media?: string) => Number(declaration(selector, 'z-index', media));
  expect(z('.offline-bar')).toBe(12);
  expect(z('.offline-bar')).toBeGreaterThan(11);
  expect(z('.offline-bar')).toBeLessThan(z('.tabbar'));
  expect(z('.update-prompt')).toBe(22);
  expect(z('.update-prompt')).toBeGreaterThan(z('.fab'));
  expect(z('.update-prompt')).toBeLessThan(z('.more-menu'));
  expect(z('.update-prompt')).toBeLessThan(z('.toast'));
  expect(declaration('.offline-bar', 'top')).toBe('var(--sat)');
  expect(declaration('.offline-bar', 'padding')).toBe('10px max(var(--s4), var(--sar)) 10px max(var(--s4), var(--sal))');
  expect(declaration('.update-prompt', 'left')).toBe('calc(var(--s4) + var(--sal))');
  expect(declaration('.update-prompt', 'right')).toBe('calc(var(--s4) + var(--sar))');
  expect(declaration('.update-prompt', 'bottom')).toBe('calc(var(--tabbar-h) + var(--sab) + var(--s3) + var(--toast-h) + var(--float-gap))');
  expect(declaration('.shell.update-visible .fab', 'bottom', 'max-width: 959px'))
    .toBe('calc(var(--tabbar-h) + var(--sab) + var(--s4) + var(--toast-h) + var(--float-gap) + var(--update-h) + var(--s3))');
  expect(declaration('.shell.offline-visible .inventory-tools', 'top')).toBe('calc(var(--sat) + var(--offline-h))');
  // Short landscape phones: the bar scrolls away so the tools and the moved "+" never overlap.
  expect(declaration('.offline-bar', 'position', 'max-width: 959px) and (max-height: 480px')).toBe('relative');
  expect(declaration('.shell.offline-visible .inventory-tools', 'top', 'max-width: 959px) and (max-height: 480px')).toBe('var(--sat)');
  // Narrow phones with the update prompt shown: the bar scrolls away too, so the raised "+" never covers the filter chips.
  expect(declaration('.shell.update-visible .offline-bar', 'position', 'max-width: 359px')).toBe('relative');
  expect(declaration('.shell.update-visible .offline-bar', 'top', 'max-width: 359px')).toBe('auto');
  expect(declaration('.shell.offline-visible.update-visible .inventory-tools', 'top', 'max-width: 359px')).toBe('var(--sat)');
});

test('offline-locked controls stay readable: neutral gray at full opacity, not the faded disabled look', () => {
  const locked = rule(':is(.shell, .sheet) :is(.btn, .icon-btn, .use-option, .fab)[aria-disabled="true"]');
  expect(locked).toContain('opacity: 1');
  expect(locked).toContain('color: var(--text-muted)');
  expect(locked).toContain('background: var(--surface-2)');
  expect(rule('.check.is-locked input')).toContain('opacity: 1');
  expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\.offline-bar \.spinner, \.offline-empty \.spinner \{ animation: none; \}/);
});
