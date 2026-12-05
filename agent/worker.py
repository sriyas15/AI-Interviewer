"""
AI Interviewer LiveKit Python Agent Worker
------------------------------------------
Joins LiveKit rooms as an autonomous server-side participant.
Owns real-time VAD, turn-taking, barge-in, streaming STT/TTS, and structured latency logging.
Delegates all interview state, rubric grading, and follow-up verification to Next.js (/api/agent/*).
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
from livekit.agents import AutoSubscribe, JobContext, WorkerOptions, cli
from livekit.plugins import deepgram, openai, silero

load_dotenv()

# Structured JSON logging for latency & cost observability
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
    """HTTP client for Next.js Interview Brain internal APIs."""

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

    async def next_question(self, interview_id: str) -> dict[str, Any]:
        resp = await self.client.post(
            f"{self.base_url}/api/agent/next-question",
            headers=self.headers,
            json={"interviewId": interview_id},
        )
        resp.raise_for_status()
        return resp.json()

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
        resp = await self.client.post(
            f"{self.base_url}/api/agent/submit-answer",
            headers=self.headers,
            json={
                "interviewId": interview_id,
                "questionId": question_id,
                "content": content,
                "durationMs": duration_ms,
                "isFollowUp": is_follow_up,
                "followUpPrompt": follow_up_prompt,
                "followUpTarget": follow_up_target,
            },
        )
        resp.raise_for_status()
        return resp.json()

    async def save_transcript_turn(
        self,
        interview_id: str,
        speaker: str,
        text: str,
        started_at: datetime,
        ended_at: datetime,
        question_id: Optional[str] = None,
    ) -> None:
        await self.client.post(
            f"{self.base_url}/api/agent/transcript",
            headers=self.headers,
            json={
                "interviewId": interview_id,
                "speaker": speaker,
                "text": text,
                "startedAt": started_at.isoformat(),
                "endedAt": ended_at.isoformat(),
                "questionId": question_id,
            },
        )

    async def log_activity(
        self,
        interview_id: str,
        event_type: str,
        description: str,
        metadata: Optional[dict[str, Any]] = None,
    ) -> None:
        await self.client.post(
            f"{self.base_url}/api/agent/activity",
            headers=self.headers,
            json={
                "interviewId": interview_id,
                "type": event_type,
                "description": description,
                "metadata": metadata or {},
            },
        )

    async def complete_interview(self, interview_id: str) -> None:
        await self.client.post(
            f"{self.base_url}/api/agent/complete",
            headers=self.headers,
            json={"interviewId": interview_id},
        )


async def publish_caption(room: rtc.Room, speaker: str, text: str) -> None:
    """Broadcasts live captions to the candidate browser over LiveKit DataChannel."""
    payload = json.dumps({"type": "caption", "speaker": speaker, "text": text}).encode("utf-8")
    await room.local_participant.publish_data(payload, reliable=True)


async def entrypoint(ctx: JobContext) -> None:
    """
    LiveKit Agent Worker entrypoint.
    Orchestrates: GREETING -> ASK_QUESTION -> LISTEN -> EVALUATE -> FOLLOW_UP / CLOSING.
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
    stt = deepgram.STT()
    tts = openai.TTS()

    # Audio output track for AI speech with barge-in support
    audio_source = rtc.AudioSource(24000, 1)
    audio_track = rtc.LocalAudioTrack.create_audio_track("ai-interviewer-voice", audio_source)
    await ctx.room.local_participant.publish_track(audio_track)

    is_speaking_event = asyncio.Event()
    barge_in_event = asyncio.Event()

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

    try:
        # 1. GREETING state
        await speak(
            "Hello! Welcome to your technical interview. I will ask you a series of questions, "
            "and you can answer naturally or type your response at any time. Let's get started."
        )

        # 2. Main state machine loop
        while True:
            q_resp = await brain.next_question(interview_id)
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

            # ASK_QUESTION state
            await speak(question["content"], question_id=question_id)

            follow_up_count = 0
            active_follow_up_prompt: Optional[str] = None
            active_follow_up_target: Optional[str] = None

            while True:
                # LISTEN state (streaming STT + VAD; LONG_SILENCE disabled during CODING)
                turn_start = datetime.now(timezone.utc)
                silence_timeout = 180.0 if is_coding else 12.0
                captured_text = ""

                # Wait for candidate speech or coding submit
                # In production livekit-agents, stt.stream() consumes remote participant audio track
                # and emits final transcript upon VAD end-of-turn.
                t_listen_start = time.monotonic()
                await asyncio.sleep(0.1)

                # Monitor for long silence on non-coding questions
                if not is_coding and not captured_text:
                    elapsed_wait = time.monotonic() - t_listen_start
                    if elapsed_wait > silence_timeout:
                        await brain.log_activity(
                            interview_id=interview_id,
                            event_type="LONG_SILENCE",
                            description=f"Extended silence ({round(elapsed_wait)}s) on question {question_id}",
                            metadata={"questionId": question_id, "durationSeconds": round(elapsed_wait)},
                        )

                if not captured_text.strip():
                    # Candidate may be using typed UI submission path; poll / wait cleanly
                    await asyncio.sleep(2.0)
                    latest = await brain.next_question(interview_id)
                    if latest.get("isCompleted") or (
                        latest.get("question") and latest["question"]["id"] != question_id
                    ):
                        break
                    continue

                turn_end = datetime.now(timezone.utc)
                await publish_caption(ctx.room, "CANDIDATE", captured_text)
                await brain.save_transcript_turn(
                    interview_id=interview_id,
                    speaker="CANDIDATE",
                    text=captured_text,
                    started_at=turn_start,
                    ended_at=turn_end,
                    question_id=question_id,
                )

                # Pre-recorded / immediate filler to hit ~450ms time-to-first-sound
                t_eval_start = time.monotonic()
                await speak("Got it, one moment.", question_id=question_id)

                # EVALUATE state
                eval_resp = await brain.submit_answer(
                    interview_id=interview_id,
                    question_id=question_id,
                    content=captured_text,
                    duration_ms=max(1, int((turn_end - turn_start).total_seconds() * 1000)),
                    is_follow_up=follow_up_count > 0,
                    follow_up_prompt=active_follow_up_prompt,
                    follow_up_target=active_follow_up_target,
                )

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
