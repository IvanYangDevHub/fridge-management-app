// @vitest-environment jsdom
// Tests for the cheap role queries in ./roles. They claim to give the answer Testing Library's `getByRole` gives,
// because Testing Library decides it; the only addition is a pre-filter that leaves out elements that cannot have
// the name. So every case is checked against `getByRole` itself: same element found, or both fail.
import { afterEach, describe, expect, it } from 'vitest';
import { configure, getConfig, queryAllByRole, screen, within } from '@testing-library/react';
import { findRole, getRole, narrowed, type RoleOptions } from './roles';

function page(html: string) {
  document.body.innerHTML = html;
}

/** `getRole` and `getByRole` both find the same single element, or both fail. */
function agrees(role: string, options: RoleOptions = {}) {
  const expected = screen.queryAllByRole(role, options);
  if (expected.length === 1) {
    const found = getRole(role, options);
    expect(found).toBe(expected[0]);
    return found;
  }
  expect(() => getRole(role, options)).toThrow(expected.length ? `Found ${expected.length} elements` : 'Unable to find');
  return undefined;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('names, decided by Testing Library', () => {
  it('aria-labelledby, aria-label and content', () => {
    page('<span id="a">Fresh</span><span id="b">milk</span><button aria-labelledby="a missing b">x</button>'
      + '<button aria-label="Delete">y</button><button aria-label="  ">Keep</button>');
    expect(agrees('button', { name: 'Fresh milk' })!.textContent).toBe('x');
    agrees('button', { name: 'Delete' });
    agrees('button', { name: 'Keep' });
    agrees('button', { name: 'y' });
  });

  it('form controls named by <label>, value, alt or title', () => {
    page('<label for="qty">Quantity</label><input id="qty" type="number">'
      + '<label>Note <textarea></textarea></label><input type="submit" value="Send">'
      + '<input type="image" alt="Go" src="x.png"><input type="text" title="Item"><input type="email" placeholder="Email">');
    agrees('spinbutton', { name: 'Quantity' });
    agrees('textbox', { name: 'Note' });
    agrees('button', { name: 'Send' });
    agrees('button', { name: 'Go' });
    agrees('textbox', { name: 'Item' });
    agrees('textbox', { name: 'Email' });
  });

  it('names dom-accessibility-api makes up count, so duplicates are found (Codex review 2, P2 1)', () => {
    page('<form><input type="image" src="a.png"><input type="image" src="b.png"><input type="submit"><input type="reset"></form>');
    expect(screen.getAllByRole('button', { name: 'Submit Query' })).toHaveLength(2);
    expect(() => getRole('button', { name: 'Submit Query' })).toThrow(/Found 2 elements/);
    agrees('button', { name: 'Submit' });
    agrees('button', { name: 'Reset' });
  });

  it('hidden parts, blocks and aria-owns are left to the name algorithm', () => {
    page('<button><span style="display:none">x</span>Ok</button><button><div>Use</div><div>soon</div></button>'
      + '<div role="button" aria-owns="o">Open</div><span id="o">ed</span>');
    agrees('button', { name: 'Ok' });
    agrees('button', { name: 'Use soon' });
    agrees('button', { name: 'Opened' });
  });

  it('several elements with the name fail, as getByRole does', () => {
    page('<button>Save</button><button>Save</button>');
    expect(() => getRole('button', { name: 'Save' })).toThrow(/Found 2 elements with role="button" and name "Save"/);
  });
});

describe('role and states, decided by Testing Library', () => {
  it('a role attribute gives the role in its first token only', () => {
    page('<div role="switch checkbox" aria-checked="true">Wifi</div><input type="checkbox" role="switch" aria-label="Bt">');
    agrees('switch', { name: 'Wifi', checked: true });
    agrees('checkbox');
    agrees('checkbox', { queryFallbacks: true });
  });

  it('implicit roles Testing Library tells apart: select and select multiple (Codex review 2, P2 3)', () => {
    page('<select><option>g</option></select><select multiple><option>kg</option></select>');
    expect(agrees('combobox')).toBe(document.querySelector('select:not([multiple])'));
    expect(agrees('listbox')).toBe(document.querySelector('select[multiple]'));
  });

  it('checked is unknown for missing or mixed aria-checked and an indeterminate checkbox (Codex review 2, P2 2)', () => {
    page('<div role="checkbox">A</div><div role="checkbox" aria-checked="mixed">B</div>'
      + '<input type="checkbox" aria-label="C" id="c"><input type="checkbox" aria-label="D">');
    (document.getElementById('c') as HTMLInputElement).indeterminate = true;
    expect(agrees('checkbox', { checked: false })!.getAttribute('aria-label')).toBe('D');
    agrees('checkbox', { name: 'A', checked: false });
    agrees('checkbox', { name: 'B', checked: false });
    agrees('checkbox', { name: 'C', checked: false });
  });

  it('level and pressed', () => {
    page('<h2>Fridge</h2><h3>Freezer</h3><div role="heading" aria-level="4">Pantry</div>'
      + '<button aria-pressed="true">On</button><button aria-pressed="mixed">Half</button><button>Off</button>');
    agrees('heading', { level: 2 });
    agrees('heading', { name: 'Freezer', level: 3 });
    agrees('heading', { level: 4 });
    agrees('button', { pressed: true });
    agrees('button', { name: 'Half', pressed: false });
  });

  it('skips elements hidden from assistive technology', () => {
    page('<div hidden><button>Save</button></div><button>Save</button><div aria-hidden="true"><button>Only</button></div>');
    expect(agrees('button', { name: 'Save' })!.parentElement).toBe(document.body);
    agrees('button', { name: 'Only' });
    agrees('button', { name: 'Only', hidden: true });
  });
});

describe('name matchers and the pre-filter', () => {
  it('plain text and plain regular expressions rule out elements by their characters', () => {
    page('<button>Add milk</button><button title="t" value="v">Remove</button><button>Yes</button>');
    const global = /milk/g;
    agrees('button', { name: /^Add/ });
    agrees('button', { name: /^Yes$|^Maybe$/ });
    expect(getRole('button', { name: global })).toBe(getRole('button', { name: global }));
  });

  it('flags, special characters and functions rule nothing out', () => {
    page('<button>Milk</button><button>Bread</button>');
    agrees('button', { name: /milk/i });
    agrees('button', { name: /Br.ad/ });
    agrees('button', { name: (name) => name.startsWith('Br') });
  });

  it('name sources follow aria-labelledby, aria-owns and labels, once each', () => {
    page('<ul><li value="3" aria-labelledby="l l" aria-owns="l">x</li></ul><span id="l">Label</span>'
      + '<label for="c">Cheese</label><input id="c" type="checkbox"><input id="d" type="checkbox" aria-labelledby="c">');
    agrees('listitem', { name: 'Label' });
    agrees('checkbox', { name: 'Cheese' });
  });

  it('with pseudo-element styles, CSS content could add any text, so nothing is ruled out', () => {
    const before = getConfig().computedStyleSupportsPseudoElements;
    configure({ computedStyleSupportsPseudoElements: true });
    try {
      page('<button>Milk</button><button>Bread</button>');
      agrees('button', { name: 'Milk' });
    } finally {
      configure({ computedStyleSupportsPseudoElements: before });
    }
  });

  it('the narrowed container leaves out exactly the elements that cannot have the name', () => {
    page('<button>Save</button><button>Cancel</button>');
    const container = narrowed(document.body, 'Save');
    expect([...container.querySelectorAll('button')].map((element) => element.textContent)).toEqual(['Save']);
    expect(container.querySelector('button')!.textContent).toBe('Save');
    expect(narrowed(document.body, 'Nothing').querySelector('button')).toBeNull();
    expect(narrowed(document.body, undefined)).toBe(document.body);
  });
});

describe('what the pre-filter leaves to Testing Library whole (Codex review 3)', () => {
  // Each regular expression is new for each query: a sticky one keeps lastIndex, so reusing it would compare
  // queries that start from different states.
  it('a sticky regular expression: buttons X, A, X and /X/y give what getByRole gives (P3 1)', () => {
    page('<button>X</button><button>A</button><button>X</button>');
    const expected = screen.queryAllByRole('button', { name: /X/y });
    expect(expected).toHaveLength(2);
    expect(() => getRole('button', { name: /X/y })).toThrow(/Found 2 elements/);
    expect(() => screen.getByRole('button', { name: /X/y })).toThrow(/multiple elements/);
    const sticky = /X/y;
    expect(narrowed(document.body, sticky)).toBe(document.body);
  });

  it('a global regular expression is passed through unfiltered and gives what getByRole gives', () => {
    page('<button>X</button><button>A</button><button>Y</button>');
    expect(narrowed(document.body, /X/g)).toBe(document.body);
    expect(getRole('button', { name: /A/g })).toBe(screen.getByRole('button', { name: /A/g }));
    expect(() => getRole('button', { name: /X|Y/g })).toThrow(/Found 2 elements/);
    expect(screen.queryAllByRole('button', { name: /X|Y/g })).toHaveLength(2);
  });

  it('a button in a shadow tree named by a <slot> from assigned light-DOM nodes gives what getByRole gives (P3 2)', () => {
    page('<div id="host">XYZ</div>');
    const host = document.getElementById('host')!;
    host.attachShadow({ mode: 'open' }).innerHTML = '<section><button><slot></slot></button></section>';
    const section = host.shadowRoot!.firstElementChild!;
    const expected = within(section as HTMLElement).getByRole('button', { name: 'XYZ' });
    expect(getRole('button', { name: 'XYZ' }, section)).toBe(expected);
    expect(narrowed(section, 'XYZ')).toBe(section);
  });

  it('a container that is, or holds, a shadow host is passed through unfiltered', () => {
    page('<section id="s"><button>Save</button><div id="host">Load</div></section>');
    const host = document.getElementById('host')!;
    host.attachShadow({ mode: 'open' }).innerHTML = '<button><slot></slot></button>';
    const section = document.getElementById('s')!;
    expect(narrowed(section, 'Save')).toBe(section);
    expect(narrowed(host, 'Load')).toBe(host);
    expect(getRole('button', { name: 'Save' }, section)).toBe(within(section).getByRole('button', { name: 'Save' }));
    expect(() => getRole('button', { name: 'Load' }, section)).toThrow(/Unable to find/);
    expect(within(section).queryAllByRole('button', { name: 'Load' })).toHaveLength(0);
  });
});

describe('what the pre-filter cannot tell, left to Testing Library whole (Codex review 4, P3)', () => {
  /** `<span id="x">XYZ</span><button aria-labelledby="x"></button>` in a DocumentFragment, inside a <div>. */
  function fragment() {
    const content = document.createDocumentFragment();
    const div = document.createElement('div');
    div.innerHTML = '<span id="x">XYZ</span><button aria-labelledby="x"></button><button>Other</button>';
    content.append(div);
    return { content, div };
  }

  it('a container in a detached DocumentFragment, button named by aria-labelledby: XYZ is found as getByRole finds it', () => {
    const { div } = fragment();
    expect(div.isConnected).toBe(false);
    const expected = within(div).getByRole('button', { name: 'XYZ' });
    expect(expected.getAttribute('aria-labelledby')).toBe('x');
    expect(getRole('button', { name: 'XYZ' }, div)).toBe(expected);
    expect(narrowed(div, 'XYZ')).toBe(div);
    expect(within(div).queryAllByRole('button', { name: /^XYZ$/ })).toEqual([expected]);
    expect(getRole('button', { name: /^XYZ$/ }, div)).toBe(expected);
    expect(() => getRole('button', { name: 'Gone' }, div)).toThrow(/Unable to find/);
    expect(within(div).queryAllByRole('button', { name: 'Gone' })).toHaveLength(0);
  });

  it('the DocumentFragment itself as the container gives what queryAllByRole gives', () => {
    const { content } = fragment();
    const container = content as unknown as HTMLElement;
    const expected = queryAllByRole(container, 'button', { name: 'XYZ' });
    expect(expected).toHaveLength(1);
    expect(narrowed(container, 'XYZ')).toBe(container);
    expect(getRole('button', { name: 'XYZ' }, container)).toBe(expected[0]);
  });

  it('a detached element whose root is not a document is passed through unfiltered', () => {
    const detached = document.createElement('section');
    detached.innerHTML = '<button>Save</button><button>Cancel</button>';
    expect(detached.getRootNode()).toBe(detached);
    expect(narrowed(detached, 'Save')).toBe(detached);
    expect(getRole('button', { name: 'Save' }, detached)).toBe(within(detached).getByRole('button', { name: 'Save' }));
  });

  it('an aria-labelledby or aria-owns id that names no element leaves every candidate in', () => {
    page('<button aria-labelledby="gone">Save</button><button>Cancel</button><div role="button" aria-owns="lost">Open</div>');
    expect([...narrowed(document.body, 'Cancel').querySelectorAll('button, [role="button"]')]).toHaveLength(3);
    expect(narrowed(document.body, 'Nothing').querySelector('button')!.textContent).toBe('Save');
    for (const name of ['Save', 'Cancel', 'Open', 'Nothing']) {
      expect(queryAllByRole(narrowed(document.body, name) as HTMLElement, 'button', { name }))
        .toEqual(screen.queryAllByRole('button', { name }));
      agrees('button', { name });
    }
  });

  it('an unresolved id deeper in, through a label, or split on tabs (looked up whole, as dom-accessibility-api does) also leaves every candidate in', () => {
    page('<span id="a">A</span><span id="b">B</span><button aria-labelledby="a\tb">Tab</button><button>Other</button>'
      + '<button><span aria-owns="lost">Deep</span></button>'
      + '<label for="c"><span aria-labelledby="lost">Cheese</span></label><input id="c" type="checkbox"><input type="checkbox" aria-label="Ham">');
    expect(narrowed(document.body, 'Other').querySelectorAll('button')).toHaveLength(3);
    expect(narrowed(document.body, 'Ham').querySelectorAll('input')).toHaveLength(2);
    for (const name of ['Tab', 'Other', 'Deep', 'AB']) agrees('button', { name });
    for (const name of ['Cheese', 'Ham']) agrees('checkbox', { name });
  });

  it('with every id found, elements that cannot have the name are still left out', () => {
    page('<span id="a">Fresh</span><button aria-labelledby="a">x</button><button>Cancel</button>');
    expect([...narrowed(document.body, 'Fresh').querySelectorAll('button')].map((element) => element.textContent))
      .toEqual(['x']);
    agrees('button', { name: 'Fresh' });
  });
});

describe('not found and containers', () => {
  it('reports what it looked for', () => {
    page('<button>Save</button><button>Load</button>');
    expect(() => getRole('button', { name: 'Lost' })).toThrow(/Unable to find role="button" and name "Lost"/);
    expect(() => getRole('link')).toThrow(/Unable to find role="link"/);
    expect(() => getRole('button')).toThrow(/Found 2 elements with role="button"/);
  });

  it('searches within a container', () => {
    page('<section id="s"><button>In</button></section><button>Out</button>');
    const container = document.getElementById('s')!;
    expect(getRole('button', {}, container).textContent).toBe('In');
    expect(getRole('button', { name: 'In' }, container).textContent).toBe('In');
  });
});

describe('findRole', () => {
  it('waits for the element to appear', async () => {
    page('<div id="root"></div>');
    setTimeout(() => {
      document.getElementById('root')!.innerHTML = '<button>Later</button>';
    }, 20);
    expect((await findRole('button', { name: 'Later' })).textContent).toBe('Later');
  });

  it('waits within a container', async () => {
    page('<section id="s"></section><button>Out</button>');
    const container = document.getElementById('s')!;
    setTimeout(() => {
      container.innerHTML = '<button>In</button>';
    }, 20);
    expect((await findRole('button', {}, container)).textContent).toBe('In');
  });
});
