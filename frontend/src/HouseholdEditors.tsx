import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { FoodAvatar } from './FoodAvatar';
import { currentFetch, isNetworkError } from './network';
import { AVATARS, codePoints, DISPLAY_NAME, HOUSEHOLD_NAME, ROLE_LABEL, textError, type AvatarId, type TextRule } from './profile';

/**
 * How a #64 PUT ended for the form that sent it. `gone`: somebody else takes over (a 401 signs out, a lost connection
 * closes the household page, a 403 checks the household again), so the form does nothing more.
 */
export type SaveResult = 'saved' | 'invalid' | 'failed' | 'gone';

export const DISCARD_PROMPT = '有尚未儲存的變更，要放棄嗎？';

/** A #64 PUT (or the read that confirms it) never hangs on "儲存中…": after this long its outcome is unknown. */
export const SAVE_TIMEOUT = 15_000;

/** What applying a value read back means: one that does not say what was saved confirms nothing. */
const READ_BACK: Record<SaveResult | 'unclear', SaveResult> = { saved: 'saved', invalid: 'invalid', failed: 'failed', gone: 'gone', unclear: 'failed' };

/**
 * Sends one #64 PUT and hands its 200 body to `apply`; other answers become a SaveResult. `apply` returns a result of
 * its own when the 200 cannot count as saved (somebody else takes over), or `unclear` when the body does not say what
 * was saved (it names another account or household, or lacks a field the contract requires).
 * Only a 200 is the contract's success. When the outcome is unknown (another 2xx, a body that cannot be read or does
 * not say, no answer in time) the write may have landed, so before the family may send it again `verify` reads the
 * latest value: one that matches what was sent is applied as saved, anything else is a failure to retry. A read refused
 * with 403, or one showing that this account's permissions changed, goes to `forbidden` as the PUT's own 403 would, and
 * a read answered 401 or never reaching the server is `gone` as theirs is. Nothing is ever sent again by itself.
 * A 401 signs out and a lost connection goes offline only while `current()` holds (still the account that saved).
 */
export async function saveJson<T>(path: string, body: unknown, apply: (saved: T) => SaveResult | 'unclear' | void, forbidden: () => SaveResult,
  current: () => boolean, verify: () => Promise<Verified<T>>): Promise<SaveResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SAVE_TIMEOUT);
  /** What applying a value gives; a value that does not say what was saved is read back once (`unclear`). */
  const applied = (saved: T): SaveResult | 'unclear' => {
    try {
      return apply(saved) ?? 'saved';
    } catch {
      return 'unclear';
    }
  };
  const confirm = async (): Promise<SaveResult> => {
    const read = await verify();
    if (read === 'forbidden') return forbidden();
    // The value read back confirms the write or nothing: it is never read back again.
    return typeof read === 'object' ? READ_BACK[applied(read.latest)] : read;
  };
  try {
    let response: Response;
    try {
      response = await currentFetch(current, path, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal,
      });
    } catch (error) {
      // Only the request itself can be a lost connection; a timeout leaves the outcome unknown.
      if (isNetworkError(error)) return 'gone';
      return confirm();
    }
    if (response.status === 200) {
      let saved: T;
      try {
        saved = await response.json() as T;
      } catch {
        return confirm();
      }
      const result = applied(saved);
      return result === 'unclear' ? confirm() : result;
    }
    if (response.ok) return confirm();
    if (response.status === 400) return 'invalid';
    if (response.status === 403) return forbidden();
    return response.status === 401 ? 'gone' : 'failed';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What reading the latest value after an unknown outcome showed: the value the write would have saved, nothing that
 * confirms it (`failed`), a refusal of the household (`forbidden`), or a sign-out or lost connection (`gone`).
 */
export type Verified<T> = { latest: T } | 'failed' | 'forbidden' | 'gone';

/**
 * Reads the latest value after a PUT whose outcome is unknown; `pick` returns what the write would have saved,
 * undefined when the server does not show it, or `forbidden` when what it shows contradicts the permissions the write
 * was sent with (the household gone, another role, this account listed twice), checked before the value itself.
 * Nothing is read once `current()` no longer holds (`gone`). A read that fails or takes too long confirms nothing; a
 * 403, a 401 or a lost connection is told apart, so the save hands it to the handler its PUT would have used.
 */
export async function readBack<T>(path: string, current: () => boolean, pick: (data: unknown) => T | 'forbidden' | undefined): Promise<Verified<T>> {
  // Signed out, another account or the page gone since the write was sent: nothing is read with whoever is signed in
  // now, and somebody else has taken over.
  if (!current()) return 'gone';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SAVE_TIMEOUT);
  try {
    let response: Response;
    try {
      response = await currentFetch(current, path, { cache: 'no-store', signal: controller.signal });
    } catch (error) {
      // Only the request itself can be a lost connection (currentFetch has told the app); a timeout confirms nothing.
      return isNetworkError(error) ? 'gone' : 'failed';
    }
    if (response.status === 403) return 'forbidden';
    if (response.status === 401) return 'gone';
    if (response.status !== 200) return 'failed';
    const latest = pick(await response.json());
    if (latest === 'forbidden') return 'forbidden';
    return latest === undefined ? 'failed' : { latest };
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

/** True when the browser grows a textarea with its content by itself (CSS field-sizing). */
const sizesItself = () => typeof globalThis.CSS?.supports === 'function' && CSS.supports('field-sizing', 'content');

/** Grows a one-row textarea to fit a long single-line value where field-sizing is not supported. */
function fitHeight(element: HTMLTextAreaElement) {
  if (sizesItself()) return;
  element.style.height = 'auto';
  element.style.height = `${element.scrollHeight + element.offsetHeight - element.clientHeight}px`;
}

type EditorProps = {
  label: string;
  rule: TextRule;
  /** What "無法儲存…" names when the server fails. */
  subject: string;
  hint: string;
  value: string;
  onChange: (value: string) => void;
  onSave: (value: string) => Promise<SaveResult>;
  onCancel: () => void;
  /** Another write (or claiming / joining) holds the household page. */
  locked: boolean;
  /** The value cannot be sent yet (a profile field still waits for confirmation). */
  blocked?: boolean;
  /** Where focus returns when a discard is refused: the editor reports its last edited control here. */
  onEdit: (field: HTMLElement) => void;
  /**
   * Tells the page whether a save is in flight, so switching and other writes wait; false when the page's operation
   * lock is already held, and the save is then not sent.
   */
  onSaving: (saving: boolean) => boolean;
  children?: ReactNode;
};

/**
 * A single-line value in an auto-growing textarea (§版面): counts code points, refuses line breaks and NUL, never cuts
 * text off, and keeps the draft through every failure.
 */
function TextEditor({ label, rule, subject, hint, value, onChange, onSave, onCancel, locked, blocked = false, onEdit, onSaving, children }: EditorProps) {
  const id = useId();
  /** The value as it is now does not pass (checked on submit, or a 400): cleared as soon as the field changes. */
  const [fieldError, setFieldError] = useState('');
  /** The last save failed on the server: its message stays until another submit, and the button offers "重試". */
  const [serverError, setServerError] = useState('');
  const [failed, setFailed] = useState(false);
  const error = fieldError || serverError;
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const live = useRef(true);
  const [focusOn, setFocusOn] = useState<'field' | 'error' | 'form' | null>('field');

  useEffect(() => {
    // StrictMode mounts, cleans up and mounts again, so a remount must undo the cleanup.
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (focusOn === 'field') field.current!.focus();
    else if (focusOn === 'error') errorRef.current!.focus();
    else if (focusOn === 'form') form.current!.focus();
    setFocusOn(null);
  }, [focusOn]);
  useLayoutEffect(() => fitHeight(field.current!), [value]);
  useEffect(() => {
    const resize = () => fitHeight(field.current!);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Enter submits even when the save button is disabled, so a profile waiting for confirmation is stopped here too.
    if (blocked) return;
    const problem = textError(value, rule);
    if (problem) {
      // The field's own problem replaces a server failure's message; the retry stays offered.
      setFieldError(problem);
      setServerError('');
      setFocusOn('field');
      return;
    }
    if (!onSaving(true)) return;
    setSaving(true);
    setFieldError('');
    setServerError('');
    setFocusOn('form');
    const result = await onSave(value.trim());
    onSaving(false);
    if (!live.current) return;
    setSaving(false);
    if (result === 'invalid') {
      setFieldError('請檢查輸入內容後再試一次。');
      setFocusOn('field');
    } else if (result === 'failed') {
      setServerError(`無法儲存${subject}，請再試一次。`);
      setFailed(true);
      setFocusOn('error');
    }
  }

  function enter(event: KeyboardEvent<HTMLTextAreaElement>) {
    // A single-line value: Enter saves instead of starting a new line, except while an IME is composing.
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    form.current!.requestSubmit();
  }

  const described = [`${id}-hint`, `${id}-count`, error && `${id}-error`].filter(Boolean).join(' ');
  return <form ref={form} className="stack editor" tabIndex={-1} noValidate aria-busy={saving} onSubmit={(event) => void submit(event)}>
    <div className="field-head"><label htmlFor={id}>{label}</label><small id={`${id}-count`}>{codePoints(value.trim())} / {rule.max} 字</small></div>
    <textarea ref={field} id={id} className="field" rows={1} value={value} required={rule.min > 0} aria-describedby={described}
      aria-invalid={Boolean(fieldError) || undefined} disabled={saving || locked} onKeyDown={enter} onChange={(event) => {
        onEdit(event.currentTarget);
        setFieldError('');
        onChange(event.target.value);
      }} />
    <p className="hint" id={`${id}-hint`}>{hint}</p>
    {children && <fieldset className="editor-extra" disabled={saving || locked}>{children}</fieldset>}
    {error && <p ref={errorRef} className="field-error" role="alert" id={`${id}-error`} tabIndex={-1}>{error}</p>}
    <div className="wrap">
      <button type="submit" className="btn primary" disabled={saving || locked || blocked}>{saving ? '儲存中…' : failed ? '重試' : '儲存'}</button>
      <button type="button" className="btn secondary" disabled={saving} onClick={onCancel}>取消</button>
    </div>
  </form>;
}

type Shared = Pick<EditorProps, 'onCancel' | 'locked' | 'onEdit' | 'onSaving'> & { onDirty: (dirty: boolean) => void };

/** Reports whether the draft differs from what is saved, whenever that changes. */
function useDirty(dirty: boolean, onDirty: (dirty: boolean) => void) {
  useLayoutEffect(() => onDirty(dirty), [dirty]);
}

/** Owners rename the household (1–100 code points). */
export function HouseholdNameEditor({ name, onSave, onDirty, ...shared }: Shared & { name: string; onSave: (name: string) => Promise<SaveResult> }) {
  const [value, setValue] = useState(name);
  useDirty(value !== name, onDirty);
  return <TextEditor label="家庭名稱" rule={HOUSEHOLD_NAME} subject="家庭名稱" hint="請輸入 1–100 字。" value={value} onChange={setValue}
    onSave={onSave} {...shared} />;
}

/** Every member's own label in this household (0–20 code points); saving it empty clears it. */
export function RoleLabelEditor({ label, onSave, onDirty, ...shared }: Shared & { label: string; onSave: (label: string) => Promise<SaveResult> }) {
  const [value, setValue] = useState(label);
  useDirty(value !== label, onDirty);
  return <TextEditor label="我的角色標籤" rule={ROLE_LABEL} subject="角色標籤" hint="只顯示在這個家庭。留空儲存即可清除。" value={value}
    onChange={setValue} onSave={onSave} {...shared} />;
}

const tick = <svg className="tick" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
  strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M5 12 10 17 19 7" /></svg>;

/** The confirmed account values, field by field; a missing field shows a stand-in that must be chosen before saving. */
export type ProfileBase = { displayName?: string; avatarId?: AvatarId };

/** The global display name and portrait, sent together in one PUT so a profile is never half updated. */
export function ProfileEditor({ base, shownName, checking, paused = false, onSave, onDirty, ...shared }: Shared & {
  base: ProfileBase;
  /** The household list is being checked again (§強制失效): the draft stays editable, but it cannot be sent meanwhile. */
  paused?: boolean;
  /** What the account shows while the name is unconfirmed (the e-mail's local part). */
  shownName: string;
  /** The household roster that may still confirm a missing field is loading. */
  checking: boolean;
  onSave: (profile: { displayName: string; avatarId: AvatarId }) => Promise<SaveResult>;
}) {
  const pickId = useId();
  const [name, setName] = useState(base.displayName ?? shownName);
  const [avatar, setAvatar] = useState<AvatarId>(base.avatarId ?? 'onigiri');
  const [typed, setTyped] = useState(false);
  const [picked, setPicked] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const [focusChoice, setFocusChoice] = useState(false);

  // A confirmed value arriving late (the roster's own row) replaces only what the user has not touched yet.
  const [seen, setSeen] = useState(base);
  if (seen.displayName !== base.displayName || seen.avatarId !== base.avatarId) {
    setSeen(base);
    if (!typed && base.displayName !== undefined) setName(base.displayName);
    if (!picked && base.avatarId !== undefined) {
      setAvatar(base.avatarId);
      setFocusChoice(group.current!.contains(document.activeElement));
    }
  }
  useLayoutEffect(() => {
    if (!focusChoice) return;
    setFocusChoice(false);
    group.current!.querySelector<HTMLElement>('[aria-checked=true]')!.focus();
  }, [focusChoice]);

  const needName = base.displayName === undefined && !typed;
  const needAvatar = base.avatarId === undefined && !picked;
  // An unconfirmed field the user chose on purpose is a change too, even when it still shows the stand-in.
  useDirty(name !== (base.displayName ?? shownName) || avatar !== (base.avatarId ?? 'onigiri')
    || typed && base.displayName === undefined || picked && base.avatarId === undefined, onDirty);

  function pick(id: AvatarId, focus: boolean) {
    setAvatar(id);
    setPicked(true);
    const button = group.current!.querySelector<HTMLElement>(`[data-avatar=${id}]`)!;
    shared.onEdit(button);
    if (focus) button.focus();
  }

  function arrows(event: KeyboardEvent<HTMLDivElement>) {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = AVATARS.findIndex((entry) => entry.id === avatar);
    pick(AVATARS[(index + step + AVATARS.length) % AVATARS.length].id, true);
  }

  return <TextEditor label="顯示名稱" rule={DISPLAY_NAME} subject="個人資料" hint="名稱和大頭貼會套用到所有家庭。請輸入 1–40 字。" value={name}
    onChange={(value) => { setName(value); setTyped(true); }} blocked={needName || needAvatar || paused}
    onSave={(displayName) => onSave({ displayName, avatarId: avatar })} {...shared}>
    <strong id={pickId}>選擇大頭貼</strong>
    <div ref={group} className="choices" role="radiogroup" aria-labelledby={pickId} onKeyDown={arrows}>
      {AVATARS.map((entry) => <button key={entry.id} type="button" role="radio" data-avatar={entry.id} aria-checked={avatar === entry.id}
        tabIndex={avatar === entry.id ? 0 : -1} onClick={() => pick(entry.id, false)}>
        <FoodAvatar id={entry.id} /><span>{entry.name}</span>{tick}
      </button>)}
    </div>
    {(needName || needAvatar) && <div className="wrap profile-gate" role="status">
      {checking ? '正在確認個人資料…' : <>
        <span>無法確認原有資料，儲存後會套用到所有家庭。</span>
        {needName && <button type="button" className="btn secondary" onClick={() => {
          setTyped(true);
          // Focus goes back to the name, which now counts as chosen.
          group.current!.closest('form')!.querySelector('textarea')!.focus();
        }}>使用此名稱</button>}
        {needAvatar && <button type="button" className="btn secondary" onClick={() => pick('onigiri', true)}>使用飯糰</button>}
      </>}
    </div>}
  </TextEditor>;
}
