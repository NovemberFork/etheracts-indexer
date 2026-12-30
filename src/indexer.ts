import type { RpcProvider } from "starknet";
import type { Pool } from "pg";
import type { Config } from "./config.js";
import {
  makeProvider,
  fetchRawEvents,
  hasEventsSince,
  chainBlockInfo,
  type BlockInfo,
} from "./chain.js";
import { decodeEvent, isIgnored } from "./decode.js";
import { Health } from "./health.js";
import {
  makeDb,
  migrate,
  getCheckpoint,
  writeChunk,
  getRecentBlocks,
  rollbackTo,
  rereadEvents,
  seedControlSecret,
  heartbeat,
  saveError,
  type Checkpoint,
  type StoredEvent,
  type UnreadEvent,
} from "./db.js";

// Most checks only ask whether anything happened. This often, at least, the
// saved block moves up too, so the website can see the data is current.
const SAVE_EVERY_MS = 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function repairReorg(
  provider: RpcProvider,
  pool: Pool,
  config: Config,
): Promise<Checkpoint> {
  for (const stored of await getRecentBlocks(pool, config.contractAddress)) {
    if ((await chainBlockInfo(provider, stored.blockNumber)).hash === stored.blockHash) {
      await rollbackTo(pool, config.contractAddress, stored);
      console.warn(`reorg: rolled back to block ${stored.blockNumber}`);
      return stored;
    }
  }
  throw new Error("the chain changed further back than the saved blocks: see Start over in the README");
}

/** Index the next chunk of blocks and return the new checkpoint. */
async function syncChunk(
  provider: RpcProvider,
  pool: Pool,
  config: Config,
  checkpoint: Checkpoint,
  target: number,
): Promise<Checkpoint> {
  if ((await chainBlockInfo(provider, checkpoint.blockNumber)).hash !== checkpoint.blockHash) {
    checkpoint = await repairReorg(provider, pool, config);
  }
  const from = checkpoint.blockNumber + 1;
  const to = Math.min(from + config.chunkBlocks - 1, target);
  const raw = (await fetchRawEvents(provider, config.contractAddress, from, to)).filter(
    (e) => !isIgnored(e.keys),
  );
  const blocks = new Map<number, BlockInfo>();
  await Promise.all(
    [...new Set(raw.map((e) => e.blockNumber))].map(async (b) =>
      blocks.set(b, await chainBlockInfo(provider, b)),
    ),
  );
  const events: StoredEvent[] = [];
  const unread: UnreadEvent[] = [];
  let eventIndex = 0;
  let lastBlock = -1;
  for (const e of raw) {
    const block = blocks.get(e.blockNumber)!;
    if (BigInt(block.hash) !== BigInt(e.blockHash)) {
      throw new Error(`block ${e.blockNumber} changed while reading it`);
    }
    // Counts this contract's events within the block, not all of the block's.
    eventIndex = e.blockNumber === lastBlock ? eventIndex + 1 : 0;
    lastBlock = e.blockNumber;
    const placed = { ...e, eventIndex, blockTimestamp: block.timestamp };
    try {
      events.push({ ...placed, ...decodeEvent(e.keys, e.data) });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`can't read event ${eventIndex} in block ${e.blockNumber}, keeping it for later: ${error}`);
      unread.push({ ...placed, error });
    }
  }
  const { hash, timestamp } = await chainBlockInfo(provider, to);
  await writeChunk(pool, config.contractAddress, checkpoint, events, unread, {
    blockNumber: to,
    blockHash: hash,
    timestamp,
  });
  if (events.length) console.log(`${from}-${to}: ${events.length} events`);
  return { blockNumber: to, blockHash: hash };
}

/** Where to continue: the saved checkpoint, or just before the first block. */
async function loadCheckpoint(
  provider: RpcProvider,
  pool: Pool,
  config: Config,
): Promise<Checkpoint> {
  const saved = await getCheckpoint(pool, config.contractAddress);
  if (saved) {
    const read = await rereadEvents(pool, config.contractAddress);
    if (read) console.log(`read ${read} events that couldn't be read before`);
    console.log(`continuing after block ${saved.blockNumber}`);
    return saved;
  }
  const blockNumber = config.startBlock - 1;
  console.log(`genesis: starting at block ${config.startBlock}`);
  return { blockNumber, blockHash: (await chainBlockInfo(provider, blockNumber)).hash };
}

export async function runIndexer(config: Config): Promise<void> {
  const startedAt = new Date();
  const health = new Health(config);
  const provider = makeProvider(config.rpcUrl, health.fetch);
  const pool = makeDb(config.databaseUrl);
  for (const file of await migrate(pool)) {
    const problem = `sql/${file} was edited after this database applied it: put the change in a new file`;
    console.error(health.failed(problem));
  }
  await seedControlSecret(pool, config.controlSecret);
  if (!config.controlSecret) {
    console.warn(
      "CONTROL_SECRET unset — /etheracts/admin can see status, not pause/resume",
    );
  }

  // Null means read it from the database, which is what counts.
  let checkpoint: Checkpoint | null = null;
  let savedAt = 0; // When the checkpoint last moved
  let lastError: string | null = null;
  let operating: "running" | "paused" = "running";
  let stopping = false;

  const checkIn = async (mode: "running" | "paused" | "stopped") => {
    const counts = health.take();
    const control = await heartbeat(pool, mode, lastError, startedAt, counts).catch((err) => {
      health.restore(counts); // For next time
      throw err;
    });
    while (health.errors.length) {
      await saveError(pool, health.errors[0]);
      health.errors.shift();
    }
    return control;
  };

  const stop = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${reason}: stopping`);
    try {
      await checkIn("stopped");
    } catch (err) {
      console.error("heartbeat on stop:", err);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  while (true) {
    let behind = false;
    try {
      health.counts.checks++;
      const ctrl = await checkIn(operating);

      if (ctrl.desired === "paused") {
        if (operating !== "paused") console.log("paused from admin");
        operating = "paused";
        lastError = null;
      } else {
        if (operating === "paused") console.log("resumed from admin");
        operating = "running";
        checkpoint ??= await loadCheckpoint(provider, pool, config);
        if (
          Date.now() - savedAt >= SAVE_EVERY_MS ||
          (await hasEventsSince(provider, config.contractAddress, checkpoint.blockNumber + 1))
        ) {
          const target = (await provider.getBlockNumber()) - config.confirmations;
          // One chunk per turn, so a long catch-up still reports in and can be paused.
          if (checkpoint.blockNumber < target) {
            checkpoint = await syncChunk(provider, pool, config, checkpoint, target);
            behind = checkpoint.blockNumber < target;
          }
          savedAt = behind ? 0 : Date.now(); // Still behind: keep going
        }
        lastError = null;
      }
    } catch (err) {
      lastError = health.failed(err);
      console.error("poll error:", err);
      checkpoint = null; // Part of the work may have been saved
      savedAt = 0;
    }
    if (!behind) await sleep(config.pollMs);
  }
}
