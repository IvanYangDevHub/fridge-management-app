import { useEffect } from 'react';
import { Link } from 'react-router';
import { activeFood, expiry, FoodRow, suggestRecipe } from './food';
import { lockProps, useWriteLock } from './offline';
import { clearCachedRecipes } from './offlineData';
import type { ShellApp } from './Shell';
import TodayRecipes from './TodayRecipes';
import { AddFoodButton, Empty, Gate, icons, PageHeader } from './ui';

const dateLabel = () => new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'long', day: 'numeric', weekday: 'long' }).format(new Date());

export default function TodayPage({ app }: { app: ShellApp }) {
  const { lists } = app;
  const { shopping } = lists;
  const lock = useWriteLock();
  const active = activeFood(lists.inventory.entries).filter((item) => !app.hiddenDeleteIds.includes(item.id));
  const urgent = active.filter((item) => expiry(item).rank <= 2);
  const recipe = suggestRecipe(active, urgent);
  const toBuy = recipe.missing.filter((ingredient) => !shopping.entries.some((item) => item.name === ingredient));
  const { householdId } = lists.scope;
  // Refused the lists, the household's recommendations go too (§3.2); a list that merely failed to load keeps them.
  useEffect(() => {
    if (lists.denied && lists.owner) clearCachedRecipes(lists.owner);
  }, [lists.denied]);

  async function addMissing() {
    if (lock.block()) return;
    const added = toBuy.map((name) => ({ id: crypto.randomUUID(), name, completed: false }));
    if (await shopping.update([...shopping.entries, ...added]) === 'saved') {
      lists.setToast({ message: `已把 ${added.length} 項加入採買清單`, link: <Link to="/shopping">查看</Link> });
    }
  }

  return <>
    <PageHeader app={app} title="今天" sub={dateLabel()}><AddFoodButton app={app} /></PageHeader>
    <Gate app={app} rows={3} list="inventory">{active.length === 0
      ? <Empty icon={icons.inventory} title="冰箱還是空的" text="按右下角的「＋」加入第一項食材，快到期的東西會出現在這裡。">
          <button type="button" className="btn primary" {...lockProps(lock)} onClick={(event) => {
            if (!lock.block(event)) app.openAdd(event.currentTarget);
          }}>{icons.plus}加入食材</button>
      </Empty>
      : <>
        <div className="summary-line">
          <span className="stat alert"><strong>{urgent.length}</strong>項需要優先處理</span>
          <span className="stat"><strong>{active.length}</strong>項庫存</span>
        </div>
        <div className="today-grid">
          <section className="section" aria-labelledby="urgent-title">
            <div className="section-title"><h2 id="urgent-title">需要優先處理</h2><Link to="/inventory">看全部庫存</Link></div>
            <div className="card">{urgent.length ? <>
              <ul className="list">{urgent.slice(0, 5).map((item) => <FoodRow className={`row${app.conflictFoodId === item.id ? ' food-conflict' : ''}`} item={item} key={item.id}
                unconfirmed={app.unconfirmedDeleteIds.includes(item.id)}>
                <button type="button" className="btn secondary" {...lockProps(lock, lists.inventory.pending)} aria-label={`用掉 ${item.name}`} aria-haspopup="dialog" onClick={(event) => {
                  if (lock.block(event)) return;
                  app.clearFoodConflict(); app.openUse(item, event.currentTarget);
                }}>用掉</button>
                {app.conflictFoodId === item.id && <p className="food-conflict-message" role="alert">家人剛更新了這筆，請重新確認<button type="button" className="btn ghost" onClick={app.clearFoodConflict}>知道了</button></p>}
              </FoodRow>)}</ul>
              {urgent.length > 5 && <Link className="more-link" to="/inventory">還有 {urgent.length - 5} 項，到庫存查看</Link>}
            </> : <p className="all-clear">{icons.check}今天沒有快到期的食材。</p>}</div>
          </section>
          {/* Keyed by account and household: another one never sees this one's recommendations (§3). */}
          {householdId ? <TodayRecipes key={`${lists.owner?.userId}:${householdId}`} app={app} active={active} /> : <section className="section" aria-labelledby="recipe-title">
            <div className="section-title"><h2 id="recipe-title">今晚吃什麼</h2></div>
            <div className="card recipe">
              <h3>{recipe.title}</h3>
              <dl className="kv">
                <dt>優先使用</dt><dd>{recipe.use}</dd>
                <dt>缺少材料</dt><dd>{recipe.missing.length
                  ? <span className="chips">{recipe.missing.map((ingredient) => <span className="chip" key={ingredient}>{ingredient}</span>)}</span>
                  : '無'}</dd>
              </dl>
              {recipe.missing.length > 0 && <button type="button" className="btn secondary block" {...lockProps(lock, shopping.pending || !toBuy.length)}
                onClick={() => void addMissing()}>{toBuy.length ? <>{icons.plus}加入採買清單</> : '已在採買清單'}</button>}
            </div>
          </section>}
        </div>
      </>}
    </Gate>
  </>;
}
