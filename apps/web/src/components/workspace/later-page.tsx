import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { Me, Message, RoomId, SavedThread, SidebarRoom } from "@ember/protocol";
import { CheckCircle, Clock, NavArrowRight } from "@/components/icons/iconoir";
import { MainContent } from "@/components/main-content";
import { PageLink } from "@/components/page-link";
import { BlockingContext } from "@/hooks/use-blocking";
import { useNameOf } from "@/hooks/use-directory";
import { navigate, roomPath, threadPath } from "@/hooks/use-route";
import { saveThread, SavedThreadBusContext } from "@/hooks/use-saved-threads";
import { useTitle } from "@/hooks/use-title";
import { fetchSavedThreads, isSignedOut } from "@/lib/api";
import { roomName } from "@/lib/directs";
import { isHidden } from "@/lib/involvement";
import { MessageItem, repliesLabel, type MessageEditors, type ThreadPlace } from "./message-item";
import { PageHeader } from "./page-header";
import { RoomMark } from "./search-box";

/** Cards on /later don't open inline message editors. */
const NO_EDITORS: MessageEditors = { open() {}, close() {}, returnFocus() {}, attach() {}, reply() {} };

/** Stable key for a thread across rooms. */
const threadKey = (roomId: RoomId, threadId: string) => `${roomId}:${threadId}`;

const INTERACTIVE = "a, button, input, textarea, select, summary, [role='button'], [role='link']";

/** Short plain-text preview for the latest reply on a saved card. */
function replyPreview(reply: Message): string {
  if (reply.deleted) return "This message was deleted.";
  if (reply.attachment) return reply.attachment.name;
  const text = reply.plainText.replace(/\s+/g, " ").trim();
  return text || "Sent a message";
}

interface Props {
  me: Me;
  /** The rooms and DMs the sidebar lists, or null until they've come. */
  rooms: SidebarRoom[] | null;
  /** How many times the sidebar refreshed or heard that saved/followed threads changed. */
  changes: number;
  /** Says why loading or an action failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/**
 * The Later page, at `/later`: threads and messages you saved for later in non-hidden rooms, newest
 * saved first, with room metadata, parent message, reply count, latest reply preview, click-to-open
 * thread navigation, and a 1-click Done button.
 */
export function LaterPage({ me, rooms, changes, onFailed }: Props) {
  const savedBus = useContext(SavedThreadBusContext);
  const [threads, setThreads] = useState<SavedThread[] | null>(null);
  const threadsRef = useRef<SavedThread[] | null>(null);
  threadsRef.current = threads;
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loaded = useRef(false);
  const loadedPagesRef = useRef(1);
  const loadedCountRef = useRef(0);
  const refreshGenRef = useRef(0);
  useTitle("Later");

  // Visible rooms only: hidden rooms are excluded even if they arrived before hiding settled.
  const byId = useMemo(() => new Map((rooms ?? []).filter((room) => !isHidden(room)).map((room) => [room.id, room])), [rooms]);
  const roomIds = useMemo(() => rooms && rooms.filter((room) => !isHidden(room)).map((room) => room.id).sort().join(" "), [rooms]);

  useEffect(() => {
    if (roomIds === null) return;
    let stopped = false;
    refreshGenRef.current++;

    const refresh = async () => {
      const minPages = loadedPagesRef.current;
      const minItems = minPages > 1 ? loadedCountRef.current : 0;
      const collected: SavedThread[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      let nextCursor: string | null = null;
      let pagesFetched = 0;

      while (true) {
        const page = await fetchSavedThreads(cursor);
        if (stopped) return;
        pagesFetched++;
        let addedOnPage = 0;
        for (const thread of page.threads) {
          const key = threadKey(thread.roomId, thread.parent.id);
          if (!seen.has(key)) {
            seen.add(key);
            collected.push(thread);
            addedOnPage++;
          }
        }
        nextCursor = page.next;
        if (nextCursor === null) break;
        if (pagesFetched >= minPages && collected.length >= minItems) break;
        if (addedOnPage === 0) break;
        cursor = nextCursor;
      }

      loaded.current = true;
      loadedPagesRef.current = pagesFetched;
      loadedCountRef.current = collected.length;
      setThreads(collected);
      setNext(nextCursor);
    };

    void refresh().catch((error: unknown) => {
      if (isSignedOut(error) || (!stopped && !loaded.current)) onFailed(error);
    });

    return () => {
      stopped = true;
    };
  }, [roomIds, changes, onFailed]);

  // Drop cards immediately when removed from Later in another tab or menu.
  useEffect(() => {
    return savedBus.listen(({ roomId, threadId, saved }) => {
      if (saved) return;
      const key = threadKey(roomId, threadId);
      setThreads((current) => (current ? current.filter((thread) => threadKey(thread.roomId, thread.parent.id) !== key) : current));
    });
  }, [savedBus]);

  const listed = useMemo(
    () =>
      threads === null
        ? null
        : threads.flatMap((thread) => {
            const room = byId.get(thread.roomId);
            return room ? [{ room, thread }] : [];
          }),
    [threads, byId],
  );

  const handleLoadMore = async () => {
    if (next === null || loadingMore) return;
    const gen = refreshGenRef.current;
    setLoadingMore(true);
    try {
      const seen = new Set((threadsRef.current ?? []).map((thread) => threadKey(thread.roomId, thread.parent.id)));
      const added: SavedThread[] = [];
      let cursor: string | null = next;
      let pagesFetched = 0;

      while (cursor !== null && added.length === 0) {
        const page = await fetchSavedThreads(cursor);
        if (refreshGenRef.current !== gen) return;
        pagesFetched++;
        for (const thread of page.threads) {
          const key = threadKey(thread.roomId, thread.parent.id);
          if (!seen.has(key)) {
            seen.add(key);
            added.push(thread);
          }
        }
        cursor = page.next;
        if (page.threads.length === 0) break;
      }

      loadedPagesRef.current += pagesFetched;
      loadedCountRef.current += added.length;
      if (added.length > 0) {
        setThreads((current) => {
          const base = current ?? [];
          const existing = new Set(base.map((thread) => threadKey(thread.roomId, thread.parent.id)));
          const fresh = added.filter((thread) => !existing.has(threadKey(thread.roomId, thread.parent.id)));
          return fresh.length > 0 ? [...base, ...fresh] : base;
        });
      }
      setNext(cursor);
    } catch (error) {
      if (refreshGenRef.current === gen || isSignedOut(error)) onFailed(error);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleDone = useCallback(
    async (roomId: RoomId, threadId: string) => {
      try {
        const saved = await saveThread(savedBus, roomId, threadId, false);
        if (saved === false) {
          setThreads((current) => (current ? current.filter((thread) => threadKey(thread.roomId, thread.parent.id) !== threadKey(roomId, threadId)) : current));
          savedBus.hear({ roomId, threadId, saved: false });
        }
      } catch (error) {
        onFailed(error);
      }
    },
    [savedBus, onFailed],
  );

  return (
    <>
      <PageHeader>
        <Clock className="size-[22px] shrink-0 text-muted-foreground" />
        <h1 className="truncate text-[18px] leading-[1.4] font-extrabold max-md:text-base">Later</h1>
      </PageHeader>
      <MainContent
        aria-busy={listed === null || undefined}
        className="relative flex min-h-0 min-w-0 flex-col bg-background pr-[env(safe-area-inset-right)] max-md:pl-[env(safe-area-inset-left)]"
      >
        <div className="min-h-0 flex-1 basis-0 overflow-x-hidden overflow-y-auto overscroll-contain px-[22px] pt-4 pb-[max(18px,env(safe-area-inset-bottom))] [scrollbar-gutter:stable] max-md:px-3 max-md:pt-3">
          <div className="mx-auto flex w-full max-w-[840px] flex-col gap-4">
            {listed && listed.length > 0 && (
              <ul aria-label="Saved threads" className="flex flex-col gap-4">
                {listed.map(({ room, thread }) => (
                  <SavedThreadCard key={threadKey(room.id, thread.parent.id)} room={room} thread={thread} me={me} onDone={handleDone} />
                ))}
              </ul>
            )}
            {listed && next !== null && (
              <div className="flex justify-center pt-1 pb-2">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                  className="inline-flex cursor-pointer items-center justify-center rounded-[9px] border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-hover disabled:opacity-50 touch:min-h-11"
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </button>
              </div>
            )}
            {listed && listed.length === 0 && next === null && (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                <Clock className="size-8 text-muted-foreground" />
                <p className="text-[16px] font-semibold text-foreground">Nothing saved for later</p>
                <p className="max-w-[360px] text-[14px] leading-5 text-muted-foreground">
                  Save any message or thread from its options menu to come back to it here.
                </p>
              </div>
            )}
          </div>
        </div>
      </MainContent>
    </>
  );
}

interface CardProps {
  room: SidebarRoom;
  thread: SavedThread;
  me: Me;
  onDone: (roomId: RoomId, threadId: string) => Promise<void>;
}

/** One saved thread card with room metadata, parent message, reply count/preview, click-to-open, and 1-click Done. */
function SavedThreadCard({ room, thread, me, onDone }: CardProps) {
  const nameOf = useNameOf();
  const blocking = useContext(BlockingContext);
  const [markingDone, setMarkingDone] = useState(false);
  const name = roomName(room, me.id, nameOf);
  const direct = room.kind === "direct";
  const place: ThreadPlace = { roomName: name, direct };
  const { parent, replyCount, latestReply, unread, mentions } = thread;
  const href = threadPath(room.id, parent.id);
  const latestBlocked = latestReply !== null && latestReply.creator.id !== me.id && blocking.blocked.has(latestReply.creator.id);

  const openFromCard = (event: MouseEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as Element).closest(INTERACTIVE)) return;
    const selection = window.getSelection()?.toString();
    if (selection && selection.length > 0) return;
    navigate(href);
  };

  const done = () => {
    if (markingDone) return;
    setMarkingDone(true);
    void onDone(room.id, parent.id).finally(() => setMarkingDone(false));
  };

  return (
    <li data-saved-thread-card={parent.id} className="overflow-hidden rounded-xl border bg-background">
      <div className="flex min-h-10 items-center gap-2 border-b bg-surface px-4 py-1.5 text-[13px] text-muted-foreground max-md:px-3">
        <RoomMark room={room} size={15} />
        <PageLink href={roomPath(room.id)} className="shrink-0 font-semibold text-foreground no-underline hover:underline">
          {name}
        </PageLink>
        {unread > 0 && (
          <span
            className={
              mentions > 0
                ? "inline-flex h-[18px] items-center rounded-full bg-mention px-1.5 text-[11px] leading-none font-semibold text-mention-foreground"
                : "inline-flex h-[18px] items-center rounded-full bg-foreground/10 px-1.5 text-[11px] leading-none font-semibold text-foreground"
            }
          >
            {mentions > 0 ? (mentions === 1 ? "1 mention" : `${mentions} mentions`) : "Unread"}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <PageLink
            href={href}
            className="inline-flex shrink-0 items-center justify-center gap-0.5 rounded-md px-1.5 py-0.5 font-medium text-muted-foreground no-underline hover:bg-hover hover:text-foreground touch:min-h-11"
          >
            <span>Open thread</span>
            <NavArrowRight className="size-4" />
          </PageLink>
          <button
            type="button"
            disabled={markingDone}
            onClick={done}
            className="inline-flex min-h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border bg-background px-2 text-[13px] font-medium text-foreground hover:bg-hover disabled:opacity-50 touch:min-h-11"
          >
            <CheckCircle className="size-4 shrink-0 text-muted-foreground" />
            <span>Done</span>
          </button>
        </div>
      </div>

      <div onClick={openFromCard} className="cursor-pointer pt-1 pb-2 transition-colors hover:bg-message-hover">
        <MessageItem message={parent} me={me} threaded={false} editing={false} actions={null} editors={NO_EDITORS} thread={place} roomName={name} />
        {replyCount > 0 && (
          <div className="mx-5 mt-1.5 flex items-center gap-2 border-t border-message-divider pt-2 text-[13px] leading-[18px] text-message-muted max-md:mx-3">
            <span className="shrink-0 font-semibold text-link">{repliesLabel(replyCount)}</span>
            {latestReply && (
              <span className="min-w-0 truncate">
                {latestReply.deleted
                  ? "This message was deleted."
                  : latestBlocked
                    ? "Message from someone you blocked"
                    : `${nameOf(latestReply.creator)}: ${replyPreview(latestReply)}`}
              </span>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
