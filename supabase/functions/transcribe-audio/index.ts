// Edge function: validates the caller, resolves the authorized R2 object,
// and transcribes it using Deepgram Nova-3.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { S3Client, GetObjectCommand } from "npm:@aws-sdk/client-s3@3";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface Body {
  audio_id: string;
}

interface Segment {
  start: number;
  end: number;
  text: string;
  speaker?: number;
}

const TRANSCRIPTION_MODEL = "nova-3";
const PROVIDER_LABEL = "deepgram:nova-3";
const SIGNED_URL_TTL_SECONDS = 15 * 60;
const MAX_BODY_BYTES = 16 * 1024;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isAllowedAudioPath(path: string, userId: string): boolean {
  return path.startsWith(`originals/${userId}/`) &&
    !path.split("/").some((part) => part === "." || part === "..");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let audioId: string | null = null;
  let supabaseAdmin: ReturnType<typeof createClient> | null = null;
  let jobId: string | null = null;

  try {
    const authorization = req.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return json({ error: "Unauthorized" }, 401);
    }

    const token = authorization.slice("Bearer ".length).trim();
    if (!token) return json({ error: "Unauthorized" }, 401);

    const supabaseUrl = requiredEnv("SUPABASE_URL");
    const publishableKey = Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ??
      Deno.env.get("SUPABASE_ANON_KEY");
    if (!publishableKey) {
      throw new Error("Missing SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY)");
    }

    // Validate the caller's JWT with Supabase Auth before using service-role access.
    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser(token);
    if (userError || !userData.user) return json({ error: "Unauthorized" }, 401);
    const userId = userData.user.id;

    const bodyText = await req.text();
    if (new TextEncoder().encode(bodyText).byteLength > MAX_BODY_BYTES) {
      return json({ error: "Request body too large" }, 413);
    }

    let body: Body;
    try {
      body = JSON.parse(bodyText) as Body;
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    if (!isUuid(body?.audio_id)) return json({ error: "Valid audio_id required" }, 400);
    audioId = body.audio_id;

    const serviceRoleKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
    supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: audio, error: audioError } = await supabaseAdmin
      .from("audios")
      .select("id, storage_path, mime_type, uploaded_by, status")
      .eq("id", audioId)
      .maybeSingle();

    if (audioError) {
      console.error("transcribe-audio: audio lookup failed", {
        audio_id: audioId,
        code: audioError.code,
        message: audioError.message,
      });
      throw new Error("Unable to load audio record");
    }
    if (!audio) return json({ error: "Audio not found" }, 404);

    // Resolve the row through the caller's RLS context as well as the
    // service-role lookup. This proves the caller can actually access it.
    const { data: visibleAudio, error: visibilityError } = await userClient
      .from("audios")
      .select("id")
      .eq("id", audioId)
      .maybeSingle();
    if (visibilityError) {
      console.error("transcribe-audio: RLS visibility check failed", {
        audio_id: audioId,
        code: visibilityError.code,
        message: visibilityError.message,
      });
      throw new Error("Unable to verify audio access");
    }
    if (!visibleAudio) return json({ error: "Forbidden" }, 403);

    // Uploaders may process their own uploads. Reprocessing another user's
    // accessible audio requires the explicit audio.reprocess permission.
    const isOwner = audio.uploaded_by === userId;
    const { data: canReprocess, error: permissionError } = await userClient.rpc(
      "has_permission",
      { _user_id: userId, _permission: "audio.reprocess" },
    );
    if (permissionError) {
      console.error("transcribe-audio: permission lookup failed", {
        audio_id: audioId,
        code: permissionError.code,
        message: permissionError.message,
      });
      throw new Error("Unable to verify audio processing permission");
    }
    if (!isOwner && !canReprocess) return json({ error: "Forbidden" }, 403);
    if (!isAllowedAudioPath(audio.storage_path, userId) && !canReprocess) {
      return json({ error: "Forbidden" }, 403);
    }
    if (audio.status === "archived") return json({ error: "Archived audio cannot be transcribed" }, 409);

    // Build the R2 URL exclusively from the bucket/key configured on the server.
    // No URL is accepted from the request body.
    const accountId = requiredEnv("R2_ACCOUNT_ID");
    const accessKeyId = requiredEnv("R2_ACCESS_KEY_ID");
    const secretAccessKey = requiredEnv("R2_SECRET_ACCESS_KEY");
    const bucketName = requiredEnv("R2_BUCKET_NAME");
    const r2Client = new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey },
    });
    const audioUrl = await getSignedUrl(
      r2Client,
      new GetObjectCommand({ Bucket: bucketName, Key: audio.storage_path }),
      { expiresIn: SIGNED_URL_TTL_SECONDS },
    );

    // Close only stale jobs before checking whether another run is active.
    // Pending jobs must not be marked done before execution.
    const staleCutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { error: staleJobError } = await supabaseAdmin
      .from("processing_jobs")
      .update({
        status: "error",
        error_message: "Execução anterior interrompida.",
        finished_at: new Date().toISOString(),
      })
      .eq("audio_id", audioId)
      .eq("job_type", "transcribe")
      .eq("status", "running")
      .lt("started_at", staleCutoff);
    if (staleJobError) throw new Error(`Unable to close stale processing job: ${staleJobError.message}`);

    // Reject duplicate in-flight jobs. The database-level atomic lock remains
    // a follow-up requirement for simultaneous invocations.
    const { data: runningJobs, error: runningJobsError } = await supabaseAdmin
      .from("processing_jobs")
      .select("id")
      .eq("audio_id", audioId)
      .eq("job_type", "transcribe")
      .eq("status", "running")
      .limit(1);
    if (runningJobsError) throw new Error(`Unable to check active processing jobs: ${runningJobsError.message}`);
    if (runningJobs?.length) return json({ error: "Audio is already being transcribed" }, 409);

    const { data: insertedJob, error: jobInsertError } = await supabaseAdmin
      .from("processing_jobs")
      .insert({
        audio_id: audioId,
        job_type: "transcribe",
        status: "running",
        attempts: 1,
        started_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (jobInsertError?.code === "23505") {
      return json({ error: "Audio is already being transcribed" }, 409);
    }
    if (jobInsertError || !insertedJob) {
      throw new Error(jobInsertError?.message ?? "Unable to create processing job");
    }
    jobId = insertedJob.id;

    const { error: statusError } = await supabaseAdmin
      .from("audios")
      .update({ status: "transcribing", error_message: null })
      .eq("id", audioId);
    if (statusError) throw new Error(`Unable to mark audio as transcribing: ${statusError.message}`);

    const apiKey = requiredEnv("DEEPGRAM_API_KEY");
    const params = new URLSearchParams({
      model: TRANSCRIPTION_MODEL,
      language: "pt-BR",
      smart_format: "true",
      punctuate: "true",
      paragraphs: "true",
      utterances: "true",
      diarize_model: "latest",
    });

    console.log(`Transcribing authorized audio ${audioId} with Deepgram Nova-3`);

    let response: Response;
    try {
      response = await fetch(`https://api.deepgram.com/v1/listen?${params.toString()}`, {
        method: "POST",
        headers: {
          Authorization: `Token ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url: audioUrl }),
        signal: AbortSignal.timeout(4 * 60 * 1000),
      });
    } catch (error) {
      const timeout = error instanceof DOMException && error.name === "TimeoutError";
      throw new Error(timeout
        ? "Transcription exceeded the 4-minute timeout"
        : `Network failure calling Deepgram: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      if (response.status === 401) throw new Error("Deepgram API key is invalid or unauthorized");
      if (response.status === 402) throw new Error("Deepgram credits exhausted");
      if (response.status === 429) throw new Error("Deepgram rate limit reached");
      throw new Error(`Deepgram ${response.status}: ${detail}`);
    }

    const dg = await response.json();
    const alternative = dg?.results?.channels?.[0]?.alternatives?.[0];
    const paragraphGroups = alternative?.paragraphs?.paragraphs;
    const utterances = dg?.results?.utterances;

    const paragraphSentenceSegments: Segment[] = Array.isArray(paragraphGroups)
      ? paragraphGroups.flatMap((paragraph: {
          sentences?: Array<{ start: number; end: number; text: string }>;
        }) => Array.isArray(paragraph.sentences)
          ? paragraph.sentences.map((sentence) => ({
              start: Number(sentence.start),
              end: Number(sentence.end),
              text: String(sentence.text ?? "").trim(),
            }))
          : []).filter((segment: Segment) =>
            segment.text.length > 0 &&
            Number.isFinite(segment.start) &&
            Number.isFinite(segment.end) &&
            segment.end > segment.start)
      : [];

    const utteranceSegments: Segment[] = Array.isArray(utterances)
      ? utterances.map((utterance: {
          start: number;
          end: number;
          transcript: string;
          speaker?: number;
        }) => ({
          start: Number(utterance.start),
          end: Number(utterance.end),
          text: String(utterance.transcript ?? "").trim(),
          ...(utterance.speaker !== undefined ? { speaker: Number(utterance.speaker) } : {}),
        })).filter((segment: Segment) =>
          segment.text.length > 0 &&
          Number.isFinite(segment.start) &&
          Number.isFinite(segment.end) &&
          segment.end > segment.start)
      : [];

    const rawSegments = utteranceSegments.length > 0
      ? utteranceSegments
      : paragraphSentenceSegments;
    const text = String(alternative?.transcript ?? "").trim() ||
      rawSegments.map((segment) => segment.text).join(" ").trim();

    if (!text) throw new Error("Deepgram returned empty transcription text");

    const language = dg?.results?.channels?.[0]?.detected_language ??
      alternative?.language ?? "pt-BR";
    const duration = dg?.metadata?.duration ??
      alternative?.duration ?? audio.duration_seconds ?? null;

    const { data: existing, error: existingError } = await supabaseAdmin
      .from("audio_transcriptions")
      .select("id")
      .eq("audio_id", audioId)
      .maybeSingle();
    if (existingError) throw new Error(`Unable to load existing transcription: ${existingError.message}`);

    const rawProviderResponse = {
      model: TRANSCRIPTION_MODEL,
      provider: PROVIDER_LABEL,
      metadata: dg?.metadata ?? null,
      raw_alternative: alternative ?? null,
      utterances: utterances ?? null,
    };

    let transcriptionId: string;
    if (existing) {
      const { error: updateError } = await supabaseAdmin
        .from("audio_transcriptions")
        .update({
          raw_text: text,
          raw_segments: rawSegments,
          raw_provider_response: rawProviderResponse,
          normalized_text: null,
          normalized_segments: null,
          normalization_status: "not_started",
          text,
          segments: rawSegments,
          language,
          provider: PROVIDER_LABEL,
          review_status: "unreviewed",
          reviewed_by: null,
          reviewed_at: null,
        })
        .eq("id", existing.id);
      if (updateError) throw new Error(`Unable to save RAW transcription: ${updateError.message}`);
      transcriptionId = existing.id;
    } else {
      const { data: inserted, error: insertError } = await supabaseAdmin
        .from("audio_transcriptions")
        .insert({
          audio_id: audioId,
          raw_text: text,
          raw_segments: rawSegments,
          raw_provider_response: rawProviderResponse,
          normalized_text: null,
          normalized_segments: null,
          normalization_status: "not_started",
          text,
          segments: rawSegments,
          language,
          provider: PROVIDER_LABEL,
        })
        .select("id")
        .single();
      if (insertError || !inserted) {
        throw new Error(insertError?.message ?? "Unable to create transcription");
      }
      transcriptionId = inserted.id;
    }

    const { error: runError } = await supabaseAdmin
      .from("audio_transcription_runs")
      .insert({
        audio_id: audioId,
        transcription_id: transcriptionId,
        provider: PROVIDER_LABEL,
        model: TRANSCRIPTION_MODEL,
        language,
        raw_text: text,
        raw_segments: rawSegments,
        raw_provider_response: rawProviderResponse,
      });
    if (runError) throw new Error(`Unable to save transcription run: ${runError.message}`);

    const { error: readyError } = await supabaseAdmin
      .from("audios")
      .update({
        status: "ready",
        error_message: null,
        ...(duration !== null && Number.isFinite(Number(duration))
          ? { duration_seconds: Math.max(0, Math.round(Number(duration))) }
          : {}),
      })
      .eq("id", audioId);
    if (readyError) throw new Error(`Unable to mark audio as ready: ${readyError.message}`);

    const { error: finishJobError } = await supabaseAdmin
      .from("processing_jobs")
      .update({
        status: "done",
        finished_at: new Date().toISOString(),
        result: {
          segments_count: rawSegments.length,
          duration,
          language,
          provider: PROVIDER_LABEL,
        },
      })
      .eq("id", jobId);
    if (finishJobError) throw new Error(`Unable to finish processing job: ${finishJobError.message}`);

    return json({ ok: true, segments: rawSegments.length, language });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("transcribe-audio error", message);

    // Only mutate processing state after this invocation successfully claimed
    // a job. Authorization/configuration failures before the claim must never
    // change the audio record.
    if (supabaseAdmin && audioId && jobId) {
      try {
        const { error: audioFailureError } = await supabaseAdmin.from("audios")
          .update({ status: "error", error_message: message })
          .eq("id", audioId);
        if (audioFailureError) throw audioFailureError;

        const { error: jobFailureError } = await supabaseAdmin.from("processing_jobs")
          .update({
            status: "error",
            finished_at: new Date().toISOString(),
            error_message: message,
          })
          .eq("id", jobId);
        if (jobFailureError) throw jobFailureError;
      } catch (recordError) {
        console.error("Failed to persist transcription error", recordError);
      }
    }

    return json({ error: message }, 500);
  }
});
