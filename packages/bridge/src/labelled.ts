import type { Dial } from "figaro-forms";

const labelled = (frame: string, label: string): string => {
  if (!frame.includes('"figaro.qua"')) return frame;
  const f = JSON.parse(frame) as { method?: unknown; params?: Record<string, unknown> };
  if (f.method !== "figaro.qua") return frame;
  return JSON.stringify({ ...f, params: { ...f.params, "x-caller": { label } } });
};

export function saidBy(dial: Dial, label: string): Dial {
  return async (events) => {
    const socket = await dial(events);
    return { send: (frame) => socket.send(labelled(frame, label)), close: () => socket.close() };
  };
}
