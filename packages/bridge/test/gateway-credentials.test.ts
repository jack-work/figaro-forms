import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bearer, type Credential } from "figaro-forms/auth";
import { gatewayCredentials } from "../src/session.js";

interface Row {
  readonly name: string;
  readonly token: string | null;
  readonly onBehalfOf: boolean;
  readonly remoteUser?: string;
  readonly user: string;
  readonly session: string;
  readonly want: { user: Record<string, string> | null; own: Record<string, string> | null };
}

const rows = (JSON.parse(readFileSync(new URL("./fixtures/gateway-credentials.json", import.meta.url), "utf8")) as { rows: Row[] }).rows;

const headersOf = async (c: Credential | undefined): Promise<Record<string, string> | null> => (c ? ((await c.upgrade()).headers ?? {}) : null);

describe("gateway credentials (fixtures/gateway-credentials.json)", () => {
  it.each(rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const creds = gatewayCredentials(() => (row.token === null ? undefined : bearer(row.token)), { onBehalfOf: row.onBehalfOf, ...(row.remoteUser ? { remoteUser: { own: row.remoteUser } } : {}) });
    expect(await headersOf(creds.forUser(row.user, row.session))).toEqual(row.want.user);
    expect(await headersOf(creds.ownOnly())).toEqual(row.want.own);
  });
});
