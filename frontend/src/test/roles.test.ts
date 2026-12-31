// @vitest-environment jsdom
// Tests for the cheap role queries in ./roles: each name source and branch, checked against Testing Library's own
// `getByRole`, which the helpers claim to agree with.
import { afterEach, describe, expect, it } from 'vitest';
import { configure, getConfig, screen } from '@testing-library/react';
import { findRole, getRole } from './roles';

function page(html: string) {
  document.body.innerHTML = html;
}

/** `getRole` finds the same single element `getByRole` does. */
function agrees(role: string, options: Parameters<typeof getRole>[1] = {}) {
  const found = getRole(role, options);
  expect(found).toBe(screen.getByRole(role, options));
  return found;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('names read from the DOM', () => {
  it('aria-labelledby joins the referenced elements and skips ids that are missing', () => {
    page('<span id="a">Fresh</span><span id="b">milk</span><button aria-labelledby="a missing b">x</button>');
    expect(agrees('button', { name: 'Fresh milk' }).textContent).toBe('x');
  });

  it('aria-labelledby that references nothing falls through to aria-label', () => {
    page('<button aria-labelledby="missing" aria-label="Save">x</button>');
    agrees('button', { name: 'Save' });
  });

  it('aria-label wins over content, and a blank aria-label is ignored', () => {
    page('<button aria-label="Delete">x</button><button aria-label="  ">Keep</button>');
    agrees('button', { name: 'Delete' });
    agrees('button', { name: 'Keep' });
  });

  it('form controls are named by <label>, explicit or wrapping', () => {
    page('<label for="qty">Quantity</label><input id="qty" type="number">'
      + '<label>Note <textarea></textarea></label>'
      + '<label for="unit">Unit</label><select id="unit"><option>g</option></select>');
    agrees('spinbutton', { name: 'Quantity' });
    agrees('textbox', { name: 'Note' });
    agrees('combobox', { name: 'Unit' });
  });

  it('input buttons are named by value or alt, other inputs by title', () => {
    page('<input type="submit" value="Send"><input type="image" alt="Go" src="x.png">'
      + '<input type="text" title="Item"><input type="url">');
    agrees('button', { name: 'Send' });
    agrees('button', { name: 'Go' });
    agrees('textbox', { name: 'Item' });
    agrees('textbox', { name: '' });
  });

  it('a placeholder read from the DOM is still checked against the accessible name, which leaves it out', () => {
    page('<input type="email" placeholder="Email">');
    expect(() => screen.getByRole('textbox', { name: 'Email' })).toThrow();
    expect(() => getRole('textbox', { name: 'Email' })).toThrow(/toHaveAccessibleName/);
  });

  it('a control without labels (a hidden input) is read by its title, and is still not found', () => {
    page('<input type="hidden" role="button" title="Secret">');
    expect(() => screen.getByRole('button', { name: 'Secret' })).toThrow();
    expect(() => getRole('button', { name: 'Secret' })).toThrow(/Unable to find/);
  });

  it('images are named by alt, else title', () => {
    page('<img src="a.png" alt="Apple"><img src="b.png" title="Banana">');
    agrees('img', { name: 'Apple' });
    agrees('img', { name: 'Banana' });
  });

  it('a fieldset is named by its legend; without one, by its title', () => {
    page('<fieldset><legend>Storage</legend><input></fieldset><fieldset title="Other"><input></fieldset>');
    agrees('group', { name: 'Storage' });
    agrees('group', { name: 'Other' });
  });

  it('a table is named by its caption; without one, by its title', () => {
    page('<table><caption>Stock</caption><tr><td>1</td></tr></table>'
      + '<table title="Prices"><tr><td>2</td></tr></table>');
    agrees('table', { name: 'Stock' });
    agrees('table', { name: 'Prices' });
  });

  it('content names only the roles that take a name from content; others fall back to title', () => {
    page('<nav title="Main menu"><a href="/">Home</a></nav><a href="/b" title="Back"></a>');
    agrees('navigation', { name: 'Main menu' });
    agrees('link', { name: 'Home' });
    agrees('link', { name: 'Back' });
  });

  it('text inside skips scripts, comments and hidden parts and reads images, aria-label and input buttons', () => {
    page('<button><script>bad()</script><!-- note --><span aria-hidden="true">x</span><span hidden>y</span>'
      + '<span style="display: none">z</span><img src="i.png" alt="Eggs"><span aria-label="six">6</span>'
      + '<span aria-label=" ">!</span><input type="button" value="more"></button>');
    // The DOM read also takes the input's value, which the accessible name leaves out: Testing Library decides.
    agrees('button', { name: 'Eggssix!' });
  });

  it('block elements inside the name are separated by spaces', () => {
    page('<button><div>Use</div><div>soon</div></button>');
    agrees('button', { name: 'Use soon' });
  });
});

describe('role', () => {
  it('a role attribute gives the role in its first token only, and overrides the tag', () => {
    page('<div role="switch checkbox" aria-checked="true">Wifi</div><input type="checkbox" role="switch" aria-label="Bt">');
    agrees('switch', { name: 'Wifi', checked: true });
    expect(() => getRole('checkbox')).toThrow(/Unable to find role="checkbox"/);
  });

  it('a role with no implicit tag is found by its attribute only', () => {
    page('<div role="alert">Expired</div>');
    expect(agrees('alert').textContent).toBe('Expired');
  });

  it('the role attribute is checked once found', () => {
    page('<div role="dialog" aria-label="Edit"></div>');
    agrees('dialog', { name: 'Edit' });
  });
});

describe('level, pressed and checked', () => {
  it('level comes from aria-level or the heading tag', () => {
    page('<h2>Fridge</h2><h3>Freezer</h3><div role="heading" aria-level="4">Pantry</div><div role="heading">Plain</div>');
    agrees('heading', { level: 2 });
    agrees('heading', { name: 'Freezer', level: 3 });
    agrees('heading', { level: 4 });
    expect(() => getRole('heading', { name: 'Plain', level: 2 })).toThrow(/Unable to find/);
  });

  it('pressed comes from aria-pressed', () => {
    page('<button aria-pressed="true">On</button><button aria-pressed="false">Off</button>');
    agrees('button', { pressed: true });
    agrees('button', { name: 'Off', pressed: false });
  });

  it('checked comes from the input or from aria-checked', () => {
    page('<input type="checkbox" aria-label="A" checked><input type="checkbox" aria-label="B">'
      + '<div role="radio" aria-checked="true">C</div><div role="radio" aria-checked="false">D</div>');
    agrees('checkbox', { checked: true });
    agrees('checkbox', { name: 'B', checked: false });
    agrees('radio', { checked: true });
    agrees('radio', { checked: false });
  });
});

describe('name matchers', () => {
  it('matches a regular expression, and a global one more than once', () => {
    page('<button>Add milk</button><button>Remove</button>');
    const global = /milk/g;
    agrees('button', { name: /^Add/ });
    expect(getRole('button', { name: global })).toBe(getRole('button', { name: global }));
  });

  it('alternatives with anchors are checked character by character', () => {
    page('<button>Yes</button><button>No</button>');
    agrees('button', { name: /^Yes$|^Maybe$/ });
  });
});

describe('when the DOM read cannot decide, Testing Library does', () => {
  it('an element whose DOM read differs but could match goes to the slow path', () => {
    // Visible text "Ok" plus CSS-free content the DOM read leaves out: the name is computed by Testing Library.
    page('<button><span style="display:none">x</span>Ok</button><button aria-describedby="d">Ok then</button>'
      + '<div role="button" aria-owns="o">Open</div><span id="o">ed</span>');
    agrees('button', { name: 'Ok' });
  });

  it('several elements read as the name: Testing Library counts them and the query fails', () => {
    page('<button>Save</button><button>Save</button>');
    expect(() => getRole('button', { name: 'Save' })).toThrow(/Found 2 elements with role="button" and name "Save"/);
  });

  it('a name with characters nowhere in the element rules it out without the slow path', () => {
    page('<button>Save</button><button title="t" value="v">Cancel</button>');
    agrees('button', { name: 'Save' });
  });

  it('name sources follow aria-labelledby, aria-owns and labels, once each, and skip non-string values', () => {
    page('<ul><li value="3" aria-labelledby="l l gone" aria-owns="l">x</li></ul><span id="l">Label</span>'
      + '<label for="c">Cheese</label><input id="c" type="checkbox"><ol><li>Pick</li></ol>');
    // The listitem name is not read from content; it could still match, so Testing Library decides.
    expect(() => getRole('listitem', { name: 'Labe' })).toThrow(/Unable to find/);
    agrees('checkbox', { name: 'Cheese' });
    expect(() => getRole('listitem', { name: 'Cheese' })).toThrow(/Unable to find/);
  });

  it('regular expressions with flags or special characters always go to the slow path', () => {
    page('<button>Milk</button><button>Bread</button>');
    agrees('button', { name: /milk/i });
    agrees('button', { name: /Br.ad/ });
  });

  it('with pseudo-element styles, CSS content could add any text', () => {
    const before = getConfig().computedStyleSupportsPseudoElements;
    configure({ computedStyleSupportsPseudoElements: true });
    try {
      page('<button>Milk</button><button>Bread</button>');
      agrees('button', { name: 'Milk' });
    } finally {
      configure({ computedStyleSupportsPseudoElements: before });
    }
  });
});

describe('not found and hidden', () => {
  it('reports what it looked for', () => {
    page('<button>Save</button>');
    expect(() => getRole('button', { name: 'Load' })).toThrow(/Unable to find role="button" and name "Load"/);
    expect(() => getRole('link')).toThrow(/Unable to find role="link"/);
  });

  it('skips elements hidden from assistive technology', () => {
    page('<div hidden><button>Save</button></div><button>Save</button>');
    const found = agrees('button', { name: 'Save' });
    expect(found.parentElement).toBe(document.body);
    page('<div aria-hidden="true"><button>Only</button></div>');
    expect(() => getRole('button', { name: 'Only' })).toThrow(/Unable to find/);
  });

  it('without a name, several matches fail', () => {
    page('<button>A</button><button>B</button>');
    expect(() => getRole('button')).toThrow(/Found 2 elements with role="button"/);
  });

  it('searches within a container', () => {
    page('<section id="s"><button>In</button></section><button>Out</button>');
    const container = document.getElementById('s')!;
    expect(getRole('button', {}, container).textContent).toBe('In');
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
