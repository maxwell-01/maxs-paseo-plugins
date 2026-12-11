import { describe, expect, it } from "vitest";
import { privateTextReason } from "./delivery-audit.server";

describe("outgoing content guard", () => {
  it.each([
    ["safe point. Nothing is running.", "control-status"],
    ["Ask agent dee2a331 to resume.", "agent-id"],
    ["The tool permission stream closed.", "tool-error"],
    ["[cross-daemon deadbeef] Agent message", "internal-route"],
    ["Max’s copy is ready.", "operator-name"],
  ])("blocks %s", (message, reason) => {
    expect(privateTextReason(message, ["Max"])).toBe(reason);
  });

  it("allows operator names in operator chats and ordinary links in all chats", () => {
    expect(privateTextReason("Max, the digest is ready.", [])).toBeUndefined();
    expect(privateTextReason("The details are at https://example.test/items/dee2a331-c816-4824-a3ab-108a02b6f4d0.", ["Max"])).toBeUndefined();
  });
});
