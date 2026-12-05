import { NextResponse } from "next/server";
import {
  verifyAgentSecret,
  submitAnswerThroughBrain,
} from "@/lib/interview-brain";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  if (!verifyAgentSecret(req)) {
    return NextResponse.json({ error: "Forbidden: Invalid agent secret" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  const {
    interviewId,
    questionId,
    content,
    code,
    language,
    durationMs,
    isFollowUp,
    followUpPrompt,
    followUpTarget,
  } = body || {};

  if (!interviewId || !questionId || typeof content !== "string") {
    return NextResponse.json(
      { error: "Missing required fields: interviewId, questionId, content" },
      { status: 400 }
    );
  }

  const limiter = await rateLimit(`agent:submit-answer:${interviewId}`, {
    limit: 120,
    windowMs: 60000,
  });
  if (!limiter.success) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const result = await submitAnswerThroughBrain({
    interviewId,
    questionId,
    content,
    code,
    language,
    durationMs,
    isFollowUp: Boolean(isFollowUp),
    followUpPrompt,
    followUpTarget,
  });

  if (!result.success) {
    return NextResponse.json(
      { error: result.error, isExpired: "isExpired" in result ? result.isExpired : false },
      { status: result.status || 500 }
    );
  }

  const spokenReply =
    "evaluation" in result && result.evaluation?.shouldFollowUp && result.evaluation.followUpQuestion
      ? result.evaluation.followUpQuestion
      : result.isCompleted
        ? "Thank you for completing all the questions. Your responses have been submitted for review."
        : "Thank you. Let's move on to the next question.";

  return NextResponse.json({
    ...result,
    spokenReply,
  });
}
