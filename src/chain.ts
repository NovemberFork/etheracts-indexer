import { RpcProvider } from "starknet";
import type { RawEvent } from "./decode.js";

export const makeProvider = (rpcUrl: string, baseFetch?: typeof fetch) =>
  new RpcProvider({ nodeUrl: rpcUrl, baseFetch });

/** One cheap request: has the contract done anything in or after this block? */
export async function hasEventsSince(
  provider: RpcProvider,
  address: string,
  fromBlock: number,
): Promise<boolean> {
  const page = await provider.getEvents({
    address,
    from_block: { block_number: fromBlock },
    to_block: "latest",
    chunk_size: 1,
  });
  return page.events.length > 0 || Boolean(page.continuation_token);
}

/** Everything the contract emitted, including kinds this code doesn't know. */
export async function fetchRawEvents(
  provider: RpcProvider,
  address: string,
  fromBlock: number,
  toBlock: number,
): Promise<RawEvent[]> {
  const events: RawEvent[] = [];
  let token: string | undefined;
  do {
    const page = await provider.getEvents({
      address,
      from_block: { block_number: fromBlock },
      to_block: { block_number: toBlock },
      chunk_size: 1000,
      continuation_token: token,
    });
    for (const e of page.events) {
      events.push({
        blockNumber: e.block_number,
        blockHash: e.block_hash,
        txHash: e.transaction_hash,
        keys: e.keys,
        data: e.data,
      });
    }
    token = page.continuation_token ?? undefined;
  } while (token);
  return events;
}

export interface BlockInfo {
  hash: string;
  timestamp: number;
}

export async function chainBlockInfo(
  provider: RpcProvider,
  blockNumber: number,
): Promise<BlockInfo> {
  const block = await provider.getBlock(blockNumber);
  const hash = "block_hash" in block ? block.block_hash : undefined;
  if (!hash) throw new Error(`block ${blockNumber} pending`);
  return { hash, timestamp: block.timestamp };
}
