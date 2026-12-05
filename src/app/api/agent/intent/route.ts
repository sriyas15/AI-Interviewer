import { NextResponse } from "next/server";
import {
  verifyAgentSecret,
  classifyAndHandleUtteranceIntent,
} from "@/lib/interview-brain";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  if (!verifyAgentSecret(req)) {
    return NextResponse.json({ error: "Forbidden: Invalid agent secret" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  const { interviewId, questionId, utterance, clarificationCount } = body || {};

  if (!interviewId || !questionId || typeof utterance !== "string") {
    return NextResponse.json(
      { error: "Missing required fields: interviewId, questionId, utterance" },
      { status: 400 }
    );
  }

  const limiter = await rateLimit(`agent:intent:${interviewId}`, {
    limit: 180,
    windowMs: 60000,
  });
  if (!limiter.success) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const result = await classifyAndHandleUtteranceIntent({
    interviewId,
    questionId,
    utterance,
    clarificationCount: typeof clarificationCount === "number" ? clarificationCount : 0,
  });

  if (!result.success) {
    return NextResponse.json({ error: result.error || "Question not found" }, { status: 404 });
  }

  return NextResponse.json(result);
}
