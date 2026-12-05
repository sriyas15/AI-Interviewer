import { NextResponse } from "next/server";
import {
  verifyAgentSecret,
  fetchNextQuestionForInterview,
} from "@/lib/interview-brain";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  if (!verifyAgentSecret(req)) {
    return NextResponse.json({ error: "Forbidden: Invalid agent secret" }, { status: 403 });
  }

  const limiter = await rateLimit("agent:next-question", { limit: 120, windowMs: 60000 });
  if (!limiter.success) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const interviewId = body?.interviewId;
  if (!interviewId || typeof interviewId !== "string") {
    return NextResponse.json({ error: "Missing interviewId" }, { status: 400 });
  }

  const result = await fetchNextQuestionForInterview(interviewId);
  if (!result.success) {
    return NextResponse.json(
      { error: result.error },
      { status: result.status || 500 }
    );
  }

  // Optional SSE stream so the Python TTS pipeline can begin at the first sentence
  const wantsStream =
    body?.stream === true ||
    (req.headers.get("accept") || "").includes("text/event-stream");

  if (wantsStream && result.question?.content) {
    const encoder = new TextEncoder();
    const sentences = result.question.content
      .split(/(?<=[.!?])\s+/)
      .filter(Boolean);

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

  return NextResponse.json(result);
}
