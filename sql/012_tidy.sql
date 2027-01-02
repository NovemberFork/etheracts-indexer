-- Two files disagreed on whether this may be empty, so it depended on the
-- database's age. Left as it is if an old row has none.
do $$
begin
  if not exists (select 1 from events where block_timestamp is null) then
    alter table events alter column block_timestamp set not null;
  end if;
end;
$$;

-- 'ghost' rows are history the contract never sent an event for.
alter table events drop constraint if exists events_source_known;
alter table events add constraint events_source_known check (source in ('chain', 'ghost'));

-- Restarting from the website went away in 006.
alter table indexer_status drop column if exists restart_nonce;
