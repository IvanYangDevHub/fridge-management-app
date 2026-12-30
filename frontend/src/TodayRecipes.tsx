import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { daysBetween } from './expiryDates';
import { expiry } from './food';
import type { FoodItem } from './inventoryApi';
import { formatUpdated, lockProps, useWriteLock } from './offline';
import { listedAs, type Recipe, type RecipeMissing, type RecipeMode, type ShoppingBasis } from './recipeApi';
import type { ShellApp } from './Shell';
import { icons } from './ui';
import type { AddResult } from './useAddGuard';
import { useRecipes } from './useRecipes';

/** A message shown in a recipe until it is pressed again or closed (§5.4); unconfirmed results are the guard's. */
type Feedback = Extract<AddResult, { kind: 'failed' | 'partial' | 'unreachable' }>;

const ledes: Record<Exclude<RecipeMode, 'none'>, [ReactNode, string, string]> = {
  expiring: [icons.history, '先用快到期的食材', '，3 天內到期的會標出來。'],
  pantry: [icons.inventory, '用冰箱裡的食材', '，今天沒有快到期的東西。'],
  fallback: [icons.inventory, '用冰箱裡其他食材', '，快到期的食材暫時配不出菜。'],
};

const timeLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateLabel = (date: string) => `${Number(date.slice(5, 7))}月${Number(date.slice(8))}日`;

/** §4.1: how soon a used food expires, counted from `today`; nothing beyond three days or without a date. */
function due(expiresAt: string | null, today: string) {
  if (!expiresAt) return null;
  const days = daysBetween(today, expiresAt);
  if (days < 0) return { text: '已過期', className: 'expired' };
  if (days > 3) return null;
  return { text: days === 0 ? '今天到期' : days === 1 ? '明天到期' : `${days} 天後到期`, className: days === 0 ? 'today' : 'soon' };
}

function feedbackOf(feedback: Feedback) {
  if (feedback.kind === 'partial') return [`只加入了 ${feedback.names.length} 項：${feedback.names.join('、')}`, '其餘沒有加入，請再試一次。'];
  if (feedback.kind === 'unreachable') return ['網路中斷，可能只加入了一部分', '連線後會重新整理採買清單，請再確認一次。'];
  return ['沒有加入採買清單', feedback.message === null ? '重新整理後確認一項都沒有加入，請再試一次。' : `${feedback.message}，請再試一次。`];
}

/** #78: the today page's "今晚吃什麼" for a household: what its food can make tonight, and buying what is missing. */
export default function TodayRecipes({ app, active }: { app: ShellApp; active: FoodItem[] }) {
  const { view, today, offline, retry, reload } = useRecipes(app);
  const [open, setOpen] = useState<string[]>([]);
  /** `recipeId:missing.key` of the boxes unticked; every other one starts ticked. */
  const [unchecked, setUnchecked] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({});
  const heading = useRef<HTMLHeadingElement>(null);
  /** The recipe whose addition just ended with focus still on its action: that action takes focus once it is shown. */
  const focusAction = useRef<string | null>(null);
  /**
   * The recipe holding focus, kept by its focus and blur events. React leaves out the blur a removal causes, so a
   * recipe removed with focus still holds it here; a press elsewhere on the page (nothing focused) lets it go.
   */
  const focused = useRef<string | null>(null);
  const { onResult } = app.addGuard;
  // Read when an addition ends, which may be after the recipe was closed or left the recommendations.
  const openNow = useRef(open);
  openNow.current = open;

  useLayoutEffect(() => {
    onResult.current = (recipeId, result) => {
      // Only focus still on that recipe's action, or lost when it was replaced, goes back to it: a user who moved on to
      // something else while waiting keeps their place.
      const active = document.activeElement as HTMLElement;
      if (active === document.body || active.closest<HTMLElement>('[data-recipe-action]')?.dataset.recipeAction === recipeId) {
        focusAction.current = recipeId;
      }
      // Closed, or gone from the recommendations, meanwhile: the result goes into a toast and the recipe keeps nothing of it.
      const shown = openNow.current.includes(recipeId) && shownIds.current.includes(recipeId);
      setFeedback((all) => {
        const { [recipeId]: _previous, ...others } = all;
        return !shown || result.kind === 'saved' || result.kind === 'unknown' ? others : { ...others, [recipeId]: result };
      });
      return shown;
    };
    return () => { onResult.current = null; };
  }, []);
  // The reconnect has read the shopping list again: what it holds now says more than "the network went" (§5.4).
  const reconnected = app.lists.connection.status === 'done';
  useEffect(() => {
    if (reconnected) setFeedback((all) => Object.fromEntries(Object.entries(all).filter(([, shown]) => shown.kind !== 'unreachable')));
  }, [reconnected]);
  useEffect(() => {
    const id = focusAction.current;
    if (id === null) return;
    focusAction.current = null;
    const action = [...document.querySelectorAll<HTMLElement>('[data-recipe-action]')].find((element) => element.dataset.recipeAction === id);
    // Some added and the rest left unticked: the button waits for a tick, so focus goes to the first box still to tick.
    const target = action instanceof HTMLButtonElement && action.disabled
      ? document.getElementById(`d-${id}`)?.querySelector<HTMLElement>('input[type="checkbox"]:not(:checked):not(:disabled)')
      : action;
    target?.focus();
  });

  // A recipe gone from a newer answer closes; focus that went with it moves to the heading (§3.2). A refresh while
  // nothing in it was focused leaves focus (and the scroll) alone.
  const ids = view.kind === 'shown' ? view.recipes.map((recipe) => recipe.id) : [];
  const shownIds = useRef(ids);
  useLayoutEffect(() => {
    const gone = shownIds.current.filter((id) => !ids.includes(id));
    shownIds.current = ids;
    if (!gone.length) return;
    setOpen((current) => current.filter((id) => !gone.includes(id)));
    setFeedback((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !gone.includes(id))));
    if (focused.current !== null && gone.includes(focused.current) && document.activeElement === document.body) heading.current!.focus();
  }, [ids.join('\n')]);
  // Focus lost some other way (a control inside a recipe removed) no longer belongs to that recipe.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) focused.current = null;
  });

  function toggle(recipe: Recipe) {
    if (!open.includes(recipe.id)) return setOpen([...open, recipe.id]);
    setOpen(open.filter((id) => id !== recipe.id));
    setFeedback(({ [recipe.id]: _closed, ...others }) => others);
  }

  let body: ReactNode;
  if (view.kind === 'loading') body = <div className="card recipes" aria-busy="true">
    {[0, 1, 2].map((index) => <div className="sk-recipe" aria-hidden="true" key={index}><div className="sk sk-title" /><div className="sk sk-meta" /></div>)}
    <p className="sr-only" role="status">正在找今晚可以煮的菜…</p>
  </div>;
  else if (view.kind === 'error' || view.kind === 'denied') body = <div className="card recipes">
    <div className="recipe-state is-error" role="alert">{icons.alert}
      <strong>{view.kind === 'error' ? '暫時無法取得推薦' : '目前無法查看這個家庭的推薦'}</strong>
      <p>{view.kind === 'error' ? '其他內容不受影響，可以再試一次。' : '家庭成員權限可能有變動，請重新載入確認。'}</p>
      <button type="button" className="btn secondary" onClick={view.kind === 'error' ? retry : reload}>{icons.refresh}{view.kind === 'error' ? '重試' : '重新載入'}</button>
    </div>
  </div>;
  else if (view.kind !== 'shown') body = <div className="card recipes">
    <div className="recipe-state is-offline">{icons.wifiOff}
      <strong>{view.kind === 'old-empty' ? '先前的推薦都用到已過期的食材' : '離線中，還沒有可以看的推薦'}</strong>
      <p>{view.kind === 'old-empty' ? '連上網路後會重新推薦。' : '連上網路後會自動載入。'}</p>
    </div>
  </div>;
  else {
    const note = view.old
      ? <p className="recipe-note">這是先前的推薦（{dateLabel(view.date)} {timeLabel.format(view.fetchedAt)} 更新）{view.removed ? `，已拿掉 ${view.removed} 道用到過期食材的菜` : ''}。{offline ? '離線中只能瀏覽。' : ''}</p>
      : offline && <p className="recipe-note">離線中，顯示 {formatUpdated(view.fetchedAt)} 的推薦，只能瀏覽。</p>;
    const stale = view.stale && <p className="recipe-stale" role="status"><span>推薦沒有更新到最新。</span>
      <button type="button" className="btn ghost" onClick={retry}>{icons.refresh}重試</button></p>;
    if (view.mode === 'none') {
      // §4.4: the most urgent food not expired yet, from the inventory shown now.
      const name = active.find((item) => expiry(item).rank !== 0)?.name;
      const query = name ? `${name} 食譜` : '家常菜 食譜';
      body = <div className="card recipes">{note}
        <div className="recipe-state">{icons.bulb}<strong>冰箱裡的食材暫時配不出內建的菜</strong>
          <p>{name ? '可以上網找找看用這項食材的做法。' : '可以上網找找家常菜的做法。'}</p>
          {offline ? <p className="recipe-note">連上網路後，可以用 Google 搜尋「{query}」。</p>
            : <a className="btn secondary recipe-search" href={`https://www.google.com/search?q=${encodeURIComponent(query)}`} target="_blank"
              rel="noopener noreferrer">{icons.search}<span>用 Google 搜尋「{query}」<span className="sr-only">（在新分頁開啟）</span></span></a>}
        </div>
        {stale}
      </div>;
    } else {
      const [icon, lead, rest] = ledes[view.mode];
      body = <div className="card recipes">{note}
        {!view.old && <p className={`recipe-lede${view.mode === 'expiring' ? ' is-expiring' : ''}`}>{icon}<span><strong>{lead}</strong>{rest}</span></p>}
        <ul className="recipe-list">{view.recipes.map((recipe) => {
          const expanded = open.includes(recipe.id);
          return <li className="recipe-item" key={recipe.id} onFocus={() => { focused.current = recipe.id; }} onBlur={() => { focused.current = null; }}>
            <h3><button type="button" className="recipe-toggle" aria-expanded={expanded} aria-controls={expanded ? `d-${recipe.id}` : undefined}
              onClick={() => toggle(recipe)}>
              <span className="recipe-name"><span className="recipe-title">{recipe.title}</span>
                {recipe.missing.length ? <span className="status short">缺 {recipe.missing.length} 樣</span> : <span className="status">現在就能煮</span>}</span>
              <span className="recipe-uses">用到 {recipe.uses.map((use, index) => {
                const when = due(use.expiresAt, today);
                return <Fragment key={index}>{index > 0 && '、'}{use.name}
                  {when && <span className={`use-when${when.className === 'expired' ? ' is-expired' : ''}`}>（{when.text}）</span>}</Fragment>;
              })}</span>
              {icons.down}
            </button></h3>
            {expanded && <RecipeDetail app={app} recipe={recipe} basis={view.basis} today={today} unchecked={unchecked} feedback={feedback[recipe.id]}
              setChecked={(key, checked) => setUnchecked((keys) => checked ? keys.filter((entry) => entry !== key) : [...keys, key])}
              add={(wanted) => {
                setFeedback(({ [recipe.id]: _pressed, ...others }) => others);
                void app.addGuard.add(recipe, wanted, view.basis);
              }} />}
          </li>;
        })}</ul>
        {stale}
      </div>;
    }
  }

  return <section className="section" aria-labelledby="recipe-title">
    <div className="section-title"><h2 id="recipe-title" ref={heading} tabIndex={-1}>今晚吃什麼</h2></div>
    {body}
  </section>;
}

/** §4.2: the steps, the food used, what is missing (with boxes to buy it) and the staples it takes. */
function RecipeDetail({ app, recipe, basis, today, unchecked, feedback, setChecked, add }: {
  app: ShellApp; recipe: Recipe; basis: ShoppingBasis; today: string; unchecked: string[]; feedback?: Feedback;
  setChecked: (key: string, checked: boolean) => void; add: (wanted: RecipeMissing[]) => void;
}) {
  const lock = useWriteLock();
  const guard = app.addGuard;
  const { shopping } = app.lists;
  const keyOf = (missing: RecipeMissing) => `${recipe.id}:${missing.key}`;
  const rows = recipe.missing.map((missing) => ({ missing, listed: listedAs(missing, shopping.entries, basis), waiting: guard.waiting(missing, basis) }));
  const blocked = rows.filter((row) => row.waiting).map((row) => row.missing);
  const paused = blocked.length > 0;
  const choosable = rows.filter((row) => !row.listed && !row.waiting).map((row) => row.missing);
  const wanted = choosable.filter((missing) => !unchecked.includes(keyOf(missing)));
  const mine = guard.busy?.recipeId === recipe.id;

  return <div className="recipe-detail" id={`d-${recipe.id}`}>
    <div><h4>做法</h4><ol className="recipe-steps">{recipe.steps.map((step, index) => <li key={index}>{step}</li>)}</ol></div>
    <div><h4>用到的食材</h4><ul className="recipe-ingredients">{recipe.uses.map((use, index) => {
      const when = due(use.expiresAt, today);
      return <li key={index}>{use.name}{when && <span className={`status ${when.className}`}>{when.text}</span>}</li>;
    })}</ul></div>
    {rows.length > 0 && <fieldset className="recipe-missing">
      <legend>缺料{choosable.length && !paused ? '（勾選要買的）' : ''}</legend>
      <ul className="missing-list">{rows.map(({ missing, listed, waiting }) => listed
        ? <li className="missing-listed" key={missing.key}>{icons.check}<span>{missing.name}</span><span className="status">已在採買清單</span>
          {listed.name.trim() !== missing.name.trim() && <span className="missing-as">清單上是「{listed.name}」</span>}</li>
        : waiting
          ? <li className="missing-listed is-unknown" key={missing.key}>{icons.alert}<span>{missing.name}</span><span className="status unconfirmed">待確認</span></li>
          : <li key={missing.key}><label className={`check${lock.readOnly ? ' is-locked' : ''}`}>
            {/* A press on the box or its label, or Space, is a click: cancelling it keeps the box as it was. */}
            <input type="checkbox" checked={!unchecked.includes(keyOf(missing))} {...lockProps(lock, mine, paused)}
              onClick={(event) => lock.block(event)} onChange={(event) => {
                if (lock.block()) return;
                setChecked(keyOf(missing), event.target.checked);
              }} />
            <span>{missing.name}</span></label></li>)}</ul>
    </fieldset>}
    {recipe.seasonings.length > 0 && <p className="recipe-seasoning">常備配料（不算缺料）：{recipe.seasonings.join('、')}</p>}
    {rows.length > 0 && <RecipeActions kind={paused ? 'resync' : choosable.length ? 'add' : 'done'}>{(ref) => {
      if (paused) {
        const retried = guard.unconfirmed.some((batch) => batch.retried && blocked.some((missing) => batch.names.includes(missing.name.trim())));
        const names = blocked.map((missing) => missing.name).join('、');
        return <>
          <div className="recipe-feedback is-unknown" role="alert">
            <strong>{retried ? '還是' : '暫時'}無法確認是否已加入：{names}</strong>
            {retried ? '請稍後再重新整理採買清單。' : '請重新整理採買清單，確認後再加入。'}
          </div>
          <button ref={ref} type="button" className="btn secondary block" data-recipe-action={recipe.id} {...lockProps(lock, guard.busy !== null)}
            onClick={(event) => {
              if (!lock.block(event)) void guard.resync(recipe.id);
            }}>{mine ? <><i className="spinner" aria-hidden="true" />正在確認採買清單…</> : <>{icons.refresh}重新整理採買清單</>}</button>
        </>;
      }
      const message = feedback && feedbackOf(feedback);
      return <>
        {message && <div className="recipe-feedback" role="alert"><strong>{message[0]}</strong>{message[1]}</div>}
        {choosable.length ? <button ref={ref} type="button" className="btn secondary block" data-recipe-action={recipe.id}
          {...lockProps(lock, shopping.pending || guard.busy !== null, !wanted.length)} onClick={(event) => {
            if (!lock.block(event)) add(wanted);
          }}>{mine ? <><i className="spinner" aria-hidden="true" />{guard.busy!.phase === 'adding' ? '加入中…' : '正在確認採買清單…'}</>
            : <>{icons.plus}{!wanted.length ? '加入採買清單' : feedback?.kind === 'partial' ? `加入剩下 ${wanted.length} 項` : `加入採買清單（${wanted.length} 項）`}</>}</button>
          : <p ref={ref} className="recipe-done" tabIndex={-1} data-recipe-action={recipe.id}>{icons.check}<span>缺料都在採買清單了</span>
            <Link className="more-link" to="/shopping">查看採買清單</Link></p>}
      </>;
    }}</RecipeActions>}
  </div>;
}

/**
 * The recipe's action; when it is replaced by another one (the button by "缺料都在採買清單了"), focus that went with it
 * follows. Only focus it held: a background refresh replacing it while nothing was focused leaves focus alone.
 */
function RecipeActions({ kind, children }: {
  kind: 'add' | 'resync' | 'done'; children: (ref: (element: HTMLElement | null) => void) => ReactNode;
}) {
  const action = useRef<HTMLElement | null>(null);
  const shownKind = useRef(kind);
  /** Focus is in the action (React leaves out the blur its removal causes). */
  const held = useRef(false);
  useLayoutEffect(() => {
    if (shownKind.current === kind) return;
    shownKind.current = kind;
    if (held.current && document.activeElement === document.body) action.current!.focus();
  }, [kind]);
  return <div className="recipe-actions" onFocus={() => { held.current = true; }} onBlur={() => { held.current = false; }}>
    {children((element) => { action.current = element; })}</div>;
}
