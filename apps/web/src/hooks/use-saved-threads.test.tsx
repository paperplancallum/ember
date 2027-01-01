import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomSavedThreads } from "@ember/protocol";
import { SavedThreadBusContext, savedThreadBus, useRoomSavedThreads } from "./use-saved-threads";

afterEach(() => vi.restoreAllMocks());

describe("useRoomSavedThreads", () => {
  it("defers fetch until ensureLoaded, keeps context identity stable, syncs via bus, and refreshes on reconnect", async () => {
    const bus = savedThreadBus();
    const wrapper = ({ children }: { children: ReactNode }) => <SavedThreadBusContext value={bus}>{children}</SavedThreadBusContext>;
    let serverSaved: RoomSavedThreads = { threadIds: ["m-saved"] };
    let gets = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = `${init?.method ?? "GET"} ${String(input)}`;
      if (request === "GET /api/rooms/general/saved-threads") {
        gets++;
        return Response.json(serverSaved);
      }
      if (request === "PUT /api/rooms/general/threads/m-other/save") {
        const { saved } = JSON.parse(String(init?.body)) as { saved: boolean };
        return Response.json({ saved, savedThreads: saved ? 2 : 1 });
      }
      throw new Error(`Unexpected ${request}`);
    });

    const onFailed = vi.fn();
    const { result, rerender } = renderHook(({ connections }) => useRoomSavedThreads("general", connections, onFailed), {
      initialProps: { connections: 0 },
      wrapper,
    });
    const initialActions = result.current;

    rerender({ connections: 1 });
    expect(fetchMock).not.toHaveBeenCalled();

    const subscriber = vi.fn();
    const unsubscribe = result.current.subscribe!(subscriber);

    act(() => result.current.ensureLoaded!());
    act(() => result.current.ensureLoaded!());
    expect(gets).toBe(1);
    await waitFor(() => expect(result.current.isSaved("m-saved")).toBe(true));
    expect(result.current.isSaved("m-other")).toBe(false);
    expect(result.current.isKnown!()).toBe(true);
    expect(result.current).toBe(initialActions);

    // Live bus update updates saved state without refetching.
    act(() => bus.hear({ roomId: "general", threadId: "m-saved", saved: false }));
    expect(result.current.isSaved("m-saved")).toBe(false);
    expect(result.current).toBe(initialActions);

    // Toggle saves via PUT and broadcasts on bus.
    const heard = vi.fn();
    bus.listen(heard);
    await act(() => result.current.setSaved("m-other", true));
    expect(result.current.isSaved("m-other")).toBe(true);
    expect(heard).toHaveBeenCalledWith({ roomId: "general", threadId: "m-other", saved: true });

    // Reconnect refreshes once loaded.
    serverSaved = { threadIds: ["m-reconnect"] };
    rerender({ connections: 2 });
    await waitFor(() => expect(result.current.isSaved("m-reconnect")).toBe(true));
    expect(gets).toBe(2);

    unsubscribe();
    expect(onFailed).not.toHaveBeenCalled();
  });
});
