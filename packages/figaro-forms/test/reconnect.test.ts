import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection, type Dial, type SocketEvents } from "../src/rpc.js";

function dialer(lifeMs: number | undefined, helloFails = false, reason = "lapsed") {
  const opened: number[] = [];
  const dial: Dial = async (ev: SocketEvents) => {
    opened.push(Date.now());
    if (lifeMs !== undefined) setTimeout(() => ev.closed(reason), lifeMs);
    return { send: () => {}, close: () => {} };
  };
  const onOpen = helloFails
    ? async () => {
        await new Promise((r) => setTimeout(r, 10_000));
        throw new Error("hello: no answer in 10000 ms");
      }
    : undefined;
  return { dial, opened, onOpen };
}

async function run(ms: number) {
  for (let t = 0; t < ms; t += 1000) await vi.advanceTimersByTimeAsync(1000);
}

function probe(answer: () => Promise<boolean>) {
  const asked: number[] = [];
  return {
    asked,
    sessionRefused: () => {
      asked.push(Date.now());
      return answer();
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Connection against a server that drops every fresh socket", () => {
  it("signs out after five sockets die young only when the probe finds the session refused", async () => {
    const d = dialer(16_000);
    const p = probe(async () => true);
    const c = new Connection({ dial: d.dial, sessionRefused: p.sessionRefused });
    await run(3_600_000);
    expect(d.opened.length).toBe(5);
    expect(p.asked.length).toBe(1);
    expect(c.state).toBe("signedout");
    expect(c.error).toBe("lapsed");
    await expect(c.call("figaro.list", {})).rejects.toThrow(/lapsed/);
    c.close();
  });

  it("reconnects through a storm of 1001 closes when the probe finds the session good", async () => {
    const d = dialer(16_000, false, "socket closed (1001)");
    const p = probe(async () => false);
    const c = new Connection({ dial: d.dial, sessionRefused: p.sessionRefused });
    const states: string[] = [];
    c.onState((s) => states.push(s));
    await run(600_000);
    expect(states).not.toContain("signedout");
    expect(states).toContain("reconnecting");
    expect(d.opened.length).toBeGreaterThan(10);
    expect(p.asked.length).toBeGreaterThanOrEqual(Math.floor((d.opened.length - 1) / 5));
    expect(p.asked.length).toBeLessThanOrEqual(Math.floor(d.opened.length / 5));
    c.close();
  });

  it("reconnects through a storm of 1006 closes when the probe cannot reach the network", async () => {
    const d = dialer(16_000, false, "socket closed (1006)");
    const p = probe(async () => {
      throw new TypeError("Failed to fetch");
    });
    const c = new Connection({ dial: d.dial, sessionRefused: p.sessionRefused });
    await run(600_000);
    expect(p.asked.length).toBeGreaterThan(0);
    expect(["reconnecting", "connecting", "open"]).toContain(c.state);
    expect(d.opened.length).toBeGreaterThan(10);
    c.close();
  });

  it("stays reconnecting between sockets of a storm and leaves it once a socket holds", async () => {
    let life = 16_000;
    const opened: number[] = [];
    const dial: Dial = async (ev) => {
      opened.push(Date.now());
      setTimeout(() => ev.closed("socket closed (1011)"), life);
      return { send: () => {}, close: () => {} };
    };
    const c = new Connection({ dial, sessionRefused: async () => false });
    const states: string[] = [];
    await run(300_000);
    c.onState((s) => states.push(s));
    await run(120_000);
    expect(states).toContain("reconnecting");
    expect(states).not.toContain("waiting");
    expect(states).not.toContain("connecting");
    life = 3_600_000;
    await run(120_000);
    expect(c.state).toBe("open");
    states.length = 0;
    await run(60_000);
    expect(states).toEqual([]);
    c.close();
  });

  it("never signs out on a storm when no probe is given", async () => {
    const d = dialer(16_000);
    const c = new Connection({ dial: d.dial });
    await run(600_000);
    expect(c.state).not.toBe("signedout");
    expect(d.opened.length).toBeGreaterThan(10);
    c.close();
  });

  it("drops a probe answer that comes after the client closed", async () => {
    const d = dialer(16_000);
    let answer: (v: boolean) => void = () => {};
    const c = new Connection({ dial: d.dial, sessionRefused: () => new Promise<boolean>((r) => (answer = r)) });
    await run(120_000);
    c.close();
    answer(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(c.state).toBe("closed");
  });

  it("grows the wait between young deaths rather than reconnecting at once", async () => {
    const d = dialer(16_000);
    const c = new Connection({ dial: d.dial, youngDeathsBeforeSignedOut: 100 });
    await run(600_000);
    const gaps = d.opened.slice(1).map((t, i) => t - d.opened[i]! - 16_000);
    expect(gaps[0]).toBeLessThan(1_000);
    expect(gaps.at(-1)).toBeGreaterThan(20_000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(30_000 * 1.25);
    c.close();
  });

  it("treats a hello that never answers as a young death", async () => {
    const d = dialer(undefined, true);
    const c = new Connection({ dial: d.dial, sessionRefused: async () => true, ...(d.onOpen ? { onOpen: d.onOpen } : {}) });
    await run(3_600_000);
    expect(d.opened.length).toBe(5);
    expect(c.state).toBe("signedout");
    c.close();
  });

  it("resets after a socket that lived past a stable minute, and resume starts again", async () => {
    let life = 120_000;
    const opened: number[] = [];
    const dial: Dial = async (ev) => {
      opened.push(Date.now());
      setTimeout(() => ev.closed("lapsed"), life);
      return { send: () => {}, close: () => {} };
    };
    const c = new Connection({ dial });
    await run(3_600_000);
    expect(c.state).not.toBe("signedout");
    expect(opened.length).toBeGreaterThan(25);
    c.close();
    life = 1_000;
    const again = new Connection({ dial, sessionRefused: async () => true });
    await run(600_000);
    expect(again.state).toBe("signedout");
    const before = opened.length;
    again.resume();
    await vi.advanceTimersByTimeAsync(10);
    expect(opened.length).toBe(before + 1);
    expect(again.state).toBe("open");
    again.close();
  });

  it("keeps retrying a dial that fails when no probe is given", async () => {
    let dials = 0;
    const c = new Connection({
      dial: async () => {
        dials++;
        throw new Error("ECONNREFUSED");
      },
    });
    await run(600_000);
    expect(c.state).not.toBe("signedout");
    expect(dials).toBeGreaterThan(15);
    c.close();
  });

  it("signs out after five refused dials when the probe finds the session refused, as a lapsed edge session 302s the upgrade", async () => {
    let dials = 0;
    const p = probe(async () => true);
    const c = new Connection({
      dial: async () => {
        dials++;
        throw new Error("could not open wss://fig.example/chat/rpc");
      },
      sessionRefused: p.sessionRefused,
    });
    await run(600_000);
    expect(dials).toBe(5);
    expect(p.asked.length).toBe(1);
    expect(c.state).toBe("signedout");
    await expect(c.call("figaro.list", {})).rejects.toThrow(/could not open/);
    c.close();
  });

  it("reconnects through refused dials when the probe finds the session good, and asks again after five more", async () => {
    let dials = 0;
    const p = probe(async () => false);
    const c = new Connection({
      dial: async () => {
        dials++;
        throw new Error("ECONNREFUSED");
      },
      sessionRefused: p.sessionRefused,
    });
    const states: string[] = [];
    c.onState((s) => states.push(s));
    await run(600_000);
    expect(states).toContain("reconnecting");
    expect(states).not.toContain("signedout");
    expect(dials).toBeGreaterThan(15);
    expect(p.asked.length).toBe(Math.floor(dials / 5));
    c.close();
  });

  it("counts only failed dials in a row: a socket that opens starts the count again", async () => {
    let dials = 0;
    const p = probe(async () => true);
    const c = new Connection({
      dial: async (ev) => {
        dials++;
        if (dials % 4 === 0) {
          setTimeout(() => ev.closed("lapsed"), 120_000);
          return { send: () => {}, close: () => {} };
        }
        throw new Error("ECONNREFUSED");
      },
      sessionRefused: p.sessionRefused,
    });
    await run(1_200_000);
    expect(p.asked.length).toBe(0);
    expect(c.state).not.toBe("signedout");
    c.close();
  });
});
