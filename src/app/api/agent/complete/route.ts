import { NextResponse } from "next/server";
import { verifyAgentSecret, completeInterviewFromAgent } from "@/lib/interview-brain";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  if (!verifyAgentSecret(req)) {
    return NextResponse.json({ error: "Forbidden: Invalid agent secret" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  const interviewId = body?.interviewId;
  if (!interviewId || typeof interviewId !== "string") {
    return NextResponse.json({ error: "Missing interviewId" }, { status: 400 });
  }

  const limiter = await rateLimit(`agent:complete:${interviewId}`, {
    limit: 60,
    windowMs: 60000,
  });
  if (!limiter.success) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const result = await completeInterviewFromAgent(interviewId);
  if (!result.success) {
    return NextResponse.json({ error: result.error }, { status: 404 });
  }

  return NextResponse.json({ success: true });
}
