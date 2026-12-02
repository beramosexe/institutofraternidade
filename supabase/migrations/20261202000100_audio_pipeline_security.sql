-- Harden audio pipeline table grants and authorization helper exposure.
-- This migration is intentionally additive and does not change existing data.
-- Service-role server functions remain the only direct writer for raw execution history.

-- Prevent public/anonymous direct access to internal processing history.
revoke all privileges on table public.audio_transcription_runs from anon, authenticated;
grant select, insert, update, delete on table public.audio_transcription_runs to service_role;

-- Do not expose arbitrary-user permission predicates to anonymous callers.
revoke execute on function public.can_access_audio(uuid, uuid) from anon;
revoke execute on function public.has_permission(uuid, public.app_permission) from anon;
revoke execute on function public.is_admin(uuid) from anon;
revoke execute on function public.has_role_slug(uuid, text) from anon;
revoke execute on function public.is_associate(uuid) from anon;
revoke execute on function public.was_active_at(uuid, timestamptz) from anon;

-- Keep authenticated execution for current RLS policies and server-side user clients.
grant execute on function public.can_access_audio(uuid, uuid) to authenticated, service_role;
grant execute on function public.has_permission(uuid, public.app_permission) to authenticated, service_role;
grant execute on function public.is_admin(uuid) to authenticated, service_role;
grant execute on function public.has_role_slug(uuid, text) to authenticated, service_role;
grant execute on function public.is_associate(uuid) to authenticated, service_role;
grant execute on function public.was_active_at(uuid, timestamptz) to authenticated, service_role;

-- Avoid exposing arbitrary role membership lookups to every authenticated caller.
-- The function remains executable internally as its owner (SECURITY DEFINER chain).
revoke execute on function public.has_role_slug(uuid, text) from authenticated;
