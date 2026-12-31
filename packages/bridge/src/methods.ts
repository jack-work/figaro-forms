export const gatewayMethods = [
  "angelus.hello",
  "angelus.outfits",
  "figaro.follow",
  "figaro.unfollow",
  "figaro.form",
  "figaro.read",
  "figaro.qua",
  "figaro.interrupt",
  "figaro.queued",
  "figaro.queue.delete",
  "figaro.queue.update",
  "figaro.fork",
  "figaro.list",
  "figaro.create",
  "figaro.set",
  "figaro.models.pick",
] as const;

const allowed: ReadonlySet<string> = new Set(gatewayMethods);

export function isGatewayMethod(method: string): method is GatewayMethod {
  return allowed.has(method);
}

type GatewayMethod = (typeof gatewayMethods)[number];

const permitted: Readonly<Record<GatewayMethod, ReadonlySet<string>>> = {
  "angelus.hello": new Set(["version"]),
  "figaro.follow": new Set(["figaro_id", "channels"]),
  "figaro.unfollow": new Set(["figaro_id"]),
  "figaro.form": new Set(["figaro_id", "intrinsic", "client", "traceparent"]),
  "figaro.read": new Set(["figaro_id", "at", "backward", "limit", "floor"]),
  "figaro.qua": new Set(["figaro_id", "text", "images", "traceparent", "attachments", "dictation", "id"]),
  "figaro.fork": new Set(["figaro_id", "at_turn", "at_lt"]),
  "figaro.list": new Set(["query", "limit", "before", "global", "ids_only"]),
  "figaro.create": new Set(["outfits"]),
  "angelus.outfits": new Set(["spec"]),
  "figaro.set": new Set(["figaro_id", "patch", "client", "seq", "if_version"]),
  "figaro.models.pick": new Set(["figaro_id", "provider", "model"]),
  "figaro.interrupt": new Set(["figaro_id", "queue", "traceparent"]),
  "figaro.queued": new Set(["figaro_id"]),
  "figaro.queue.delete": new Set(["figaro_id", "epoch", "ids"]),
  "figaro.queue.update": new Set(["figaro_id", "epoch", "id", "text"]),
};

const maxMessageIdBytes = 128;

export function messageId(id: unknown): boolean {
  return typeof id === "string" && id !== "" && Buffer.byteLength(id) <= maxMessageIdBytes;
}

export const queueDispositions: ReadonlySet<unknown> = new Set([undefined, "keep", "clear"]);

export function namedParams(params: unknown): boolean {
  if (params === undefined) return true;
  return typeof params === "object" && params !== null && !Array.isArray(params);
}

export function forbiddenField(method: GatewayMethod, params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  return Object.keys(params).find((k) => !permitted[method].has(k));
}
