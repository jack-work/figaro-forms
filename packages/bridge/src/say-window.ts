export type SayEnd = "end" | "cancel" | "error" | "left";

export interface SayWatcher {
  started(turn: number): void;
  chunk(turn: number, bytes: number, atMs: number): void;
  ended(turn: number, why: SayEnd): void;
}

export class SayRegistry {
  private readonly watching = new Map<string, Set<SayWatcher>>();

  register(session: string, aria: string, watcher: SayWatcher): () => void {
    const key = `${session} ${aria}`;
    let set = this.watching.get(key);
    if (!set) this.watching.set(key, (set = new Set()));
    set.add(watcher);
    return () => {
      set.delete(watcher);
      if (set.size === 0) this.watching.delete(key);
    };
  }

  watchers(session: string, aria: string): readonly SayWatcher[] {
    return [...(this.watching.get(`${session} ${aria}`) ?? [])];
  }
}
