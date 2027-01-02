import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { decodeEvent, type DecodedEvent, type RawEvent } from "./decode.js";
import type { Counts, PastError } from "./health.js";

// How far back a chain reorganisation can be repaired. Over an hour.
const KEEP_BLOCKS = 3000;
const KEEP_ERRORS = 50;

interface Placed extends RawEvent {
  eventIndex: number;
  blockTimestamp: number;
}
export type StoredEvent = Placed & DecodedEvent;
export type UnreadEvent = Placed & { error: string };

export interface Checkpoint {
  blockNumber: number;
  blockHash: string;
}

export function makeDb(url: string): Pool {
  // Keep the one connection open between polls.
  const pool = new Pool({
    connectionString: url,
    max: 1,
    idleTimeoutMillis: 0,
    keepAlive: true,
    // A connection that died while the computer slept would otherwise hang
    connectionTimeoutMillis: 30_000,
    query_timeout: 60_000,
  });
  // Without a listener, a dropped idle connection ends the process.
  pool.on("error", (err) => console.error("database connection:", err.message));
  return pool;
}

/**
 * Apply the new files in sql/. Returns the ones that were edited after this
 * database applied them: it doesn't have those edits, and never will.
 */
export async function migrate(pool: Pool): Promise<string[]> {
  await pool.query(`
    create table if not exists _migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    );
    alter table _migrations enable row level security;
    alter table _migrations add column if not exists sha256 text;
  `);
  const dir = path.resolve(import.meta.dirname, "../sql");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const edited: string[] = [];
  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    const sha256 = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    const applied = await pool.query("select sha256 from _migrations where name = $1", [file]);
    if (applied.rowCount) {
      const known = applied.rows[0].sha256;
      if (!known) await pool.query("update _migrations set sha256 = $2 where name = $1", [file, sha256]);
      else if (known !== sha256) edited.push(file);
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(sql);
      await client.query("insert into _migrations (name, sha256) values ($1, $2)", [file, sha256]);
      await client.query("commit");
      console.log(`migration applied: ${file}`);
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }
  return edited;
}

export async function getCheckpoint(
  pool: Pool,
  contract: string,
): Promise<Checkpoint | null> {
  const res = await pool.query(
    "select block_number, block_hash from checkpoints where contract = $1",
    [contract],
  );
  if (!res.rowCount) {
    // The views don't separate contracts, so two would get mixed up
    const others = await pool.query("select contract from checkpoints limit 1");
    if (others.rowCount) {
      throw new Error(`this database already holds ${others.rows[0].contract}: use one per contract`);
    }
    return null;
  }
  return {
    blockNumber: Number(res.rows[0].block_number),
    blockHash: res.rows[0].block_hash,
  };
}

/** All or nothing. */
async function transaction(
  pool: Pool,
  work: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await work(client);
    await client.query("commit");
    client.release();
  } catch (err) {
    client.release(true); // Closing the connection undoes it, even if it's stuck
    throw err;
  }
}

const insertEvent = (client: PoolClient, contract: string, e: StoredEvent) =>
  client.query(
    "insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (contract, block_number, event_index) do nothing",
    [
      contract,
      e.blockNumber,
      e.blockHash,
      e.blockTimestamp,
      e.txHash,
      e.eventIndex,
      e.name,
      JSON.stringify(e.payload),
    ],
  );

const countUnread = (client: PoolClient, contract: string) =>
  client.query(
    `update checkpoints set unread_events =
       (select count(*) from unread_events where contract = $1)
     where contract = $1`,
    [contract],
  );

/**
 * Store everything from `previous` up to `to`, in one transaction. Fails
 * without writing if the saved checkpoint is no longer `previous`.
 */
export async function writeChunk(
  pool: Pool,
  contract: string,
  previous: Checkpoint,
  events: StoredEvent[],
  unread: UnreadEvent[],
  to: Checkpoint & { timestamp: number },
): Promise<void> {
  await transaction(pool, async (client) => {
    const moved = await client.query(
      `insert into checkpoints (contract, block_number, block_hash, block_timestamp) values ($1,$2,$3,$4)
       on conflict (contract) do update
         set block_number = excluded.block_number, block_hash = excluded.block_hash,
             block_timestamp = excluded.block_timestamp
         where checkpoints.block_number = $5 and checkpoints.block_hash = $6`,
      [contract, to.blockNumber, to.blockHash, to.timestamp, previous.blockNumber, previous.blockHash],
    );
    if (moved.rowCount !== 1) {
      throw new Error("checkpoint moved: is another indexer using this database?");
    }
    for (const e of events) await insertEvent(client, contract, e);
    for (const e of unread) {
      await client.query(
        `insert into unread_events (contract, block_number, event_index, block_hash, block_timestamp, tx_hash, keys, data, error)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing`,
        [
          contract,
          e.blockNumber,
          e.eventIndex,
          e.blockHash,
          e.blockTimestamp,
          e.txHash,
          JSON.stringify(e.keys),
          JSON.stringify(e.data),
          e.error,
        ],
      );
    }
    if (unread.length) await countUnread(client, contract);
    await client.query(
      "insert into recent_blocks (contract, block_number, block_hash) values ($1,$2,$3) on conflict (contract, block_number) do update set block_hash = excluded.block_hash",
      [contract, to.blockNumber, to.blockHash],
    );
    await client.query(
      "delete from recent_blocks where contract = $1 and block_number < $2",
      [contract, to.blockNumber - KEEP_BLOCKS],
    );
  });
}

/** Try unread events again: newer code may know them. Returns how many it read. */
export async function rereadEvents(pool: Pool, contract: string): Promise<number> {
  const { rows } = await pool.query(
    "select * from unread_events where contract = $1 order by block_number, event_index",
    [contract],
  );
  let read = 0;
  for (const row of rows) {
    let decoded: DecodedEvent;
    try {
      decoded = decodeEvent(row.keys, row.data);
    } catch {
      continue;
    }
    const place = [contract, row.block_number, row.event_index];
    await transaction(pool, async (client) => {
      await insertEvent(client, contract, {
        ...decoded,
        blockNumber: row.block_number,
        blockHash: row.block_hash,
        blockTimestamp: row.block_timestamp,
        txHash: row.tx_hash,
        eventIndex: row.event_index,
        keys: row.keys,
        data: row.data,
      });
      // Within a block, ids say what came first. Renumber the ones after it.
      const later = await client.query(
        "select id from events where contract = $1 and block_number = $2 and event_index > $3 order by event_index",
        place,
      );
      for (const { id } of later.rows) {
        await client.query("update events set id = default where id = $1", [id]);
      }
      await client.query(
        "delete from unread_events where contract = $1 and block_number = $2 and event_index = $3",
        place,
      );
      await countUnread(client, contract);
    });
    read++;
  }
  return read;
}

export async function getRecentBlocks(
  pool: Pool,
  contract: string,
): Promise<Checkpoint[]> {
  const res = await pool.query(
    "select block_number, block_hash from recent_blocks where contract = $1 order by block_number desc",
    [contract],
  );
  return res.rows.map((r) => ({
    blockNumber: Number(r.block_number),
    blockHash: r.block_hash,
  }));
}

export async function rollbackTo(
  pool: Pool,
  contract: string,
  block: Checkpoint,
): Promise<void> {
  const place = [contract, block.blockNumber];
  await transaction(pool, async (client) => {
    // Rows added by hand (source 'ghost') aren't on the chain to be read again
    await client.query(
      "delete from events where contract = $1 and block_number > $2 and source = 'chain'",
      place,
    );
    await client.query("delete from unread_events where contract = $1 and block_number > $2", place);
    await client.query("delete from recent_blocks where contract = $1 and block_number > $2", place);
    await client.query(
      "update checkpoints set block_number = $2, block_hash = $3, block_timestamp = null where contract = $1",
      [...place, block.blockHash],
    );
    await countUnread(client, contract);
  });
}

export interface IndexerControl {
  desired: "running" | "paused";
}

export async function seedControlSecret(
  pool: Pool,
  secret: string,
): Promise<void> {
  if (!secret) {
    await pool.query("delete from indexer_auth"); // Unset means nobody can
    return;
  }
  const hash = createHash("sha256").update(secret, "utf8").digest("hex");
  await pool.query(
    "insert into indexer_auth (id, token_hash) values (1, $1) on conflict (id) do update set token_hash = excluded.token_hash",
    [hash],
  );
}

/** Check in, hand over the counts since last time, and see what's wanted. */
export async function heartbeat(
  pool: Pool,
  mode: "running" | "paused" | "stopped",
  lastError: string | null,
  startedAt: Date,
  counts: Counts,
): Promise<IndexerControl> {
  const res = await pool.query(
    `with before as (
       select heartbeat_at from indexer_status where id = 1
     ), hour as (
       insert into indexer_hours as h
         (hour, checks, failed_checks, requests, failed_requests, rate_limited, longest_gap_seconds)
       select date_trunc('hour', now(), 'UTC'), $4, $5, $6, $7, $8,
         greatest(0, coalesce(extract(epoch from now() - heartbeat_at), 0))::int
       from before
       on conflict (hour) do update set
         checks = h.checks + excluded.checks,
         failed_checks = h.failed_checks + excluded.failed_checks,
         requests = h.requests + excluded.requests,
         failed_requests = h.failed_requests + excluded.failed_requests,
         rate_limited = h.rate_limited + excluded.rate_limited,
         longest_gap_seconds = greatest(h.longest_gap_seconds, excluded.longest_gap_seconds)
     )
     update indexer_status
     set heartbeat_at = now(), mode = $1, last_error = $2, started_at = $3
     where id = 1
     returning desired`,
    [
      mode,
      lastError,
      startedAt,
      counts.checks,
      counts.failedChecks,
      counts.requests,
      counts.failedRequests,
      counts.rateLimited,
    ],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error("indexer_status missing — apply sql/005_indexer_control.sql");
  }
  return {
    desired: row.desired,
  };
}

export async function saveError(pool: Pool, { message, at }: PastError): Promise<void> {
  const when = new Date(at);
  const repeated = await pool.query(
    `update indexer_errors set count = count + 1, last_at = $2
     where id = (select max(id) from indexer_errors) and message = $1`,
    [message, when],
  );
  if (repeated.rowCount) return;
  await pool.query(
    "insert into indexer_errors (message, first_at, last_at) values ($1, $2, $2)",
    [message, when],
  );
  await pool.query(
    "delete from indexer_errors where id <= (select max(id) from indexer_errors) - $1::int",
    [KEEP_ERRORS],
  );
}
