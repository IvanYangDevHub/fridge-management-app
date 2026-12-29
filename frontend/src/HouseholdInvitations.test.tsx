// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import HouseholdApp from './HouseholdApp';
import HouseholdInvitations from './HouseholdInvitations';
import styles from './styles.css?raw';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const expiresAt = '2030-01-08T08:00:00Z';
const invitations = [
  { id: 'first', email: 'first@gmail.com', expiresAt, token: 'first-token' },
  { id: 'second', email: 'second@gmail.com', expiresAt, token: 'second-token' },
];
const linkFor = (token: string) => new URL(`/#invite=${token}`, location.origin).href;
const firstLink = linkFor('first-token');
const secondLink = linkFor('second-token');
const copyFailed = '無法自動複製，請手動複製。';
const shareFailed = '無法開啟分享，請改用「複製」。';

let householdName: string;
let created: typeof invitations;
let existing: { id: string; email: string; expiresAt: string }[];

beforeEach(() => {
  householdName = '台中家';
  created = [...invitations];
  existing = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    switch (path) {
      case '/api/households': return json([{ id: 'home', name: householdName, role: 'owner' }]);
      case '/api/households/home/invitations':
        return options?.method === 'POST' ? json(created.shift(), 201) : json(existing);
      default:
        if (path.startsWith('/api/households/home/invitations/')) return new Response(null, { status: 204 });
        return json([]);
    }
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'share');
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(document, 'execCommand');
});

const setShare = (share: unknown) => Object.defineProperty(navigator, 'share', { value: share, configurable: true });
const setClipboard = (clipboard: unknown) =>
  Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
const setExecCommand = (execCommand: unknown) =>
  Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });

const linkField = () => screen.getByLabelText<HTMLInputElement>('邀請連結');
const copyButton = () => screen.getByRole('button', { name: '複製邀請連結' });
const shareButton = () => screen.getByRole('button', { name: '分享邀請連結' });
const shownLabel = () => copyButton().querySelector('.copy-label')!.textContent;
const liveRegion = () => document.querySelector('.invite-link [aria-live="polite"]')!;
const shownMessage = () => document.querySelector('.invite-link .line-copy-status');
const reloadButton = () => screen.getByRole('button', { name: '重新載入待處理邀請' });

// userEvent waits on real timers, so clicks after the fake timers start go through fireEvent.
async function press(button: HTMLElement) {
  button.focus();
  await act(async () => { fireEvent.click(button); });
}

async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

async function createInvitation() {
  fireEvent.change(screen.getByLabelText('受邀者的 Google Email'), { target: { value: 'family@gmail.com' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '建立邀請' })); });
  await settle();
}

/**
 * Opens the invitations, creates one, and switches to fake timers once its link is on screen. `alone` renders the card
 * by itself, for a household name the household list would not accept (the list must name every household).
 */
async function openWithLink(alone = false) {
  const user = userEvent.setup();
  const view = render(alone ? <HouseholdInvitations householdId="home" householdName={householdName} />
    : <RouterProvider router={createMemoryRouter(
      [{ path: '*', element: <HouseholdApp preferredHouseholdId="home" /> }], { initialEntries: ['/household'] })} />);
  await user.click(await screen.findByRole('button', { name: '管理家庭邀請' }));
  await user.type(await screen.findByLabelText('受邀者的 Google Email'), 'family@gmail.com');
  await user.click(screen.getByRole('button', { name: '建立邀請' }));
  expect(await screen.findByLabelText('邀請連結')).toHaveValue(firstLink);
  vi.useFakeTimers();
  return view;
}

function deferred() {
  let settleWith!: { resolve: () => void; reject: (error: unknown) => void };
  const fn = vi.fn(() => new Promise<void>((resolve, reject) => { settleWith = { resolve, reject }; }));
  return { fn, settle: () => settleWith };
}

describe('the invitation link layout', () => {
  test('the button row absorbs sub-pixel text widths so "複製" and "分享" stay on one line at 320px with 200% text', () => {
    // WebKit measures 136.02 + 8 + 110.02 = 254.04px in a 254px row; without slack "分享" wrapped below "複製".
    const rule = (selector: string) => {
      const match = styles.match(new RegExp(`(?:^|\\n)${selector.replace(/[.>]/g, '\\$&')} \\{([^}]*)\\}`));
      expect(match, selector).not.toBeNull();
      return match![1];
    };
    const row = rule('.invite-link-actions');
    expect(row).toMatch(/display: flex;/);
    expect(row).toMatch(/flex-wrap: wrap;/);
    expect(row).toMatch(/gap: var\(--s2\);/);
    expect(row).toMatch(/margin-inline-end: -1px;/);
    // The buttons keep their natural size: the slack comes from the row, not from shrinking the buttons.
    expect(rule('.invite-link-actions > button')).toMatch(/flex: none;/);
  });

  test('the full-width link is followed by a labelled group holding "複製" and, when the browser can share, "分享"', async () => {
    setShare(vi.fn(async () => {}));
    await openWithLink();
    const container = linkField().closest('.invite-link')!;
    expect(container.firstElementChild).toBe(linkField().closest('label'));
    const group = within(container as HTMLElement).getByRole('group', { name: '邀請連結操作' });
    expect(group).toHaveClass('invite-link-actions');
    expect(within(group).getAllByRole('button').map((button) => button.getAttribute('aria-label')))
      .toEqual(['複製邀請連結', '分享邀請連結']);
    expect(copyButton()).toHaveAttribute('type', 'button');
    expect(copyButton()).toHaveClass('secondary', 'copy-btn');
    expect(shownLabel()).toBe('複製');
    expect(shareButton()).toHaveClass('secondary', 'share-btn');
    expect(shareButton()).toHaveAttribute('type', 'button');
    expect(shareButton()).toHaveTextContent('分享');
    expect(shareButton().querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(liveRegion()).toHaveClass('sr-only');
    expect(shownMessage()).toBeNull();
  });

  test('without the Web Share API only "複製" is offered', async () => {
    await openWithLink();
    expect(copyButton()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '分享邀請連結' })).toBeNull();
    expect(screen.queryByText('分享')).toBeNull();
  });

  test('a share property that is not a function does not count as support', async () => {
    setShare({});
    await openWithLink();
    expect(screen.queryByRole('button', { name: '分享邀請連結' })).toBeNull();
  });
});

describe('the pending invitation rows (#57)', () => {
  const rule = (selector: string) => {
    const match = styles.match(new RegExp(`(?:^|\\n)${selector.replace(/[.>]/g, '\\$&')} \\{([^}]*)\\}`));
    expect(match, selector).not.toBeNull();
    return match![1].trim();
  };

  test('each row gets its own classes and the email may break before "@" without changing its text', async () => {
    const email = 'christopher.alexanderm.wellington@gmail.com';
    existing = [{ id: 'long', email, expiresAt }];
    const user = userEvent.setup();
    render(<HouseholdInvitations householdId="home" householdName={householdName} />);
    await user.click(await screen.findByRole('button', { name: '管理家庭邀請' }));
    const button = await screen.findByRole('button', { name: '撤銷邀請' });
    const row = button.closest('li')!;
    expect(row).toHaveClass('item', 'invite-row');
    expect(row.firstElementChild).toHaveClass('invite-row-body');
    const strong = within(row).getByText(email);
    expect(strong.tagName).toBe('STRONG');
    expect(strong.textContent).toBe(email);
    expect(strong.querySelectorAll('wbr')).toHaveLength(1);
    expect(strong.innerHTML).toBe('christopher.alexanderm.wellington<wbr>@gmail.com');
  });

  test('the revoke button stays on one line and wraps below the email and expiry, without touching the shared .item', () => {
    expect(rule('.invite-row')).toBe('flex-wrap: wrap;');
    expect(rule('.invite-row-body')).toBe('flex: 1 1 11rem; min-width: 0;');
    expect(rule('.invite-row-body > p')).toBe('word-break: keep-all; overflow-wrap: anywhere;');
    expect(rule('.invite-row > .secondary')).toBe('flex: none; margin-left: auto; white-space: nowrap;');
    expect(styles).toContain('\n.item { display: flex; align-items: center; justify-content: space-between; gap: var(--s3); '
      + 'padding: var(--s3) 0; border-bottom: 1px solid var(--border); }\n');
  });
});

describe('copying the invitation link', () => {
  test('copies the whole link, says "已複製" for 3 seconds, and restarts the 3 seconds on another click', async () => {
    const writeText = vi.fn(async () => {});
    await openWithLink();
    setClipboard({ writeText });

    await press(copyButton());
    expect(writeText).toHaveBeenCalledWith(firstLink);
    expect(shownLabel()).toBe('已複製');
    expect(copyButton()).toHaveClass('is-copied');
    expect(copyButton()).toHaveAccessibleName('複製邀請連結');
    expect(copyButton()).toHaveFocus();
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toHaveTextContent('已複製邀請連結');

    await act(async () => { vi.advanceTimersByTime(2000); });
    await press(copyButton());
    expect(writeText).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(2999); });
    expect(shownLabel()).toBe('已複製');
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(shownLabel()).toBe('複製');
    expect(copyButton()).not.toHaveClass('is-copied');
  });

  test.each([
    ['refuses', { writeText: vi.fn(async () => { throw new DOMException('denied', 'NotAllowedError'); }) }],
    ['is missing', undefined],
  ])('falls back to selecting the field and execCommand when the clipboard API %s, then returns focus to the button', async (_, clipboard) => {
    const execCommand = vi.fn(() => true);
    await openWithLink();
    setClipboard(clipboard);
    setExecCommand(execCommand);

    await press(copyButton());
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(shownLabel()).toBe('已複製');
    expect(shownMessage()).toBeNull();
    expect(copyButton()).toHaveFocus();
  });

  test.each([
    ['returns false', () => false],
    ['throws', () => { throw new Error('unsupported'); }],
  ])('without a clipboard API and when execCommand %s, the link is selected for manual copying', async (_, fallback) => {
    await openWithLink();
    setClipboard(undefined);
    setExecCommand(vi.fn(fallback));

    await press(copyButton());
    expect(shownMessage()).toHaveTextContent(copyFailed);
    expect(shownMessage()).toHaveClass('line-copy-status', 'is-error');
    expect(linkField()).toHaveFocus();
    expect([linkField().selectionStart, linkField().selectionEnd]).toEqual([0, firstLink.length]);
    expect(shownLabel()).toBe('複製');
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toHaveTextContent(copyFailed);
  });

  test('a failed copy after a successful one drops "已複製" and its timer; a later success removes the failure', async () => {
    await openWithLink();
    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    expect(shownLabel()).toBe('已複製');

    setClipboard(undefined);
    setExecCommand(vi.fn(() => false));
    await press(copyButton());
    expect(shownLabel()).toBe('複製');
    expect(shownMessage()).toHaveTextContent(copyFailed);

    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    expect(shownMessage()).toBeNull();
    expect(shownLabel()).toBe('已複製');
  });

  test.each([
    ['succeeds', (settle: { resolve: () => void }) => settle.resolve()],
    ['is refused', (settle: { reject: (error: unknown) => void }) => settle.reject(new DOMException('denied', 'NotAllowedError'))],
  ])('a copy that %s after a new invitation replaced the link leaves the new link untouched', async (_, finish) => {
    await openWithLink();
    const clipboard = deferred();
    setClipboard({ writeText: clipboard.fn });
    const execCommand = vi.fn(() => false);
    setExecCommand(execCommand);
    await press(copyButton());
    expect(clipboard.fn).toHaveBeenCalledWith(firstLink);

    await createInvitation();
    expect(linkField()).toHaveValue(secondLink);
    const emailField = screen.getByLabelText('受邀者的 Google Email');
    emailField.focus();

    const timers = vi.getTimerCount();
    await act(async () => { finish(clipboard.settle()); });
    expect(execCommand).not.toHaveBeenCalled();
    expect(shownLabel()).toBe('複製');
    expect(shownMessage()).toBeNull();
    expect(linkField()).not.toHaveFocus();
    expect(emailField).toHaveFocus();
    expect(vi.getTimerCount()).toBe(timers);
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toBeEmptyDOMElement();
  });

  test('a copy that finishes after leaving the page starts no timers', async () => {
    const view = await openWithLink();
    const clipboard = deferred();
    setClipboard({ writeText: clipboard.fn });
    await press(copyButton());
    view.unmount();
    const timers = vi.getTimerCount();
    await act(async () => { clipboard.settle().resolve(); });
    expect(vi.getTimerCount()).toBe(timers);
  });

  test('leaving the page clears the pending timers', async () => {
    const view = await openWithLink();
    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    const clearTimeout = vi.spyOn(window, 'clearTimeout');
    const pending = vi.getTimerCount();
    view.unmount();
    expect(clearTimeout).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(pending - 2);
  });
});

describe('sharing the invitation link', () => {
  test('hands the system share sheet a title, a message and the exact link, then says nothing on success', async () => {
    const share = vi.fn(async () => {});
    setShare(share);
    await openWithLink();
    await press(shareButton());
    await settle();
    expect(share).toHaveBeenCalledTimes(1);
    expect(share.mock.calls[0]).toEqual([{
      title: '邀請你加入「台中家」｜鮮日子',
      text: '邀請你加入鮮日子的「台中家」，一起管理冰箱食材。',
      url: linkField().value,
    }]);
    expect(linkField().value).toBe(firstLink);
    expect(shownMessage()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toBeEmptyDOMElement();
  });

  test('without a household name the share uses the general wording', async () => {
    householdName = '';
    const share = vi.fn(async () => {});
    setShare(share);
    await openWithLink(true);
    await press(shareButton());
    expect(share).toHaveBeenCalledWith({
      title: '邀請你加入鮮日子',
      text: '邀請你一起用鮮日子管理冰箱食材。',
      url: firstLink,
    });
  });

  test('share is called synchronously from the click, before anything is awaited', async () => {
    const share = vi.fn(async () => {});
    setShare(share);
    await openWithLink();
    shareButton().focus();
    fireEvent.click(shareButton());
    expect(share).toHaveBeenCalledTimes(1);
    await settle();
  });

  test('cancelling the share sheet is silent', async () => {
    setShare(vi.fn(async () => { throw new DOMException('cancelled', 'AbortError'); }));
    await openWithLink();
    await press(shareButton());
    await settle();
    expect(shownMessage()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toBeEmptyDOMElement();
    expect(shareButton()).toHaveFocus();
  });

  test.each([
    ['rejects with NotAllowedError', () => Promise.reject(new DOMException('denied', 'NotAllowedError'))],
    ['rejects with DataError', () => Promise.reject(new DOMException('bad', 'DataError'))],
    ['throws synchronously', () => { throw new TypeError('share is broken'); }],
    ['rejects with a non-DOMException named AbortError', () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' }))],
  ])('when the share %s, the user is told to copy instead and focus stays on "分享"', async (_, share) => {
    setShare(vi.fn(share));
    await openWithLink();
    await press(shareButton());
    await settle();
    expect(shownMessage()).toHaveTextContent(shareFailed);
    expect(shownMessage()).toHaveClass('line-copy-status', 'is-error');
    expect(shareButton()).toHaveFocus();
    expect(shareButton()).toBeEnabled();
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toHaveTextContent(shareFailed);
  });

  test('tapping "分享" again while the share sheet is open does nothing; once it closes sharing works again', async () => {
    const pending = deferred();
    setShare(pending.fn);
    await openWithLink();
    await press(shareButton());
    await press(shareButton());
    await press(shareButton());
    expect(pending.fn).toHaveBeenCalledTimes(1);
    expect(shareButton()).toBeEnabled();

    await act(async () => { pending.settle().resolve(); });
    await press(shareButton());
    expect(pending.fn).toHaveBeenCalledTimes(2);
    await act(async () => { pending.settle().reject(new DOMException('cancelled', 'AbortError')); });
    expect(shownMessage()).toBeNull();
    await press(shareButton());
    expect(pending.fn).toHaveBeenCalledTimes(3);
  });

  test.each([
    ['reloading', async () => {
      await press(reloadButton());
      await settle();
      await createInvitation();
    }],
    ['creating a new invitation', createInvitation],
    ['revoking the shown invitation', async () => {
      await press(screen.getByRole('button', { name: /撤銷/ }));
      await settle();
      await createInvitation();
    }],
  ])('after %s while a share is open, the new link can be shared once and the old share ending does not unblock it', async (_, replaceLink) => {
    const shares: { resolve: () => void; reject: (error: unknown) => void }[] = [];
    const share = vi.fn(() => new Promise<void>((resolve, reject) => { shares.push({ resolve, reject }); }));
    setShare(share);
    await openWithLink();
    await press(shareButton());
    await replaceLink();
    expect(linkField()).toHaveValue(secondLink);

    await press(shareButton());
    await press(shareButton());
    expect(share).toHaveBeenCalledTimes(2);
    expect(share.mock.calls[1]).toEqual([expect.objectContaining({ url: secondLink })]);

    await act(async () => { shares[0].reject(new DOMException('denied', 'NotAllowedError')); });
    expect(shownMessage()).toBeNull();
    await press(shareButton());
    expect(share).toHaveBeenCalledTimes(2);

    await act(async () => { shares[1].resolve(); });
    await press(shareButton());
    expect(share).toHaveBeenCalledTimes(3);
  });

  test('a share that fails after a new invitation replaced the link shows nothing', async () => {
    const pending = deferred();
    setShare(pending.fn);
    await openWithLink();
    await press(shareButton());
    await createInvitation();
    expect(linkField()).toHaveValue(secondLink);
    await act(async () => { pending.settle().reject(new DOMException('denied', 'NotAllowedError')); });
    expect(shownMessage()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toBeEmptyDOMElement();
  });
});

describe('copy and share feedback', () => {
  test('sharing clears a copy failure and "已複製"; copying clears a share failure', async () => {
    setShare(vi.fn(async () => { throw new DOMException('denied', 'NotAllowedError'); }));
    await openWithLink();
    setClipboard(undefined);
    setExecCommand(vi.fn(() => false));
    await press(copyButton());
    expect(shownMessage()).toHaveTextContent(copyFailed);

    await press(shareButton());
    await settle();
    expect(screen.queryByText(copyFailed, { selector: 'p:not(.sr-only)' })).toBeNull();
    expect(shownMessage()).toHaveTextContent(shareFailed);
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toHaveTextContent(shareFailed);

    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    expect(shownMessage()).toBeNull();
    expect(shownLabel()).toBe('已複製');

    // Sharing puts "複製" back at once and cancels the 3-second timer.
    await press(shareButton());
    expect(shownLabel()).toBe('複製');
    expect(copyButton()).not.toHaveClass('is-copied');
    await settle();
    expect(shownMessage()).toHaveTextContent(shareFailed);
  });

  test('sharing cancels a copy announcement that has not been read out yet', async () => {
    setShare(vi.fn(async () => {}));
    await openWithLink();
    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    await press(shareButton());
    await settle();
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(liveRegion()).toBeEmptyDOMElement();
    expect(shownLabel()).toBe('複製');
  });

  test('a new invitation clears "已複製", the message, the announcement and the timers', async () => {
    setShare(vi.fn(async () => { throw new DOMException('denied', 'NotAllowedError'); }));
    await openWithLink();
    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    expect(shownLabel()).toBe('已複製');
    await createInvitation();
    expect(linkField()).toHaveValue(secondLink);
    expect(shownLabel()).toBe('複製');
    expect(liveRegion()).toBeEmptyDOMElement();
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(liveRegion()).toBeEmptyDOMElement();

    await press(shareButton());
    await settle();
    expect(shownMessage()).toHaveTextContent(shareFailed);
    created.push({ id: 'third', email: 'third@gmail.com', expiresAt, token: 'third-token' });
    await createInvitation();
    expect(linkField()).toHaveValue(linkFor('third-token'));
    expect(shownMessage()).toBeNull();
    expect(liveRegion()).toBeEmptyDOMElement();
  });

  test('reloading removes the link with its feedback; creating again starts clean', async () => {
    await openWithLink();
    setClipboard(undefined);
    setExecCommand(vi.fn(() => false));
    await press(copyButton());
    expect(shownMessage()).toHaveTextContent(copyFailed);

    await press(reloadButton());
    await settle();
    expect(screen.queryByLabelText('邀請連結')).toBeNull();
    expect(screen.queryByText(copyFailed)).toBeNull();
    await act(async () => { vi.advanceTimersByTime(50); });

    await createInvitation();
    expect(linkField()).toHaveValue(secondLink);
    expect(shownMessage()).toBeNull();
    expect(shownLabel()).toBe('複製');
    expect(liveRegion()).toBeEmptyDOMElement();
  });

  test('a failed reload or a failed new invitation keeps the link and its feedback', async () => {
    await openWithLink();
    setClipboard(undefined);
    setExecCommand(vi.fn(() => false));
    await press(copyButton());
    vi.stubGlobal('fetch', vi.fn(async () => json({}, 503)));

    await press(reloadButton());
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('無法載入待處理的邀請，請再試一次。');
    expect(linkField()).toHaveValue(firstLink);
    expect(shownMessage()).toHaveTextContent(copyFailed);

    await createInvitation();
    expect(screen.getByRole('alert')).toHaveTextContent('無法建立邀請，請再試一次。');
    expect(linkField()).toHaveValue(firstLink);
    expect(shownMessage()).toHaveTextContent(copyFailed);
  });

  test('revoking another invitation keeps the link and its feedback; revoking the shown one removes both', async () => {
    existing = [{ id: 'older', email: 'older@gmail.com', expiresAt }];
    await openWithLink();
    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());

    const rows = screen.getAllByRole('listitem');
    await press(within(rows[0]).getByRole('button', { name: '撤銷邀請' }));
    await settle();
    expect(screen.queryByText('older@gmail.com')).toBeNull();
    expect(linkField()).toHaveValue(firstLink);
    expect(shownLabel()).toBe('已複製');

    await press(screen.getByRole('button', { name: '撤銷邀請' }));
    await settle();
    expect(screen.queryByLabelText('邀請連結')).toBeNull();
    expect(screen.getByText('目前沒有待處理的邀請。')).toBeInTheDocument();

    await createInvitation();
    expect(linkField()).toHaveValue(secondLink);
    expect(shownLabel()).toBe('複製');
    expect(liveRegion()).toBeEmptyDOMElement();
  });

  test('revoking a pending invitation when no link is shown still works', async () => {
    existing = [{ id: 'older', email: 'older@gmail.com', expiresAt }];
    const user = userEvent.setup();
    render(<RouterProvider router={createMemoryRouter(
      [{ path: '*', element: <HouseholdApp preferredHouseholdId="home" /> }], { initialEntries: ['/household'] })} />);
    await user.click(await screen.findByRole('button', { name: '管理家庭邀請' }));
    await user.click(await screen.findByRole('button', { name: '撤銷邀請' }));
    expect(await screen.findByText('目前沒有待處理的邀請。')).toBeInTheDocument();
    expect(screen.queryByLabelText('邀請連結')).toBeNull();
  });
});
