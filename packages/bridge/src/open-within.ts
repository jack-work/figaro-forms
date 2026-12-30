import type { AriaClient } from "figaro-forms/aria";

export function openWithin(c: AriaClient, ms: number): Promise<void> {
  if (c.connection.state === "open") return Promise.resolve();
  return new Promise((ok, fail) => {
    const off = c.connection.onState((state) => {
      if (state !== "open") return;
      clearTimeout(late);
      off();
      ok();
    });
    const late = setTimeout(() => {
      off();
      fail(new Error(`the upstream did not open within ${ms} ms`));
    }, ms);
  });
}
