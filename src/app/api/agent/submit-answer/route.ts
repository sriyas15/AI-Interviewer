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

  const limiter = await rateLimit("agent:submit-answer", { limit: 120, windowMs: 60000 });
  if (!limiter.success) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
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
    stream: wantsStreamFlag,
  } = body || {};

  if (!interviewId || !questionId || typeof content !== "string") {
    return NextResponse.json(
      { error: "Missing required fields: interviewId, questionId, content" },
      { status: 400 }
    );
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

  const wantsStream =
    wantsStreamFlag === true ||
    (req.headers.get("accept") || "").includes("text/event-stream");

  const spokenReply =
    "evaluation" in result && result.evaluation?.shouldFollowUp && result.evaluation.followUpQuestion
      ? result.evaluation.followUpQuestion
      : result.isCompleted
        ? "Thank you for completing all the questions. Your responses have been submitted for review."
        : "Thank you. Let's move on to the next question.";

  if (wantsStream) {
    const encoder = new TextEncoder();
    const sentences = spokenReply.split(/(?<=[.!?])\s+/).filter(Boolean);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: "meta", payload: result })}\n\n`)
        );
        for (const sentence of sentences) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: "sentence", text: sentence })}\n\n`)
          );
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "done" })}\n\n`));
        controller.close();
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  return NextResponse.json({
    ...result,
    spokenReply,
  });
}
