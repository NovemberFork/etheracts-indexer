-- One row per event. A catch-up that failed halfway used to store its finished
-- part again. Drop those exact copies, keeping the first, then forbid new ones.
-- Rows that share a slot but differ are left alone, and the index then refuses
-- to build: that would need a person to look at it.
delete from events e
using events first
where first.id < e.id
  and first.contract = e.contract
  and first.block_number = e.block_number
  and first.event_index = e.event_index
  and first.block_hash = e.block_hash
  and first.tx_hash = e.tx_hash
  and first.name = e.name
  and first.payload = e.payload;

create unique index if not exists events_slot_uniq
  on events (contract, block_number, event_index);
