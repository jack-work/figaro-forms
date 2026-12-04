import { describe, expect, it } from "vitest";
import { FormsClient } from "../src/client.js";
import { protocolVersion } from "../src/wire.js";
import { FakeDaemon } from "./fake-daemon.js";

describe("the wire protocol", () => {
  it("is 2, the protocol of figaro 0.103, whose daemon refuses a hello on any other", () => {
    expect(protocolVersion).toBe(2);
  });

  it("goes out in the client's hello before anything else", async () => {
    const daemon = new FakeDaemon();
    daemon.add("@f1", { a: 1 });
    const client = new FormsClient({ dial: daemon.dial });
    await client.retain("@f1").ready();
    const first = daemon.conns[0]?.received[0];
    expect(first?.method).toBe("angelus.hello");
    expect(first?.params).toEqual({ version: 2 });
    client.close();
  });
});
