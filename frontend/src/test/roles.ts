/**
 * Role queries that stay fast on a loaded machine (#80, #83, #85).
 *
 * Testing Library's `getByRole(role, { name })` computes the accessible name of every element with that role in the
 * container, and checks each one for being hidden. In jsdom both need computed styles, which every DOM change drops,
 * for each candidate and everything inside it: tens to hundreds of milliseconds per query on a busy page, several
 * times that while other test files run alongside. `findByRole` runs that query again on every DOM change and every
 * 50 ms, so it also slips into the gaps React leaves while it renders and slows the render it waits for past the
 * 1 s limit of `findBy`.
 *
 * `getRole` and `findRole` take the same arguments and claim the same thing, but find the element the cheap way first:
 * elements that can have the role (by tag or `role` attribute) whose name, read straight from the DOM without styles
 * (`aria-labelledby`, `aria-label`, `<label>`, `alt`, `value`, `title` or the text inside), is the one asked for.
 * Only the element found is then checked the expensive way, with the same rules Testing Library applies to each match:
 * it has the role (`toHaveRole`), the accessible name (`toHaveAccessibleName`), is not hidden from assistive technology
 * (`isInaccessible`), and has the `level`, `pressed` or `checked` asked for. So what a test says about roles and names
 * is still asserted; a name the DOM read gets wrong makes the query fail, never pass.
 *
 * Use them for an element a test expects to be there. Claims that something is absent (`queryByRole(...)).toBeNull()`)
 * and counts (`getAllByRole`) stay with Testing Library's queries, which look at every element.
 */
import { getConfig, isInaccessible, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { expect } from 'vitest';

type NameMatcher = string | RegExp;
export type RoleOptions = { name?: NameMatcher; level?: number; pressed?: boolean; checked?: boolean };

/** Tags with an implicit role; anything else needs a `role` attribute. Too wide is fine: `toHaveRole` has the last word. */
const implicit: Record<string, string> = {
  alert: '', alertdialog: '', status: 'output', dialog: 'dialog',
  button: 'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"]',
  link: 'a[href], area[href]',
  heading: 'h1, h2, h3, h4, h5, h6',
  checkbox: 'input[type="checkbox"]',
  radio: 'input[type="radio"]',
  textbox: 'input:not([type]), input[type="text"], input[type="email"], input[type="tel"], input[type="url"], textarea',
  searchbox: 'input[type="search"]',
  spinbutton: 'input[type="number"]',
  slider: 'input[type="range"]',
  combobox: 'select, input[list]',
  listbox: 'select, datalist',
  option: 'option',
  list: 'ul, ol, menu',
  listitem: 'li',
  navigation: 'nav',
  main: 'main',
  contentinfo: 'footer',
  banner: 'header',
  region: 'section',
  form: 'form',
  group: 'fieldset, details, optgroup',
  table: 'table',
  row: 'tr',
  cell: 'td',
  columnheader: 'th',
  rowheader: 'th',
  img: 'img, svg',
  article: 'article',
  complementary: 'aside',
  progressbar: 'progress',
  separator: 'hr',
};

const blocks = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN',
  'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TR', 'TD', 'TH', 'UL']);
const skipped = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);

/** The text inside, as a name from content reads it, minus what is plainly hidden by markup. */
function text(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (!(node instanceof Element) || skipped.has(node.tagName)) return '';
  if (node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('hidden')) return '';
  if (node instanceof HTMLElement && node.style.display === 'none') return '';
  let inner: string;
  if (node instanceof HTMLImageElement) inner = node.alt;
  else if (node.hasAttribute('aria-label') && node.getAttribute('aria-label')!.trim()) inner = node.getAttribute('aria-label')!;
  else if (node instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(node.type)) inner = node.value;
  else inner = [...node.childNodes].map(text).join('');
  return blocks.has(node.tagName) ? ` ${inner} ` : inner;
}
const squash = (value: string) => value.replace(/\s+/g, ' ').trim();

/** Roles whose name may come from the text inside (the list dom-accessibility-api follows). */
const fromContent = new Set(['button', 'cell', 'checkbox', 'columnheader', 'gridcell', 'heading', 'label', 'legend', 'link',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'row', 'rowheader', 'switch', 'tab', 'tooltip', 'treeitem']);

/** The element's name for `role` read from the DOM alone; `toHaveAccessibleName` checks it afterwards. */
function domName(element: Element, role: string): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = labelledBy.split(/\s+/).map((id) => element.ownerDocument.getElementById(id)).filter(Boolean) as Element[];
    if (parts.length) return squash(parts.map((part) => [...part.childNodes].map(text).join('')).join(' '));
  }
  const label = element.getAttribute('aria-label');
  if (label?.trim()) return squash(label);
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    const labels = [...(element.labels ?? [])];
    if (labels.length) return squash(labels.map((entry) => text(entry)).join(' '));
    if (element instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(element.type)) return squash(element.value);
    if (element instanceof HTMLInputElement && element.type === 'image') return squash(element.alt);
    return squash(element.title || element.getAttribute('placeholder') || '');
  }
  if (element instanceof HTMLImageElement) return squash(element.alt || element.title);
  if (element instanceof HTMLFieldSetElement) {
    const legend = element.querySelector(':scope > legend');
    if (legend) return squash(text(legend));
  }
  if (element instanceof HTMLTableElement && element.caption) return squash(text(element.caption));
  const content = fromContent.has(role) ? squash([...element.childNodes].map(text).join('')) : '';
  return content || squash(element.getAttribute('title') ?? '');
}

const matches = (name: string, matcher: NameMatcher) => (typeof matcher === 'string' ? name === matcher : matcher.test(name));
const levelOf = (element: Element) => Number(element.getAttribute('aria-level') ?? /^H([1-6])$/.exec(element.tagName)?.[1]);
const checkedOf = (element: Element) =>
  (element instanceof HTMLInputElement ? element.checked : element.getAttribute('aria-checked') === 'true');
const describe = (role: string, options: RoleOptions) =>
  `role="${role}"${Object.entries(options).map(([key, value]) => ` and ${key} "${value}"`).join('')}`;

function candidates(role: string, options: RoleOptions, container: ParentNode): HTMLElement[] {
  const selector = [implicit[role], `[role~="${role}"]`].filter(Boolean).join(', ');
  return [...container.querySelectorAll<HTMLElement>(selector)].filter((element) =>
    (options.level === undefined || levelOf(element) === options.level)
    && (options.pressed === undefined || element.getAttribute('aria-pressed') === String(options.pressed))
    && (options.checked === undefined || checkedOf(element) === options.checked)
    && (options.name === undefined || matches(domName(element, role), options.name)));
}

/** The checks Testing Library applies to each match of `getByRole`, applied to the one element found. */
function assertRole(element: HTMLElement, role: string, options: RoleOptions) {
  expect(element).toHaveRole(role);
  if (options.name !== undefined) expect(element).toHaveAccessibleName(options.name);
  expect(isInaccessible(element), `${describe(role, options)} is hidden from assistive technology`).toBe(false);
  if (options.level !== undefined) expect(levelOf(element), `level of ${describe(role, options)}`).toBe(options.level);
  if (options.pressed !== undefined) expect(element).toHaveAttribute('aria-pressed', String(options.pressed));
  if (options.checked !== undefined) expect(checkedOf(element), `checked of ${describe(role, options)}`).toBe(options.checked);
}

/** Like `getByRole(role, options)` within `container` (the whole page by default), found without computing styles. */
export function getRole(role: string, options: RoleOptions = {}, container: Element = document.body): HTMLElement {
  const found = candidates(role, options, container).filter((element) => !isInaccessible(element));
  if (found.length !== 1) {
    throw getConfig().getElementError(found.length
      ? `Found ${found.length} elements with ${describe(role, options)}`
      : `Unable to find ${describe(role, options)}`, container);
  }
  assertRole(found[0], role, options);
  return found[0];
}

/** Like `findByRole(role, options)`: waits (as long as `findBy` does) for `getRole`, which costs little to repeat. */
export function findRole(role: string, options: RoleOptions = {}, container: Element = document.body) {
  return waitFor(() => getRole(role, options, container), { container: container as HTMLElement });
}
