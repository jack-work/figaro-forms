import { expect, it } from "vitest";
import { saidBy } from "../src/labelled.js";

const through = async (frame: object): Promise<unknown> => {
  const sent: string[] = [];
  const socket = await saidBy(async () => ({ send: (f) => void sent.push(f), close: () => {} }), "ada-example")({ message: () => {}, closed: () => {} });
  socket.send(JSON.stringify(frame));
  return JSON.parse(sent[0] as string);
};

it("a message carries the name of who is signed in, whatever it said itself", async () => {
  expect(await through({ jsonrpc: "2.0", id: 1, method: "figaro.qua", params: { figaro_id: "a", text: "hi", "x-caller": { label: "root", duke: true } } })).toEqual({
    jsonrpc: "2.0",
    id: 1,
    method: "figaro.qua",
    params: { figaro_id: "a", text: "hi", "x-caller": { label: "ada-example" } },
  });
});

it("any other call passes as it is, also one that speaks of figaro.qua", async () => {
  const set = { jsonrpc: "2.0", id: 2, method: "figaro.set", params: { figaro_id: "a", patch: { object: { Set: { note: "figaro.qua" } } } } };
  expect(await through(set)).toEqual(set);
});
