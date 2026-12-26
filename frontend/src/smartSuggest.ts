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
  const key = householdId && enabled && normalizeName(name) ? keyOf(householdId, baseDate, name) : null;
  const [remote, setRemote] = useState<Remote | null>(null);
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
  return { remote: shown, key };
}
