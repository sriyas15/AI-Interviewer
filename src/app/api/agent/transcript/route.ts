import { NextResponse } from "next/server";
import { verifyAgentSecret, recordTranscriptTurn } from "@/lib/interview-brain";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  if (!verifyAgentSecret(req)) {
    return NextResponse.json({ error: "Forbidden: Invalid agent secret" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  const { interviewId, speaker, text, startedAt, endedAt, questionId } = body || {};

  if (
    !interviewId ||
    (speaker !== "AI" && speaker !== "CANDIDATE") ||
    typeof text !== "string" ||
    !text.trim()
  ) {
    return NextResponse.json(
      { error: "Invalid transcript turn payload" },
      { status: 400 }
    );
  }

  const limiter = await rateLimit(`agent:transcript:${interviewId}`, {
    limit: 300,
    windowMs: 60000,
  });
  if (!limiter.success) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const turn = await recordTranscriptTurn({
    interviewId,
    speaker,
    text,
    startedAt: startedAt ? new Date(startedAt) : new Date(),
    endedAt: endedAt ? new Date(endedAt) : new Date(),
    questionId: questionId || null,
  });

  return NextResponse.json({ success: true, turn });
}
