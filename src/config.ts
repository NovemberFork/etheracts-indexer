const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
};

// An empty or mistyped number would otherwise become 0 or NaN, which makes the
// loop spin or quietly do nothing.
const integer = (name: string, min: number, fallback?: number): number => {
  const raw = process.env[name]?.trim();
  if (!raw && fallback !== undefined) return fallback;
  const value = Number(required(name));
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be a whole number of at least ${min}`);
  }
  return value;
};

// The address is a database key, so 0x3d7… and 0x03d7… must not become two.
const address = (name: string): string =>
  "0x" + BigInt(required(name)).toString(16).padStart(64, "0");

export interface ChainConfig {
  rpcUrl: string;
  contractAddress: string;
  startBlock: number;
}

export interface Config extends ChainConfig {
  databaseUrl: string;
  confirmations: number;
  pollMs: number;
  chunkBlocks: number;
  /** Same value as the site ADMIN_PASSWORD — phone control via /etheracts/admin. */
  controlSecret: string;
}

export function loadChainConfig(): ChainConfig {
  return {
    rpcUrl: required("RPC_URL"),
    contractAddress: address("CONTRACT_ADDRESS"),
    startBlock: integer("START_BLOCK", 1),
  };
}

export function loadConfig(): Config {
  return {
    ...loadChainConfig(),
    databaseUrl: required("DATABASE_URL"),
    confirmations: integer("CONFIRMATIONS", 0, 2),
    pollMs: integer("POLL_MS", 1000, 10_000),
    chunkBlocks: integer("CHUNK_BLOCKS", 1, 1000),
    controlSecret: process.env.CONTROL_SECRET ?? "",
  };
}
