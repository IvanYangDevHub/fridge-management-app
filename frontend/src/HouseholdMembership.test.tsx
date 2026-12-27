// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import HouseholdApp from './HouseholdApp';
import styles from './styles.css?raw';

const home = { id: 'home', name: '台中家', role: 'member' };
const other = { id: 'other', name: '台北家', role: 'owner' };
const renderHousehold = () => render(<RouterProvider router={createMemoryRouter(
  [{ path: '*', element: <HouseholdApp userId="me" preferredHouseholdId="home" /> }], { initialEntries: ['/household'] })} />);
const json = (value: unknown) => new Response(JSON.stringify(value));
const status = (code: number) => new Response(null, { status: code });
/** The signed-in account's own row, as GET /members returns it (#64), with the role it has in that household. */
const me = (role: string) => ({ userId: 'me', email: 'me@gmail.com', role, displayName: '小葵', avatarId: 'milk', roleLabel: null });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('a member can cancel leaving, retry a failure, and return to their other household', async () => {
  let failures = 1;
  const fetcher = vi.fn(async (path: string) => {
    switch (path) {
      case '/api/households': return json([home, other]);
      case '/api/households/home/inventory':
      case '/api/households/home/shopping':
      case '/api/households/other/inventory':
      case '/api/households/other/shopping':
      case '/api/households/other/invitations':
      case '/api/households/home/oauth-grants':
      case '/api/households/home/mcp-tokens':
      case '/api/households/other/oauth-grants':
      case '/api/households/other/mcp-tokens': return json([]);
      case '/api/households/home/members': return json([me('member'), { ...me('owner'), userId: 'kazu', email: 'kazu@gmail.com', displayName: '阿和' }]);
      case '/api/households/other/members': return json([me('owner')]);
      case '/api/households/home/members/me': return status(failures-- > 0 ? 503 : 204);
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  renderHousehold();

  const leave = await screen.findByRole('button', { name: '退出家庭' });
  // A member reads the roster too, without any management control or rename.
  expect(await screen.findByText('kazu@gmail.com')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('button', { name: '管理家庭成員' })).toBeNull();
  await user.click(leave);
  expect(screen.getByRole('button', { name: '取消' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(leave).toHaveFocus();
  expect(fetcher.mock.calls.map(([path]) => path)).not.toContain('/api/households/home/members/me');
  await user.click(leave);
  await user.click(screen.getByRole('button', { name: '確認退出家庭' }));
  expect(await screen.findByText('無法退出家庭，請再試一次。')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '確認退出家庭' }));

  expect(await screen.findByRole('button', { name: '管理家庭邀請' })).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('other');
  expect(screen.getByLabelText('目前家庭')).toHaveFocus();
  expect(screen.queryByRole('option', { name: '台中家（成員）' })).toBeNull();
  expect(fetcher).toHaveBeenCalledWith('/api/households/home/members/me', { method: 'DELETE' });
});


test('an owner manages the household roster, confirms removal, and loses owner controls after transferring', async () => {
  const ownerHousehold = { ...home, role: 'owner' };
  const owner = { ...me('owner'), email: 'owner@gmail.com' };
  const member = { userId: 'member', email: 'member@gmail.com', role: 'member', displayName: '阿和', avatarId: 'egg', roleLabel: '爸爸' };
  const successor = { userId: 'successor', email: 'successor@gmail.com', role: 'member', displayName: '晴子', avatarId: 'tomato', roleLabel: null };
  const path = '/api/households/home/members';
  let rosterFailures = 1;
  let removalFailures = 1;
  let transferred = false;
  const fetcher = vi.fn(async (url: string) => {
    switch (url) {
      case '/api/households': return json([transferred ? home : ownerHousehold, other]);
      case '/api/households/home/inventory':
      case '/api/households/home/shopping':
      case '/api/households/home/invitations':
      case '/api/households/home/oauth-grants':
      case '/api/households/home/mcp-tokens': return json([]);
      // After the transfer the server swaps the two roles.
      case path: return rosterFailures-- > 0 ? status(503)
        : json(transferred ? [{ ...owner, role: 'member' }, { ...successor, role: 'owner' }] : [owner, member, successor]);
      case path + '/member': return status(removalFailures-- > 0 ? 503 : 204);
      case path + '/successor/transfer':
        transferred = true;
        return status(204);
      default: throw new Error(url);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  renderHousehold();

  // The roster is read by itself: no "管理家庭成員" step any more.
  expect(await screen.findByText('無法載入家庭成員，請再試一次。')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '管理家庭成員' })).toBeNull();
  expect(screen.queryByRole('button', { name: '退出家庭' })).toBeNull();
  await user.click(screen.getByRole('button', { name: '重新載入成員' }));
  const list = await screen.findByRole('list');
  const ownerRow = (await within(list).findByText('owner@gmail.com')).closest('li')!;
  expect(within(ownerRow).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(within(ownerRow).getByText('你')).toBeInTheDocument();
  expect(within(ownerRow).getByText('擁有者')).toBeInTheDocument();
  expect(ownerRow.querySelector('svg.portrait')).toHaveAttribute('aria-hidden', 'true');
  expect(ownerRow.querySelector('.badge.label')).toBeNull();
  expect(within(ownerRow).queryByRole('button')).toBeNull();

  const memberRow = within(list).getByText('member@gmail.com').closest('li')!;
  expect(within(memberRow).getByText('阿和', { selector: 'strong' })).toBeInTheDocument();
  expect(within(memberRow).getByText('爸爸')).toHaveTextContent('角色標籤：爸爸');
  expect(within(memberRow).queryByText('你')).toBeNull();
  await user.click(within(memberRow).getByRole('button', { name: '移除成員' }));
  await user.click(screen.getByRole('button', { name: '確認移除成員' }));
  expect(await screen.findByText('無法移除成員，請再試一次。')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '確認移除成員' }));
  expect(screen.queryByText('member@gmail.com')).toBeNull();
  expect(fetcher).toHaveBeenCalledWith(path + '/member', { method: 'DELETE' });

  const successorRow = screen.getByText('successor@gmail.com').closest('li')!;
  await user.click(within(successorRow).getByRole('button', { name: '轉移擁有權' }));
  expect(screen.getByText(/轉移.*successor@gmail.com/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '確認轉移擁有權' }));
  expect(await screen.findByRole('button', { name: '退出家庭' })).toHaveFocus();
  expect(screen.queryByRole('button', { name: '管理家庭邀請' })).toBeNull();
  expect(screen.queryByRole('button', { name: '轉移擁有權' })).toBeNull();
  expect(screen.queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(screen.queryByRole('button', { name: '刪除家庭' })).toBeNull();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  // The roster stays on screen and is read again with the new roles.
  const successorAfter = (await screen.findByText('successor@gmail.com')).closest('li')!;
  expect(within(successorAfter).getByText('擁有者')).toBeInTheDocument();
  expect(within(screen.getByText('owner@gmail.com').closest('li')!).queryByText('擁有者')).toBeNull();
  expect(fetcher.mock.calls.filter(([url]) => url === path)).toHaveLength(3);
  expect(fetcher).toHaveBeenCalledWith(path + '/successor/transfer', { method: 'POST' });
});


test('only owners can confirm household deletion after seeing the backup notice', async () => {
  let fails = true;
  const fetcher = vi.fn(async (path: string) => {
    switch (path) {
      case '/api/households': return json([home, other]);
      case '/api/auth/session': return json({ userId: 'me' });
      case '/api/households/home/oauth-grants':
      case '/api/households/home/mcp-tokens':
      case '/api/households/other/oauth-grants':
      case '/api/households/other/mcp-tokens':
      case '/api/households/home/inventory':
      case '/api/households/home/shopping':
      case '/api/households/other/inventory':
      case '/api/households/other/shopping':
      case '/api/households/other/invitations': return json([]);
      case '/api/households/home/members': return json([me('member')]);
      case '/api/households/other/members': return json([me('owner')]);
      case '/api/households/other?confirm=true': {
        const response = status(fails ? 503 : 204);
        fails = false;
        return response;
      }
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  renderHousehold();

  const picker = await screen.findByLabelText('目前家庭');
  expect(screen.queryByRole('button', { name: '刪除家庭' })).not.toBeInTheDocument();
  await user.selectOptions(picker, 'other');
  const remove = screen.getByRole('button', { name: '刪除家庭' });
  await user.click(remove);
  expect(screen.getByText(/備份保留期/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(fetcher).not.toHaveBeenCalledWith('/api/households/other?confirm=true', expect.anything());
  await user.click(remove);
  await user.click(screen.getByRole('button', { name: '確認刪除家庭' }));
  expect(await screen.findByText('無法刪除家庭，請再試一次。')).toHaveAttribute('role', 'alert');
  await user.click(screen.getByRole('button', { name: '確認刪除家庭' }));

  expect(picker).toHaveValue('home');
  expect(screen.queryByRole('option', { name: '台北家（擁有者）' })).not.toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/households/other?confirm=true', { method: 'DELETE' });
});


test('member actions sit 8px apart and may wrap their labels, and the confirmation keeps its buttons together on the left', async () => {
  const ownerHousehold = { ...home, role: 'owner' };
  const longEmail = 'christopher.alexanderm.wellington@gmail.com';
  const fetcher = vi.fn(async (url: string) => {
    switch (url) {
      case '/api/households': return json([ownerHousehold]);
      case '/api/households/home/inventory':
      case '/api/households/home/shopping':
      case '/api/households/home/invitations':
      case '/api/households/home/oauth-grants':
      case '/api/households/home/mcp-tokens': return json([]);
      case '/api/households/home/members': return json([
        { ...me('owner'), email: 'owner@gmail.com' },
        { userId: 'long', email: longEmail, role: 'member', displayName: longEmail.split('@')[0], avatarId: 'cabbage', roleLabel: null },
      ]);
      default: throw new Error(url);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  try {
    const user = userEvent.setup();
    renderHousehold();
    const row = (await screen.findByText(longEmail)).closest('li')!;
    expect(row).toHaveClass('item', 'member-row');
    expect(getComputedStyle(row).flexWrap).toBe('wrap');
    // The portrait, name and e-mail keep at least 16rem; when the buttons no longer fit beside them they wrap below, right-aligned.
    expect(getComputedStyle(row.querySelector('.identity')!).flexBasis).toBe('16rem');
    const remove = within(row).getByRole('button', { name: '移除成員' });
    const transfer = within(row).getByRole('button', { name: '轉移擁有權' });
    const actions = remove.parentElement!;
    expect(actions).toHaveClass('member-actions');
    expect(transfer.parentElement).toBe(actions);
    const layout = getComputedStyle(actions);
    expect(layout.display).toBe('flex');
    expect(layout.gap).toBe('var(--s2)');
    expect(layout.justifyContent).toBe('flex-end');
    expect(layout.marginLeft).toBe('auto');
    // At 320px or 200% text the labels may wrap inside the button instead of pushing the row sideways.
    for (const button of [remove, transfer]) {
      expect(getComputedStyle(button).whiteSpace).toBe('normal');
      expect(getComputedStyle(button).flexShrink).toBe('1');
    }
    expect(screen.getByText('owner@gmail.com').closest('li')).toHaveClass('member-row');

    await user.click(remove);
    const prompt = screen.getByText('要移除 ' + longEmail + ' 的家庭存取權嗎？');
    const block = prompt.parentElement!;
    expect(block).toHaveClass('confirm-block');
    // A long e-mail in the prompt used to push the page sideways at 320px and 375px.
    expect(getComputedStyle(prompt).overflowWrap).toBe('anywhere');
    const confirm = screen.getByRole('button', { name: '確認移除成員' });
    const buttons = confirm.parentElement!;
    expect(buttons).toHaveClass('confirm-actions');
    expect(within(buttons).getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(getComputedStyle(buttons).gap).toBe('var(--s2)');
    expect(getComputedStyle(buttons).justifyContent).not.toBe('flex-end');
  } finally { sheet.remove(); }
});
