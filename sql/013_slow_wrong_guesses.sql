-- Ten wrong secrets in 15 minutes, and that caller has to wait.
create table if not exists indexer_wrong_guesses (
  caller text not null, -- Hashed address
  at timestamptz not null default now()
);
create index if not exists indexer_wrong_guesses_caller on indexer_wrong_guesses (caller, at);
alter table indexer_wrong_guesses enable row level security; -- No policies: only the function below

-- A wrong guess answers 403 instead of raising: an error would undo the count.
create or replace function indexer_control(p_action text, p_token text)
returns indexer_status
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  asked json := nullif(current_setting('request.headers', true), '')::json;
  address text := coalesce(
    asked ->> 'cf-connecting-ip',
    trim(split_part(asked ->> 'x-forwarded-for', ',', 1)),
    'direct'
  );
  expected text;
  guesser text;
  row indexer_status;
begin
  if p_action is null or p_action not in ('pause', 'resume') then
    raise exception 'bad action';
  end if;
  select token_hash into expected from indexer_auth where id = 1;
  guesser := encode(digest(convert_to(coalesce(expected, '') || address, 'utf8'), 'sha256'), 'hex');

  -- One at a time per caller, or many at once would all be let through
  perform pg_advisory_xact_lock(hashtextextended(guesser, 0));
  if (select count(*) from indexer_wrong_guesses g
      where g.caller = guesser and g.at > now() - interval '15 minutes') >= 10 then
    perform set_config('response.status', '429', true);
    return null;
  end if;

  if expected is null
     or p_token is null
     or expected is distinct from encode(digest(convert_to(p_token, 'utf8'), 'sha256'), 'hex') then
    delete from indexer_wrong_guesses g where g.at < now() - interval '15 minutes';
    insert into indexer_wrong_guesses (caller) values (guesser);
    perform set_config('response.status', '403', true);
    return null;
  end if;

  update indexer_status
    set desired = case when p_action = 'pause' then 'paused' else 'running' end
    where id = 1
    returning * into row;
  return row;
end;
$$;
