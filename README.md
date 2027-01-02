# etheracts-indexer

Indexes Etheracts events from Starknet into Postgres. Append-only event log with SQL views on top; self-migrating on boot; reorg-safe.

## Run

```bash
cp .env.example .env   # fill in RPC_URL and DATABASE_URL
docker compose up -d   # without docker: pnpm install && pnpm dev
```

`docker compose logs -f` to watch it sync, `docker compose down` to stop.

`.env.example` explains every setting. With `CONTROL_SECRET` set here and on the site, `/etheracts/admin` can pause and resume it. Make that a long random text (`openssl rand -hex 32`), and not the admin password. Ten wrong ones in 15 minutes, and that caller has to wait.

Run one indexer per database, and one contract per database. A second indexer is refused with "checkpoint moved".

## Update

```bash
git pull
docker compose up -d --build   # builds first, then swaps the container
docker compose logs -f         # "migration applied" for new files in sql/, then "continuing after block ..."
```

`.env` is untouched, and indexing continues from the saved block.

## When something goes wrong

It retries by itself, and Docker restarts it if it crashes. `/etheracts/admin` on the site shows recent errors, how many requests it makes, and any events it couldn't read.

**An event it can't read** (for example after a contract upgrade) goes into `unread_events` as it came, and indexing carries on. Until it's read, the site takes owners and tags from Starknet. To fix it, teach `src/decode.ts` the new layout and update: unread events are tried again on every start.

**Start over**, if the chain ever changes further back than the saved blocks (about an hour). Stop the indexer, run this, and start it again. It keeps the rows that aren't on the chain:

```sql
begin;
delete from events where block_number >= 14121414 and source = 'chain';
delete from unread_events;
delete from recent_blocks;
delete from checkpoints;
commit;
```

## Inspect events without a DB

```bash
pnpm peek <fromBlock> <toBlock>
```

## Test

`pnpm typecheck` and `pnpm test`; GitHub runs both on every pull request. The tests run the indexer against an in-memory Postgres and a fake chain node. `test/events.json` holds real events from the contract.

## Notes

- Live indexing starts at the upgrade block (14,121,414). Earlier history (deploy block 3,588,187 -> upgrade) loads separately: see `seed/SEED_NOTES.md`.
- Schema lives in `sql/`, applied automatically on startup. Files there never change once applied: a change is a new file. `/etheracts/admin` shows an error if one did.
- `events.json` lists every event, what's stored for it, and the kinds of activity. The website keeps a copy, so change both.

