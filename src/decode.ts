import { hash } from "starknet";

export interface RawEvent {
  blockNumber: number;
  blockHash: string;
  txHash: string;
  keys: string[];
  data: string[];
}

export interface DecodedEvent {
  name: string;
  payload: Record<string, unknown>;
}

// Cairo enum events: keys[0] is the variant selector, #[key] fields follow in
// keys, everything else is in data. u256 occupies two felts (low, high).
export const SELECTORS = {
  Transfer: hash.getSelectorFromName("Transfer"),
  ArtifactEngraved: hash.getSelectorFromName("ArtifactEngraved"),
  ArtifactAssigned: hash.getSelectorFromName("ArtifactAssigned"),
  ArtifactPreserved: hash.getSelectorFromName("ArtifactPreserved"),
  TagRegistered: hash.getSelectorFromName("TagRegistered"),
  TagReregistered: hash.getSelectorFromName("TagReregistered"),
  MintPriceUpdated: hash.getSelectorFromName("MintPriceUpdated"),
  MintTokenUpdated: hash.getSelectorFromName("MintTokenUpdated"),
  MintingStatusUpdated: hash.getSelectorFromName("MintingStatusUpdated"),
  ContractURIUpdated: hash.getSelectorFromName("ContractURIUpdated"),
  BaseURIUpdated: hash.getSelectorFromName("BaseURIUpdated"),
  Upgraded: hash.getSelectorFromName("Upgraded"),
  OwnershipTransferred: hash.getSelectorFromName("OwnershipTransferred"),
  EtheractsPurchased: hash.getSelectorFromName("EtheractsPurchased"),
  VersionUpdated: hash.getSelectorFromName("VersionUpdated"),
} as const;

// Emitted by the contract, but nothing here needs them
const IGNORED = ["Approval", "ApprovalForAll", "OwnershipTransferStarted"].map((name) =>
  BigInt(hash.getSelectorFromName(name)),
);

export const isIgnored = (keys: string[]): boolean =>
  keys.length > 0 && IGNORED.includes(BigInt(keys[0]));

// How many felts each event has: [keys after the selector, data]. The ones that
// end in text have no fixed data length and are checked where the text is read.
const LAYOUTS: Record<keyof typeof SELECTORS, [number, number | null]> = {
  Transfer: [4, 0],
  ArtifactEngraved: [4, null],
  ArtifactAssigned: [3, 1],
  ArtifactPreserved: [3, 2],
  TagRegistered: [0, 2],
  TagReregistered: [0, 3],
  MintPriceUpdated: [0, 4],
  MintTokenUpdated: [0, 2],
  MintingStatusUpdated: [0, 1],
  ContractURIUpdated: [0, null],
  BaseURIUpdated: [0, null],
  Upgraded: [0, 1],
  OwnershipTransferred: [2, 0],
  EtheractsPurchased: [3, 4],
  VersionUpdated: [0, 2],
};

/** The event's name, once its shape is what this code expects. */
function identify(keys: string[], data: string[]): string {
  const found = Object.entries(SELECTORS).find(
    ([, selector]) => keys.length > 0 && BigInt(selector) === BigInt(keys[0]),
  );
  if (!found) throw new Error(`Unknown event type ${keys[0]}`);
  const [keyCount, dataCount] = LAYOUTS[found[0] as keyof typeof SELECTORS];
  if (keys.length - 1 !== keyCount || (dataCount !== null && data.length !== dataCount)) {
    throw new Error(`${found[0]} has a new layout: ${keys.length - 1} keys, ${data.length} data`);
  }
  return found[0];
}

export const hex = (felt: string): string => "0x" + BigInt(felt).toString(16);

export const u256 = (low: string, high: string): string =>
  (BigInt(low) + (BigInt(high) << 128n)).toString();

// Postgres can't store a zero byte in text, so it becomes the same mark as any
// other byte that isn't text.
const toText = (bytes: Buffer): string => bytes.toString("utf8").replaceAll("\0", "\ufffd");

const feltBytes = (felt: string, byteLength: number): Buffer =>
  Buffer.from(BigInt(felt).toString(16).padStart(byteLength * 2, "0"), "hex");

// alexandria Bytes: [size, chunk_count, ...u128 chunks]
export const bytesToString = (data: string[]): string => {
  const size = Number(data[0]);
  const count = Number(data[1]);
  if (data.length !== 2 + count || size > count * 16) throw new Error("Text has a new layout");
  const parts = [];
  for (let i = 0; i < count; i++) parts.push(feltBytes(data[2 + i], 16));
  return toText(Buffer.concat(parts).subarray(0, size));
};

// ByteArray: [word_count, ...bytes31 words, pending_word, pending_word_len]
export const byteArrayToString = (data: string[]): string => {
  const wordCount = Number(data[0]);
  if (data.length !== wordCount + 3) throw new Error("Text has a new layout");
  const parts = [];
  for (let i = 0; i < wordCount; i++) parts.push(feltBytes(data[1 + i], 31));
  const pendingLength = Number(data[wordCount + 2]);
  if (pendingLength > 0)
    parts.push(feltBytes(data[wordCount + 1], pendingLength));
  return toText(Buffer.concat(parts));
};

/** Throws when the event isn't exactly what this code knows, so nothing is guessed. */
export function decodeEvent(keys: string[], data: string[]): DecodedEvent {
  const name = identify(keys, data);
  switch (name) {
    case "Transfer":
      return {
        name: "Transfer",
        payload: {
          from: hex(keys[1]),
          to: hex(keys[2]),
          token_id: u256(keys[3], keys[4]),
        },
      };
    case "ArtifactEngraved":
      return {
        name: "ArtifactEngraved",
        payload: {
          token_id: u256(keys[1], keys[2]),
          artifact_id: hex(keys[3]),
          tag: hex(keys[4]),
          nonce: Number(data[0]),
          new_data: bytesToString(data.slice(1)),
        },
      };
    case "ArtifactAssigned":
      return {
        name: "ArtifactAssigned",
        payload: {
          token_id: u256(keys[1], keys[2]),
          artifact_id: hex(keys[3]),
          previous_artifact_id: hex(data[0]),
        },
      };
    case "ArtifactPreserved":
      return {
        name: "ArtifactPreserved",
        payload: {
          token_id: u256(keys[1], keys[2]),
          artifact_id: hex(keys[3]),
          from: hex(data[0]),
          to: hex(data[1]),
        },
      };
    case "TagRegistered":
      return {
        name: "TagRegistered",
        payload: { index: Number(data[0]), new_tag: hex(data[1]) },
      };
    case "TagReregistered":
      return {
        name: "TagReregistered",
        payload: {
          index: Number(data[0]),
          old_tag: hex(data[1]),
          new_tag: hex(data[2]),
        },
      };
    case "MintPriceUpdated":
      return {
        name: "MintPriceUpdated",
        payload: {
          old_price: u256(data[0], data[1]),
          new_price: u256(data[2], data[3]),
        },
      };
    case "MintTokenUpdated":
      return {
        name: "MintTokenUpdated",
        payload: { old_token: hex(data[0]), new_token: hex(data[1]) },
      };
    case "MintingStatusUpdated":
      return {
        name: "MintingStatusUpdated",
        payload: { enabled: BigInt(data[0]) !== 0n },
      };
    case "ContractURIUpdated":
      return {
        name: "ContractURIUpdated",
        payload: { new_uri: byteArrayToString(data) },
      };
    case "BaseURIUpdated":
      return {
        name: "BaseURIUpdated",
        payload: { new_uri: byteArrayToString(data) },
      };
    case "Upgraded":
      return { name: "Upgraded", payload: { class_hash: hex(data[0]) } };
    case "OwnershipTransferred":
      return {
        name: "OwnershipTransferred",
        payload: {
          previous_owner: hex(keys[1]),
          new_owner: hex(keys[2]),
        },
      };
    case "EtheractsPurchased":
      return {
        name: "EtheractsPurchased",
        payload: {
          token_id: u256(keys[1], keys[2]),
          buyer: hex(keys[3]),
          to: hex(data[0]),
          payment_token: hex(data[1]),
          price: u256(data[2], data[3]),
        },
      };
    case "VersionUpdated":
      return {
        name: "VersionUpdated",
        payload: {
          old_version: Number(data[0]),
          new_version: Number(data[1]),
        },
      };
    default:
      throw new Error(`Nothing reads ${name}`);
  }
}
