import type { Config } from "./config.js";

export interface Counts {
  checks: number;
  failedChecks: number;
  requests: number;
  failedRequests: number;
  rateLimited: number;
}

const none = (): Counts => ({
  checks: 0,
  failedChecks: 0,
  requests: 0,
  failedRequests: 0,
  rateLimited: 0,
});

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_MESSAGE = 300;
const MAX_WAITING_ERRORS = 20;

export interface PastError {
  message: string;
  at: number; // Ms
}

/** Counts and errors, kept here until the database has them. */
export class Health {
  counts = none();
  errors: PastError[] = [];

  constructor(private config: Pick<Config, "rpcUrl" | "databaseUrl" | "controlSecret">) {}

  /** What happened since the last call. Give it back with `restore` if saving fails. */
  take(): Counts {
    const taken = this.counts;
    this.counts = none();
    return taken;
  }

  restore(taken: Counts) {
    for (const key of Object.keys(taken) as (keyof Counts)[]) this.counts[key] += taken[key];
  }

  /** Returns the message as it will be shown. */
  failed(err: unknown): string {
    this.counts.failedChecks++;
    const message = this.describe(err);
    this.errors = [...this.errors, { message, at: Date.now() }].slice(-MAX_WAITING_ERRORS);
    return message;
  }

  /** Short, and without anything from .env: anyone can read these. */
  private describe(err: unknown): string {
    let message = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error && (err.cause as { code?: string } | undefined);
    if (cause && cause.code) message += ` (${cause.code})`;
    // starknet.js puts the whole request in the message, which differs each time
    message = message.replace(/ with params (undefined|\{[\s\S]*?\n\})/, "").replace(/: undefined$/, "");
    message = message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]");
    for (const secret of this.secrets()) message = message.replaceAll(secret, "[hidden]");
    return message.replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE) || "Unknown error";
  }

  private secrets(): string[] {
    const found = [this.config.controlSecret];
    for (const url of [this.config.rpcUrl, this.config.databaseUrl]) {
      try {
        const { hostname, username, password, pathname } = new URL(url);
        found.push(hostname, username, decodeURIComponent(password), password);
        found.push(...pathname.split("/").filter((part) => part.length >= 16)); // API key
      } catch {
        found.push(url);
      }
    }
    // Longest first, and nothing so short that it hides ordinary words
    return found.filter((s) => s.length >= 6 && s !== "postgres").sort((a, b) => b.length - a.length);
  }

  /** fetch for the Starknet node: counted, and never left hanging. */
  fetch: typeof fetch = async (input, init) => {
    this.counts.requests++;
    try {
      const res = await fetch(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      // A refusal can also come as a normal answer with an error inside
      const error = res.ok ? (await res.clone().json()).error : { code: res.status };
      if (error) this.counts.failedRequests++;
      if (res.status === 429 || error?.code === 429) this.counts.rateLimited++;
      return res;
    } catch (err) {
      this.counts.failedRequests++;
      throw err;
    }
  };
}
