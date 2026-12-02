-- Harden audio pipeline grants and public helper exposure.
-- Intentionally additive: no existing rows are changed.

-- This table is internal execution history. Only trusted server-side
-- service-role code should read/write it. TRUNCATE is not protected by RLS,
-- so do not grant it to anon/authenticated.
revoke all privileges on table public.audio_transcription_runs from anon, authenticated;
grant select, insert, update, delete on table public.audio_transcription_runs to service_role;

-- Remove anonymous execution from user/role authorization helpers.
revoke execute on function public.can_access_audio(uuid, uuid) from anon;
revoke execute on function public.has_permission(uuid, public.app_permission) from anon;
revoke execute on function public.is_admin(uuid) from anon;
revoke execute on function public.has_role_slug(uuid, text) from anon;
revoke execute on function public.is_associate(uuid) from anon;
revoke execute on function public.was_active_at(uuid, timestamptz) from anon;

-- Keep the functions called by authenticated RLS policies available.
grant execute on function public.can_access_audio(uuid, uuid) to authenticated, service_role;
grant execute on function public.has_permission(uuid, public.app_permission) to authenticated, service_role;
grant execute on function public.is_admin(uuid) to authenticated, service_role;
grant execute on function public.is_associate(uuid) to authenticated, service_role;
grant execute on function public.was_active_at(uuid, timestamptz) to authenticated, service_role;

-- has_role_slug is only used inside SECURITY DEFINER functions; callers do not
-- need to query arbitrary users' role membership directly.
revoke execute on function public.has_role_slug(uuid, text) from anon, authenticated;
