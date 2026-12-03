-- Harden audio pipeline grants and authorization helper exposure.
-- Intentionally additive: no existing rows are changed.

-- This table is internal execution history. Only trusted server-side
-- service-role code should read/write it. TRUNCATE is not protected by RLS,
-- so do not grant it to anon/authenticated.
revoke all privileges on table public.audio_transcription_runs from anon, authenticated;
grant select, insert, update, delete on table public.audio_transcription_runs to service_role;

-- Anonymous callers do not need direct access to user authorization helpers.
revoke execute on function public.can_access_audio(uuid, uuid) from public;
revoke execute on function public.has_permission(uuid, public.app_permission) from public, anon;
revoke execute on function public.is_admin(uuid) from public, anon;
revoke execute on function public.has_role_slug(uuid, text) from public, anon;
revoke execute on function public.is_associate(uuid) from public, anon;
revoke execute on function public.was_active_at(uuid, timestamptz) from public, anon;

-- Preserve authenticated execution required by existing RLS policies and
-- internal helper calls. can_access_audio validates its user argument against
-- auth.uid() before evaluating private-audio access.
-- The anonymous RLS policy on audio_transcriptions invokes this helper. Its
-- implementation above limits anonymous calls to public READY audio only.
grant execute on function public.can_access_audio(uuid, uuid) to anon, authenticated, service_role;
grant execute on function public.has_permission(uuid, public.app_permission) to authenticated, service_role;
grant execute on function public.is_admin(uuid) to authenticated, service_role;
grant execute on function public.has_role_slug(uuid, text) to authenticated, service_role;
grant execute on function public.is_associate(uuid) to authenticated, service_role;
grant execute on function public.was_active_at(uuid, timestamptz) to authenticated, service_role;

-- Do not grant TRUNCATE or other table-wide privileges on execution history
-- to public API roles. Explicitly revoke any grants inherited from old setup.
revoke truncate, references, trigger on table public.audio_transcription_runs from anon, authenticated;

-- Replace the authorization predicate so callers cannot probe access for
-- arbitrary UUIDs. Anonymous access is limited to public READY audio.
create or replace function public.can_access_audio(_audio_id uuid, _user_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $function$
declare
  a public.audios%rowtype;
  caller_id uuid;
begin
  caller_id := auth.uid();

  if caller_id is null then
    if _user_id is not null then
      return false;
    end if;

    select * into a
    from public.audios
    where id = _audio_id;

    return found
      and a.access_level = 'public'::public.audio_access_level
      and a.status = 'ready'::public.audio_status;
  end if;

  -- An authenticated caller may only ask about their own access.
  if _user_id is distinct from caller_id then
    return false;
  end if;

  select * into a
  from public.audios
  where id = _audio_id;

  if not found then return false; end if;
  if a.status = 'archived' and not public.is_admin(caller_id) then
    return false;
  end if;

  if a.access_level = 'public' then
    return a.status = 'ready';
  end if;

  if public.is_admin(caller_id) then return true; end if;
  if a.uploaded_by = caller_id then return true; end if;

  if not public.was_active_at(caller_id, coalesce(a.published_at, a.created_at)) then
    return false;
  end if;

  if a.access_level = 'associates' then
    return public.is_associate(caller_id);
  end if;

  if a.access_level = 'work_participants' then
    return exists(
      select 1 from public.work_participants
      where work_id = a.work_id and user_id = caller_id
    );
  end if;

  if a.access_level = 'attendees_only' then
    return exists(
      select 1 from public.attendance
      where work_id = a.work_id and user_id = caller_id
    );
  end if;

  return false;
end;
$function$;
