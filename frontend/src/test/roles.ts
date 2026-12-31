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
 * `getRole` and `findRole` take the same arguments and give the same answer, because the answer comes from Testing
 * Library: they run its own `queryAllByRole(role, options)`, which decides the role, the accessible name, `level`,
 * `checked`, `pressed`, the other states and whether an element is hidden. The only thing added is a cheap pre-filter
 * in front of it. Testing Library looks for elements through `container.querySelectorAll(<its role selector>)`; the
 * container it is given here answers that with the container's own elements, minus those that cannot have the name
 * asked for because a character the name needs appears nowhere the name can be built from. Such an element would be
 * dropped by Testing Library's name check anyway, so leaving it out changes no result, only skips computing its name.
 * Whenever that cannot be told without the name algorithm (no name asked for, a function or a regular expression
 * that is not plain text, CSS pseudo-elements that can add text, an `aria-labelledby` or `aria-owns` id that names no
 * element), or the answer could depend on the elements left out or on text outside the light DOM (a sticky or global
 * regular expression, a shadow tree, a container that is not in the document), nothing is left out.
 *
 * Use them for an element a test expects to be there. Claims that something is absent (`queryByRole(...)).toBeNull()`)
 * and counts (`getAllByRole`) can use them too, but read more plainly with Testing Library's own queries.
 */
import { type ByRoleOptions, getConfig, queryAllByRole, waitFor } from '@testing-library/react';

export type RoleOptions = ByRoleOptions;
type NameMatcher = ByRoleOptions['name'];

/**
 * Names dom-accessibility-api gives on its own (`<input type="submit">`, `"reset"`, `"image"` without a value or alt),
 * which appear nowhere in the DOM.
 */
const builtInNames = ['Submit', 'Reset', 'Submit Query'];

/**
 * Every string the accessible name of `element` can be built from: the text and attribute values inside it, the
 * value of form controls, and the same for whatever `aria-labelledby`, `aria-owns` or a `<label>` brings in, plus the
 * names dom-accessibility-api makes up. Styles only take text away (hidden parts) or add spaces between blocks, so
 * every character of the name is in here (pseudo-element content aside, see `couldMatch`).
 *
 * `undefined` when an id in `aria-labelledby` or `aria-owns` names no element: whatever it was meant to bring in is
 * not known here, so nothing can be ruled out (Codex review 4, P3). The ids are split on single spaces, as
 * dom-accessibility-api splits them, so an id it would look up and not find is never missed here either.
 */
function nameSources(element: Element): string | undefined {
  const parts = [...builtInNames];
  const seen = new Set<Element>();
  let unresolved = false;
  const visit = (root: Element) => {
    if (seen.has(root)) return;
    seen.add(root);
    parts.push(root.textContent!); // never null on an element
    for (const node of [root, ...root.querySelectorAll('*')]) {
      for (const attribute of node.attributes) parts.push(attribute.value);
      if ('value' in node && typeof node.value === 'string') parts.push(node.value);
      for (const ref of ['aria-labelledby', 'aria-owns']) {
        for (const id of (node.getAttribute(ref) ?? '').split(' ').filter(Boolean)) {
          const target = node.ownerDocument.getElementById(id);
          if (target) visit(target);
          else unresolved = true;
        }
      }
      const labels = (node as Partial<HTMLInputElement>).labels;
      if (labels) for (const label of labels) visit(label);
    }
  };
  visit(element);
  return unresolved ? undefined : parts.join(' ');
}

/**
 * Literal text a match of `matcher` must contain, one string per alternative (`^` and `$` at either end of one add no
 * text); `undefined` when that cannot be told (a function, or a regular expression that is not plain text).
 */
function literals(matcher: NameMatcher): string[] | undefined {
  if (typeof matcher === 'string') return [matcher];
  if (!(matcher instanceof RegExp) || matcher.flags.replace(/[gyd]/g, '')) return undefined;
  const alternatives = matcher.source.split('|').map((alternative) => alternative.replace(/^\^/, '').replace(/\$$/, ''));
  return alternatives.every((alternative) => !/[\\^$.*+?()[\]{}]/.test(alternative)) ? alternatives : undefined;
}

/**
 * False only when the accessible name of `element` certainly does not match `needed`: every alternative needs a
 * character (other than white space, which the name algorithm adds and squashes) that appears nowhere the name can
 * come from. Anything else is left for Testing Library to decide.
 */
function couldMatch(sources: string, needed: string[]): boolean {
  const characters = new Set(sources);
  return needed.some((literal) => [...literal].every((character) => /\s/.test(character) || characters.has(character)));
}

/**
 * A sticky or global regular expression carries `lastIndex` from one candidate to the next (Testing Library resets it
 * only for a global one, only after a match), so whether one element matches can depend on the elements tried before
 * it (Codex review 3, P3 1). Leaving any out could change the answer.
 */
const keepsState = (name: NameMatcher) => name instanceof RegExp && (name.sticky || name.global);

/**
 * Inside a shadow tree, or with one below, a name can come from where `nameSources` does not look (the nodes
 * assigned to a `<slot>`, Codex review 3, P3 2), so nothing is left out.
 */
const touchesShadowTree = (container: Element) => container.getRootNode() instanceof ShadowRoot
  || container.shadowRoot !== null || [...container.querySelectorAll('*')].some((element) => element.shadowRoot);

/**
 * Outside the document (a detached element, or one in a `DocumentFragment` or a shadow tree), ids are looked up in
 * the container's own tree, where `ownerDocument.getElementById` does not look, and `<label>`s are found
 * differently, so `nameSources` could miss where a name comes from (Codex review 4, P3): nothing is left out.
 */
const outsideDocument = (container: Element) =>
  !container.isConnected || container.getRootNode() !== container.ownerDocument;

/**
 * `container`, as Testing Library's queries see it, with the elements that cannot have the name asked for taken out.
 * Testing Library still applies its own role selector, and every check after it, to what is left. An element is only
 * left out when it certainly cannot have the name; whenever that cannot be told for some element Testing Library
 * would look at, it gets every element the container itself gives.
 */
export function narrowed(container: Element, name: NameMatcher): Element {
  if (keepsState(name) || touchesShadowTree(container) || outsideDocument(container)) return container;
  const needed = name === undefined || getConfig().computedStyleSupportsPseudoElements ? undefined : literals(name);
  if (!needed) return container; // nothing can be ruled out without computing names
  const elements = (selector: string) => {
    const candidates = [...container.querySelectorAll(selector)];
    const sources = candidates.map(nameSources);
    if (sources.includes(undefined)) return candidates; // an id names no element: leave every candidate in
    return candidates.filter((_, index) => couldMatch(sources[index]!, needed));
  };
  return {
    querySelector: (selector: string) => elements(selector)[0] ?? null,
    querySelectorAll: elements,
  } as unknown as Element;
}

const describe = (role: string, options: RoleOptions) =>
  `role="${role}"${Object.entries(options).map(([key, value]) => ` and ${key} "${value}"`).join('')}`;

/** Like `getByRole(role, options)` within `container` (the whole page by default), decided by Testing Library. */
export function getRole(role: string, options: RoleOptions = {}, container: Element = document.body): HTMLElement {
  const found = queryAllByRole(narrowed(container, options.name) as HTMLElement, role, options);
  if (found.length !== 1) {
    throw getConfig().getElementError(found.length
      ? `Found ${found.length} elements with ${describe(role, options)}`
      : `Unable to find ${describe(role, options)}`, container);
  }
  return found[0];
}

/** Like `findByRole(role, options)`: waits (as long as `findBy` does) for `getRole`, which costs little to repeat. */
export function findRole(role: string, options: RoleOptions = {}, container: Element = document.body) {
  return waitFor(() => getRole(role, options, container), { container: container as HTMLElement });
}
