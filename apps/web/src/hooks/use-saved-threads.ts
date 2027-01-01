import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import type { RoomId, RoomSavedThreads } from "@ember/protocol";
import { fetchRoomSavedThreads, isSignedOut, setThreadSaved } from "@/lib/api";

/** What the save action says when a thread isn't saved yet. */
export const SAVE_FOR_LATER_LABEL = "Save for later";

/** What the save action says when a thread is already saved for later. */
export const REMOVE_FROM_LATER_LABEL = "Remove from Later";

/** The save toggle label for a thread whose state is `saved`. */
export const threadSaveLabel = (saved: boolean) => (saved ? REMOVE_FROM_LATER_LABEL : SAVE_FOR_LATER_LABEL);

/** A change to whether this person saved a thread for later, from the workspace socket or a toggle in this tab. */
export interface SavedThreadChange {
  roomId: RoomId;
  threadId: string;
  saved: boolean;
}

/**
 * Broadcasts saved-thread changes across the workspace so open rooms, thread panels, /threads, and
 * /later stay in step with `saved_threads.changed` frames and toggles made anywhere in this tab.
 */
export interface SavedThreadBus {
  listen(listener: (change: SavedThreadChange) => void): () => void;
  hear(change: SavedThreadChange): void;
  /** How many changes to thread `threadId` of room `roomId` it has heard, for an answer to know it's been outdated. */
  heardOf(roomId: RoomId, threadId: string): number;
}

export function savedThreadBus(): SavedThreadBus {
  const listeners = new Set<(change: SavedThreadChange) => void>();
  const heard = new Map<string, number>();
  const keyOf = (roomId: RoomId, threadId: string) => `${roomId}:${threadId}`;
  return {
    listen(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    hear(change) {
      const key = keyOf(change.roomId, change.threadId);
      heard.set(key, (heard.get(key) ?? 0) + 1);
      for (const listener of listeners) listener(change);
    },
    heardOf: (roomId, threadId) => heard.get(keyOf(roomId, threadId)) ?? 0,
  };
}

const NO_SAVED_THREAD_BUS: SavedThreadBus = { listen: () => () => {}, hear() {}, heardOf: () => 0 };

export const SavedThreadBusContext = createContext<SavedThreadBus>(NO_SAVED_THREAD_BUS);

/**
 * Saves or removes thread `threadId` of room `roomId`, answering the saved boolean, or null when
 * `bus` heard a newer change for the same thread before the response arrived.
 */
export async function saveThread(bus: SavedThreadBus, roomId: RoomId, threadId: string, saved: boolean): Promise<boolean | null> {
  const heard = bus.heardOf(roomId, threadId);
  const result = await setThreadSaved(roomId, threadId, saved);
  return bus.heardOf(roomId, threadId) === heard ? result.saved : null;
}

/** Saved state and toggle for top-level messages inside a room or thread panel. */
export interface SavedThreadsActions {
  isSaved: (threadId: string) => boolean;
  isKnown?: () => boolean;
  setSaved: (threadId: string, saved: boolean) => Promise<void>;
  /** Loads saved thread ids for the room on demand so initial room paint does no extra request. */
  ensureLoaded?: () => void;
  /** Watches saved-state updates without re-rendering every message in the timeline. */
  subscribe?: (listener: () => void) => () => void;
}

/** Outside a room or thread panel, messages don't offer a save toggle. */
export const SavedThreadsContext = createContext<SavedThreadsActions | null>(null);

function idsOf(data: RoomSavedThreads | null | undefined): Set<string> {
  return new Set(Array.isArray(data?.threadIds) ? data.threadIds : []);
}

/**
 * Keeps this person's saved thread ids for `roomId` in a ref-backed store so loading or toggling a
 * thread's saved state never re-renders the whole message timeline, fetching lazily on first message
 * menu interaction (`ensureLoaded`) and refreshing on reconnect once loaded.
 */
export function useRoomSavedThreads(roomId: RoomId, connections: number, onFailed: (error: unknown) => void): SavedThreadsActions {
  const bus = useContext(SavedThreadBusContext);
  const stateRef = useRef<ReadonlySet<string>>(new Set());
  const listenersRef = useRef(new Set<() => void>());
  const requestedRef = useRef(false);
  const loadedRef = useRef(false);
  const fetchIdRef = useRef(0);
  const pendingRef = useRef<SavedThreadChange[] | null>(null);
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;

  const notify = useCallback(() => {
    for (const listener of listenersRef.current) listener();
  }, []);

  const applyChange = useCallback((ids: ReadonlySet<string>, threadId: string, saved: boolean): Set<string> => {
    const next = new Set(ids);
    if (saved) next.add(threadId);
    else next.delete(threadId);
    return next;
  }, []);

  const load = useCallback(() => {
    const id = ++fetchIdRef.current;
    const queued: SavedThreadChange[] = [];
    pendingRef.current = queued;
    fetchRoomSavedThreads(roomId).then(
      (data) => {
        if (fetchIdRef.current !== id) return;
        pendingRef.current = null;
        loadedRef.current = true;
        stateRef.current = queued.reduce((acc, change) => applyChange(acc, change.threadId, change.saved), idsOf(data));
        notify();
      },
      (error: unknown) => {
        if (fetchIdRef.current !== id) return;
        pendingRef.current = null;
        requestedRef.current = false;
        notify();
        if (isSignedOut(error)) onFailedRef.current(error);
      },
    );
  }, [roomId, notify, applyChange]);

  useEffect(() => {
    stateRef.current = new Set();
    requestedRef.current = false;
    loadedRef.current = false;
    pendingRef.current = null;
    fetchIdRef.current++;
    notify();
    return () => {
      fetchIdRef.current++;
      pendingRef.current = null;
    };
  }, [roomId, notify]);

  useEffect(() => {
    if (connections > 1 && requestedRef.current) load();
  }, [connections, load]);

  useEffect(() => {
    return bus.listen((change) => {
      if (change.roomId !== roomId) return;
      pendingRef.current?.push(change);
      stateRef.current = applyChange(stateRef.current, change.threadId, change.saved);
      notify();
    });
  }, [bus, roomId, notify, applyChange]);

  const ensureLoaded = useCallback(() => {
    if (!requestedRef.current) {
      requestedRef.current = true;
      load();
    }
  }, [load]);

  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => void listenersRef.current.delete(listener);
  }, []);

  const isSaved = useCallback((threadId: string) => stateRef.current.has(threadId), []);
  const isKnown = useCallback(() => loadedRef.current, []);

  const setSaved = useCallback(
    async (threadId: string, saved: boolean) => {
      try {
        const result = await saveThread(bus, roomId, threadId, saved);
        if (result === null) return;
        pendingRef.current?.push({ roomId, threadId, saved: result });
        stateRef.current = applyChange(stateRef.current, threadId, result);
        notify();
        bus.hear({ roomId, threadId, saved: result });
      } catch (error) {
        onFailedRef.current(error);
      }
    },
    [roomId, bus, notify, applyChange],
  );

  return useMemo(() => ({ isSaved, isKnown, setSaved, ensureLoaded, subscribe }), [isSaved, isKnown, setSaved, ensureLoaded, subscribe]);
}
