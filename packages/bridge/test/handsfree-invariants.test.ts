import { describe, expect, it } from "vitest";
import { startGateway } from "../src/gateway.js";
import { speechOverSocket } from "../src/speech.js";
import { FakeAria } from "../../figaro-forms/test/aria/fake-aria.js";

const options = (settleMs: number) => ({
  listen: { port: 0 },
  edge: { secret: "s".repeat(40), admin: "ada-example", peers: ["127.0.0.1"] },
  upstream: () => new FakeAria().dial,
  speech: speechOverSocket("/nonexistent/speech.sock"),
  speechSocket: "/nonexistent/speech.sock",
  store: "sample",
  log: () => undefined,
  handsfree: { outfit: "handsfree-decide", decideUpstream: () => new FakeAria().dial, settleMs },
});

describe("hands-free startup invariants", () => {
  it("refuses to start when the settle wait is not longer than the hand-off timeout, so a lost hand-off is always reported as maybe sent", async () => {
    await expect(startGateway(options(10_000))).rejects.toThrow(/settle wait .* must be longer than the hand-off timeout/);
    const g = await startGateway(options(15_000));
    await g.close();
  });
});
