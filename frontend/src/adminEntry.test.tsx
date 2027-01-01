// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminEntry, Gate } from './adminEntry';
import { UpdateContext } from './UpdatePrompt';
import { getRole } from './test/roles';

const download = vi.hoisted(() => vi.fn());
vi.mock('./admin/AdminApp', () => {
  download();
  throw new Error('offline chunk');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('訪客與非管理員不下載模組，管理員下載失敗才顯示重新載入', async () => {
  const props = {check: 'idle' as const, expired:false, retry:vi.fn(), isCurrent:() => true, onMismatch:vi.fn(), onForbidden:vi.fn()};
  const session = {userId:'7fb8cb16-9682-43fd-ab48-e4c0f2dbbcad', email:'ops@example.org',canClaimLegacy:false};
  const view = render(<MemoryRouter><AdminEntry {...props} session={null}/></MemoryRouter>);
  expect(screen.getByText('需要管理員登入')).toBeVisible();
  view.rerender(<MemoryRouter><AdminEntry {...props} session={{...session,isAdmin:false}}/></MemoryRouter>);
  expect(screen.getByText('沒有系統管理權限')).toBeVisible();
  view.rerender(<MemoryRouter><AdminEntry {...props} check="mismatch" session={{...session,isAdmin:true}}/></MemoryRouter>);
  expect(screen.getByText('登入帳號已變更')).toBeVisible();
  expect(download).not.toHaveBeenCalled();
  vi.spyOn(console,'error').mockImplementation(() => {});
  view.rerender(<MemoryRouter><AdminEntry {...props} session={{...session,isAdmin:true}}/></MemoryRouter>);
  expect(await screen.findByText('無法載入系統管理')).toBeVisible();
  expect(download).toHaveBeenCalledOnce();
});

test.each([
  { available: true, fails: false, reloads: 0 },
  { available: true, fails: true, reloads: 1 },
  { available: false, fails: false, reloads: 1 },
])('管理模組載入失敗時重新載入（有更新=$available，更新失敗=$fails）', async ({ available, fails, reloads }) => {
  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  const apply = vi.fn(async () => {
    if (fails) throw new Error('update failed');
  });
  render(<MemoryRouter><UpdateContext.Provider value={{ available, apply, dismiss: vi.fn() }}>
    <Gate kind="chunk"/>
  </UpdateContext.Provider></MemoryRouter>);

  fireEvent.click(getRole('button', { name: '重新載入' }));
  await Promise.resolve();
  expect(apply).toHaveBeenCalledTimes(available ? 1 : 0);
  expect(reload).toHaveBeenCalledTimes(reloads);
});
