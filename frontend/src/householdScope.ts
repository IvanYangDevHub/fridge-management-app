import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import { currentFetch } from './network';

/** Gives the operation lock back; calling it again (or after the lock moved on) does nothing. */
export type Release = () => void;
/**
 * `blocking`: a write holds the household page; `cancellable`: only a write that switching households may abort
 * (an MCP token being generated, §其他掛載邊界) holds it; `free`: nothing does.
 */
export type LockState = 'free' | 'cancellable' | 'blocking';

/**
 * The one lock every write that changes the household or the account takes (§互斥): household writes, every section's
 * management writes, claiming, joining, signing out and deleting the account. Taken synchronously, so two clicks in
 * the same render cannot both start; one holder at a time, never queued.
 */
export type OperationLock = {
  take: (cancellable?: boolean) => Release | null;
  state: () => LockState;
  subscribe: (listener: () => void) => () => void;
};

export function createOperationLock(): OperationLock {
  let holder: { cancellable: boolean } | null = null;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  return {
    take(cancellable = false) {
      if (holder) return null;
      const mine = { cancellable };
      holder = mine;
      changed();
      return () => {
        if (holder !== mine) return;
        holder = null;
        changed();
      };
    },
    state: () => !holder ? 'free' : holder.cancellable ? 'cancellable' : 'blocking',
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** An unsaved input a section owns (an invitation e-mail, a token name): it goes when the section does. */
export type Draft = { section: 'invitation' | 'token'; dirty: () => boolean; clear: () => void; field: () => HTMLElement | null };

/** What the household page lends the sections inside it (invitations, LINE, OAuth, MCP). */
export type HouseholdScope = {
  /** Something holds the page (a write, claiming, joining): the section's writes and their controls wait. */
  locked: boolean;
  /**
   * The household list is verified and not gone offline since (known before React renders the guide): a read may be
   * sent. A read holds no lock (§互斥), so one that never answers keeps only its own section waiting.
   */
  ready: () => boolean;
  /** Takes the operation lock for a write, or null when the household list is not ready or something else holds it. */
  begin: (cancellable?: boolean) => Release | null;
  /** Still the page of the account that opened it: a late 401 or lost connection speaks for the app only then. */
  current: () => boolean;
  /** Registers a draft until the section instance goes; returns its unregistration. */
  register: (draft: Draft) => () => void;
  /** The control the family edited last, where focus returns when a discard is refused. */
  edited: (section: Draft['section'], field: HTMLElement) => void;
};

const standalone: HouseholdScope = {
  locked: false, ready: () => true, begin: () => () => {}, current: () => true, register: () => () => {}, edited: () => {},
};
export const HouseholdScopeContext = createContext<HouseholdScope>(standalone);

/**
 * The household page's scope for one section instance. Its `fetch` sends the 401 and network events only while this
 * instance is mounted, the page is still current and the request was not aborted, so an answer to a household left
 * meanwhile (or an account signed out) tells the app now nothing.
 */
export function useHouseholdScope() {
  const scope = useContext(HouseholdScopeContext);
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const alive = useRef(true);
  /**
   * The cancellable lock this instance took last (a LINE command or an MCP token being generated): switching households
   * cuts that write short, so it goes with the section. A blocking write is never cut short by unmounting (an invitation,
   * a revocation): its request still runs, so it keeps the page until its own handling gives the lock back. A release
   * that is no longer the holder's does nothing, so the one kept here needs no clearing.
   */
  const held = useRef<Release | null>(null);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      held.current?.();
    };
  }, []);
  const fetch = (input: string, init?: RequestInit) => currentFetch(() => alive.current && scopeNow.current.current(), input, init);
  function begin(cancellable = false): Release | null {
    const release = scope.begin(cancellable);
    if (!release) return null;
    held.current = cancellable ? release : null;
    return release;
  }
  return { ...scope, begin, fetch, alive };
}

/** Registers a section's unsaved input with the household page for as long as this instance is mounted. */
export function useDraft(section: Draft['section'], dirty: boolean, clear: () => void, field: RefObject<HTMLElement | null>) {
  const scope = useContext(HouseholdScopeContext);
  const now = useRef({ dirty, clear });
  now.current = { dirty, clear };
  useLayoutEffect(() => scope.register({ section, dirty: () => now.current.dirty, clear: () => now.current.clear(), field: () => field.current }), []);
}
