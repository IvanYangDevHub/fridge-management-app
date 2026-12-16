import { useRef, useState } from 'react';
import type { FoodItem } from './inventoryApi';
import type { SaveOptions, SaveOutcome } from './useListSync';

/** A food the family asked to add. It stays queued until it is added, put back in the form or given up. */
export type QueuedFood = { key: string; item: FoodItem; status: 'sending' | 'added' | 'failed'; retried: boolean };

type Inventory = {
  update: (next: (current: FoodItem[]) => FoodItem[], options: SaveOptions) => Promise<SaveOutcome>;
  current: () => FoodItem[];
  reload: () => Promise<void>;
};

/** The item is already in the list: an earlier attempt reached the server but its answer got lost. */
const alreadyAdded = (items: FoodItem[], { name, createdAt }: FoodItem) =>
  items.some((item) => item.name === name && item.createdAt === createdAt);

/**
 * Sends added food one POST at a time, in the order it was added. Lives in the Shell so sending
 * goes on after the add panel closes; `settled` hears about every item that finishes.
 */
export function useAddQueue(inventory: () => Inventory, settled: (entry: QueuedFood) => void) {
  const [entries, setEntries] = useState<QueuedFood[]>([]);
  const queue = useRef<QueuedFood[]>([]);
  const running = useRef(false);

  function updateEntries(entries: QueuedFood[]) {
    queue.current = entries;
    setEntries(entries);
  }

  async function run() {
    if (running.current) return;
    running.current = true;
    try {
      for (let entry = findNextPending(); entry; entry = findNextPending()) {
        const { key, item } = entry;
        const target = inventory();
        if (entry.retried) await target.reload();
        const outcome = entry.retried && alreadyAdded(target.current(), item)
          ? 'saved' : await target.update((current) => [item, ...current], { wait: true, silent: true });
        const status = outcome === 'saved' ? 'added' : 'failed';
        updateEntries(queue.current.map((queued) => queued.key === key ? { ...queued, status } : queued));
        settled({ ...entry, status });
      }
    } finally {
      running.current = false;
    }
  }
  const findNextPending = () => queue.current.find((entry) => entry.status === 'sending');

  return {
    entries,
    add(item: FoodItem) {
      updateEntries([...queue.current, { key: crypto.randomUUID(), item, status: 'sending', retried: false }]);
      void run();
    },
    /** Sends failed items again: one item, or every failed item when no key is given. */
    retry(key?: string) {
      updateEntries(queue.current.map((entry) => entry.status === 'failed' && (key === undefined || entry.key === key)
        ? { ...entry, status: 'sending', retried: true } : entry));
      void run();
    },
    remove(key: string) {
      updateEntries(queue.current.filter((entry) => entry.key !== key));
    },
    discardFailed() {
      updateEntries(queue.current.filter((entry) => entry.status !== 'failed'));
    },
    /** A newly opened panel only lists what is still sending or failed. */
    forgetAdded() {
      updateEntries(queue.current.filter((entry) => entry.status !== 'added'));
    },
  };
}

export type AddQueue = ReturnType<typeof useAddQueue>;
