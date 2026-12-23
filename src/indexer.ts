import type { RpcProvider } from "starknet";
import type { Pool } from "pg";
import type { Config } from "./config.js";
import { makeProvider, fetchRawEvents, chainBlockInfo, type BlockInfo } from "./chain.js";
import { decodeEvent } from "./decode.js";
import {
  makeDb,
  migrate,
  getCheckpoint,
  writeChunk,
  getRecentBlocks,
  rollbackTo,
  seedControlSecret,
  heartbeat,
  type Checkpoint,
  type StoredEvent,
} from "./db.js";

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
  throw new Error("reorg deeper than 100-block window; reset and resync");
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
  const raw = await fetchRawEvents(provider, config.contractAddress, from, to);
  const blocks = new Map<number, BlockInfo>();
  await Promise.all(
    [...new Set(raw.map((e) => e.blockNumber))].map(async (b) =>
      blocks.set(b, await chainBlockInfo(provider, b)),
    ),
  );
  const events: StoredEvent[] = [];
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
    events.push({
      ...e,
      ...decodeEvent(e.keys, e.data),
      eventIndex,
      blockTimestamp: block.timestamp,
    });
  }
  const { hash } = await chainBlockInfo(provider, to);
  await writeChunk(pool, config.contractAddress, checkpoint, events, to, hash);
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
    console.log(`continuing after block ${saved.blockNumber}`);
    return saved;
  }
  const blockNumber = config.startBlock - 1;
  console.log(`genesis: starting at block ${config.startBlock}`);
  return { blockNumber, blockHash: (await chainBlockInfo(provider, blockNumber)).hash };
}

export async function runIndexer(config: Config): Promise<void> {
  const provider = makeProvider(config.rpcUrl);
  const pool = makeDb(config.databaseUrl);
  await migrate(pool);
  await seedControlSecret(pool, config.controlSecret);
  if (!config.controlSecret) {
    console.warn(
      "CONTROL_SECRET unset — /etheracts/admin can see status, not pause/resume",
    );
  }

  // Null means read it from the database, which is what counts.
  let checkpoint: Checkpoint | null = null;
  let lastError: string | null = null;
  let operating: "running" | "paused" = "running";
  let stopping = false;

  const stop = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${reason}: stopping`);
    try {
      await heartbeat(pool, "stopped", lastError);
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
      const ctrl = await heartbeat(pool, operating, lastError);

      if (ctrl.desired === "paused") {
        if (operating !== "paused") console.log("paused from admin");
        operating = "paused";
        lastError = null;
      } else {
        if (operating === "paused") console.log("resumed from admin");
        operating = "running";
        const latest = await provider.getBlockNumber();
        const target = latest - config.confirmations;
        checkpoint ??= await loadCheckpoint(provider, pool, config);
        // One chunk per turn, so a long catch-up still reports in and can be paused.
        if (checkpoint.blockNumber < target) {
          checkpoint = await syncChunk(provider, pool, config, checkpoint, target);
          behind = checkpoint.blockNumber < target;
        }
        lastError = null;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.error("poll error:", err);
      checkpoint = null; // Part of the work may have been saved
    }
    if (!behind) await sleep(config.pollMs);
  }
}
