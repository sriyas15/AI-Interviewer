"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import {
  Room,
  RoomEvent,
  RemoteTrackPublication,
  RemoteTrack,
  Track,
} from "livekit-client";
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  Volume2,
  Wifi,
  WifiOff,
  Loader2,
} from "lucide-react";

interface LiveKitAudioSessionProps {
  interviewId: string;
  enableVideo?: boolean;
  onInterviewerSpeakingChange?: (isSpeaking: boolean) => void;
  onCandidateSpeakingChange?: (isSpeaking: boolean) => void;
  onCaptionReceived?: (caption: { speaker: "AI" | "CANDIDATE"; text: string }) => void;
  onLocalVideoStreamReady?: (stream: MediaStream | null) => void;
}

export function LiveKitAudioSession({
  interviewId,
  enableVideo = true,
  onInterviewerSpeakingChange,
  onCandidateSpeakingChange,
  onCaptionReceived,
  onLocalVideoStreamReady,
}: LiveKitAudioSessionProps) {
  const roomRef = useRef<Room | null>(null);
  const audioContainerRef = useRef<HTMLDivElement | null>(null);

  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isCameraOn, setIsCameraOn] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);

  const connectToRoom = useCallback(async () => {
    // Prevent duplicate connections if already active
    if (roomRef.current) {
      await roomRef.current.disconnect();
      roomRef.current = null;
    }

    try {
      setIsConnecting(true);
      setError(null);

      // 1. Request short-lived participant token via POST
      const res = await fetch("/api/livekit/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ interviewId }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Server returned ${res.status}`);
      }

      const { token, url } = await res.json();
      if (!token || !url) {
        throw new Error("Missing LiveKit connection parameters");
      }

      // 2. Initialize LiveKit WebRTC client room
      const lkRoom = new Room({
        adaptiveStream: true,
        dynacast: true,
      });
      roomRef.current = lkRoom;

      // Handle remote audio subscription (AI interviewer voice output)
      lkRoom.on(
        RoomEvent.TrackSubscribed,
        (track: RemoteTrack, _pub: RemoteTrackPublication) => {
          if (track.kind === Track.Kind.Audio) {
            const audioElement = track.attach();
            if (audioContainerRef.current) {
              audioContainerRef.current.appendChild(audioElement);
            }
          }
        }
      );

      lkRoom.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        track.detach().forEach((el) => el.remove());
      });

      // Handle active speakers (for interruption and voice indicators)
      lkRoom.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        const isCandidateSpeaking = speakers.some((s) => s.isLocal);
        const isInterviewerSpeaking = speakers.some((s) => !s.isLocal);

        setIsSpeaking(isCandidateSpeaking);
        onCandidateSpeakingChange?.(isCandidateSpeaking);
        onInterviewerSpeakingChange?.(isInterviewerSpeaking);
      });

      // Receive live captions / agent state updates over LiveKit DataChannel
      lkRoom.on(RoomEvent.DataReceived, (payload: Uint8Array) => {
        try {
          const decoded = new TextDecoder().decode(payload);
          const msg = JSON.parse(decoded);
          if (msg?.type === "caption" && typeof msg.text === "string") {
            onCaptionReceived?.({
              speaker: msg.speaker === "AI" ? "AI" : "CANDIDATE",
              text: msg.text,
            });
          }
        } catch {
          // Ignore non-JSON data packets
        }
      });

      lkRoom.on(RoomEvent.Disconnected, () => {
        setIsConnected(false);
        setIsCameraOn(false);
      });

      // 3. Connect to the room
      await lkRoom.connect(url, token);

      // 4. Enable microphone (and optional camera) publication
      await lkRoom.localParticipant.setMicrophoneEnabled(true);
      if (enableVideo) {
        try {
          const camPub = await lkRoom.localParticipant.setCameraEnabled(true);
          setIsCameraOn(true);
          const mediaTrack = camPub?.track?.mediaStreamTrack;
          if (mediaTrack && onLocalVideoStreamReady) {
            onLocalVideoStreamReady(new MediaStream([mediaTrack]));
          }
        } catch {
          // Camera is optional; continue audio-only if unavailable or denied
          setIsCameraOn(false);
          onLocalVideoStreamReady?.(null);
        }
      }

      setIsConnected(true);
      setIsConnecting(false);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Voice connection unavailable";
      console.warn("LiveKit connection notice:", message);
      setError("WebRTC Voice Agent is operating in offline mode.");
      setIsConnecting(false);
    }
  }, [
    interviewId,
    enableVideo,
    onCandidateSpeakingChange,
    onInterviewerSpeakingChange,
    onCaptionReceived,
    onLocalVideoStreamReady,
  ]);

  useEffect(() => {
    connectToRoom();

    return () => {
      if (roomRef.current) {
        roomRef.current.disconnect();
        roomRef.current = null;
      }
    };
  }, [connectToRoom]);

  const toggleMute = async () => {
    const activeRoom = roomRef.current;
    if (!activeRoom) return;
    const nextMute = !isMuted;
    await activeRoom.localParticipant.setMicrophoneEnabled(!nextMute);
    setIsMuted(nextMute);
  };

  const toggleCamera = async () => {
    const activeRoom = roomRef.current;
    if (!activeRoom) return;
    const nextCamera = !isCameraOn;
    try {
      await activeRoom.localParticipant.setCameraEnabled(nextCamera);
      setIsCameraOn(nextCamera);
    } catch {
      setIsCameraOn(false);
    }
  };

  return (
    <div className="flex items-center gap-2 p-1.5 rounded-lg border border-[var(--surface-border)] bg-[var(--bg-secondary)] text-xs">
      <div ref={audioContainerRef} className="hidden" />

      {isConnecting ? (
        <span className="flex items-center gap-1.5 text-[var(--text-tertiary)] px-2">
          <Loader2 size={13} className="animate-spin text-[var(--color-primary)]" />
          <span>Connecting voice...</span>
        </span>
      ) : isConnected ? (
        <>
          <span className="flex items-center gap-1.5 text-[var(--color-success)] px-1.5 font-medium">
            <Wifi size={13} />
            <span>HD Voice Connected</span>
          </span>

          {isSpeaking && (
            <span className="flex items-center gap-1 text-[var(--color-primary)] font-semibold animate-pulse">
              <Volume2 size={13} />
              <span>Speaking</span>
            </span>
          )}

          <button
            type="button"
            onClick={toggleMute}
            className={`btn btn-xs flex items-center gap-1 ${
              isMuted ? "btn-danger" : "btn-secondary"
            }`}
            title={isMuted ? "Unmute microphone" : "Mute microphone"}
            aria-label={isMuted ? "Unmute microphone" : "Mute microphone"}
          >
            {isMuted ? <MicOff size={12} /> : <Mic size={12} />}
            <span>{isMuted ? "Muted" : "Mute"}</span>
          </button>

          {enableVideo && (
            <button
              type="button"
              onClick={toggleCamera}
              className={`btn btn-xs flex items-center gap-1 ${
                !isCameraOn ? "btn-secondary" : "btn-ghost"
              }`}
              title={isCameraOn ? "Turn off camera" : "Turn on camera"}
              aria-label={isCameraOn ? "Turn off camera" : "Turn on camera"}
            >
              {isCameraOn ? <Video size={12} /> : <VideoOff size={12} />}
              <span>{isCameraOn ? "Cam On" : "Cam Off"}</span>
            </button>
          )}
        </>
      ) : (
        <span
          className="flex items-center gap-1.5 text-[var(--text-tertiary)] px-2"
          title={error || "Voice fallback active"}
        >
          <WifiOff size={13} />
          <span>Speech Synthesis Fallback</span>
        </span>
      )}
    </div>
  );
}
