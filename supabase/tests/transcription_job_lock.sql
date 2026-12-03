-- Regression test for the database-level transcription concurrency guard.
-- Run in a disposable/local Supabase database after migrations are applied.
-- All fixtures are rolled back.

begin;

do $$
declare
  test_audio_id uuid := gen_random_uuid();
  first_job_id uuid;
  conflict_detected boolean := false;
begin
  insert into public.audios (
    id, title, audio_type, access_level, storage_path, status
  ) values (
    test_audio_id,
    'RLS test transcription lock',
    'canalizacao',
    'associates',
    'originals/test/lock.mp3',
    'ready'
  );

  insert into public.processing_jobs (
    audio_id, job_type, status, attempts, started_at
  ) values (
    test_audio_id, 'transcribe', 'running', 1, now()
  )
  returning id into first_job_id;

  begin
    insert into public.processing_jobs (
      audio_id, job_type, status, attempts, started_at
    ) values (
      test_audio_id, 'transcribe', 'running', 1, now()
    );
  exception
    when unique_violation then
      conflict_detected := true;
  end;

  if not conflict_detected then
    raise exception 'A second running transcription job was accepted for the same audio';
  end if;

  -- A completed job does not occupy the lock; a later run can be claimed.
  update public.processing_jobs
  set status = 'done', finished_at = now()
  where id = first_job_id;

  insert into public.processing_jobs (
    audio_id, job_type, status, attempts, started_at
  ) values (
    test_audio_id, 'transcribe', 'running', 2, now()
  );

  delete from public.processing_jobs where audio_id = test_audio_id;
  delete from public.audios where id = test_audio_id;
end;
$$;

rollback;
