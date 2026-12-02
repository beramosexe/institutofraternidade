-- Regression tests for can_access_audio authorization behavior.
-- Run only in a disposable/local Supabase database after migrations are applied.
-- This file intentionally rolls back all fixture data and does not touch production.

begin;

do $$
declare
  test_audio_id uuid := gen_random_uuid();
  other_user_id uuid := gen_random_uuid();
  actual boolean;
begin
  -- A private audio is never public to an anonymous caller.
  insert into public.audios (
    id, title, audio_type, access_level, storage_path, uploaded_by, status
  ) values (
    test_audio_id,
    'RLS test private audio',
    'canalizacao',
    'associates',
    'originals/test/private.mp3',
    other_user_id,
    'ready'
  );

  -- Without an authenticated principal, a caller cannot ask about another
  -- user's access by passing a fabricated UUID.
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'anon', true);
  actual := public.can_access_audio(test_audio_id, other_user_id);
  if actual then
    raise exception 'Anonymous caller unexpectedly received access to private audio';
  end if;

  -- A forged user UUID is rejected even when another authenticated principal
  -- exists in the JWT context.
  perform set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  actual := public.can_access_audio(test_audio_id, other_user_id);
  if actual then
    raise exception 'Caller was able to probe access using a forged user UUID';
  end if;

  delete from public.audios where id = test_audio_id;
end;
$$;

rollback;
