// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import LegacyApp from './App';
import { Shell, useLists } from './Shell';
import { useListSync } from './useListSync';
import { ListConflict } from './listRequest';

const inventory = '/api/households/home/inventory';
const shopping = '/api/households/home/shopping';
const milk = { id: 'food/1%?', name: '鮮奶', quantity: 1, unit: '瓶', location: 'fridge',
  category: 'dairy', expiresAt: null, status: 'active', version: 1 };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const item = inventory + '/item?id=food%2F1%25%3F';

function HouseholdLists() {
  const lists = useLists({ householdId: 'home', code: '' });
  return <Shell lists={lists} householdName="台中家" unset={null} household={null} />;
}
const renderAt = (path: string, ui: ReactNode = <HouseholdLists />) =>
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: ui }], { initialEntries: [path] })} />);
const openFoodForm = () => fireEvent.click(document.querySelector('.fab')!);
const clickUse = async (name = '鮮奶') => { fireEvent.click(await screen.findByRole('button', { name: `用掉 ${name}` })); fireEvent.click(await screen.findByRole('button', { name: '全部用完' })); };
const openMore = async (name = '鮮奶') => fireEvent.click(await screen.findByRole('button', { name: `更多操作：${name}` }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

test('an open household sees committed changes on its next poll and stops polling when closed', async () => {
  vi.useFakeTimers();
  let records = [milk];
  const fetcher = vi.fn(async (path: string) => {
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  const { unmount } = renderAt('/inventory');
  await act(async () => {});
  expect(screen.getByText('1 瓶 · 冷藏 · 乳製品 · 未設定到期日')).toBeInTheDocument();

  records = [{ ...milk, quantity: 2, version: 2 }];
  await act(async () => vi.advanceTimersByTimeAsync(14_999));
  expect(screen.queryByText('2 瓶 · 冷藏 · 乳製品 · 未設定到期日')).not.toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByText('2 瓶 · 冷藏 · 乳製品 · 未設定到期日')).toBeInTheDocument();

  const requests = fetcher.mock.calls.length;
  unmount();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(fetcher).toHaveBeenCalledTimes(requests);
});

test('a conflict reloads inventory and the user can act on the current version', async () => {
  let records = [milk];
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    if (path === item && options?.method === 'PUT') {
      records = [{ ...milk, quantity: 2, version: 2 }];
      return json({}, 409);
    }
    if (path === item + '&version=2' && options?.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  renderAt('/inventory');
  await clickUse();
  expect((await screen.findAllByText('家人剛更新了這筆，請重新確認')).length).toBeGreaterThan(0);
  expect(screen.getByText('2 瓶 · 冷藏 · 乳製品 · 未設定到期日')).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith(item, expect.objectContaining({
    method: 'PUT', body: expect.stringContaining('"version":1'),
  }));
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' })); fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  expect(screen.getByText('已刪除 鮮奶')).toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(20));
  const undo = screen.getByRole('button', { name: '復原' });
  undo.focus();
  undo.blur();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
});

test('saving an older food edit alerts the editor and shows the other member’s saved quantity', async () => {
  let records = [milk];
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    if (path === item && options?.method === 'PUT') {
      const submitted = JSON.parse(options.body as string);
      if (submitted.version !== records[0].version) return json({}, 409);
      records = [{ ...milk, quantity: submitted.quantity, version: 3 }];
      return json(records[0]);
    }
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  renderAt('/inventory');
  await openMore(); fireEvent.click(await screen.findByRole('menuitem', { name: '編輯 鮮奶' }));
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '3' } });

  records = [{ ...milk, quantity: 2, location: 'freezer', category: 'vegetable', version: 2 }];
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));

  expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('家人剛更新了這筆，請重新確認'))).toBe(true);
  expect(screen.getByText('2 瓶 · 冷凍 · 蔬菜 · 未設定到期日')).toBeInTheDocument();
  expect(records[0].quantity).toBe(2);
  expect(screen.getByRole('table')).toHaveTextContent('家人的版本');
  expect(screen.getByRole('table')).toHaveTextContent('冷凍');
  expect(screen.getByRole('table')).toHaveTextContent('蔬菜');
  // The panel explains the conflict, so no general conflict notice is left behind it (§5.7).
  expect(screen.queryByRole('button', { name: '關閉儲存衝突提示' })).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('清單已被其他成員更新');
  fireEvent.click(screen.getByRole('button', { name: '用我的修改再存一次' }));
  expect(await screen.findByText('庫存已儲存')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('saving an edit of food the family deleted shows it in the panel without a general conflict notice', async () => {
  let records = [milk];
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    if (path === item && options?.method === 'PUT') return json({}, 409);
    throw new Error(path);
  }));
  renderAt('/inventory');
  await openMore(); fireEvent.click(await screen.findByRole('menuitem', { name: '編輯 鮮奶' }));
  records = [];
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));

  expect(await screen.findByText('這筆已經被家人刪除')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '關閉儲存衝突提示' })).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('清單已被其他成員更新');
});

test('creating and editing food saves one item and uses the version opened in the form', async () => {
  let records = [milk];
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory && options?.method === 'POST') {
      const newFood = JSON.parse(options.body as string);
      const saved = { ...newFood, id: 'added-by-server', version: 1 };
      records = [saved, ...records];
      return json(saved, 201);
    }
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    if (path === item && options?.method === 'PUT') return json({}, 409);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  renderAt('/inventory');
  await act(async () => {});

  openFoodForm();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '米' } });
  fireEvent.click(screen.getByRole('button', { name: '加入清單' }));
  await act(async () => {});
  expect(screen.getByText('米', { selector: 'strong' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  await act(async () => {});

  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' })); fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));
  expect(screen.getByRole('heading', { name: '編輯食材' })).toBeInTheDocument();
  expect(screen.getByLabelText('數量')).toHaveValue(1);
  fireEvent.click(screen.getByRole('button', { name: '取消編輯' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' })); fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));
  records = [records[0], { ...milk, quantity: 2, version: 2 }];
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '3' } });
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '新鮮鮮奶' } });
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));
  await act(async () => {});
  expect((await screen.findAllByText('家人剛更新了這筆，請重新確認')).length).toBeGreaterThan(0);
  expect(fetcher).toHaveBeenCalledWith(item, expect.objectContaining({
    method: 'PUT', body: expect.stringContaining('"version":1'),
  }));
  expect(screen.getByText('2 瓶 · 冷藏 · 乳製品 · 未設定到期日')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '改用家人的版本' }));
  expect(screen.getByLabelText('數量')).toHaveValue(2);
  fireEvent.click(screen.getByRole('button', { name: '取消編輯' }));
});

test.each([[201, '已加入 牛奶'], [500, '「牛奶」沒有加入']])('a queued add finishing after its sheet closes reports status %i', async (status, message) => {
  let releasePost!: () => void;
  let postStarted!: () => void;
  const started = new Promise<void>((resolve) => { postStarted = resolve; });
  const delayed = new Promise<void>((resolve) => { releasePost = resolve; });
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory && options?.method === 'POST') {
      postStarted();
      await delayed;
      return status === 201 ? json({ ...JSON.parse(options.body as string), id: 'server-milk' }, 201) : json({}, status);
    }
    if (path === inventory) return json([]);
    if (path === shopping) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  renderAt('/inventory');
  await act(async () => {});
  openFoodForm();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '牛奶' } });
  fireEvent.click(screen.getByRole('button', { name: '加入清單' }));
  await started;
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  await act(async () => { releasePost(); await Promise.resolve(); });
  expect(await screen.findByText(message)).toBeInTheDocument();
  if (status === 500) {
    fireEvent.click(screen.getByRole('button', { name: '開啟' }));
    expect(await screen.findByLabelText('食材名稱')).toHaveValue('');
  }
});

function deferredResponse() {
  let resolve!: (value: Response) => void;
  let reject!: (reason: Error) => void;
  const response = new Promise<Response>((done, fail) => { resolve = done; reject = fail; });
  return { response, resolve, reject };
}

test.each(['read', 'write'])('a poll missed during an in-flight %s runs as soon as the list is free', async (busy) => {
  vi.useFakeTimers();
  const request = deferredResponse();
  let records = [milk];
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === shopping) return json([]);
    if (path === item) return request.response;
    if (path === inventory) {
      reads++;
      return busy === 'read' && reads === 2 ? request.response : json(records);
    }
    throw new Error(path);
  }));

  renderAt('/inventory');
  await act(async () => {});
  if (busy === 'write') { fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' })); fireEvent.click(screen.getByRole('button', { name: '全部用完' })); }
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(reads).toBe(busy === 'read' ? 2 : 1);

  records = [{ ...milk, quantity: 5, version: 3 }];
  await act(async () => request.resolve(busy === 'read' ? json([milk]) : json({ ...milk, status: 'consumed', version: 2 })));
  expect(screen.getByText('5 瓶 · 冷藏 · 乳製品 · 未設定到期日')).toBeInTheDocument();
  expect(reads).toBe(busy === 'read' ? 3 : 2);
});

test.each(['resolve', 'reject'])('a superseded background read can %s without rolling back a local edit', async (outcome) => {
  vi.useFakeTimers();
  const deferredPoll = deferredResponse();
  const deferredWrite = deferredResponse();
  let readCount = 0;
  let committed = false;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === inventory) return ++readCount === 2 ? deferredPoll.response : json(committed ? [] : [milk]);
    if (path === shopping) return json([]);
    if (path === item) return deferredWrite.response;
    throw new Error(path);
  }));
  renderAt('/inventory');
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(readCount).toBe(2);
  fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
  const action = screen.getByRole('button', { name: '全部用完' });
  fireEvent.click(action);
  expect(action).toBeDisabled();
  await act(async () => {
    if (outcome === 'resolve') deferredPoll.resolve(json([]));
    else deferredPoll.reject(new Error('outdated fetch failed'));
  });
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(readCount).toBe(2);
  committed = true;
  await act(async () => deferredWrite.resolve(json({ ...milk, status: 'consumed', version: 2 })));
  expect(screen.getByText('鮮奶 已用完')).toBeInTheDocument();
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
});

test.each(['resolve', 'reject'])('an inventory save can %s after the household closes', async (outcome) => {
  const deferred = deferredResponse();
  let signal: AbortSignal | null | undefined;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory) return json([milk]);
    if (path === shopping) return json([]);
    if (path === item) { signal = options?.signal; return deferred.response; }
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  const { unmount } = renderAt('/inventory');
  await clickUse();
  unmount();
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    if (outcome === 'resolve') deferred.resolve(json({ ...milk, status: 'consumed' }));
    else deferred.reject(new Error('old request failed'));
  });
  expect(fetcher.mock.calls.filter(([path]) => path === inventory)).toHaveLength(1);
});

test.each(['resolve', 'reject'])('a conflict reload can %s after the household closes', async (outcome) => {
  const deferred = deferredResponse();
  let reads = 0;
  let signal: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    if (path === shopping) return json([]);
    if (path === item) return json({}, 409);
    if (++reads === 1) return json([milk]);
    signal = options?.signal;
    return deferred.response;
  }));
  const { unmount } = renderAt('/inventory');
  await clickUse();
  // The use action explains its own conflict, so wait for the conflict reload itself to start.
  await waitFor(() => expect(signal).toBeDefined());
  unmount();
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    if (outcome === 'resolve') deferred.resolve(json([]));
    else deferred.reject(new Error('old request failed'));
  });
});

test.each([401, 403])('a transient poll failure preserves the display and %s clears inaccessible lists', async (denied) => {
  vi.useFakeTimers();
  let status = 200;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === shopping) return json([]);
    if (status === -1) throw new TypeError('offline');
    return json([milk], status);
  }));
  renderAt('/inventory');
  await act(async () => {});
  status = -1;
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();

  status = 503;
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();

  status = denied;
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByRole('alert')).toHaveTextContent('無法載入清單');
  expect(screen.queryByText(`伺服器錯誤 ${denied}`)).not.toBeInTheDocument();
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
});

test.each([[409, 503], [409, 403], [503, 503]])('a %s save reports the result of a failed %s reload', async (saveStatus, reloadStatus) => {
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === shopping) return json([]);
    if (path === item) return json({}, saveStatus);
    return json([milk], ++reads === 1 ? 200 : reloadStatus);
  }));
  renderAt('/inventory');
  const consumed = await screen.findByRole('button', { name: '用掉 鮮奶' });
  fireEvent.click(consumed);
  fireEvent.click(await screen.findByRole('button', { name: '全部用完' }));
  if (reloadStatus === 403) {
    await screen.findAllByRole('alert');
    expect(screen.getAllByRole('alert').some((alert) => alert.textContent!.includes('無法載入清單'))).toBe(true);
    expect(consumed).not.toBeInTheDocument();
  } else {
    expect((await screen.findAllByText(saveStatus === 409 ? '家人剛更新了這筆，請重新確認' : '沒有儲存成功，請再試一次。')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '用掉 鮮奶' })).toBeEnabled();
  }
});

test('pairing-code mode keeps whole-list writes and its data after a rejected save', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'paired');
  let status = 503;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (options?.method === 'PUT') return new Response(null, { status });
    if (path === '/api/inventory') return json([{ ...milk, version: undefined }]);
    return json([{ id: 's1', name: '洋蔥', completed: false }]);
  });
  vi.stubGlobal('fetch', fetcher);
  renderAt('/inventory', <LegacyApp />);
  const consumed = await screen.findByRole('button', { name: '用掉 鮮奶' });
  fireEvent.click(consumed);
  fireEvent.click(await screen.findByRole('button', { name: '全部用完' }));
  await screen.findAllByRole('alert');
  expect(screen.getAllByText('沒有儲存成功，請再試一次。').length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: '用掉 鮮奶' })).toBeEnabled();

  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  status = 204;
  fireEvent.click(screen.getByRole('link', { name: '今天' }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '加入採買清單' })));
  expect(screen.getByText('已把 1 項加入採買清單')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '已在採買清單' })).toBeDisabled();
  fireEvent.click(screen.getByRole('link', { name: '查看' }));
  expect(screen.getByRole('checkbox', { name: '鹽' })).toBeInTheDocument();
  await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: '洋蔥' })));
  expect(screen.getByRole('checkbox', { name: '洋蔥' })).toBeChecked();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '移除 洋蔥' })));
  expect(screen.queryByRole('checkbox', { name: '洋蔥' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: '庫存' }));
  fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(await screen.findByRole('button', { name: '全部用完' }));
  expect(fetcher).toHaveBeenCalledWith('/api/inventory', expect.objectContaining({
    method: 'PUT', body: expect.stringContaining('"status":"consumed"'),
  }));
  expect(await screen.findByText('鮮奶 已用完')).toBeInTheDocument();
});

test('migrated inventory with incompatible fields stays usable and keeps unknown JSON', async () => {
  const legacy = { id: 'legacy', name: '舊食材', version: 1, quantity: {}, unit: { symbol: 'bottle' },
    location: 'garage', category: 'constructor', expiresAt: ['tomorrow'], status: {}, createdAt: false,
    custom: { labels: ['local'] } };
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory) return json([legacy, { ...milk, expiresAt: '2026-02-30' }]);
    if (path === shopping) return json([]);
    if (path === inventory + '/item?id=legacy' && options?.method === 'PUT') {
      const saved = JSON.parse(options.body as string);
      expect(saved).toMatchObject({ custom: { labels: ['local'] }, version: 1 });
      return json({ ...saved, version: 2 });
    }
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  renderAt('/inventory');
  await screen.findByText('舊食材', { selector: 'strong' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作：舊食材' }));
  const edit = await screen.findByRole('menuitem', { name: '編輯 舊食材' });
  expect(screen.getByText('1 份 · 冷藏 · 其他 · 未設定到期日')).toBeInTheDocument();
  expect(screen.getByText('1 瓶 · 冷藏 · 乳製品 · 未設定到期日')).toBeInTheDocument();
  fireEvent.click(edit);
  expect(screen.getByLabelText('數量')).toHaveValue(1);
  expect(screen.getByLabelText('到期日', { selector: 'input' })).toHaveValue('');
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));
  expect(await screen.findByText('庫存已儲存')).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith(inventory + '/item?id=legacy', expect.objectContaining({
    method: 'PUT', body: expect.stringContaining('"custom":{"labels":["local"]}'),
  }));
});

test('legacy item defaults, date suggestions, location filters, and recipe display work in a shared household', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-22T06:00:00Z'));
  const records = [
    { ...milk, id: 'eggs', name: '雞蛋', category: 'protein', expiresAt: '2026-11-22' },
    { ...milk, id: 'greens', name: '菠菜', category: 'vegetable', expiresAt: '2026-11-24' },
    { ...milk, id: 'salt', name: '鹽', location: 'pantry', expiresAt: '2026-12-02' },
    { ...milk, id: 'oil', name: '食用油', location: 'pantry' },
    { id: 'legacy', name: '舊食材', version: 1 },
  ];
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory && options?.method === 'POST') return json({ ...JSON.parse(options.body as string), id: 'added-legacy', version: 1 }, 201);
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    if (path === inventory + '/item?id=eggs') return json({ ...records[0], status: 'consumed', version: 2 });
    if (path === '/api/households/home/recipes/recommendations') return json({ mode: 'none', date: '2026-11-22', recipes: [] });
    throw new Error(`${options?.method} ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  renderAt('/today');
  await act(async () => {});
  expect(screen.getByText('今天到期')).toBeInTheDocument();
  expect(screen.getByText('3 天內到期')).toBeInTheDocument();
  // A household gets recommendations instead of the fixed recipe; nothing to cook searches for the most urgent food.
  expect(screen.getByRole('link', { name: /用 Google 搜尋「雞蛋 食譜」/ })).toBeInTheDocument();
  expect(screen.queryByText('缺少材料')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: '庫存' }));

  fireEvent.click(screen.getByRole('button', { name: '更多操作：舊食材' })); fireEvent.click(screen.getByRole('menuitem', { name: '編輯 舊食材' }));
  expect(screen.getByLabelText('數量')).toHaveValue(1);
  expect(screen.getByLabelText('單位')).toHaveValue('份');
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(screen.getByLabelText('分類')).toHaveValue('other');
  fireEvent.click(screen.getByRole('button', { name: '取消編輯' }));

  openFoodForm();
  const input = screen.getByLabelText('食材名稱');
  fireEvent.change(input, { target: { value: ' ' } });
  fireEvent.submit(input.closest('form')!);
  // The two lists and the today page's recommendations; a blank name sends nothing.
  expect(fetcher).toHaveBeenCalledTimes(3);
  fireEvent.change(input, { target: { value: '牛奶' } });
  const expiryDate = screen.getByLabelText('到期日', { selector: 'input' });
  expect(expiryDate).toHaveValue('2026-11-29');
  fireEvent.change(expiryDate, { target: { value: '2026-11-27' } });
  fireEvent.change(input, { target: { value: '牛奶一瓶' } });
  expect(expiryDate).toHaveValue('2026-11-27');
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '4' } });
  fireEvent.change(screen.getByLabelText('單位'), { target: { value: '瓶' } });
  fireEvent.click(screen.getByRole('button', { name: /更多欄位/ }));
  fireEvent.click(screen.getByRole('radio', { name: '冷凍' }));
  fireEvent.change(screen.getByLabelText('分類'), { target: { value: 'other' } });

  fireEvent.click(screen.getByRole('button', { name: '加入清單' }));
  await act(async () => {});
  expect(fetcher.mock.calls.filter(([path, options]) => path === inventory && (options as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  fireEvent.click(screen.getByRole('button', { name: '冷藏' }));
  expect(screen.getByRole('button', { name: '冷藏' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByRole('button', { name: '更多操作：鹽' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '更多操作：雞蛋' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 雞蛋' }));
  expect(screen.getByRole('heading', { name: '編輯食材' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '取消編輯' }));
});

test.each([
  ['family mode', { householdId: 'home', code: '' }, inventory + '/item?id=food%2F1%25%3F'],
  ['legacy pairing-code mode', { code: '123456' }, '/api/inventory'],
] as const)('editing an existing item sends an update in %s', async (_mode, scope, expectedPath) => {
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory || path === '/api/inventory') return json([milk]);
    if (path === shopping || path === '/api/shopping') return json([]);
    if (options?.method === 'PUT') return json(path === '/api/inventory'
      ? [{ ...milk, quantity: 4, version: 2 }]
      : { ...milk, quantity: 4, version: 2 });
    throw new Error(`${path} ${options?.method}`);
  });
  vi.stubGlobal('fetch', fetcher);
  function App() { return <Shell lists={useLists(scope)} householdName="家" unset={null} household={null} />; }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] })} />);
  await screen.findByRole('button', { name: '用掉 鮮奶' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '4' } });
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));
  expect(await screen.findByText('庫存已儲存')).toBeInTheDocument();
  const update = fetcher.mock.calls.find(([path, options]) => path === expectedPath && options?.method === 'PUT');
  expect(update).toBeDefined();
  expect(update?.[1]?.body).toContain('"quantity":4');
  if ('householdId' in scope) expect(update?.[1]?.body).toContain('"version":1');
  else expect(JSON.parse(update?.[1]?.body as string)).toHaveLength(1);
});

test('a queued inventory update and a waiting use action both apply to the latest saved list', async () => {
  let records = [milk];
  let releaseFirst!: () => void;
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => { startedFirst = resolve; });
  const firstDelay = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let saveCount = 0;
  const read = async () => records;
  const save = async (_scope: { householdId?: string; code: string }, _previous: typeof records, next: typeof records) => {
    if (++saveCount === 1) { startedFirst(); await firstDelay; }
    records = next.map((entry) => ({ ...entry, version: (entry.version ?? 0) + 1 }));
    return records;
  };
  function Harness() {
    const list = useListSync({ householdId: 'home', code: '' }, read, save, 'saved', () => {});
    return <>
      <button onClick={() => void list.update((current) => [{ ...milk, id: 'new', name: '新食材' }, ...current], { wait: true })}>加入佇列</button>
      <button onClick={() => void list.update((current) => current.map((entry) => entry.id === milk.id ? { ...entry, status: 'consumed' } : entry), { wait: true })}>用掉鮮奶</button>
      <output>{JSON.stringify(list.entries)}</output>
    </>;
  }
  render(<Harness />);
  await screen.findByText(/鮮奶/);
  fireEvent.click(screen.getByRole('button', { name: '加入佇列' }));
  await firstStarted;
  fireEvent.click(screen.getByRole('button', { name: '用掉鮮奶' }));
  releaseFirst();
  await waitFor(() => {
    expect(screen.getByText(/新食材/)).toHaveTextContent('"name":"新食材"');
    expect(screen.getByText(/新食材/)).toHaveTextContent('"status":"consumed"');
  });
});

test('list sync skips concurrent non-waiting saves and reports pairing-code conflicts', async () => {
  let finish!: () => void;
  const save = vi.fn((_scope: unknown, _previous: typeof milk[], next: typeof milk[]) => new Promise<typeof milk[]>((resolve) => { finish = () => resolve(next); }));
  const read = async () => [milk];
  const report = vi.fn();
  const scope = { code: '123456' };
  const hook = renderHook(() => useListSync(scope, read, save, '已存', report));
  await act(async () => {});
  let first!: string;
  act(() => { void hook.result.current.update([milk]).then((value) => { first = value; }); });
  await waitFor(() => expect(hook.result.current.pending).toBe(true));
  await act(async () => expect(await hook.result.current.update([milk])).toBe('skipped'));
  await act(async () => { finish(); await Promise.resolve(); });
  expect(first).toBe('saved');
  expect(save).toHaveBeenCalledTimes(1);

  save.mockRejectedValueOnce(new ListConflict());
  await act(async () => expect(await hook.result.current.update([milk])).toBe('conflict'));
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ conflict: true }));

  // A caller that explains the conflict itself gets the outcome but no general conflict notice.
  report.mockClear();
  save.mockRejectedValueOnce(new ListConflict());
  await act(async () => expect(await hook.result.current.update([milk], { silent: true, ownConflict: true })).toBe('conflict'));
  expect(report).not.toHaveBeenCalled();
});

test('a waiting update is skipped when its household closes before the prior save ends', async () => {
  let release!: () => void;
  const read = async () => [milk];
  const save = async (_scope: unknown, _previous: typeof milk[], next: typeof milk[]) => {
    await new Promise<void>((resolve) => { release = resolve; });
    return next;
  };
  let scope = { householdId: 'home', code: '' };
  const hook = renderHook(() => useListSync(scope, read, save, 'saved', () => {}));
  await act(async () => {});
  let first!: Promise<string>;
  let second!: Promise<string>;
  act(() => {
    first = hook.result.current.update([milk], { wait: true });
    second = hook.result.current.update([milk], { wait: true });
  });
  scope = { householdId: 'other', code: '' };
  hook.rerender();
  await act(async () => { release(); await Promise.resolve(); });
  expect(await first).toBe('skipped');
  expect(await second).toBe('skipped');
});
