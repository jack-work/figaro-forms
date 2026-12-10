export interface FollowChange {
  readonly method: string;
  readonly aria: string;
}

export class FollowBook {
  readonly held = new Map<string, string>();
  private readonly names = new Map<string, string>();

  remember(method: string, params: string, result?: unknown): FollowChange | undefined {
    let p: { figaro_id?: unknown };
    try {
      p = JSON.parse(params) as typeof p;
    } catch {
      return undefined;
    }
    const ref = p.figaro_id;
    if (typeof ref !== "string") return undefined;
    if (method === "figaro.unfollow") {
      const aria = this.names.get(ref) ?? ref;
      if (!this.held.delete(aria)) return undefined;
      for (const [name, id] of this.names) if (id === aria) this.names.delete(name);
      return { method, aria };
    }
    const aria = this.canonical(ref, result);
    if (method === "figaro.follow") {
      if (this.held.get(aria) === params) return undefined;
      this.held.set(aria, params);
      return { method, aria };
    }
    if (this.held.has(aria)) return undefined;
    this.held.set(aria, JSON.stringify({ figaro_id: aria }));
    return { method: "figaro.follow", aria };
  }

  private canonical(ref: string, result: unknown): string {
    const said = typeof result === "object" && result !== null ? (result as { figaro_id?: unknown }).figaro_id : undefined;
    if (typeof said !== "string" || said === "") return this.names.get(ref) ?? ref;
    if (said !== ref) this.names.set(ref, said);
    return said;
  }
}
