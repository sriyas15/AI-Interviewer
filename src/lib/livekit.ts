import { AccessToken, AgentDispatchClient, TrackSource } from "livekit-server-sdk";
import { logger } from "./logger";

export interface LiveKitTokenParams {
  roomName: string;
  participantIdentity: string;
  participantName: string;
  isAiAgent?: boolean;
}

export interface LiveKitConfig {
  apiKey: string;
  apiSecret: string;
  wsUrl: string;
  publicUrl: string;
  httpUrl: string;
}

/**
 * Validates and returns LiveKit server credentials.
 * Fails fast when credentials are missing instead of falling back to insecure dev defaults.
 */
export function getLiveKitConfig(): LiveKitConfig {
  const apiKey = process.env.LIVEKIT_API_KEY?.trim();
  const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
  const wsUrl = process.env.LIVEKIT_URL?.trim();
  const publicUrl = process.env.LIVEKIT_PUBLIC_URL?.trim() || wsUrl;

  if (!apiKey || !apiSecret || !wsUrl || !publicUrl) {
    throw new Error(
      "LiveKit configuration missing: LIVEKIT_API_KEY, LIVEKIT_API_SECRET, and LIVEKIT_URL must be set."
    );
  }

  const httpUrl = wsUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");

  return { apiKey, apiSecret, wsUrl, publicUrl, httpUrl };
}

/**
 * Creates a short-lived, scoped LiveKit Access Token for a real-time interview room.
 * Candidate tokens are restricted to microphone, camera, and data channel publishing.
 */
export async function createLiveKitToken(params: LiveKitTokenParams): Promise<string> {
  const { apiKey, apiSecret } = getLiveKitConfig();
  const { roomName, participantIdentity, participantName, isAiAgent = false } = params;

  try {
    const token = new AccessToken(apiKey, apiSecret, {
      identity: participantIdentity,
      name: participantName,
      ttl: "2h",
      metadata: JSON.stringify({
        isAiAgent,
        role: isAiAgent ? "interviewer" : "candidate",
      }),
    });

    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canPublishSources: isAiAgent
        ? [TrackSource.MICROPHONE]
        : [TrackSource.MICROPHONE, TrackSource.CAMERA],
    });

    return await token.toJwt();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    logger.error({ event: "livekit_token_error", error: message });
    throw new Error("Failed to generate LiveKit room access token.");
  }
}

/**
 * Explicitly dispatches the Python AI Interviewer agent worker into the LiveKit room.
 * Non-fatal if the LiveKit server or agent worker is temporarily offline.
 */
export async function dispatchInterviewAgent(
  roomName: string,
  interviewId: string
): Promise<boolean> {
  try {
    const { apiKey, apiSecret, httpUrl } = getLiveKitConfig();
    const agentName = process.env.LIVEKIT_AGENT_NAME || "ai-interviewer-agent";
    const dispatchClient = new AgentDispatchClient(httpUrl, apiKey, apiSecret);

    const existing = await dispatchClient.listDispatch(roomName);
    const alreadyDispatched = existing.some((d) => d.agentName === agentName);
    if (alreadyDispatched) {
      return true;
    }

    await dispatchClient.createDispatch(roomName, agentName, {
      metadata: JSON.stringify({ interviewId, roomName }),
    });

    logger.info({ event: "livekit_agent_dispatched", roomName, interviewId, agentName });
    return true;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    logger.warn({
      event: "livekit_agent_dispatch_skipped",
      roomName,
      interviewId,
      error: message,
    });
    return false;
  }
}
