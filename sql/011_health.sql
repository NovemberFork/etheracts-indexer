-- Events the code couldn't read, exactly as the chain sent them. The indexer
-- carries on past them and tries again each time it starts.
create table if not exists unread_events (
  contract text not null,
  block_number bigint not null,
  event_index int not null,
  block_hash text not null,
  block_timestamp bigint not null,
  tx_hash text not null,
  keys jsonb not null,
  data jsonb not null,
  error text not null,
  primary key (contract, block_number, event_index)
);

-- What went wrong lately. The same error in a row is one line with a count.
create table if not exists indexer_errors (
  id bigint generated always as identity primary key,
  message text not null,
  count int not null default 1,
  first_at timestamptz not null,
  last_at timestamptz not null
);

-- One row per hour.
create table if not exists indexer_hours (
  hour timestamptz primary key,
  checks int not null default 0,
  failed_checks int not null default 0,
  requests int not null default 0, -- To the Starknet node
  failed_requests int not null default 0,
  rate_limited int not null default 0, -- Also counted as failed
  longest_gap_seconds int not null default 0 -- Between two check-ins
);

alter table indexer_status add column if not exists started_at timestamptz;

-- With these the website can judge the data without asking the chain. While
-- anything is unread, owners or tags here may be wrong.
alter table checkpoints add column if not exists block_timestamp bigint;
alter table checkpoints add column if not exists unread_events int not null default 0;

alter table unread_events enable row level security;
alter table indexer_errors enable row level security;
alter table indexer_hours enable row level security;
drop policy if exists "publicly readable" on unread_events;
create policy "publicly readable" on unread_events for select using (true);
drop policy if exists "publicly readable" on indexer_errors;
create policy "publicly readable" on indexer_errors for select using (true);
drop policy if exists "publicly readable" on indexer_hours;
create policy "publicly readable" on indexer_hours for select using (true);

create or replace view v_indexer_health with (security_invoker = true) as
with day as (
  select
    coalesce(sum(checks), 0)::int as checks,
    coalesce(sum(failed_checks), 0)::int as failed_checks,
    coalesce(sum(requests), 0)::int as requests,
    coalesce(sum(failed_requests), 0)::int as failed_requests,
    coalesce(sum(rate_limited), 0)::int as rate_limited,
    coalesce(max(longest_gap_seconds), 0)::int as longest_gap_seconds
  from indexer_hours
  where hour > now() - interval '24 hours'
)
select
  day.*,
  (select started_at from indexer_status where id = 1) as started_at,
  (select coalesce(sum(requests), 0)::int from indexer_hours
    where hour >= date_trunc('month', now(), 'UTC')) as requests_this_month,
  (select min(hour) from indexer_hours) as counting_since
from day;

-- Only the seed used to set this. Without it the website can't use v_collection.
insert into constants (key, value) values ('max_supply', '1111') on conflict (key) do nothing;

-- A token can move twice in one transaction, once keeping its engravings and
-- once not. Match each Transfer to its own ArtifactPreserved, so both show.
create or replace view v_activity with (security_invoker = true) as
select
  e.id, e.block_number, e.block_timestamp, e.tx_hash, e.event_index, e.source,
  'save-transfer'::text as kind,
  e.payload ->> 'token_id' as token_id,
  e.payload ->> 'from' as from_addr,
  e.payload ->> 'to' as to_addr,
  null::text as tag,
  null::text as data
from events e
where e.name = 'ArtifactPreserved'

union all

select
  e.id, e.block_number, e.block_timestamp, e.tx_hash, e.event_index, e.source,
  case
    when coalesce(e.payload ->> 'from', '0x0') in ('0x0', '0') then 'mint'
    else 'wipe-transfer'
  end as kind,
  e.payload ->> 'token_id' as token_id,
  e.payload ->> 'from' as from_addr,
  e.payload ->> 'to' as to_addr,
  null::text as tag,
  null::text as data
from events e
where e.name = 'Transfer'
  and not exists (
    select 1
    from events p
    where p.name = 'ArtifactPreserved'
      and p.tx_hash = e.tx_hash
      and p.payload ->> 'token_id' = e.payload ->> 'token_id'
      and p.payload ->> 'from' = e.payload ->> 'from'
      and p.payload ->> 'to' = e.payload ->> 'to'
  )

union all

select
  e.id, e.block_number, e.block_timestamp, e.tx_hash, e.event_index, e.source,
  'engrave'::text as kind,
  e.payload ->> 'token_id' as token_id,
  null::text as from_addr,
  null::text as to_addr,
  e.payload ->> 'tag' as tag,
  e.payload ->> 'new_data' as data
from events e
where e.name = 'ArtifactEngraved';
