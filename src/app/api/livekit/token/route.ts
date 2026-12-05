import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import {
  createLiveKitToken,
  dispatchInterviewAgent,
  getLiveKitConfig,
} from "@/lib/livekit";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    const limiter = await rateLimit(`livekit:${session.user.id}:${ip}`, {
      limit: 20,
      windowMs: 60000,
    });
    if (!limiter.success) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Please wait a moment." },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => null);
    const interviewId = body?.interviewId;
    if (!interviewId || typeof interviewId !== "string") {
      return NextResponse.json({ error: "Invalid interview ID" }, { status: 400 });
    }

    const interview = await db.interview.findUnique({
      where: { id: interviewId },
      select: {
        id: true,
        userId: true,
        status: true,
        livekitRoom: true,
      },
    });

    if (!interview) {
      return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    }

    if (interview.userId !== session.user.id && session.user.role !== "ADMIN") {
      return NextResponse.json(
        { error: "Forbidden: Not your interview session" },
        { status: 403 }
      );
    }

    if (interview.status === "COMPLETED" || interview.status === "CANCELLED") {
      return NextResponse.json(
        { error: "Interview session is already closed" },
        { status: 409 }
      );
    }

    const { publicUrl } = getLiveKitConfig();
    const roomName = interview.livekitRoom || `interview-${interview.id}`;

    if (!interview.livekitRoom) {
      await db.interview.update({
        where: { id: interview.id },
        data: { livekitRoom: roomName },
      });
    }

    const participantIdentity = `candidate-${session.user.id}`;
    const participantName = session.user.name || "Candidate";

    const token = await createLiveKitToken({
      roomName,
      participantIdentity,
      participantName,
      isAiAgent: false,
    });

    const agentDispatched = await dispatchInterviewAgent(roomName, interview.id);

    return NextResponse.json({
      success: true,
      token,
      url: publicUrl,
      roomName,
      agentDispatched,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to issue token";
    const status = message.includes("LiveKit configuration missing") ? 503 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
