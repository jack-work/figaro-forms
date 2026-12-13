import { createHash } from "node:crypto";

export interface InputSelector {
  readonly source: "input";
  readonly from: 0;
  readonly part: number;
}

export function inputSelector(value: Record<string, unknown>): InputSelector | undefined {
  return value.source === "input" && value.from === 0 && Number.isSafeInteger(value.part) && (value.part as number) >= 0 ? { source: "input", from: 0, part: value.part as number } : undefined;
}

export function sayFields(value: Record<string, unknown>): boolean {
  const allowed = value.source === "input" ? new Set(["type", "turn", "source", "from", "part"]) : new Set(["type", "turn"]);
  return Object.keys(value).every((key) => allowed.has(key));
}

export function inputKey(store: string, aria: string, turn: number, input: InputSelector): string {
  return `${store}/${aria}:${turn}/input-${input.from}-${input.part}/out`;
}

export function speechKey(key: string): string | undefined {
  if (/^[a-z0-9-]{1,63}\/[0-9a-f]{32}:\d{1,20}\/(in|out)$/.test(key)) return key;
  const m = /^([a-z0-9-]{1,63})\/([0-9a-f]{32}):([1-9]\d*)\/input-0-(\d+)\/out$/.exec(key);
  if (!m) return undefined;
  const [store, aria, turn, part] = m.slice(1) as [string, string, string, string];
  if (!Number.isSafeInteger(Number(turn)) || !Number.isSafeInteger(Number(part)) || String(Number(part)) !== part) return undefined;
  const alias = createHash("sha256").update(["figaro-input-tts-v1", store, aria, turn, "0", part].join("\0")).digest("hex").slice(0, 32);
  return `${store}/${alias}:${turn}/out`;
}
