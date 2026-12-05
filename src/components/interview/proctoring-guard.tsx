"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import { ShieldCheck, ShieldAlert, AlertTriangle, Maximize, Minimize } from "lucide-react";
import { logActivityEvent } from "@/actions/interview";

interface ProctoringPolicy {
  tabSwitchLimit?: number;
  blockPaste?: boolean;
  fullscreenRequired?: boolean;
}

interface ProctoringGuardProps {
  interviewId: string;
  onSecurityWarning?: (warning: string) => void;
  policy?: ProctoringPolicy | null;
  sharedVideoStream?: MediaStream | null;
}

export function ProctoringGuard({
  interviewId,
  onSecurityWarning,
  policy,
  sharedVideoStream,
}: ProctoringGuardProps) {
  const [warningMessage, setWarningMessage] = useState<string | null>(null);
  const [incidentCount, setIncidentCount] = useState<number>(0);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastEventTimeRef = useRef<Record<string, number>>({});

  // Auto-request fullscreen if policy requires it (Item 7)
  useEffect(() => {
    if (policy?.fullscreenRequired && !document.fullscreenElement) {
      const enterFs = async () => {
        try {
          if (document.documentElement.requestFullscreen) {
            await document.documentElement.requestFullscreen();
            setIsFullscreen(true);
          }
        } catch {
          // User interaction required on some browsers
        }
      };
      enterFs();
    }
  }, [policy?.fullscreenRequired]);

  // Throttled logging helper: prevents event spamming (C6)
  const throttledLog = useCallback(
    (type: any, description: string, throttleMs: number = 3500) => {
      const now = Date.now();
      const last = lastEventTimeRef.current[type] || 0;
      if (now - last < throttleMs) {
        return false; // throttled
      }
      lastEventTimeRef.current[type] = now;
      logActivityEvent({
        interviewId,
        type,
        description,
      });
      return true;
    },
    [interviewId]
  );

  const triggerWarning = useCallback(
    (msg: string) => {
      setWarningMessage(msg);
      setIncidentCount((prev) => prev + 1);
      if (onSecurityWarning) onSecurityWarning(msg);

      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      timeoutRef.current = setTimeout(() => {
        setWarningMessage(null);
      }, 4500);
    },
    [onSecurityWarning]
  );

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
        setIsFullscreen(true);
      } else {
        await document.exitFullscreen();
        setIsFullscreen(false);
      }
    } catch (err) {
      console.warn("Fullscreen request failed:", err);
    }
  };

  useEffect(() => {
    // 1. Tab Switch / Visibility Change
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        const nextCount = incidentCount + 1;
        const limit = policy?.tabSwitchLimit;
        if (throttledLog("TAB_SWITCH", `Candidate switched away from interview browser tab (incident #${nextCount}).`)) {
          if (limit && nextCount >= limit) {
            triggerWarning(`Security alert: Tab switch limit (${limit}) exceeded. Activity flagged for recruiter.`);
          } else {
            triggerWarning(`Tab switch detected (${nextCount}${limit ? `/${limit}` : ""}). Your activity is logged for recruiter audit.`);
          }
        }
      }
    };

    // 2. Window Blur (e.g. clicking off screen)
    const handleBlur = () => {
      throttledLog("WINDOW_BLUR", "Browser window lost focus.");
    };

    // 3. Fullscreen Change
    const handleFullscreenChange = () => {
      const isFull = !!document.fullscreenElement;
      setIsFullscreen(isFull);
      if (!isFull) {
        if (throttledLog("FULLSCREEN_EXIT", "Candidate exited fullscreen assessment mode.")) {
          triggerWarning("You exited fullscreen mode. Please return to fullscreen view.");
        }
      }
    };

    // 4. Catch Paste and Copy (C6 / Policy Enforcement)
    const handlePaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData("text") || "";
      if (policy?.blockPaste) {
        e.preventDefault();
        throttledLog("PASTE", `Candidate attempt to paste ${text.length} characters was BLOCKED by proctoring policy.`);
        triggerWarning("Paste blocked: External clipboard pasting is prohibited by the recruiter's assessment policy.");
        return;
      }
      if (text.length > 25) {
        if (
          throttledLog(
            "PASTE",
            `Candidate pasted ${text.length} characters into answer/code editor.`
          )
        ) {
          triggerWarning(
            `Paste detected (${text.length} chars). External pasting is monitored and logged.`
          );
        }
      }
    };

    const handleCopy = (e: ClipboardEvent) => {
      // Check if user is inside an editable input or textarea (e.g. editing their own code/answer)
      const activeEl = document.activeElement;
      const isInput =
        activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement;

      const selected = window.getSelection()?.toString() || "";
      if (!isInput && selected.length > 0) {
        // Intercept and block copying of question prompts, instructions, or exam material
        e.preventDefault();
        if (e.clipboardData) {
          e.clipboardData.setData("text/plain", "");
        }
        throttledLog(
          "COPY",
          `Candidate attempt to copy interview question text (${selected.length} characters) was BLOCKED.`
        );
        triggerWarning(
          "Copying interview questions and exam prompts is prohibited by proctoring security."
        );
        return;
      }

      if (selected.length > 20) {
        throttledLog("COPY", `Candidate copied ${selected.length} characters from interview.`);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    window.addEventListener("paste", handlePaste);
    window.addEventListener("copy", handleCopy);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
      window.removeEventListener("paste", handlePaste);
      window.removeEventListener("copy", handleCopy);
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [throttledLog, triggerWarning]);

  // 6. Cross-Browser MediaPipe Video Face & Attention Checks (Assessment Mode Only)
  useEffect(() => {
    if (!policy) return; // Disabled in PRACTICE mode

    let cancelled = false;
    let ownedStream: MediaStream | null = null;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let noFaceSince: number | null = null;
    let lookAwaySince: number | null = null;
    let mediapipeDetector: {
      detectForVideo: (
        videoFrame: HTMLVideoElement,
        timestampMs: number
      ) => { detections: Array<{ boundingBox?: { originX: number; width: number } }> };
      close: () => void;
    } | null = null;

    const startFaceMonitor = async () => {
      try {
        // Reuse LiveKit's camera stream when available to avoid opening a duplicate camera
        let activeStream = sharedVideoStream || null;
        if (!activeStream && navigator.mediaDevices?.getUserMedia) {
          ownedStream = await navigator.mediaDevices.getUserMedia({
            video: { width: 320, height: 240, facingMode: "user" },
          });
          activeStream = ownedStream;
        }
        if (!activeStream || cancelled) {
          ownedStream?.getTracks().forEach((t) => t.stop());
          return;
        }

        // Prefer MediaPipe Tasks Vision (works across Chrome, Edge, Firefox, Safari)
        let nativeDetector: {
          detect: (source: HTMLVideoElement) => Promise<Array<{ boundingBox: DOMRectReadOnly }>>;
        } | null = null;

        try {
          const vision = await import("@mediapipe/tasks-vision");
          let wasmPath = process.env.NEXT_PUBLIC_MEDIAPIPE_WASM_URL || "/mediapipe/wasm";
          let modelPath =
            process.env.NEXT_PUBLIC_MEDIAPIPE_MODEL_URL ||
            "/mediapipe/models/blaze_face_short_range.tflite";

          // Probe local assets first for offline/privacy-preserving hosting; fall back to CDN if absent
          const localCheck = await fetch(modelPath, { method: "HEAD" }).catch(() => null);
          if (!localCheck?.ok) {
            wasmPath = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
            modelPath =
              "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";
          }

          const fileset = await vision.FilesetResolver.forVisionTasks(wasmPath);
          mediapipeDetector = await vision.FaceDetector.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: modelPath },
            runningMode: "VIDEO",
          });
        } catch {
          // Fallback to experimental browser Shape Detection API if MediaPipe WASM is unreachable
          const FaceDetectorCtor = (
            window as unknown as {
              FaceDetector?: new (opts?: { fastMode?: boolean; maxDetectedFaces?: number }) => {
                detect: (source: HTMLVideoElement) => Promise<Array<{ boundingBox: DOMRectReadOnly }>>;
              };
            }
          ).FaceDetector;
          if (FaceDetectorCtor) {
            nativeDetector = new FaceDetectorCtor({ fastMode: true, maxDetectedFaces: 3 });
          }
        }

        if (!mediapipeDetector && !nativeDetector) {
          ownedStream?.getTracks().forEach((t) => t.stop());
          return;
        }

        const video = document.createElement("video");
        video.srcObject = activeStream;
        video.muted = true;
        video.playsInline = true;
        await video.play().catch(() => {});

        intervalId = setInterval(async () => {
          if (cancelled || video.readyState < 2) return;
          try {
            const now = Date.now();
            let faceBoxes: Array<{ x: number; width: number }> = [];

            if (mediapipeDetector) {
              const result = mediapipeDetector.detectForVideo(video, performance.now());
              faceBoxes = (result.detections || []).map((d) => ({
                x: d.boundingBox?.originX ?? 0,
                width: d.boundingBox?.width ?? 0,
              }));
            } else if (nativeDetector) {
              const faces = await nativeDetector.detect(video);
              faceBoxes = faces.map((f) => ({
                x: f.boundingBox.x,
                width: f.boundingBox.width,
              }));
            }

            if (faceBoxes.length === 0) {
              lookAwaySince = null;
              if (!noFaceSince) noFaceSince = now;
              if (now - noFaceSince >= 4000) {
                throttledLog(
                  "FACE_MISSING",
                  `No face detected in frame for ${Math.round((now - noFaceSince) / 1000)}s.`,
                  10000
                );
              }
            } else {
              noFaceSince = null;
              if (faceBoxes.length > 1) {
                if (
                  throttledLog(
                    "MULTIPLE_FACES",
                    `Multiple faces (${faceBoxes.length}) detected in camera frame.`,
                    10000
                  )
                ) {
                  triggerWarning("Multiple faces detected in frame. Please ensure you are alone.");
                }
              }

              const box = faceBoxes[0];
              const centerX = (box.x + box.width / 2) / (video.videoWidth || 320);
              if (centerX < 0.2 || centerX > 0.8) {
                if (!lookAwaySince) lookAwaySince = now;
                if (now - lookAwaySince >= 4000) {
                  throttledLog(
                    "LOOK_AWAY",
                    `Candidate looking away from screen for ${Math.round((now - lookAwaySince) / 1000)}s.`,
                    12000
                  );
                }
              } else {
                lookAwaySince = null;
              }
            }
          } catch {
            // Ignore transient detection frame errors
          }
        }, 2000);
      } catch {
        // Camera permission denied or unavailable; never block candidate
      }
    };

    startFaceMonitor();

    return () => {
      cancelled = true;
      if (intervalId) clearInterval(intervalId);
      mediapipeDetector?.close();
      if (ownedStream) ownedStream.getTracks().forEach((t) => t.stop());
    };
  }, [policy, sharedVideoStream, throttledLog, triggerWarning]);

  return (
    <div className="flex items-center gap-2">
      {/* Fullscreen Toggle Button (C6) */}
      <button
        type="button"
        onClick={toggleFullscreen}
        className="btn btn-ghost btn-sm text-[11px] px-2 py-1 flex items-center gap-1 text-[var(--text-secondary)] border border-[var(--surface-border)] rounded-md"
        title={isFullscreen ? "Exit Fullscreen" : "Enter Fullscreen Mode"}
      >
        {isFullscreen ? <Minimize size={13} /> : <Maximize size={13} />}
        <span className="hidden sm:inline">{isFullscreen ? "Exit Fullscreen" : "Fullscreen"}</span>
      </button>

      {/* Discreet Proctoring Indicator */}
      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-[var(--bg-tertiary)] text-[var(--text-secondary)] border border-[var(--surface-border)]">
        {incidentCount === 0 ? (
          <>
            <ShieldCheck size={13} className="text-[var(--color-success)]" />
            <span>Proctoring Active</span>
          </>
        ) : (
          <>
            <ShieldAlert size={13} className="text-[var(--color-warning)]" />
            <span className="text-[var(--color-warning)]">
              {incidentCount} Flag{incidentCount > 1 ? "s" : ""}
            </span>
          </>
        )}
      </div>

      {/* Floating Alert Toast when incident happens */}
      {warningMessage && (
        <div
          className="fixed top-5 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2.5 px-4 py-2.5 rounded-xl text-white text-xs font-semibold shadow-2xl animate-shake"
          style={{
            backgroundColor: "rgba(239, 68, 68, 0.95)",
            backdropFilter: "blur(8px)",
            border: "1px solid rgba(255, 255, 255, 0.2)",
          }}
        >
          <AlertTriangle size={16} />
          <span>{warningMessage}</span>
          <button
            type="button"
            onClick={() => setWarningMessage(null)}
            className="ml-2 opacity-80 hover:opacity-100 text-[11px] underline"
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
