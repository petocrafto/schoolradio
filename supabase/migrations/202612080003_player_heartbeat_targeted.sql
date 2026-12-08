-- Commands can be addressed to one player device (payload.targetDeviceId).
-- The original player_heartbeat handed out whatever command was pending to the
-- first device that asked, so a second player tab could swallow a command that
-- was meant for the device on air. Older deployments that still call this RPC
-- now skip commands addressed to a different device.
create or replace function public.player_heartbeat(p_device_id uuid,p_state text,p_current_request_id uuid default null) returns setof player_commands language plpgsql security definer set search_path=public as $$
begin
 insert into player_devices(id,name,state,last_seen_at,current_request_id) values(p_device_id,'Radio Player',case when p_state in ('standby','connecting','ready','playing','paused','error','emergency_stopped') then p_state else 'ready' end,now(),p_current_request_id) on conflict(id) do update set state=case when player_devices.emergency_stopped then 'emergency_stopped' else excluded.state end,last_seen_at=now(),current_request_id=case when player_devices.emergency_stopped then player_devices.current_request_id else excluded.current_request_id end,updated_at=now();
 return query with chosen as (
  select id from player_commands
  where acknowledged_at is null
   and (payload->>'targetDeviceId' is null or payload->>'targetDeviceId'=p_device_id::text)
   and (not exists(select 1 from player_devices where id=p_device_id and emergency_stopped) or command in ('emergency_stop','emergency_resume'))
  order by priority desc,created_at
  for update skip locked
  limit 1
 ), ack as (update player_commands c set acknowledged_at=now(),acknowledged_by=p_device_id from chosen where c.id=chosen.id returning c.*) select * from ack order by priority desc,created_at;
end $$;

revoke all on function public.player_heartbeat(uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.player_heartbeat(uuid,text,uuid) to service_role;
