-- claim_next_request refused to start anything while any row in player_devices
-- held a current_request_id in state playing/paused. A player whose tab closed
-- mid-song leaves exactly that row behind, so the whole radio stopped picking up
-- the queue. Only a device that is actually reporting may block a claim.
create or replace function public.claim_next_request() returns setof public.requests language plpgsql security definer set search_path=public as $$
declare v_row public.requests%rowtype; v_now timestamp; v_date date; v_dow integer; v_active boolean;
begin
 if exists(select 1 from player_devices where emergency_stopped) then return; end if;
 perform pg_advisory_xact_lock(hashtext('school-radio-queue-claim'));
 if exists(select 1 from player_devices where current_request_id is not null and state in ('playing','paused') and last_seen_at>now()-interval '30 seconds') then return; end if;
 select now() at time zone coalesce((select value#>>'{}' from system_settings where key='timezone'),'Asia/Jakarta') into v_now;
 v_date:=v_now::date; v_dow:=extract(dow from v_now)::integer;
 if exists(select 1 from schedule_overrides where schedule_date=v_date) then
   select exists(select 1 from schedule_overrides where schedule_date=v_date and enabled and not disabled and start_time is not null and ((start_time<end_time and v_now::time>=start_time and v_now::time<end_time) or (start_time>end_time and (v_now::time>=start_time or v_now::time<end_time)))) into v_active;
 else
   select exists(select 1 from schedules where weekday=v_dow and enabled and ((start_time<end_time and v_now::time>=start_time and v_now::time<end_time) or (start_time>end_time and (v_now::time>=start_time or v_now::time<end_time)))) into v_active;
 end if;
 if not coalesce(v_active,false) then return; end if;
 loop
   select * into v_row from requests where status='approved' order by queue_position nulls last,created_at for update skip locked limit 1;
   if not found then return; end if;
   if exists(select 1 from playback_history where video_id=v_row.video_id and played_at>=now()-interval '24 hours') then
     update requests set status='skipped',updated_at=now() where id=v_row.id;
     insert into playback_history(request_id,video_id,title,channel_name,requester_name,status,reason) values(v_row.id,v_row.video_id,v_row.title,v_row.channel_name,v_row.requester_name,'skipped','duplicate_24h');
     continue;
   end if;
   update requests set status='playing',updated_at=now() where id=v_row.id returning * into v_row;
   update player_devices set current_request_id=v_row.id,state='playing',updated_at=now() where id=(select id from player_devices order by last_seen_at desc nulls last limit 1);
   return next v_row; return;
 end loop;
end $$;

revoke all on function public.claim_next_request() from public,anon,authenticated;
grant execute on function public.claim_next_request() to service_role;
