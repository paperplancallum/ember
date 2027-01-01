import { useRef } from "react";
import type { Message } from "@ember/protocol";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SavedThreadsContext, type SavedThreadsActions } from "@/hooks/use-saved-threads";
import { MessageActionsMenu } from "./message-actions-menu";

const msg = (overrides: Partial<Message> = {}): Message => ({
  id: "m1",
  clientMessageId: "c1",
  roomId: "general",
  creator: { id: "u1", name: "Ada" },
  body: "<p>Hello</p>",
  plainText: "Hello",
  mentions: [],
  createdAt: "2026-11-17T10:00:00.000Z",
  updatedAt: "2026-11-17T10:00:00.000Z",
  editedAt: null,
  boosts: [],
  ...overrides,
});

function Harness({ message, saved }: { message: Message; saved: SavedThreadsActions }) {
  const row = useRef<HTMLDivElement>(null);
  return (
    <SavedThreadsContext value={saved}>
      <div ref={row} role="log">
        <MessageActionsMenu
          message={message}
          nodes={[]}
          row={row}
          threaded={false}
          editable={false}
          onReact={() => {}}
          onQuote={() => {}}
          onEdit={() => {}}
          onDelete={() => true}
          onNewBoost={() => {}}
        />
      </div>
    </SavedThreadsContext>
  );
}

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 200, 40));
});
afterEach(() => vi.restoreAllMocks());

describe("MessageActionsMenu Save for later", () => {
  it("loads saved state lazily and toggles Save for later / Remove from Later on top-level messages", async () => {
    let isSaved = false;
    const listeners = new Set<() => void>();
    const ensureLoaded = vi.fn();
    const setSaved = vi.fn(async (_id: string, next: boolean) => {
      isSaved = next;
      for (const l of listeners) l();
    });
    const saved: SavedThreadsActions = {
      isSaved: () => isSaved,
      isKnown: () => true,
      ensureLoaded,
      setSaved,
      subscribe: (l) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    };
    const user = userEvent.setup();
    render(<Harness message={msg()} saved={saved} />);

    // MatchMedia defaults to non-overlapping (touch-style): Message options opens bar, More actions opens panel.
    await user.click(screen.getByRole("button", { name: "Message options" }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(ensureLoaded).toHaveBeenCalledTimes(1);
    const saveButton = await screen.findByRole("button", { name: "Save for later" });
    await user.click(saveButton);
    expect(setSaved).toHaveBeenCalledWith("m1", true);

    await user.click(screen.getByRole("button", { name: "Message options" }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove from Later" })).toBeInTheDocument());
  });

  it("hides Save for later on replies and deleted messages", async () => {
    const saved: SavedThreadsActions = {
      isSaved: () => false,
      isKnown: () => true,
      setSaved: vi.fn(async () => {}),
    };
    const user = userEvent.setup();
    const { rerender } = render(<Harness message={msg({ parentId: "p1", alsoSent: true })} saved={saved} />);
    await user.click(screen.getByRole("button", { name: "Message options" }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.queryByRole("button", { name: "Save for later" })).not.toBeInTheDocument();

    rerender(<Harness message={msg({ deleted: true })} saved={saved} />);
    if (!screen.queryByRole("group", { name: "More actions" })) {
      await user.click(screen.getByRole("button", { name: "Message options" }));
      await user.click(screen.getByRole("button", { name: "More actions" }));
    }
    expect(screen.getByRole("group", { name: "More actions" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save for later" })).not.toBeInTheDocument();
  });
});
