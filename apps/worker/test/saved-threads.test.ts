import type {
  FollowedThreads,
  Message,
  RoomId,
  RoomSavedThreads,
  SavedThreads,
  Sidebar,
  ThreadSaveResult,
  ThreadUnreadResult,
  WorkspaceServerFrame,
} from "@ember/protocol";
import { describe, expect, it, vi } from "vitest";
import { THREAD_UNREAD_TARGET } from "../src/store";
import {
  DIRECT_MEMBERS_FOR_ROOMS,
  FORGET_SAVED_THREAD,
  MARK_THREAD_UNREAD,
  PRUNE_ROOM_SAVED_THREADS,
  PRUNE_USER_SAVED_THREADS,
  ROOM_SAVED_THREADS,
  SAVE_THREAD,
  SAVED_THREAD_COUNT,
  SAVED_THREAD_USERS,
  SAVED_THREADS,
  SAVED_THREADS_AFTER,
  THREAD_STATE,
  UNSAVE_THREAD,
} from "../src/workspace-store";
import {
  api,
  apiWith,
  builtPages,
  connect,
  createRoom,
  direct,
  freshRoom,
  openWorkspaceSocket,
  post,
  roomSql,
  workspaceSql,
  type Session,
  type Socket,
  type WorkspaceSocket,
} from "./support";

async function reply(client: Socket, parent: Pick<Message, "id">, body: string, alsoSend = false): Promise<Message> {
  const clientMessageId = crypto.randomUUID();
  client.send({ type: "message.create", clientMessageId, body, parentId: parent.id, alsoSend });
  for (;;) {
    const { message } = await client.next("message.created");
    if (message.clientMessageId === clientMessageId) return message;
  }
}

async function openThread(client: Socket, parentId: string) {
  client.send({ type: "thread.open", parentId });
  return client.next("thread.opened");
}

async function delivered(room: RoomId): Promise<void> {
  await vi.waitFor(async () => expect(await roomSql(room, "SELECT seq FROM room_events WHERE room_id = ?", room)).toEqual([]), { timeout: 5_000 });
}

async function sidebarOf(session: Session): Promise<Sidebar> {
  const res = await api("/api/sidebar", { headers: { Cookie: session.cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as Sidebar;
}

async function savedThreadsOf(session: Session, cursor?: string): Promise<SavedThreads> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  const res = await api(`/api/saved-threads${query}`, { headers: { Cookie: session.cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as SavedThreads;
}

async function threadsOf(session: Session): Promise<FollowedThreads> {
  const res = await api("/api/threads", { headers: { Cookie: session.cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as FollowedThreads;
}

async function setSaved(session: Session, roomId: RoomId, threadId: string, saved: boolean): Promise<Response> {
  return api(`/api/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(threadId)}/save`, {
    method: "PUT",
    headers: { Cookie: session.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ saved }),
  });
}

async function markUnread(session: Session, roomId: RoomId, threadId: string): Promise<Response> {
  return api(`/api/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(threadId)}/unread`, {
    method: "POST",
    headers: { Cookie: session.cookie },
  });
}

async function involve(session: Session, roomId: RoomId, involvement: string): Promise<void> {
  const res = await api(`/api/rooms/${encodeURIComponent(roomId)}/involvement`, {
    method: "PUT",
    headers: { Cookie: session.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ involvement }),
  });
  expect(res.status).toBe(200);
}

async function until<T extends WorkspaceServerFrame["type"]>(
  ws: WorkspaceSocket,
  type: T,
  match: (frame: Extract<WorkspaceServerFrame, { type: T }>) => boolean = () => true,
): Promise<Extract<WorkspaceServerFrame, { type: T }>> {
  for (;;) {
    const frame = await ws.next();
    if (frame.type === type && match(frame as Extract<WorkspaceServerFrame, { type: T }>)) {
      return frame as Extract<WorkspaceServerFrame, { type: T }>;
    }
  }
}

describe("Saved threads (Read later)", () => {
  it("saves/unsaves threads and standalone messages, hydrates /api/saved-threads newest-first with DM & room metadata, syncs sidebar count and frames, and exposes saved state everywhere", async () => {
    const room = await freshRoom("later-main");
    const ada = await connect(room, "Ada", { visible: false });
    const grace = await connect(room, "Grace", { visible: false });
    const dm = await direct(ada.session, grace.session);
    const graceDm = await connect(dm.id, grace.session, { visible: false });
    const adasWs = await openWorkspaceSocket(ada.session);

    // Initially omitted when 0.
    expect((await sidebarOf(ada.session)).savedThreads).toBeUndefined();

    const p1 = await post(ada, "<p>First saved</p>");
    const r1 = await reply(grace, p1, "<p>Reply one</p>");
    const p2 = await post(graceDm, "<p>DM saved message</p>");
    await delivered(room);
    await delivered(dm.id);

    // Save p1 (has unread reply r1).
    const save1 = await setSaved(ada.session, room, p1.id, true);
    expect(save1.status).toBe(200);
    expect(await save1.json()).toEqual({ saved: true, savedThreads: 1 } satisfies ThreadSaveResult);
    expect(await until(adasWs, "saved_threads.changed")).toEqual({
      type: "saved_threads.changed",
      savedThreads: 1,
      roomId: room,
      threadId: p1.id,
      saved: true,
    });

    // Save p2 (0-reply DM message).
    const save2 = await setSaved(ada.session, dm.id, p2.id, true);
    expect(save2.status).toBe(200);
    expect(await save2.json()).toEqual({ saved: true, savedThreads: 2 } satisfies ThreadSaveResult);
    expect(await until(adasWs, "saved_threads.changed")).toEqual({
      type: "saved_threads.changed",
      savedThreads: 2,
      roomId: dm.id,
      threadId: p2.id,
      saved: true,
    });

    // Idempotent re-save does not bump count.
    expect(await (await setSaved(ada.session, room, p1.id, true)).json()).toEqual({ saved: true, savedThreads: 2 });

    // Sidebar count matches.
    expect((await sidebarOf(ada.session)).savedThreads).toBe(2);

    // Room saved-threads endpoint, /api/threads saved flag, and thread.opened saved flag agree.
    const roomSaved = (await (await api(`/api/rooms/${room}/saved-threads`, { headers: { Cookie: ada.session.cookie } })).json()) as RoomSavedThreads;
    expect(roomSaved).toEqual({ threadIds: [p1.id] });
    expect((await threadsOf(ada.session)).threads.find((t) => t.parent.id === p1.id)?.saved).toBe(true);
    expect((await openThread(ada, p1.id)).saved).toBe(true);
    await delivered(room);

    // GET /api/saved-threads lists newest-saved first (p2 then p1) with room metadata and latestReply.
    const listed = await savedThreadsOf(ada.session);
    expect(listed.next).toBeNull();
    expect(listed.threads).toHaveLength(2);
    expect(listed.threads[0]).toMatchObject({
      roomId: dm.id,
      room: { id: dm.id, kind: "direct" },
      parent: { id: p2.id, plainText: "DM saved message" },
      replyCount: 0,
      latestReply: null,
    });
    expect(listed.threads[1]).toMatchObject({
      roomId: room,
      room: { id: room },
      parent: { id: p1.id, plainText: "First saved" },
      replyCount: 1,
      latestReply: { id: r1.id, plainText: "Reply one" },
    });

    // Hiding the room hides it from /later and decrements savedThreads; unhiding restores it.
    await involve(ada.session, room, "invisible");
    expect(await until(adasWs, "saved_threads.changed", (f) => f.savedThreads === 1)).toEqual({ type: "saved_threads.changed", savedThreads: 1 });
    expect((await savedThreadsOf(ada.session)).threads.map((t) => t.parent.id)).toEqual([p2.id]);
    await involve(ada.session, room, "mentions");
    expect(await until(adasWs, "saved_threads.changed", (f) => f.savedThreads === 2)).toEqual({ type: "saved_threads.changed", savedThreads: 2 });

    // Blocking DM partner hides the DM and decrements savedThreads; unblocking restores it.
    expect((await api(`/api/users/${grace.me.id}/block`, { method: "POST", headers: { Cookie: ada.session.cookie } })).status).toBe(200);
    expect(await until(adasWs, "saved_threads.changed", (f) => f.savedThreads === 1)).toEqual({ type: "saved_threads.changed", savedThreads: 1 });
    expect((await api(`/api/users/${grace.me.id}/block`, { method: "DELETE", headers: { Cookie: ada.session.cookie } })).status).toBe(200);
    expect(await until(adasWs, "saved_threads.changed", (f) => f.savedThreads === 2)).toEqual({ type: "saved_threads.changed", savedThreads: 2 });

    // Unsaving removes and broadcasts saved: false.
    const unsave1 = await setSaved(ada.session, room, p1.id, false);
    expect(unsave1.status).toBe(200);
    expect(await unsave1.json()).toEqual({ saved: false, savedThreads: 1 });
    expect(await until(adasWs, "saved_threads.changed", (f) => f.threadId === p1.id && f.saved === false)).toEqual({
      type: "saved_threads.changed",
      savedThreads: 1,
      roomId: room,
      threadId: p1.id,
      saved: false,
    });
    expect((await openThread(ada, p1.id)).saved).toBe(false);
  });

  it("validates membership/targets, allows unsaving deleted/tombstoned parents, and cleans up on message deletion, leaveRoom, member removal, and room deletion", async () => {
    const room = await freshRoom("later-cleanup");
    const ada = await connect(room, "Ada", { visible: false });
    const adasWs = await openWorkspaceSocket(ada.session);

    // Create a private room owned by Ada with Grace as a non-admin member.
    const priv = await createRoom("Private later", { as: ada.session, closedTo: [ada.me.id] });
    const grace = await connect(room, "Grace", { visible: false });
    expect(
      (
        await api(`/api/rooms/${priv.id}/members`, {
          method: "PATCH",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ addedIds: [grace.me.id], removedIds: [] }),
        })
      ).status,
    ).toBe(200);
    const gracePriv = await connect(priv.id, grace.session, { visible: false });
    const gracesWs = await openWorkspaceSocket(grace.session);

    // Non-member cannot save in priv.
    const linus = await connect(room, "Linus", { visible: false });
    const msgInPriv = await post(gracePriv, "<p>Secret plan</p>");
    expect((await setSaved(linus.session, priv.id, msgInPriv.id, true)).status).toBe(404);

    // Reply id and bad body rejected.
    const privReply = await reply(gracePriv, msgInPriv, "<p>Reply</p>");
    expect((await setSaved(grace.session, priv.id, privReply.id, true)).status).toBe(404);
    expect(
      (
        await api(`/api/rooms/${priv.id}/threads/${msgInPriv.id}/save`, {
          method: "PUT",
          headers: { Cookie: grace.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ saved: "yes" }),
        })
      ).status,
    ).toBe(400);

    // Grace saves msgInPriv, then leaves priv -> saved row is pruned and count drops to 0.
    expect((await setSaved(grace.session, priv.id, msgInPriv.id, true)).status).toBe(200);
    expect(await until(gracesWs, "saved_threads.changed", (f) => f.savedThreads === 1)).toMatchObject({ savedThreads: 1 });
    expect((await api(`/api/rooms/${priv.id}/membership`, { method: "DELETE", headers: { Cookie: grace.session.cookie } })).status).toBe(204);
    expect(await until(gracesWs, "saved_threads.changed", (f) => f.savedThreads === 0)).toEqual({ type: "saved_threads.changed", savedThreads: 0 });
    expect(await workspaceSql("SELECT * FROM saved_threads WHERE user_id = ? AND room_id = ?", grace.me.id, priv.id)).toEqual([]);

    // Re-add Grace, save again, then remove Grace via changeMembers -> pruned.
    expect(
      (
        await api(`/api/rooms/${priv.id}/members`, {
          method: "PATCH",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ addedIds: [grace.me.id], removedIds: [] }),
        })
      ).status,
    ).toBe(200);
    expect((await setSaved(grace.session, priv.id, msgInPriv.id, true)).status).toBe(200);
    expect(await until(gracesWs, "saved_threads.changed", (f) => f.savedThreads === 1)).toMatchObject({ savedThreads: 1 });
    expect(
      (
        await api(`/api/rooms/${priv.id}/members`, {
          method: "PATCH",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ addedIds: [], removedIds: [grace.me.id] }),
        })
      ).status,
    ).toBe(200);
    expect(await until(gracesWs, "saved_threads.changed", (f) => f.savedThreads === 0)).toEqual({ type: "saved_threads.changed", savedThreads: 0 });

    // Deleting a saved parent message outright (thread-gone) deletes saved_threads and broadcasts saved: false.
    const goneMsg = await post(ada, "<p>Delete me</p>");
    expect((await setSaved(ada.session, room, goneMsg.id, true)).status).toBe(200);
    expect(await until(adasWs, "saved_threads.changed", (f) => f.threadId === goneMsg.id && f.saved === true)).toMatchObject({ savedThreads: 1 });
    ada.send({ type: "message.delete", messageId: goneMsg.id });
    await ada.next("message.deleted");
    await delivered(room);
    expect(await until(adasWs, "saved_threads.changed", (f) => f.threadId === goneMsg.id && f.saved === false)).toEqual({
      type: "saved_threads.changed",
      savedThreads: 0,
      roomId: room,
      threadId: goneMsg.id,
      saved: false,
    });
    expect(await workspaceSql("SELECT * FROM saved_threads WHERE room_id = ? AND thread_id = ?", room, goneMsg.id)).toEqual([]);

    // Tombstoned parent cannot be newly saved (404), but an existing saved tombstone can still be unsaved (200).
    const tomb = await post(ada, "<p>Keep tombstone</p>");
    await reply(ada, tomb, "<p>Holding reply</p>");
    expect((await setSaved(ada.session, room, tomb.id, true)).status).toBe(200);
    ada.send({ type: "message.delete", messageId: tomb.id });
    for (;;) {
      const { message } = await ada.next("message.updated");
      if (message.id === tomb.id && message.deleted) break;
    }
    expect((await setSaved(linus.session, room, tomb.id, true)).status).toBe(404);
    expect((await setSaved(ada.session, room, tomb.id, false)).status).toBe(200);

    // Deleting a room cascades saved_threads and notifies members.
    const adaPriv = await connect(priv.id, ada.session, { visible: false });
    const delMsg = await post(adaPriv, "<p>Room deleted soon</p>");
    expect((await setSaved(ada.session, priv.id, delMsg.id, true)).status).toBe(200);
    expect(await until(adasWs, "saved_threads.changed", (f) => f.threadId === delMsg.id && f.saved === true)).toMatchObject({ savedThreads: 1 });
    expect((await api(`/api/rooms/${priv.id}`, { method: "DELETE", headers: { Cookie: ada.session.cookie } })).status).toBe(204);
    expect(await until(adasWs, "saved_threads.changed", (f) => f.savedThreads === 0 && f.roomId === undefined)).toEqual({
      type: "saved_threads.changed",
      savedThreads: 0,
    });
  });

  it("serves the SPA shell for /later and redirects /later/ to /later", async () => {
    const room = await freshRoom("later-spa");
    const ada = await connect(room, "Ada", { visible: false });
    const ok = await apiWith({ ASSETS: builtPages }, "/later", { headers: { Cookie: ada.session.cookie } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toContain("text/html");
    expect(await ok.text()).toBe("page /");
    expect(ok.headers.get("Link")).toContain("</api/sidebar>");
    const slash = await apiWith({ ASSETS: builtPages }, "/later/", { headers: { Cookie: ada.session.cookie } });
    expect(slash.status).toBe(307);
    expect(new URL(slash.headers.get("Location")!).pathname).toBe("/later");
  });
});

describe("Mark thread unread", () => {
  it("marks threads with replies and 0-reply messages unread, broadcasts threads.changed, and clears 0-reply replied_at when read back", async () => {
    const room = await freshRoom("mark-unread");
    const ada = await connect(room, "Ada", { visible: false });
    const grace = await connect(room, "Grace", { visible: false });
    const adasWs = await openWorkspaceSocket(ada.session);

    // Thread with replies where Grace is NOT following yet.
    const parent = await post(ada, "<p>Discussion</p>");
    const r1 = await reply(ada, parent, "<p>Latest reply</p>");
    await delivered(room);

    // Ada marks her own read thread unread -> points to r1, unread = 1, bolds Threads.
    const res1 = await markUnread(ada.session, room, parent.id);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ unread: 1, unreadAt: r1.createdAt, unreadMessageId: r1.id } satisfies ThreadUnreadResult);
    expect(await until(adasWs, "threads.changed", (f) => f.unread === 1)).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });
    expect((await sidebarOf(ada.session)).unreadThreads).toBe(1);

    // Grace (non-follower) marks parent unread -> upserts following = 1, unread = 1.
    expect((await markUnread(grace.session, room, parent.id)).status).toBe(200);
    expect((await threadsOf(grace.session)).threads.some((t) => t.parent.id === parent.id && t.unread === 1)).toBe(true);

    // 0-reply message marked unread points to parent, appears on /threads, and resets replied_at to NULL once read.
    const standalone = await post(grace, "<p>Follow up later</p>");
    const res2 = await markUnread(ada.session, room, standalone.id);
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ unread: 1, unreadAt: standalone.createdAt, unreadMessageId: standalone.id } satisfies ThreadUnreadResult);
    expect(await until(adasWs, "threads.changed", (f) => f.unread === 2)).toEqual({ type: "threads.changed", unread: 2, mentions: 0, badgeUnread: 2 });
    expect((await threadsOf(ada.session)).threads.some((t) => t.parent.id === standalone.id && t.unread === 1 && t.replies.length === 0)).toBe(true);

    expect((await api(`/api/rooms/${room}/threads/${standalone.id}/read`, { method: "POST", headers: { Cookie: ada.session.cookie } })).status).toBe(204);
    expect(await until(adasWs, "threads.changed", (f) => f.unread === 1)).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });
    expect((await threadsOf(ada.session)).threads.some((t) => t.parent.id === standalone.id)).toBe(false);
    expect(await workspaceSql("SELECT replied_at FROM thread_follows WHERE user_id = ? AND room_id = ? AND thread_id = ?", ada.me.id, room, standalone.id)).toEqual([
      { replied_at: null },
    ]);

    // Reply id and deleted message without replies return 404.
    expect((await markUnread(ada.session, room, r1.id)).status).toBe(404);
    const deletedMsg = await post(ada, "<p>Gone</p>");
    ada.send({ type: "message.delete", messageId: deletedMsg.id });
    await ada.next("message.deleted");
    expect((await markUnread(ada.session, room, deletedMsg.id)).status).toBe(404);
  });
});

describe("EXPLAIN QUERY PLAN for saved threads and mark unread", () => {
  const TEMP_BTREE = /TEMP B-TREE/;
  const explainSteps = async (rows: Promise<unknown[]>) => (await rows).map((row) => (row as { detail: string }).detail);
  const tableScans = (steps: string[]) =>
    steps.filter((step) => step.startsWith("SCAN ") && step !== "SCAN CONSTANT ROW" && !step.includes("VIRTUAL TABLE") && !/^SCAN \(?subquery-/.test(step));

  it("uses indexes with zero full-table SCAN and zero TEMP B-TREE for every new statement", async () => {
    const room = await freshRoom("saved-plans");
    await connect(room, "Ada");
    const ts = "2026-11-20T23:30:00.000Z";

    const workspacePlans: Array<[string, string, Array<string | number>]> = [
      ["THREAD_STATE", THREAD_STATE, ["u-1", room, "t-1"]],
      ["MARK_THREAD_UNREAD", MARK_THREAD_UNREAD, ["u-1", room, "t-1", ts, ts, "m-1"]],
      ["SAVE_THREAD", SAVE_THREAD, ["u-1", room, "t-1", ts]],
      ["UNSAVE_THREAD", UNSAVE_THREAD, ["u-1", room, "t-1"]],
      ["SAVED_THREAD_COUNT", SAVED_THREAD_COUNT, ['["u-1"]']],
      ["SAVED_THREAD_USERS", SAVED_THREAD_USERS, [room]],
      ["FORGET_SAVED_THREAD", FORGET_SAVED_THREAD, [room, "t-1", 1]],
      ["PRUNE_ROOM_SAVED_THREADS", PRUNE_ROOM_SAVED_THREADS, [room]],
      ["PRUNE_USER_SAVED_THREADS", PRUNE_USER_SAVED_THREADS, ["u-1"]],
      ["ROOM_SAVED_THREADS", ROOM_SAVED_THREADS, ["u-1", room]],
      ["SAVED_THREADS", SAVED_THREADS, ["u-1", 21]],
      ["SAVED_THREADS_AFTER", SAVED_THREADS_AFTER, ["u-1", ts, "t-1", 21]],
      ["DIRECT_MEMBERS_FOR_ROOMS", DIRECT_MEMBERS_FOR_ROOMS, [`["${room}"]`]],
    ];

    for (const [name, sql, params] of workspacePlans) {
      const steps = await explainSteps(workspaceSql(`EXPLAIN QUERY PLAN ${sql}`, ...params));
      const plan = steps.join("; ");
      expect(tableScans(steps), `${name} had a table SCAN: ${plan}`).toEqual([]);
      expect(plan, `${name} used a TEMP B-TREE: ${plan}`).not.toMatch(TEMP_BTREE);
    }

    const roomSteps = await explainSteps(roomSql(room, `EXPLAIN QUERY PLAN ${THREAD_UNREAD_TARGET}`, room, "t-1"));
    const roomPlan = roomSteps.join("; ");
    expect(tableScans(roomSteps), `THREAD_UNREAD_TARGET had a table SCAN: ${roomPlan}`).toEqual([]);
    expect(roomPlan, `THREAD_UNREAD_TARGET used a TEMP B-TREE: ${roomPlan}`).not.toMatch(TEMP_BTREE);
  });
});
