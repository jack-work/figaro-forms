import { Connection, ConnectionLost, RpcError } from "./rpc.js";
import { Link, type LinkOptions } from "./link.js";
import { Registry } from "./registry.js";
import { Replica, type ReplicaOptions } from "./replica.js";
import type { Json } from "./json.js";
import type { Patch } from "./patch.js";
import {
  errFormUnavailable,
  method,
  type FormCreateResponse,
  type FollowResponse,
  type FormDelta,
  type FormResponse,
  type SetResponse,
} from "./wire.js";

export interface ClientOptions extends LinkOptions {
  readonly client?: string;
  readonly replica?: ReplicaOptions;
}

export interface FormRef {
  readonly id: string;
  readonly intrinsic?: string;
}

interface Entry {
  readonly ref: FormRef;
  readonly replica: Replica;
  id: string;
  bound: boolean;
}

const keyOf = (id: string, intrinsic: string | undefined): string =>
  intrinsic && intrinsic !== "state" ? `${id}/${intrinsic}` : id;

export function formKey(ref: string | FormRef): string {
  const r = parseRef(ref);
  return keyOf(r.id, r.intrinsic);
}

export function parseRef(ref: string | FormRef): FormRef {
  if (typeof ref !== "string") return ref;
  const slash = ref.lastIndexOf("/");
  const tail = slash < 0 ? "" : ref.slice(slash + 1);
  if (tail === "queue" || tail === "runtime" || tail === "state") return { id: ref.slice(0, slash), intrinsic: tail };
  return { id: ref };
}

export function isFinal(err: unknown): boolean {
  return err instanceof RpcError && err.code !== errFormUnavailable;
}

export class FormsClient extends Link {
  readonly client: string;
  private readonly forms: Registry<Entry>;
  private readonly followed = new Set<string>();
  private readonly aliased = new Set<Entry>();
  private readonly tombstones = new Map<string, number>();
  private readonly unfollowedAt = new Map<string, number>();
  private unfollows = 0;
  private readonly opts: ClientOptions;

  constructor(opts: ClientOptions) {
    super(opts);
    this.opts = opts;
    this.client = opts.client ?? randomClient();
    this.forms = new Registry(
      (_, e) => {
        e.replica.close();
        this.aliased.delete(e);
        this.unfollowIfUnused(e.id);
      },
      opts.releaseGraceMs ?? 1000,
    );
    this.connection.on(method.formDelta, (p, generation) => this.delta(p as unknown as FormDelta, generation));
    this.connection.on(method.closed, (p) => this.closedForm(p));
  }

  peek(ref: string | FormRef): Replica {
    return this.forms.peek(formKey(ref), () => this.entry(parseRef(ref))).replica;
  }

  retain(ref: string | FormRef): Replica {
    const e = this.forms.retain(formKey(ref), () => this.entry(parseRef(ref)));
    if (this.connection.state === "open" && e.replica.rearm()) void this.attach(e, this.connection.epoch);
    return e.replica;
  }

  release(ref: string | FormRef): void {
    const key = formKey(ref);
    const dead = this.tombstones.get(key) ?? 0;
    if (dead > 0) {
      if (dead === 1) this.tombstones.delete(key);
      else this.tombstones.set(key, dead - 1);
      return;
    }
    this.forms.release(key);
  }

  get open(): number {
    return this.forms.size;
  }

  async create(patch?: Patch, outfits?: readonly string[]): Promise<string> {
    const resp = await this.connection.call<FormCreateResponse>(method.formCreate, {
      patch: patch ?? { object: {} },
      ...(outfits ? { outfits } : {}),
    });
    return resp.form_id;
  }

  call<T>(name: string, params: Json): Promise<T> {
    return this.connection.call<T>(name, params);
  }

  close(): void {
    for (const e of this.forms.values()) e.replica.close();
    this.forms.clear();
    this.aliased.clear();
    this.tombstones.clear();
    this.connection.close();
  }

  private replicaFor(r: FormRef, idOf: () => string): Replica {
    const client = `${this.client}#${encodeRef(keyOf(r.id, r.intrinsic))}`;
    const conn = this.connection;
    const params = (extra: object): object => ({
      figaro_id: idOf(),
      ...(r.intrinsic ? { intrinsic: r.intrinsic } : {}),
      ...extra,
    });
    return new Replica(
      client,
      {
        load: (client) => conn.call<FormResponse>(method.form, params({ client })),
        set: (req) =>
          r.intrinsic && r.intrinsic !== "state"
            ? Promise.reject(new RpcError(-32601, `${r.intrinsic} is an intrinsic form and cannot be set`))
            : conn.call<SetResponse>(method.set, { figaro_id: idOf(), ...req }),
      },
      { final: isFinal, ...this.opts.replica },
    );
  }

  protected override greeted(): void {
    this.followed.clear();
    this.unfollowedAt.clear();
  }

  protected connected(generation: number): void {
    for (const e of this.forms.values()) void this.attach(e, generation);
  }

  protected disconnected(): void {
    for (const e of this.forms.values()) e.replica.stale();
  }

  private entry(ref: FormRef): Entry {
    const e: Entry = { ref, id: ref.id, bound: false, replica: this.replicaFor(ref, () => e.id) };
    if (this.connection.state === "open") void this.attach(e, this.connection.epoch);
    return e;
  }

  private async attach(e: Entry, generation: number): Promise<void> {
    e.replica.beginGeneration(generation);
    try {
      if (!(await this.follow(this.connection, e, generation))) return;
    } catch (err) {
      if (!(err instanceof ConnectionLost)) e.replica.failed(err, generation);
      return;
    }
    if (generation !== this.connection.epoch || this.connection.state !== "open") return;
    const key = keyOf(e.ref.id, e.ref.intrinsic);
    if (this.forms.get(key) === e) e.replica.reload();
  }

  private unfollowIfUnused(id: string): void {
    if ([...this.forms.values()].some((x) => x.id === id)) return;
    if (!this.followed.delete(id) || !this.offers("unfollow") || !this.connection.live) return;
    this.unfollowedAt.set(id, ++this.unfollows);
    this.connection.send(method.unfollow, { figaro_id: id }).catch(() => {});
  }

  private async follow(conn: Connection, e: Entry, generation: number): Promise<boolean> {
    if (this.followed.has(e.ref.id)) return true;
    const channels = this.offers("follow.channels") ? { channels: ["forms"] } : {};
    const mark = this.unfollows;
    const reply = await conn.send<FollowResponse | undefined>(method.follow, { figaro_id: e.ref.id, ...channels });
    if (generation !== conn.epoch) return true;
    const resolved = reply?.figaro_id;
    if (typeof resolved !== "string" || resolved === "") throw new Error(`figaro.follow did not say which form ${e.ref.id} is`);
    if ((this.unfollowedAt.get(resolved) ?? 0) > mark) await conn.send(method.follow, { figaro_id: resolved, ...channels });
    if (generation !== conn.epoch) return true;
    this.followed.add(resolved);
    if (this.forms.get(formKey(e.ref)) !== e || (e.bound && resolved !== e.id)) {
      if (this.forms.get(formKey(e.ref)) === e) this.rebound(e);
      this.unfollowIfUnused(resolved);
      return false;
    }
    e.id = resolved;
    e.bound = true;
    if (resolved !== e.ref.id) this.aliased.add(e);
    return true;
  }

  private rebound(e: Entry): void {
    const key = formKey(e.ref);
    e.replica.gone();
    e.replica.close();
    this.aliased.delete(e);
    const held = this.forms.forget(key, e);
    if (held > 0) this.tombstones.set(key, (this.tombstones.get(key) ?? 0) + held);
  }

  private delta(d: FormDelta, generation: number): void {
    const id = d.aria_id ?? d.figaro_id;
    if (!id) return;
    const key = keyOf(id, d.intrinsic);
    const direct = this.forms.get(key);
    if (direct?.id === id) direct.replica.delta(d, generation);
    for (const e of this.aliased) if (e !== direct && e.id === id && keyOf(e.id, e.ref.intrinsic) === key) e.replica.delta(d, generation);
  }

  private closedForm(p: Json): void {
    const id = typeof p === "object" && p !== null && !Array.isArray(p) ? (p as { figaro_id?: string }).figaro_id : undefined;
    if (!id) return;
    for (const e of this.forms.values()) if (e.id === id) e.replica.gone();
  }
}

const loneSurrogate = /([\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;

function encodeRef(key: string): string {
  return key
    .split(loneSurrogate)
    .map((part, i) => (i % 2 === 1 ? `%u${part.charCodeAt(0).toString(16)}` : encodeURIComponent(part)))
    .join("");
}

function randomClient(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}
