import type { DirectoryUser, Me, Message, SavedThread, SavedThreads, SidebarRoom, User } from "@ember/protocol";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sheet } from "@/components/ui/sheet";
import { BlockingContext } from "@/hooks/use-blocking";
import { PeopleContext } from "@/hooks/use-directory";
import { SavedThreadBusContext, savedThreadBus } from "@/hooks/use-saved-threads";
import { LaterPage } from "./later-page";

const ada: Me = { id: "ada", name: "Ada Lovelace", administrator: false };
const grace: User = { id: "grace", name: "Grace Hopper" };
const linus: User = { id: "linus", name: "Linus Torvalds" };

const listed = (user: User): DirectoryUser => ({
  ...user,
  bio: null,
  role: "member",
  status: "active",
  avatarUrl: `/users/${user.id}/avatar`,
});

const general: SidebarRoom = { id: "general", kind: "open", name: "general", icon: null, unread: false, involvement: "mentions" };
const hiddenRoom: SidebarRoom = { id: "noise", kind: "open", name: "Noise", icon: null, unread: false, involvement: "invisible" };

const msg = (id: string, text: string, overrides: Partial<Message> = {}): Message => ({
  id,
  clientMessageId: `c-${id}`,
  roomId: "general",
  creator: ada,
  body: `<p>${text}</p>`,
  plainText: text,
  mentions: [],
  createdAt: "2026-11-17T10:00:00.000Z",
  updatedAt: "2026-11-17T10:00:00.000Z",
  editedAt: null,
  boosts: [],
  ...overrides,
});

const savedWithReplies: SavedThread = {
  roomId: "general",
  room: general,
  parent: msg("m1", "Deploy checklist?", {
    creator: ada,
    thread: { count: 2, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] },
  }),
  replyCount: 2,
  latestReply: msg("r2", "Ready to ship", { creator: grace, parentId: "m1", alsoSent: false, createdAt: "2026-11-17T10:05:00.000Z" }),
  unread: 1,
  mentions: 1,
  unreadAt: "2026-11-17T10:05:00.000Z",
  unreadMessageId: "r2",
  savedAt: "2026-11-17T11:00:00.000Z",
};

const savedStandalone: SavedThread = {
  roomId: "general",
  room: general,
  parent: msg("m2", "Read this spec later", { creator: linus }),
  replyCount: 0,
  latestReply: null,
  unread: 0,
  mentions: 0,
  unreadAt: null,
  unreadMessageId: null,
  savedAt: "2026-11-17T10:30:00.000Z",
};

beforeEach(() => {
  history.replaceState(null, "", "/later");
});
afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
});

function renderLater({
  rooms = [general, hiddenRoom],
  blocked = new Set<string>(),
  changes = 0,
  bus = savedThreadBus(),
} = {}) {
  const people = new Map([ada, grace, linus].map((u) => [u.id, listed(u)]));
  const onFailed = vi.fn();
  const ui = render(
    <PeopleContext value={people}>
      <BlockingContext value={{ blocked, setBlocked: async () => true }}>
        <SavedThreadBusContext value={bus}>
          <Sheet>
            <LaterPage me={ada} rooms={rooms} changes={changes} onFailed={onFailed} />
          </Sheet>
        </SavedThreadBusContext>
      </BlockingContext>
    </PeopleContext>,
  );
  return { ...ui, bus, onFailed, user: userEvent.setup() };
}

describe("LaterPage", () => {
  it("shows empty state when no saved threads exist", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ threads: [], next: null } satisfies SavedThreads));
    renderLater();
    expect(await screen.findByText("Nothing saved for later")).toBeInTheDocument();
  });

  it("renders saved thread cards with room name, parent, reply count, latest reply preview, unread badge, and opens thread on click", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ threads: [savedWithReplies, savedStandalone], next: null } satisfies SavedThreads));
    const { user } = renderLater();

    const firstCard = (await screen.findByText("Deploy checklist?")).closest("li")!;
    expect(within(firstCard).getByRole("link", { name: "general" })).toHaveAttribute("href", "/rooms/general");
    expect(within(firstCard).getByText("1 mention")).toBeInTheDocument();
    expect(within(firstCard).getByText("2 replies")).toBeInTheDocument();
    expect(within(firstCard).getByText("Grace Hopper: Ready to ship")).toBeInTheDocument();
    expect(within(firstCard).getByRole("link", { name: "Open thread" })).toHaveAttribute("href", "/rooms/general/threads/m1");

    const secondCard = screen.getByText("Read this spec later").closest("li")!;
    expect(within(secondCard).queryByText(/reply|replies/)).not.toBeInTheDocument();

    // Clicking the card body navigates directly to the thread.
    await user.click(within(firstCard).getByText("Deploy checklist?"));
    expect(location.pathname).toBe("/rooms/general/threads/m1");
  });

  it("collapses a blocked user's latest reply preview", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ threads: [savedWithReplies], next: null } satisfies SavedThreads));
    renderLater({ blocked: new Set(["grace"]) });
    const card = (await screen.findByText("Deploy checklist?")).closest("li")!;
    expect(within(card).getByText("Message from someone you blocked")).toBeInTheDocument();
    expect(within(card).queryByText(/Ready to ship/)).not.toBeInTheDocument();
  });

  it("removes a card on 1-click Done and on live bus removal", async () => {
    const calls: Array<{ url: string; method?: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = `${init?.method ?? "GET"} ${String(input)}`;
      if (req === "GET /api/saved-threads") {
        return Response.json({ threads: [savedWithReplies, savedStandalone], next: null } satisfies SavedThreads);
      }
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(input), method: init?.method, body });
      return Response.json({ saved: false, savedThreads: 1 });
    });

    const { user, bus } = renderLater();
    const firstCard = (await screen.findByText("Deploy checklist?")).closest("li")!;
    await user.click(within(firstCard).getByRole("button", { name: "Done" }));

    expect(calls).toEqual([{ url: "/api/rooms/general/threads/m1/save", method: "PUT", body: { saved: false } }]);
    expect(screen.queryByText("Deploy checklist?")).not.toBeInTheDocument();
    expect(screen.getByText("Read this spec later")).toBeInTheDocument();

    act(() => bus.hear({ roomId: "general", threadId: "m2", saved: false }));
    expect(await screen.findByText("Nothing saved for later")).toBeInTheDocument();
  });

  it("paginates with Load more", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/saved-threads") return Response.json({ threads: [savedWithReplies], next: "cur-2" } satisfies SavedThreads);
      if (url === "/api/saved-threads?cursor=cur-2") return Response.json({ threads: [savedStandalone], next: null } satisfies SavedThreads);
      throw new Error(`Unexpected ${url}`);
    });
    const { user } = renderLater();
    await screen.findByText("Deploy checklist?");
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Read this spec later")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });
});
