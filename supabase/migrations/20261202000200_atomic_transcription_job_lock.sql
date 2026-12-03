-- Atomic claim guard for transcription processing.
-- At most one running transcribe job may exist per audio, even when
-- multiple Edge Function invocations race between checking and inserting.

do $$
begin
  if exists (
    select 1
    from public.processing_jobs
    where job_type = 'transcribe'
      and status = 'running'
    group by audio_id
    having count(*) > 1
  ) then
    raise exception
      'Cannot create transcription lock: duplicate running transcribe jobs exist. Resolve them before applying this migration.';
  end if;
end;
$$;

create unique index if not exists processing_jobs_one_running_transcribe_per_audio
  on public.processing_jobs (audio_id)
  where job_type = 'transcribe' and status = 'running';
