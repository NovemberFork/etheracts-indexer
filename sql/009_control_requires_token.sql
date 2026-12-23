-- Stricter argument checks: both the action and the token are required.
create or replace function indexer_control(p_action text, p_token text)
returns indexer_status
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  expected text;
  row indexer_status;
begin
  if p_action is null or p_action not in ('pause', 'resume') then
    raise exception 'bad action';
  end if;
  select token_hash into expected from indexer_auth where id = 1;
  if expected is null
     or p_token is null
     or expected is distinct from encode(digest(convert_to(p_token, 'utf8'), 'sha256'), 'hex') then
    raise exception 'denied';
  end if;
  update indexer_status
    set desired = case when p_action = 'pause' then 'paused' else 'running' end
    where id = 1
    returning * into row;
  return row;
end;
$$;
