import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FoodAvatar } from './FoodAvatar';
import { readBack, RoleLabelEditor, saveJson, type ProfileBase, type SaveResult } from './HouseholdEditors';
import { currentFetch } from './network';
import { isRole, isRoleLabel } from './profile';

export type Member = {
  userId: string; email: string; role: 'owner' | 'member';
  displayName?: string; avatarId?: string; roleLabel?: string | null;
};
/** The roster on its own (§成員讀取): it never blocks household-level actions such as leaving or deleting. */
export type RosterState = 'loading' | 'ready' | 'empty' | 'failed';
export type EditorKind = 'create' | 'rename' | 'role' | 'profile';

/** What the household page shares with each section that edits or writes. */
export type HouseholdPage = {
  editing: EditorKind | null;
  /** A write, a save, claiming or joining is in flight: other writes and editors wait. */
  locked: boolean;
  /** Opens an editor once unsaved changes elsewhere are discarded; false when the user keeps them. */
  open: (kind: EditorKind) => boolean;
  /** Closes the open editor without saving. */
  close: () => void;
  /** Closes the editor after a 200 and shows the saved message until the next edit. */
  saved: (kind: EditorKind, message: string) => void;
  success: { kind: EditorKind; message: string } | null;
  /** Bumped when the family agreed to lose the page's drafts for a step of AuthApp's: a pending confirmation goes too. */
  dismissed: number;
  onDirty: (dirty: boolean) => void;
  /**
   * A save starts (false when the page's operation lock is already held: nothing is sent) or ends. `household` when
   * it is this household's (its name, the role label): it is not sent either once the household list is no longer
   * current or this household's permissions are unresolved.
   */
  onSaving: (saving: boolean, household?: boolean) => boolean;
  onEdit: (field: HTMLElement) => void;
  /** Before a confirmation: unsaved changes are discarded (or kept, returning false) and editors close. */
  manage: (sections: MembershipChange['sections']) => boolean;
  /**
   * A management write starts (false when the page's operation lock is already held, the household list is no longer
   * current or this household's permissions are unresolved: nothing is sent) or ends.
   */
  onWriting: (writing: boolean) => boolean;
  /** Still the page of the account that opened it: a save's late 401 or lost connection speaks for the app only then. */
  current: () => boolean;
};

type MembershipChange = {
  sections: 'none' | 'invitation' | 'all';
  /** What it was offered for: deleting or leaving for the role the household list gave, or one member's row. */
  offer: { role: Member['role'] } | { member: string };
  path: string;
  method: 'DELETE' | 'POST';
  label: string;
  prompt: string;
  trigger: HTMLElement;
  onSuccess: () => void;
};

/** A roster read never hangs on "正在載入家庭成員…": after this long it fails and can be retried. */
export const ROSTER_TIMEOUT = 15_000;

/** Moves focus to an element once it is rendered (after a confirmation or an editor closes). */
export function useFocusLater() {
  const [target, setTarget] = useState<{ find: () => HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    if (!target) return;
    setTarget(null);
    target.find()?.focus();
  }, [target]);
  return (find: () => HTMLElement | null) => setTarget({ find });
}

/**
 * The rows that are this account's own: only a valid userId matched by exactly one row identifies it (§成員讀取); two
 * rows claiming it identify nobody, and neither may say "你" or decide what this account may do.
 */
export function ownRows<T extends Pick<Member, 'userId'>>(members: T[], userId: string | undefined): T[] {
  return userId ? members.filter((member) => member.userId === userId) : [];
}

const optionalText = (value: unknown) => value === undefined || value === null || typeof value === 'string';
/** A member row as the roster must answer it (§成員讀取): an id, an email, a role and a label the backend would keep. */
const isMember = (value: unknown): value is Member => typeof value === 'object' && value !== null
  && typeof (value as Member).userId === 'string' && (value as Member).userId !== '' && typeof (value as Member).email === 'string'
  && isRole((value as Member).role) && ((value as Member).roleLabel === undefined || isRoleLabel((value as Member).roleLabel))
  && optionalText((value as Member).displayName) && optionalText((value as Member).avatarId);

/**
 * A roster that can be shown: valid rows, each other member listed once. Rows repeating this account's own id are kept,
 * since they are a contradiction ownRows and checkRole settle (§403), not a roster that cannot be read.
 */
export function isRoster(value: unknown, userId: string | undefined): value is Member[] {
  if (!Array.isArray(value) || !value.every(isMember)) return false;
  const others = value.filter((member) => member.userId !== userId);
  return new Set(others.map((member) => member.userId)).size === others.length;
}

export default function HouseholdMembership({ householdId, householdName, role, userId, self, page, reread, onRemove, onTransfer, onForbidden,
  onAgreed, onRoster, onMissed, restricted = false }: {
  householdId: string;
  householdName: string;
  role: Member['role'];
  /**
   * This account's permissions are still being checked again after the roster kept contradicting them (§403): the
   * household-level controls (deleting or leaving it, managing members) wait until the roster agrees.
   */
  restricted?: boolean;
  userId?: string;
  /** The account's confirmed global name and portrait: they replace the own row's copy. */
  self: ProfileBase;
  page: HouseholdPage;
  onRemove: (id: string) => void;
  onTransfer: (id: string) => void;
  /**
   * The household answered 403, or the roster contradicts the household list: permissions are checked again. `read`
   * when the roster's own read found it, `write` when the family's write did.
   */
  onForbidden: (cause: 'read' | 'write') => SaveResult;
  /** The own row agrees with the household list about this account's role: a later 403 is a new permission change. */
  onAgreed: () => void;
  onRoster: (state: RosterState, mine: Member | undefined) => void;
  /** Bumped by the page when a roster read may predate a write: the roster on screen is read again. */
  reread: number;
  /**
   * A write this roster sent landed after it was gone (the family left the household page meanwhile): a roster
   * mounted since may have been read before the write, so the page has it read again.
   */
  onMissed: () => void;
}) {
  const [members, setMembers] = useState<Member[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  /** The roster on screen is being read again after a transfer: it stays visible but cannot be edited until the read ends. */
  const [rereading, setRereading] = useState(false);
  const [confirmation, setConfirmation] = useState<MembershipChange | null>(null);
  const [error, setError] = useState('');
  const request = useRef(0);
  const controller = useRef<AbortController>(null);
  const roleNow = useRef(role);
  roleNow.current = role;
  const focusLater = useFocusLater();
  const roleEntry = useRef<HTMLButtonElement>(null);
  const leave = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const householdPath = '/api/households/' + householdId;
  const path = householdPath + '/members';
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // A write answered for a roster that is gone: this one, perhaps read before it, waits for a read that follows it.
  const [seenReread, setSeenReread] = useState(reread);
  if (seenReread !== reread) {
    setSeenReread(reread);
    setLoadState('loading');
  }

  useEffect(() => {
    const id = ++request.current;
    const abort = new AbortController();
    controller.current = abort;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, ROSTER_TIMEOUT);
    void (async () => {
      try {
        // Replaced, abandoned or gone with the page: its 401 or lost connection says nothing about the app now.
        const response = await currentFetch(() => id === request.current && alive.current && page.current(), path, { signal: abort.signal });
        if (response.status === 403) {
          if (id !== request.current) return;
          onForbidden('read');
          // The household list is read again only once: if it still shows this household, the roster can be retried.
          setLoadState('failed');
          return;
        }
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const roster: unknown = await response.json();
        if (id !== request.current) return;
        // Not a roster that can be shown (§成員讀取): the read fails and can be retried.
        if (!isRoster(roster, userId)) throw new Error('invalid roster');
        setMembers(roster);
        setLoadState('loaded');
        checkRole(roster, 'read');
      } catch {
        // A replaced or abandoned read says nothing; only the latest one fails, and a timeout counts as a failure.
        if (id === request.current && (timedOut || !abort.signal.aborted)) setLoadState('failed');
      } finally {
        clearTimeout(timer);
        if (id === request.current) setRereading(false);
      }
    })();
    return () => {
      request.current++;
      abort.abort();
      clearTimeout(timer);
    };
  }, [attempt, reread]);

  /**
   * The roster disagrees with the household list about this account's role, or more than one row claims to be this
   * account: permissions are checked again as for a household 403 (§成員讀取). The list is read again only once, so a
   * disagreement still unresolved after that leaves a roster that can be retried, never one whose rows carry the old
   * permission. True when the rows disagree.
   */
  function checkRole(roster: Pick<Member, 'userId' | 'role'>[], cause: 'read' | 'write') {
    const own = ownRows(roster, userId);
    if (!own.length) return false;
    if (own.length === 1 && own[0].role === roleNow.current) {
      onAgreed();
      return false;
    }
    onForbidden(cause);
    setLoadState('failed');
    return true;
  }

  /**
   * Replaces the roster after a write and drops any read still in flight, so a late answer cannot undo it. False when
   * this roster is gone with the household page: the roster shown now is another one, which is read again instead, and
   * only that read may tell what this account may do there.
   */
  function settle(update: (current: Member[]) => Member[]) {
    if (!alive.current) {
      onMissed();
      return false;
    }
    request.current++;
    controller.current!.abort();
    setMembers(update);
    setLoadState('loaded');
    return true;
  }

  const state: RosterState = loadState === 'loaded' ? (members.length ? 'ready' : 'empty') : loadState;
  const own = ownRows(members, userId);
  const mine = own.length === 1 ? own[0] : undefined;
  // Only a roster read as it is now confirms the own row for the account card (§個人資料逐欄合併): a row kept from before
  // a failed, refused or pending read is not a base the profile may be saved with, nor one still on screen while it is
  // read again after a transfer. Reported before paint, so the card never draws with a row this roster no longer vouches
  // for; once this roster is gone (leaving the page, a permission check, going offline) its row is unknown again.
  const reported: RosterState = rereading ? 'loading' : state;
  const onRosterNow = useRef(onRoster);
  onRosterNow.current = onRoster;
  useLayoutEffect(() => onRoster(reported, reported === 'ready' ? mine : undefined), [reported, mine]);
  useLayoutEffect(() => () => onRosterNow.current('loading', undefined), []);

  // Claiming, joining, signing out or deleting the account was agreed: a pending management confirmation goes before
  // it is drawn again (§認領舊家庭、接受家庭邀請前).
  const [seenDismissed, setSeenDismissed] = useState(page.dismissed);
  if (seenDismissed !== page.dismissed) {
    setSeenDismissed(page.dismissed);
    setConfirmation(null);
  }

  // Opening an editor puts any pending management confirmation away.
  useEffect(() => {
    if (page.editing) setConfirmation(null);
  }, [page.editing]);

  /**
   * The family retries the roster: its button goes with the failure, so focus moves to the members heading, which
   * stays through the read (never to the loading status, which goes when the read ends).
   */
  function reload() {
    setLoadState('loading');
    setAttempt((value) => value + 1);
    focusLater(() => document.getElementById('household-members-title'));
  }

  async function apply(change: MembershipChange) {
    // Section inputs remain editable while the confirmation is open. What offered it is checked again first, as the page's
    // own state is when the write starts.
    if (!allowsNow.current(change) || !page.manage(change.sections) || !page.onWriting(true)) return;
    setError('');
    try {
      const response = await currentFetch(page.current, change.path, { method: change.method });
      // The household refused: the permission the controls were drawn with is gone, so it is checked again (§403).
      if (response.status === 403) {
        setConfirmation(null);
        onForbidden('write');
        return;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      setConfirmation(null);
      change.onSuccess();
    } catch {
      setError('無法' + change.label + '，請再試一次。');
    } finally {
      page.onWriting(false);
    }
  }

  function choose(change: MembershipChange) {
    if (!page.manage(change.sections)) return;
    setError('');
    setConfirmation(change);
    focusLater(() => cancel.current);
  }

  const saveLabel = (label: string) => saveJson<Member>(path + '/me', { roleLabel: label || null }, (saved) => {
    // Another member's row, or a role or label the backend would not answer, is not this account's label saved: the
    // draft stays for another try.
    // Only a clear can be confirmed by an omitted optional label (PUT or roster read-back).
    const roleLabel = label ? saved.roleLabel : saved.roleLabel ?? null;
    if (saved.userId !== userId || !isRole(saved.role) || !isRoleLabel(roleLabel)) return 'unclear';
    const settled = settle((current) => current.map((member) => member.userId === saved.userId
      ? { ...member, role: saved.role, roleLabel } : member));
    // Answered after this roster was gone: its role may predate the roster shown now, so it neither agrees with the
    // household list (which would trust a household found unresolved since) nor contradicts it; that roster's read does.
    if (!settled) {
      page.saved('role', '角色標籤已儲存。');
      return;
    }
    // Ownership changed while the label was being edited: the saved row's role wins over the household list's.
    if (checkRole([saved], 'write')) return 'gone';
    page.saved('role', '角色標籤已儲存。');
    focusLater(() => roleEntry.current);
  }, () => onForbidden('write'), page.current,
  // No clear answer: only a roster that could be shown as it is vouches for anything. In it, this account listed more
  // than once, or with another role than the household list's, contradicts the permissions the label was sent with
  // (§成員讀取): they are checked again as for a 403. Only this account's one row agreeing shows whether the label landed.
  () => readBack(path, page.current, (data) => {
    if (!isRoster(data, userId)) return undefined;
    const own = ownRows(data, userId);
    if (own.length > 1 || own.length === 1 && own[0].role !== roleNow.current) return 'forbidden';
    return own.length === 1 && (own[0].roleLabel ?? null) === (label || null) ? own[0] : undefined;
  }));

  const owner = role === 'owner';
  /** Member management needs the household list and the own row to agree that this account owns the household. */
  const manages = owner && mine?.role === 'owner' && !restricted;
  /**
   * A confirmation still stands only while what offered it does (§強制失效): deleting or leaving while permissions are
   * not unresolved and the role is the one it was offered for, a member row's action while this account manages a
   * roster read as it is now that still lists that member.
   */
  function allows({ offer }: MembershipChange) {
    if ('role' in offer) return !restricted && offer.role === role;
    return manages && reported === 'ready' && members.some((member) => member.userId === offer.member && member.role === 'member');
  }
  const allowsNow = useRef(allows);
  allowsNow.current = allows;
  // Permissions became unresolved, the role changed or the roster is no longer as it was: the confirmation goes before
  // it is drawn again, so nothing it would send is offered.
  if (confirmation && !allows(confirmation)) setConfirmation(null);
  const rows = <ul className="member-list">
    {members.map((member) => {
      const me = member === mine;
      return <li className="item member-row" key={member.userId}>
        <div className="identity">
          <FoodAvatar id={me && self.avatarId || member.avatarId} />
          <div className="bio">
            <div className="wrap">
              <strong>{me && self.displayName || member.displayName || member.email}</strong>
              {me && <span className="badge self">你</span>}
              {member.roleLabel && <span className="badge label"><span className="sr-only">角色標籤：</span>{member.roleLabel}</span>}
              {member.role === 'owner' && <span className="badge own">擁有者</span>}
            </div>
            <p>{member.email}</p>
          </div>
        </div>
        {manages && member.role === 'member' && <div className="member-actions">
          <button className="secondary" disabled={page.locked} onClick={(event) => choose({
            path: path + '/' + member.userId,
            method: 'DELETE',
            sections: 'none',
            offer: { member: member.userId },
            label: '移除成員',
            prompt: '要移除 ' + member.email + ' 的家庭存取權嗎？',
            trigger: event.currentTarget,
            onSuccess: () => {
              settle((current) => current.filter((entry) => entry.userId !== member.userId));
              focusLater(() => document.getElementById('household-members-title'));
            },
          })}>移除成員</button>
          <button className="secondary" disabled={page.locked} onClick={(event) => choose({
            path: path + '/' + member.userId + '/transfer',
            method: 'POST',
            sections: 'invitation',
            offer: { member: member.userId },
            label: '轉移擁有權',
            prompt: '要將擁有權轉移給 ' + member.email + ' 嗎？轉移後你將成為一般成員。',
            trigger: event.currentTarget,
            onSuccess: () => {
              settle((current) => current.map((entry) => entry.userId === member.userId ? { ...entry, role: 'owner' }
                : entry.userId === userId ? { ...entry, role: 'member' } : entry));
              onTransfer(householdId);
              // The list stays on screen while it is read again with the new roles; the role label waits for that read, so
              // a draft is never started on a list a failed read would take away.
              setRereading(true);
              setAttempt((value) => value + 1);
              focusLater(() => leave.current);
            },
          })}>轉移擁有權</button>
        </div>}
      </li>;
    })}
  </ul>;

  const roleLabel = mine ? <div className="cut stack role-label">
    {page.editing === 'role' ? <RoleLabelEditor label={mine.roleLabel ?? ''} onSave={saveLabel} onDirty={page.onDirty} locked={page.locked}
      onEdit={page.onEdit} onSaving={(saving) => page.onSaving(saving, true)} onCancel={() => {
        page.close();
        focusLater(() => roleEntry.current);
      }} /> : <>
      <div className="wrap split">
        <div><h3>我的角色標籤</h3>{mine.roleLabel ? <span className="badge label">{mine.roleLabel}</span> : <span className="muted">尚未設定</span>}</div>
        <button ref={roleEntry} type="button" className="btn secondary" disabled={page.locked || rereading} onClick={() => page.open('role')}>編輯角色標籤</button>
      </div>
      <p className="hint">只顯示在這個家庭，不影響管理權限。</p>
    </>}
    {page.success?.kind === 'role' && <p className="hint">{page.success.message}</p>}
  </div> : <div className="cut stack role-label">
    <p className="hint">找不到你的成員資料，請重新載入成員。</p>
    <div><button type="button" className="btn secondary" disabled={page.locked} onClick={reload}>重新載入成員</button></div>
  </div>;

  return <div className="stack">
    {state === 'loading' ? <>
      <p role="status">正在載入家庭成員…</p>
      <div className="sk member-skeleton" aria-hidden="true" /><div className="sk member-skeleton" aria-hidden="true" />
    </> : state === 'ready' ? <>{rows}{roleLabel}</> : <>
      {state === 'failed' ? <p role="alert">無法載入家庭成員，請再試一次。</p> : <p>尚未取得成員資料。</p>}
      <div><button type="button" className="btn secondary" disabled={page.locked} onClick={reload}>重新載入成員</button></div>
    </>}
    {!restricted && <div className="cut wrap">
      {owner
        ? <button ref={leave} className="secondary" disabled={page.locked} onClick={(event) => choose({
          path: householdPath + '?confirm=true',
          method: 'DELETE',
          sections: 'all',
          offer: { role: 'owner' },
          label: '刪除家庭',
          prompt: '刪除「' + householdName + '」會移除線上家庭資料及所有成員的存取權。資料在受管資料庫的備份保留期內仍可能留在備份中。',
          trigger: event.currentTarget,
          onSuccess: () => onRemove(householdId),
        })}>刪除家庭</button>
        : <button ref={leave} className="secondary" disabled={page.locked} onClick={(event) => choose({
          path: path + '/me',
          method: 'DELETE',
          sections: 'all',
          offer: { role: 'member' },
          label: '退出家庭',
          prompt: '退出後將失去此家庭的存取權，已新增的食材與採買項目會保留。',
          trigger: event.currentTarget,
          onSuccess: () => onRemove(householdId),
        })}>退出家庭</button>}
    </div>}
    {confirmation && <div className="confirm-block">
      <p>{confirmation.prompt}</p>
      <div className="confirm-actions">
        <button className="primary" disabled={page.locked} onClick={() => void apply(confirmation)}>確認{confirmation.label}</button>
        <button ref={cancel} className="secondary" disabled={page.locked} onClick={() => {
          setConfirmation(null);
          setError('');
          focusLater(() => confirmation.trigger);
        }}>取消</button>
      </div>
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
