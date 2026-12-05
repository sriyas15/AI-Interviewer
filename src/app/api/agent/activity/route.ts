import { NextResponse } from "next/server";
import { ActivityType } from "@prisma/client";
import { db } from "@/lib/db";
import { verifyAgentSecret } from "@/lib/interview-brain";
import { rateLimit } from "@/lib/rate-limit";

const ALLOWED_AGENT_ACTIVITY_TYPES: ActivityType[] = [
  ActivityType.LONG_SILENCE,
  ActivityType.FACE_MISSING,
  ActivityType.MULTIPLE_FACES,
  ActivityType.LOOK_AWAY,
];

export async function POST(req: Request) {
  if (!verifyAgentSecret(req)) {
    return NextResponse.json({ error: "Forbidden: Invalid agent secret" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  const { interviewId, type, description, metadata } = body || {};

  if (!interviewId || !ALLOWED_AGENT_ACTIVITY_TYPES.includes(type)) {
    return NextResponse.json({ error: "Invalid activity event payload" }, { status: 400 });
  }

  const limiter = await rateLimit(`agent:activity:${interviewId}`, {
    limit: 120,
    windowMs: 60000,
  });
  if (!limiter.success) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  await db.activityEvent.create({
    data: {
      interviewId,
      type,
      description: description || null,
      metadata: metadata || undefined,
    },
  });

  return NextResponse.json({ success: true });
}
