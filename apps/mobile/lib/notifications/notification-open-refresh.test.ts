import { describe, expect, it, vi } from "vitest";
import { notifyNotificationThreadOpened, onNotificationThreadOpened } from "./notification-open";

describe("onNotificationThreadOpened", () => {
  it("does not notify chat subscribers when a notification opens a routine", () => {
    const listener = vi.fn();
    const unsubscribe = onNotificationThreadOpened(listener);
    notifyNotificationThreadOpened({
      pathname: "/routine",
      params: { botId: "bot-1", routineId: "routine-1" },
    });
    unsubscribe();

    expect(listener).not.toHaveBeenCalled();
  });

  it("notifies subscribers for bot and group notification routes until unsubscribed", () => {
    const listener = vi.fn();
    const unsubscribe = onNotificationThreadOpened(listener);

    notifyNotificationThreadOpened({ pathname: "/thread", params: { botId: "bot-1" } });
    notifyNotificationThreadOpened({
      pathname: "/group-thread",
      params: { groupId: "group-1" },
    });

    expect(listener).toHaveBeenNthCalledWith(1, { botId: "bot-1" });
    expect(listener).toHaveBeenNthCalledWith(2, { groupId: "group-1" });

    notifyNotificationThreadOpened({
      pathname: "/thread",
      params: { botId: "bot-1", messageId: "msg-1", spaceId: "space-1" },
    });
    expect(listener).toHaveBeenNthCalledWith(3, {
      botId: "bot-1",
      messageId: "msg-1",
      spaceId: "space-1",
    });
    unsubscribe();
    notifyNotificationThreadOpened({ pathname: "/thread", params: { botId: "bot-2" } });
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
