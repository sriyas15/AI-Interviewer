"""
AI Interviewer LiveKit Python Agent Worker
------------------------------------------
Joins LiveKit rooms as an autonomous server-side participant.
Subscribes to the candidate's audio track, runs Silero VAD + streaming STT,
buffers mid-answer pauses, preserves barge-in speech, classifies intent
(answer vs. clarification vs. repeat), plays a pre-cached filler concurrently
with evaluation, and handles Brain API errors gracefully.
"""

import asyncio
import json
import logging
import os
import time
from datetime import datetime, timezone
from typing import Any, Optional

import httpx
from dotenv import load_dotenv
from livekit import rtc
from livekit.agents import AutoSubscribe, JobContext, WorkerOptions, cli, stt as agents_stt, vad as agents_vad
from livekit.plugins import deepgram, openai, silero

load_dotenv()


class JsonLogFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        if hasattr(record, "extra_data") and isinstance(record.extra_data, dict):
            payload.update(record.extra_data)
        return json.dumps(payload)


logger = logging.getLogger("ai-interviewer-agent")
handler = logging.StreamHandler()
handler.setFormatter(JsonLogFormatter())
logger.handlers = [handler]
logger.setLevel(logging.INFO)


def log_event(event: str, **kwargs: Any) -> None:
    logger.info(event, extra={"extra_data": {"event": event, **kwargs}})


NEXTJS_INTERNAL_URL = os.environ.get("NEXTJS_INTERNAL_URL", "http://localhost:3000").rstrip("/")
AGENT_INTERNAL_SECRET = os.environ.get("AGENT_INTERNAL_SECRET", "")


class BrainClient:
    """Resilient HTTP client for Next.js Interview Brain internal APIs."""

    def __init__(self, base_url: str, secret: str) -> None:
        if not secret:
            raise RuntimeError("AGENT_INTERNAL_SECRET must be configured for the agent worker.")
        self.base_url = base_url
        self.headers = {
            "Authorization": f"Bearer {secret}",
            "Content-Type": "application/json",
        }
        self.client = httpx.AsyncClient(timeout=30.0)

    async def close(self) -> None:
        await self.client.aclose()

    async def _post_with_retry(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        last_exc: Optional[Exception] = None
        for attempt in range(2):
            try:
                resp = await self.client.post(url, headers=self.headers, json=payload)
                if resp.status_code in (429, 502, 503, 504) and attempt == 0:
                    await asyncio.sleep(1.0)
                    continue
                resp.raise_for_status()
                return resp.json()
            except httpx.RequestError as exc:
                last_exc = exc
                if attempt == 0:
                    await asyncio.sleep(0.8)
                    continue
                raise
        if last_exc:
            raise last_exc
        raise RuntimeError(f"Unexpected retry failure calling {path}")

    async def next_question(self, interview_id: str) -> dict[str, Any]:
        return await self._post_with_retry(
            "/api/agent/next-question",
            {"interviewId": interview_id},
        )

    async def classify_intent(
        self,
        interview_id: str,
        question_id: str,
        utterance: str,
        clarification_count: int = 0,
    ) -> dict[str, Any]:
        return await self._post_with_retry(
            "/api/agent/intent",
            {
                "interviewId": interview_id,
                "questionId": question_id,
                "utterance": utterance,
                "clarificationCount": clarification_count,
            },
        )

    async def submit_answer(
        self,
        interview_id: str,
        question_id: str,
        content: str,
        duration_ms: int,
        is_follow_up: bool = False,
        follow_up_prompt: Optional[str] = None,
        follow_up_target: Optional[str] = None,
    ) -> dict[str, Any]:
        return await self._post_with_retry(
            "/api/agent/submit-answer",
            {
                "interviewId": interview_id,
                "questionId": question_id,
                "content": content,
                "durationMs": duration_ms,
                "isFollowUp": is_follow_up,
                "followUpPrompt": follow_up_prompt,
                "followUpTarget": follow_up_target,
            },
        )

    async def save_transcript_turn(
        self,
        interview_id: str,
        speaker: str,
        text: str,
        started_at: datetime,
        ended_at: datetime,
        question_id: Optional[str] = None,
    ) -> None:
        try:
            await self._post_with_retry(
                "/api/agent/transcript",
                {
                    "interviewId": interview_id,
                    "speaker": speaker,
                    "text": text,
                    "startedAt": started_at.isoformat(),
                    "endedAt": ended_at.isoformat(),
                    "questionId": question_id,
                },
            )
        except Exception as exc:
            log_event("transcript_save_failed", interview_id=interview_id, error=str(exc))

    async def log_activity(
        self,
        interview_id: str,
        event_type: str,
        description: str,
        metadata: Optional[dict[str, Any]] = None,
    ) -> None:
        try:
            await self._post_with_retry(
                "/api/agent/activity",
                {
                    "interviewId": interview_id,
                    "type": event_type,
                    "description": description,
                    "metadata": metadata or {},
                },
            )
        except Exception as exc:
            log_event("activity_log_failed", interview_id=interview_id, error=str(exc))

    async def complete_interview(self, interview_id: str) -> None:
        try:
            await self._post_with_retry(
                "/api/agent/complete",
                {"interviewId": interview_id},
            )
        except Exception as exc:
            log_event("complete_interview_failed", interview_id=interview_id, error=str(exc))


async def publish_caption(room: rtc.Room, speaker: str, text: str) -> None:
    """Broadcasts live captions to the candidate browser over LiveKit DataChannel."""
    payload = json.dumps({"type": "caption", "speaker": speaker, "text": text}).encode("utf-8")
    await room.local_participant.publish_data(payload, reliable=True)


def create_stt_plugin():
    provider = os.environ.get("STT_PROVIDER", "deepgram").lower()
    if provider == "openai":
        return openai.STT()
    return deepgram.STT()


def create_tts_plugin():
    return openai.TTS()


async def entrypoint(ctx: JobContext) -> None:
    """
    LiveKit Agent Worker entrypoint.
    Orchestrates: GREETING -> ASK_QUESTION -> LISTEN -> INTENT/EVALUATE -> FOLLOW_UP / CLOSING.
    """
    metadata_raw = ctx.job.metadata or "{}"
    try:
        metadata = json.loads(metadata_raw)
    except json.JSONDecodeError:
        metadata = {}

    interview_id = metadata.get("interviewId")
    if not interview_id and ctx.room.name.startswith("interview-"):
        interview_id = ctx.room.name.replace("interview-", "", 1)

    if not interview_id:
        log_event("agent_missing_interview_id", room=ctx.room.name)
        return

    log_event("agent_starting", room=ctx.room.name, interview_id=interview_id)
    await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)

    brain = BrainClient(NEXTJS_INTERNAL_URL, AGENT_INTERNAL_SECRET)
    vad = silero.VAD.load()
    stt = create_stt_plugin()
    tts = create_tts_plugin()

    # Audio output track for AI speech with barge-in support
    audio_source = rtc.AudioSource(24000, 1)
    audio_track = rtc.LocalAudioTrack.create_audio_track("ai-interviewer-voice", audio_source)
    await ctx.room.local_participant.publish_track(audio_track)

    # Pre-cache filler audio frames once so filler playback starts immediately without TTS latency
    cached_filler_frames: list[rtc.AudioFrame] = []
    try:
        async for chunk in tts.synthesize("Got it, one moment."):
            cached_filler_frames.append(chunk.frame)
    except Exception as exc:
        log_event("filler_precache_warning", interview_id=interview_id, error=str(exc))

    is_speaking_event = asyncio.Event()
    barge_in_event = asyncio.Event()
    candidate_speaking_event = asyncio.Event()
    utterance_queue: asyncio.Queue[tuple[str, datetime, datetime]] = asyncio.Queue()

    async def process_remote_audio_track(track: rtc.Track) -> None:
        """Streams remote candidate audio frames through Silero VAD and STT."""
        audio_stream = rtc.AudioStream(track)
        vad_stream = vad.stream()
        stt_stream = stt.stream()

        transcript_parts: list[str] = []
        speech_started_at: Optional[datetime] = None
        stt_final_event = asyncio.Event()

        async def forward_audio() -> None:
            async for frame_event in audio_stream:
                vad_stream.push_frame(frame_event.frame)
                stt_stream.push_frame(frame_event.frame)

        async def handle_vad() -> None:
            nonlocal speech_started_at
            async for vad_event in vad_stream:
                if vad_event.type == agents_vad.VADEventType.START_OF_SPEECH:
                    candidate_speaking_event.set()
                    stt_final_event.clear()
                    if is_speaking_event.is_set():
                        barge_in_event.set()
                    if speech_started_at is None:
                        speech_started_at = datetime.now(timezone.utc)
                elif vad_event.type == agents_vad.VADEventType.END_OF_SPEECH:
                    candidate_speaking_event.clear()
                    # Wait for STT final transcript event (with timeout) instead of blind sleep
                    if not transcript_parts:
                        try:
                            await asyncio.wait_for(stt_final_event.wait(), timeout=2.0)
                        except asyncio.TimeoutError:
                            pass
                    combined = " ".join(transcript_parts).strip()
                    transcript_parts.clear()
                    ended_at = datetime.now(timezone.utc)
                    started_at = speech_started_at or ended_at
                    speech_started_at = None
                    if combined:
                        await utterance_queue.put((combined, started_at, ended_at))

        async def handle_stt() -> None:
            async for stt_event in stt_stream:
                if stt_event.type == agents_stt.SpeechEventType.FINAL_TRANSCRIPT:
                    alt = stt_event.alternatives[0] if stt_event.alternatives else None
                    if alt and alt.text.strip():
                        transcript_parts.append(alt.text.strip())
                        stt_final_event.set()

        await asyncio.gather(forward_audio(), handle_vad(), handle_stt())

    @ctx.room.on("track_subscribed")
    def on_track_subscribed(
        track: rtc.Track,
        _publication: rtc.RemoteTrackPublication,
        participant: rtc.RemoteParticipant,
    ) -> None:
        if track.kind == rtc.TrackKind.KIND_AUDIO and not participant.identity.startswith("agent"):
            log_event("candidate_audio_subscribed", interview_id=interview_id, participant=participant.identity)
            asyncio.create_task(process_remote_audio_track(track))

    async def play_cached_filler() -> None:
        if not cached_filler_frames:
            return
        for frame in cached_filler_frames:
            if barge_in_event.is_set():
                break
            await audio_source.capture_frame(frame)

    async def speak(text: str, question_id: Optional[str] = None) -> None:
        started_at = datetime.now(timezone.utc)
        barge_in_event.clear()
        is_speaking_event.set()
        await publish_caption(ctx.room, "AI", text)

        t0 = time.monotonic()
        first_frame_logged = False

        try:
            async for chunk in tts.synthesize(text):
                if barge_in_event.is_set():
                    log_event("agent_barge_in_interrupted", interview_id=interview_id)
                    break
                if not first_frame_logged:
                    tts_ms = round((time.monotonic() - t0) * 1000)
                    log_event("tts_first_audio", interview_id=interview_id, tts_first_audio_ms=tts_ms)
                    first_frame_logged = True
                await audio_source.capture_frame(chunk.frame)
        finally:
            is_speaking_event.clear()
            ended_at = datetime.now(timezone.utc)
            await brain.save_transcript_turn(
                interview_id=interview_id,
                speaker="AI",
                text=text,
                started_at=started_at,
                ended_at=ended_at,
                question_id=question_id,
            )

    async def collect_full_turn(
        silence_timeout_s: float,
        pause_window_s: float,
    ) -> Optional[tuple[str, datetime, datetime]]:
        """
        Waits for candidate speech, then buffers mid-answer pauses up to pause_window_s
        so thinking pauses do not prematurely submit half an answer.
        """
        first_chunk = await asyncio.wait_for(utterance_queue.get(), timeout=silence_timeout_s)
        parts = [first_chunk[0]]
        turn_start = first_chunk[1]
        turn_end = first_chunk[2]

        while True:
            try:
                next_chunk = await asyncio.wait_for(utterance_queue.get(), timeout=pause_window_s)
                parts.append(next_chunk[0])
                turn_end = next_chunk[2]
            except asyncio.TimeoutError:
                if candidate_speaking_event.is_set():
                    # Candidate started speaking again right as pause window expired; wait for them to finish
                    continue
                break

        combined = " ".join(parts).strip()
        return (combined, turn_start, turn_end) if combined else None

    try:
        # 1. GREETING state
        await speak(
            "Hello! Welcome to your technical interview. I will ask you a series of questions, "
            "and you can answer naturally or type your response at any time. Let's get started."
        )

        # 2. Server-driven interview loop
        while True:
            try:
                q_resp = await brain.next_question(interview_id)
            except Exception as exc:
                log_event("next_question_error", interview_id=interview_id, error=str(exc))
                await speak(
                    "I hit a brief connection issue loading the next question. Please check the screen or refresh."
                )
                break

            if q_resp.get("isCompleted") or not q_resp.get("question"):
                await speak(
                    "Thank you for your time today. Your interview is now complete and your responses "
                    "have been submitted for review."
                )
                await brain.complete_interview(interview_id)
                break

            question = q_resp["question"]
            question_id = question["id"]
            question_type = question.get("type", "TECHNICAL")
            is_coding = question_type == "CODING"
            pause_window_s = 3.5 if question_type in ("TECHNICAL", "SYSTEM_DESIGN") else 2.5

            # Drain stale utterances BEFORE asking the question so barge-in answers are preserved
            while not utterance_queue.empty():
                utterance_queue.get_nowait()

            # ASK_QUESTION state
            await speak(question["content"], question_id=question_id)

            if is_coding:
                # Single-owner rule for CODING: browser UI owns code + Judge0 submission.
                while True:
                    await asyncio.sleep(4.0)
                    try:
                        latest = await brain.next_question(interview_id)
                    except Exception:
                        continue
                    if latest.get("isCompleted") or (
                        latest.get("question") and latest["question"]["id"] != question_id
                    ):
                        break
                continue

            follow_up_count = 0
            clarification_count = 0
            active_follow_up_prompt: Optional[str] = None
            active_follow_up_target: Optional[str] = None

            while True:
                silence_timeout = 15.0
                try:
                    collected = await collect_full_turn(silence_timeout, pause_window_s)
                    if not collected:
                        continue
                    captured_text, turn_start, turn_end = collected
                except asyncio.TimeoutError:
                    # Check if candidate submitted via typed fallback in browser
                    try:
                        latest = await brain.next_question(interview_id)
                        if latest.get("isCompleted") or (
                            latest.get("question") and latest["question"]["id"] != question_id
                        ):
                            break
                    except Exception:
                        pass

                    await brain.log_activity(
                        interview_id=interview_id,
                        event_type="LONG_SILENCE",
                        description=f"Extended silence ({int(silence_timeout)}s) on question {question_id}",
                        metadata={"questionId": question_id, "durationSeconds": int(silence_timeout)},
                    )
                    continue

                await publish_caption(ctx.room, "CANDIDATE", captured_text)
                await brain.save_transcript_turn(
                    interview_id=interview_id,
                    speaker="CANDIDATE",
                    text=captured_text,
                    started_at=turn_start,
                    ended_at=turn_end,
                    question_id=question_id,
                )

                # Check utterance intent (ANSWER vs. CLARIFICATION vs. REPEAT) before grading
                try:
                    intent_resp = await brain.classify_intent(
                        interview_id,
                        question_id,
                        captured_text,
                        clarification_count=clarification_count,
                    )
                    intent = intent_resp.get("intent", "ANSWER")
                    if intent == "CLARIFICATION":
                        clarification_count += 1
                    if intent in ("REPEAT", "CLARIFICATION") and intent_resp.get("reply"):
                        await speak(intent_resp["reply"], question_id=question_id)
                        continue
                except Exception as exc:
                    log_event("intent_check_failed", interview_id=interview_id, error=str(exc))

                # Start Brain evaluation concurrently while playing pre-cached filler audio
                t_eval_start = time.monotonic()
                eval_task = asyncio.create_task(
                    brain.submit_answer(
                        interview_id=interview_id,
                        question_id=question_id,
                        content=captured_text,
                        duration_ms=max(1, int((turn_end - turn_start).total_seconds() * 1000)),
                        is_follow_up=follow_up_count > 0,
                        follow_up_prompt=active_follow_up_prompt,
                        follow_up_target=active_follow_up_target,
                    )
                )
                await play_cached_filler()

                try:
                    eval_resp = await eval_task
                except httpx.HTTPStatusError as exc:
                    status_code = exc.response.status_code
                    log_event(
                        "submit_answer_http_error",
                        interview_id=interview_id,
                        question_id=question_id,
                        status_code=status_code,
                    )
                    if status_code == 408:
                        await speak("The assessment time limit has been reached. Your responses have been submitted.")
                        return
                    if status_code == 409:
                        # Already submitted (e.g. via browser typed fallback); advance cleanly
                        break
                    await speak(
                        "I ran into a brief connection issue saving your answer. Please feel free to type it in the editor or continue."
                    )
                    break
                except Exception as exc:
                    log_event("submit_answer_error", interview_id=interview_id, error=str(exc))
                    await speak(
                        "I ran into a brief connection issue saving your answer. Please feel free to type it in the editor or continue."
                    )
                    break

                eval_ms = round((time.monotonic() - t_eval_start) * 1000)
                log_event(
                    "turn_evaluated",
                    interview_id=interview_id,
                    question_id=question_id,
                    brain_eval_ms=eval_ms,
                    state=eval_resp.get("state"),
                )

                evaluation = eval_resp.get("evaluation") or {}
                if evaluation.get("shouldFollowUp") and follow_up_count < 2:
                    follow_up_count += 1
                    active_follow_up_prompt = evaluation.get("followUpQuestion")
                    active_follow_up_target = evaluation.get("followUpTarget")
                    if active_follow_up_prompt:
                        await speak(active_follow_up_prompt, question_id=question_id)
                        continue

                break

    finally:
        await brain.close()
        log_event("agent_disconnected", room=ctx.room.name, interview_id=interview_id)


if __name__ == "__main__":
    cli.run_app(
        WorkerOptions(
            entrypoint_fnc=entrypoint,
            agent_name=os.environ.get("LIVEKIT_AGENT_NAME", "ai-interviewer-agent"),
        )
    )
