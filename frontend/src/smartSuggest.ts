import { useEffect, useRef, useState } from 'react';
import { localDate } from './food';
import { suggestInventory, type InventorySuggestion } from './inventoryApi';

/** `householdId|baseDate|name`: a suggestion only ever belongs to the household, day and name it was asked for (§4.2). */
export type RemoteKey = `${string}|${string}|${string}`;
export type Remote = { key: RemoteKey; suggestion: InventorySuggestion };

/** The same trimming #58 applies to names (and the batch panel sends). */
export const normalizeName = (name: string) => name.trim();
const keyOf = (householdId: string, baseDate: string, name: string) => `${householdId}|${baseDate}|${normalizeName(name)}` as RemoteKey;

export const debounceDelay = 350;
const requestTimeout = 5000;

/**
 * The household's own history or the preset table for the name in the add form, asked once typing pauses. Only a
 * `history` or `preset` answer whose key is still the form's is returned; a new name, household or day hides the old
 * answer at once, and failures, timeouts and `none` stay silent. While an input method is composing nothing is asked.
 */
export function useRemoteSuggestion(householdId: string | undefined, name: string, enabled: boolean, composing: boolean) {
  // Read on every render: past midnight the key changes and the name is asked again.
  const baseDate = localDate();
  const keyFor = (date: string) => householdId && enabled && normalizeName(name) ? keyOf(householdId, date, name) : null;
  const key = keyFor(baseDate);
  const [remote, setRemote] = useState<Remote | null>(null);
  /** Bumped to render again (and so read the day again) without any other change. */
  const [, setRound] = useState(0);
  /** Per household, day and name; dropped with the panel. */
  const cache = useRef(new Map<RemoteKey, InventorySuggestion>());
  useEffect(() => {
    if (!key) { setRemote(null); return; }
    // The cleanup has already cancelled what was pending; the shown answer stays as it is.
    if (composing) return;
    const hit = cache.current.get(key);
    if (hit) { setRemote({ key, suggestion: hit }); return; }
    setRemote(null);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const timeout = setTimeout(() => controller.abort(), requestTimeout);
      try {
        const [result] = await suggestInventory(householdId!, [normalizeName(name)], baseDate, controller.signal);
        if (controller.signal.aborted) return;
        cache.current.set(key, result);
        setRemote({ key, suggestion: result });
      } catch {
        if (!controller.signal.aborted) setRemote(null);
      } finally {
        clearTimeout(timeout);
      }
    }, debounceDelay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, composing]);
  const shown = remote && remote.key === key && remote.suggestion.source !== 'none' ? remote : null;
  /**
   * §4.2: checked again at the moment "套用" is pressed. The day is read now, not at the last render: past midnight
   * with nothing rendered since, the shown answer is for yesterday. Then it is dropped, the form is left alone and
   * the name is asked again for today; false tells the caller to write nothing.
   */
  function stillValid() {
    if (shown && keyFor(localDate()) === shown.key) return true;
    setRemote(null);
    setRound((round) => round + 1);
    return false;
  }
  return { remote: shown, key, stillValid };
}
