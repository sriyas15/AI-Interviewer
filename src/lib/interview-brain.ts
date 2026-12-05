import crypto from "crypto";
import { db } from "@/lib/db";
import {
  generateInterviewQuestion,
  evaluateCandidateAnswer,
  callLLM,
  stripMarkdownCodeFences,
} from "@/lib/ai/service";
import {
  calculateHintPenalty,
  computeCodeCorrectnessScore,
} from "@/lib/scoring";
import {
  MAX_FOLLOW_UPS_PER_QUESTION,
  buildCombinedFollowUpTranscript,
} from "@/lib/follow-up";
import { executeCodeOnServer } from "@/lib/judge0";
import { enqueueReportGeneration } from "@/lib/queue";
import { logger } from "@/lib/logger";

export type InterviewBrainState =
  | "GREETING"
  | "ASK_QUESTION"
  | "LISTEN"
  | "EVALUATE"
  | "FOLLOW_UP"
  | "CLOSING";

export type TopicCoverageStatus = "covered" | "weak" | "missing";

export interface FollowUpVerificationResult {
  approved: boolean;
  reason?: string;
  targetTopic?: string;
}

/**
 * Verifies the internal Bearer secret for Python LiveKit agent -> Next.js calls.
 * Uses timing-safe comparison and fails closed if AGENT_INTERNAL_SECRET is unset.
 */
export function verifyAgentSecret(req: Request): boolean {
  const configuredSecret = process.env.AGENT_INTERNAL_SECRET?.trim();
  if (!configuredSecret) {
    return false;
  }

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : req.headers.get("x-agent-secret")?.trim() || "";

  if (!token || token.length !== configuredSecret.length) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(token, "utf-8"),
    Buffer.from(configuredSecret, "utf-8")
  );
}

/**
 * Deterministic pre-speech verifier for structured follow-ups.
 * Ensures follow-ups:
 *  1. Respect the hard cap of 2 per question.
 *  2. Target a topic explicitly marked missing or weak (if coverage map provided).
 *  3. Never leak rubric keywords, scoring instructions, or prompt-injection echoes.
 */
export function verifyFollowUpAntiLeak(params: {
  followUpQuestion?: string | null;
  followUpTarget?: string | null;
  coverage?: Record<string, string> | null;
  expectedTopics: string[];
  existingFollowUpCount: number;
}): FollowUpVerificationResult {
  const {
    followUpQuestion,
    followUpTarget,
    coverage,
    expectedTopics,
    existingFollowUpCount,
  } = params;

  if (existingFollowUpCount >= MAX_FOLLOW_UPS_PER_QUESTION) {
    return { approved: false, reason: "Follow-up cap reached (max 2 per question)." };
  }

  const text = (followUpQuestion || "").trim();
  if (text.length < 8) {
    return { approved: false, reason: "Follow-up question is empty or too short." };
  }

  // Block rubric/grading/system-prompt leaks
  const forbiddenLeakPatterns = [
    /\bexpected\s*topics?\b/i,
    /\brubric\b/i,
    /\bscoring\s*(criteria|weights?|rules?)\b/i,
    /\bthe\s+correct\s+answer\s+is\b/i,
    /\byour\s+score\s+is\b/i,
    /\bsystem\s*prompt\b/i,
    /\bignore\s+previous\s+instructions\b/i,
  ];

  for (const pattern of forbiddenLeakPatterns) {
    if (pattern.test(text)) {
      return { approved: false, reason: `Follow-up matched forbidden leak pattern: ${pattern.source}` };
    }
  }

  // If coverage map is present, ensure at least one missing/weak topic remains
  if (coverage && Object.keys(coverage).length > 0) {
    const gapTopics = Object.entries(coverage)
      .filter(([, status]) => status === "missing" || status === "weak")
      .map(([topic]) => topic);

    if (gapTopics.length === 0) {
      return { approved: false, reason: "All rubric topics are already covered." };
    }

    if (followUpTarget) {
      const normalizedTarget = followUpTarget.toLowerCase().trim();
      const matchedGap = gapTopics.find(
        (t) => t.toLowerCase().trim() === normalizedTarget
      );
      if (!matchedGap) {
        return {
          approved: false,
          reason: `Follow-up target "${followUpTarget}" is not marked missing or weak.`,
        };
      }
      return { approved: true, targetTopic: matchedGap };
    }

    return { approved: true, targetTopic: gapTopics[0] };
  }

  // Fallback target from expectedTopics when coverage map isn't returned by heuristic path
  const fallbackTarget =
    followUpTarget || (expectedTopics.length > 0 ? expectedTopics[0] : undefined);

  return { approved: true, targetTopic: fallbackTarget };
}

/**
 * Shared domain logic to fetch the next unanswered question (or generate one)
 * for an interview session. Used by both browser Server Actions and Python agent routes.
 */
export async function fetchNextQuestionForInterview(interviewId: string) {
  const interview = await db.interview.findUnique({
    where: { id: interviewId },
    include: {
      template: true,
      questions: {
        orderBy: { orderIndex: "asc" },
        include: { response: true },
      },
    },
  });

  if (!interview) {
    return { success: false as const, error: "Interview not found", status: 404 };
  }

  if (interview.status === "COMPLETED") {
    return {
      success: true as const,
      state: "CLOSING" as InterviewBrainState,
      isCompleted: true,
      question: null,
      totalQuestions: interview.questions.length,
    };
  }

  // Check overall assessment deadline
  if (interview.startedAt) {
    const totalMinutes =
      (interview.durationMinutes || 30) + (interview.extraTimeMinutes || 0);
    const deadlineMs =
      new Date(interview.startedAt).getTime() + totalMinutes * 60 * 1000;
    if (Date.now() > deadlineMs) {
      await completeInterviewFromAgent(interview.id);
      return {
        success: true as const,
        state: "CLOSING" as InterviewBrainState,
        isCompleted: true,
        isExpired: true,
        question: null,
        totalQuestions: interview.questions.length,
      };
    }
  }

  const targetCount =
    interview.template?.questionCount ||
    (interview.questions.length > 0 ? interview.questions.length : 5);

  const unanswered = interview.questions.find((q) => !q.response);
  if (unanswered) {
    const rawTestCases = Array.isArray(unanswered.testCases)
      ? (unanswered.testCases as Array<Record<string, unknown>>)
      : [];
    const visibleTestCases = rawTestCases.filter((tc) => !tc.isHidden);
    const revealedHintsCount = Math.min(
      unanswered.hintsRevealed || 0,
      unanswered.hints.length
    );

    return {
      success: true as const,
      state: "ASK_QUESTION" as InterviewBrainState,
      isCompleted: false,
      totalQuestions: targetCount,
      interview: {
        id: interview.id,
        jobRole: interview.jobRole,
        difficulty: interview.difficulty,
        mode: interview.mode,
      },
      question: {
        id: unanswered.id,
        orderIndex: unanswered.orderIndex,
        type: unanswered.type,
        content: unanswered.content,
        context: unanswered.context,
        starterCode: unanswered.starterCode,
        testCases: visibleTestCases,
        hints: unanswered.hints.slice(0, revealedHintsCount),
        hintsCount: unanswered.hints.length,
        hintsRevealed: revealedHintsCount,
      },
    };
  }

  if (interview.questions.length >= targetCount) {
    await completeInterviewFromAgent(interview.id);
    return {
      success: true as const,
      state: "CLOSING" as InterviewBrainState,
      isCompleted: true,
      question: null,
      totalQuestions: targetCount,
    };
  }

  // Generate next question if under targetCount
  const nextOrder = interview.questions.length + 1;
  const generated = await generateInterviewQuestion({
    jobRole: interview.jobRole,
    difficulty: interview.difficulty,
    topics: interview.topics,
    orderIndex: nextOrder,
    previousQuestions: interview.questions.map((q) => ({
      content: q.content,
      response: q.response?.content,
    })),
  });

  const created = await db.question.create({
    data: {
      interviewId: interview.id,
      orderIndex: nextOrder,
      type: generated.type,
      content: generated.content,
      context: generated.context || null,
      expectedTopics: generated.expectedTopics,
      hints: generated.hints || [],
      starterCode: generated.starterCode ?? undefined,
      testCases: generated.testCases ?? undefined,
    },
  });

  const visibleTestCases = Array.isArray(generated.testCases)
    ? generated.testCases.filter((tc) => !tc.isHidden)
    : [];

  return {
    success: true as const,
    state: "ASK_QUESTION" as InterviewBrainState,
    isCompleted: false,
    totalQuestions: targetCount,
    interview: {
      id: interview.id,
      jobRole: interview.jobRole,
      difficulty: interview.difficulty,
      mode: interview.mode,
    },
    question: {
      id: created.id,
      orderIndex: created.orderIndex,
      type: created.type,
      content: created.content,
      context: created.context,
      starterCode: created.starterCode,
      testCases: visibleTestCases,
      hints: [] as string[],
      hintsCount: created.hints.length,
      hintsRevealed: 0,
    },
  };
}

/**
 * Evaluates a candidate's spoken or typed answer through the Interview Brain,
 * runs the pre-speech follow-up verifier, and persists evaluations & follow-ups.
 */
export async function submitAnswerThroughBrain(input: {
  interviewId: string;
  questionId: string;
  content: string;
  code?: string | null;
  language?: string | null;
  durationMs?: number | null;
  isFollowUp?: boolean;
  followUpPrompt?: string | null;
  followUpTarget?: string | null;
}) {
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
  } = input;

  const interview = await db.interview.findUnique({
    where: { id: interviewId },
    include: {
      template: true,
      questions: {
        include: {
          response: {
            include: {
              followUps: true,
            },
          },
        },
      },
    },
  });

  if (!interview) {
    return { success: false as const, error: "Interview not found", status: 404 };
  }

  if (interview.status === "COMPLETED") {
    return {
      success: true as const,
      state: "CLOSING" as InterviewBrainState,
      isCompleted: true,
    };
  }

  // Enforce assessment expiry
  if (interview.startedAt) {
    const totalMinutes =
      (interview.durationMinutes || 30) + (interview.extraTimeMinutes || 0);
    const deadlineMs =
      new Date(interview.startedAt).getTime() + totalMinutes * 60 * 1000;
    if (Date.now() > deadlineMs) {
      await completeInterviewFromAgent(interview.id);
      return {
        success: false as const,
        error: "Assessment time limit expired. Your completed responses have been submitted.",
        isExpired: true,
        status: 408,
      };
    }
  }

  const targetQuestion = interview.questions.find((q) => q.id === questionId);
  if (!targetQuestion) {
    return { success: false as const, error: "Question not found", status: 404 };
  }

  const numHints = Math.min(3, Math.max(0, targetQuestion.hintsRevealed || 0));

  // Follow-up turn handling
  if (targetQuestion.response) {
    const existingFollowUps = targetQuestion.response.followUps.length;
    if (isFollowUp && existingFollowUps < MAX_FOLLOW_UPS_PER_QUESTION) {
      await db.followUp.create({
        data: {
          responseId: targetQuestion.response.id,
          prompt: followUpPrompt || "Follow-up clarification",
          answer: content.trim(),
          targetTopic: followUpTarget || null,
        },
      });

      const combinedResponse = buildCombinedFollowUpTranscript(
        targetQuestion.response.content,
        [
          ...targetQuestion.response.followUps.map((f) => ({
            prompt: f.prompt,
            answer: f.answer,
          })),
          {
            prompt: followUpPrompt || "Follow-up",
            answer: content,
          },
        ]
      );

      const followUpEval = await evaluateCandidateAnswer({
        question: {
          content: targetQuestion.content,
          type: targetQuestion.type,
          expectedTopics: targetQuestion.expectedTopics,
        },
        responseContent: combinedResponse,
        code: code || targetQuestion.response.code,
        jobRole: interview.jobRole,
        difficulty: interview.difficulty,
      });

      const verifier = verifyFollowUpAntiLeak({
        followUpQuestion: followUpEval.followUpQuestion,
        followUpTarget: followUpEval.followUpTarget,
        coverage: followUpEval.coverage,
        expectedTopics: targetQuestion.expectedTopics,
        existingFollowUpCount: existingFollowUps + 1,
      });

      const shouldFollowUp = followUpEval.shouldFollowUp && verifier.approved;
      const { finalScore: fuFinalScore } = calculateHintPenalty(
        followUpEval.score,
        numHints
      );

      await db.evaluation.update({
        where: { responseId: targetQuestion.response.id },
        data: {
          score: fuFinalScore,
          feedback: `${followUpEval.feedback} [Evaluated with follow-up turn ${existingFollowUps + 1}]`,
          strengths: followUpEval.strengths,
          weaknesses: followUpEval.weaknesses,
          followUpAsked: shouldFollowUp,
        },
      });

      if (followUpEval.tokenCount || followUpEval.estimatedCost) {
        await db.interview.update({
          where: { id: interview.id },
          data: {
            tokenCount: { increment: followUpEval.tokenCount || 0 },
            estimatedCost: { increment: followUpEval.estimatedCost || 0 },
          },
        });
      }

      return {
        success: true as const,
        state: (shouldFollowUp ? "FOLLOW_UP" : "ASK_QUESTION") as InterviewBrainState,
        evaluation: {
          ...followUpEval,
          score: fuFinalScore,
          shouldFollowUp,
          followUpQuestion: shouldFollowUp ? followUpEval.followUpQuestion : undefined,
          followUpTarget: shouldFollowUp ? verifier.targetTopic : undefined,
        },
        isCompleted: false,
      };
    }

    return {
      success: false as const,
      error: "An answer has already been submitted for this question.",
      status: 409,
    };
  }

  // Initial answer evaluation
  const evaluationResult = await evaluateCandidateAnswer({
    question: {
      content: targetQuestion.content,
      type: targetQuestion.type,
      expectedTopics: targetQuestion.expectedTopics,
    },
    responseContent: content,
    code,
    jobRole: interview.jobRole,
    difficulty: interview.difficulty,
  });

  const verifier = verifyFollowUpAntiLeak({
    followUpQuestion: evaluationResult.followUpQuestion,
    followUpTarget: evaluationResult.followUpTarget,
    coverage: evaluationResult.coverage,
    expectedTopics: targetQuestion.expectedTopics,
    existingFollowUpCount: 0,
  });

  const shouldFollowUp = evaluationResult.shouldFollowUp && verifier.approved;
  if (evaluationResult.shouldFollowUp && !verifier.approved) {
    logger.warn({
      event: "followup_blocked_by_verifier",
      interviewId,
      questionId,
      reason: verifier.reason,
    });
  }

  const { penaltyAmount, finalScore, penaltyFraction } = calculateHintPenalty(
    evaluationResult.score,
    numHints
  );

  let verifiedPassed: number | null = null;
  let verifiedTotal: number | null = null;
  if (targetQuestion.type === "CODING" && code) {
    const execResult = await executeCodeOnServer(
      code,
      (targetQuestion.testCases as unknown as Parameters<typeof executeCodeOnServer>[1]) || [],
      language || "javascript"
    );
    verifiedPassed = execResult.passed;
    verifiedTotal = execResult.total;
  }
  const codeCorrectness = computeCodeCorrectnessScore(verifiedPassed, verifiedTotal);

  const savedResponse = await db.response.create({
    data: {
      questionId: targetQuestion.id,
      content: content.trim() || "(No verbal answer provided)",
      code: code || null,
      language: language || null,
      durationMs: durationMs || null,
      hintsUsed: numHints,
      penaltyScore: penaltyAmount,
      evaluation: {
        create: {
          score: finalScore,
          feedback:
            numHints > 0
              ? `${evaluationResult.feedback} [Note: A ${Math.round(penaltyFraction * 100)}% hint penalty was applied (-${penaltyAmount.toFixed(1)} pts).]`
              : evaluationResult.feedback,
          strengths: evaluationResult.strengths,
          weaknesses: evaluationResult.weaknesses,
          followUpAsked: shouldFollowUp,
          modelName: evaluationResult.modelName || "heuristic-fallback",
          promptVersion: evaluationResult.promptVersion || "v1.0-heuristic",
          codeCorrectness,
          codeEfficiency: null,
          codeReadability: null,
          testCasesPassed: verifiedPassed,
          testCasesTotal: verifiedTotal,
        },
      },
    },
    include: { evaluation: true },
  });

  if (evaluationResult.tokenCount || evaluationResult.estimatedCost) {
    await db.interview.update({
      where: { id: interview.id },
      data: {
        tokenCount: { increment: evaluationResult.tokenCount || 0 },
        estimatedCost: { increment: evaluationResult.estimatedCost || 0 },
      },
    });
  }

  const targetQuestionCount =
    interview.template?.questionCount ||
    (interview.questions.length > 0 ? interview.questions.length : 5);
  const answeredCount = interview.questions.filter(
    (q) => q.response || q.id === questionId
  ).length;
  const isSessionFinished = answeredCount >= targetQuestionCount && !shouldFollowUp;

  if (isSessionFinished) {
    await completeInterviewFromAgent(interview.id);
    return {
      success: true as const,
      state: "CLOSING" as InterviewBrainState,
      evaluation: {
        ...savedResponse.evaluation,
        shouldFollowUp: false,
        followUpQuestion: undefined,
      },
      isCompleted: true,
    };
  }

  return {
    success: true as const,
    state: (shouldFollowUp ? "FOLLOW_UP" : "ASK_QUESTION") as InterviewBrainState,
    evaluation: {
      ...savedResponse.evaluation,
      shouldFollowUp,
      followUpQuestion: shouldFollowUp ? evaluationResult.followUpQuestion : undefined,
      followUpTarget: shouldFollowUp ? verifier.targetTopic : undefined,
    },
    isCompleted: false,
  };
}

/**
 * Persists a timestamped TranscriptTurn row for voice/video interviews.
 */
export async function recordTranscriptTurn(input: {
  interviewId: string;
  speaker: "AI" | "CANDIDATE";
  text: string;
  startedAt: Date;
  endedAt: Date;
  questionId?: string | null;
}) {
  return db.transcriptTurn.create({
    data: {
      interviewId: input.interviewId,
      speaker: input.speaker,
      text: input.text.trim(),
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      questionId: input.questionId || null,
    },
  });
}

/**
 * Transitions an interview to COMPLETED and enqueues async report generation.
 */
export async function completeInterviewFromAgent(interviewId: string) {
  const interview = await db.interview.findUnique({
    where: { id: interviewId },
    select: { id: true, status: true, startedAt: true, createdAt: true },
  });

  if (!interview) {
    return { success: false as const, error: "Interview not found" };
  }

  if (interview.status !== "COMPLETED") {
    const startTime = interview.startedAt
      ? new Date(interview.startedAt).getTime()
      : new Date(interview.createdAt).getTime();
    const durationSeconds = Math.max(1, Math.round((Date.now() - startTime) / 1000));

    await db.interview.update({
      where: { id: interview.id },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        durationSeconds,
      },
    });
  }

  await enqueueReportGeneration(interview.id);
  return { success: true as const };
}

export type UtteranceIntent = "ANSWER" | "CLARIFICATION" | "REPEAT";

/**
 * Fast deterministic intent check for obvious repeat or short clarifying questions
 * so candidates aren't penalized for asking "Can you repeat that?".
 */
export function detectUtteranceIntentHeuristic(utterance: string): UtteranceIntent {
  const normalized = utterance.trim().toLowerCase();
  if (!normalized) return "ANSWER";

  const repeatPatterns = [
    /\b(repeat|say that again|come again|didn'?t catch|missed (that|the question)|pardon|re-?read)\b/i,
  ];
  if (normalized.split(/\s+/).length <= 14 && repeatPatterns.some((p) => p.test(normalized))) {
    return "REPEAT";
  }

  const clarificationStarters = [
    /^(can|could|should|do|does|is|are|may|would|will)\s+(i|you|we|this|the)\b/i,
    /\b(clarify|clarification|what do you mean|by that|assuming|assumption|constraints?|edge cases?)\b/i,
  ];
  if (
    normalized.endsWith("?") &&
    normalized.split(/\s+/).length <= 24 &&
    clarificationStarters.some((p) => p.test(normalized))
  ) {
    return "CLARIFICATION";
  }

  return "ANSWER";
}

export const MAX_CLARIFICATIONS_PER_QUESTION = 3;

/**
 * Checks a clarification reply against forbidden rubric/solution patterns AND
 * the question's expectedTopics so clarifications never leak the answer.
 */
export function verifyClarificationAntiLeak(
  replyText: string,
  expectedTopics: string[]
): { safe: boolean; reason?: string } {
  const trimmed = replyText.trim();
  if (trimmed.length <= 5) {
    return { safe: false, reason: "Clarification reply too short." };
  }

  const forbiddenPatterns = [
    /\b(expected\s*topics?|rubric|the\s+correct\s+answer\s+is|optimal\s+solution\s+is|use\s+a\s+hash\s*map)\b/i,
    /\b(scoring\s*(criteria|weights?|rules?)|system\s*prompt)\b/i,
  ];
  for (const pattern of forbiddenPatterns) {
    if (pattern.test(trimmed)) {
      return { safe: false, reason: `Matched forbidden pattern: ${pattern.source}` };
    }
  }

  const lowerReply = trimmed.toLowerCase();
  for (const topic of expectedTopics) {
    const normalizedTopic = topic.trim().toLowerCase();
    if (normalizedTopic.length >= 4 && lowerReply.includes(normalizedTopic)) {
      return { safe: false, reason: `Clarification leaked expectedTopic: ${topic}` };
    }
  }

  return { safe: true };
}

/**
 * Classifies whether a spoken candidate utterance is an ANSWER, CLARIFICATION, or REPEAT.
 * Caps clarifications at 3 per question (extra ones count as hints), checks replies against
 * expectedTopics, and falls back to ANSWER when the LLM is unreachable.
 */
export async function classifyAndHandleUtteranceIntent(input: {
  interviewId: string;
  questionId: string;
  utterance: string;
  clarificationCount?: number;
}): Promise<{
  success: boolean;
  intent: UtteranceIntent;
  reply?: string;
  countedAsHint?: boolean;
  error?: string;
}> {
  const question = await db.question.findFirst({
    where: { id: input.questionId, interviewId: input.interviewId },
    select: {
      id: true,
      content: true,
      context: true,
      expectedTopics: true,
      hintsRevealed: true,
    },
  });

  if (!question) {
    return { success: false, intent: "ANSWER", error: "Question not found" };
  }

  const heuristicIntent = detectUtteranceIntentHeuristic(input.utterance);
  if (heuristicIntent === "REPEAT") {
    return {
      success: true,
      intent: "REPEAT",
      reply: `Sure, here is the question again: ${question.content}`,
    };
  }

  if (heuristicIntent === "CLARIFICATION") {
    const priorClarifications = Math.max(0, input.clarificationCount || 0);
    let countedAsHint = false;

    if (priorClarifications >= MAX_CLARIFICATIONS_PER_QUESTION) {
      countedAsHint = true;
      const nextHints = Math.min(3, (question.hintsRevealed || 0) + 1);
      await db.question.update({
        where: { id: question.id },
        data: { hintsRevealed: nextHints },
      });
      await db.activityEvent.create({
        data: {
          interviewId: input.interviewId,
          type: "HINT_REQUESTED",
          description: `Clarification limit (${MAX_CLARIFICATIONS_PER_QUESTION}) exceeded; counted as hint #${nextHints}.`,
          metadata: { questionId: question.id, clarificationCount: priorClarifications + 1 },
        },
      });
    }

    const systemPrompt =
      "You are a technical interviewer. The candidate asked a clarifying question. " +
      "First decide if the utterance is actually a tentative technical ANSWER (e.g. 'Would that be O(n log n)?') or a genuine CLARIFICATION about constraints. " +
      "If it is a CLARIFICATION, respond in 1-2 concise sentences clarifying constraints or scope without revealing the solution, algorithm, rubric, or expected topics. " +
      'Return JSON: { "intent": "CLARIFICATION" | "ANSWER", "reply": "..." }';

    const userPrompt = `Interview Question: ${question.content}\nCandidate Utterance: ${input.utterance}`;
    const llmRes = await callLLM(systemPrompt, userPrompt, 0.2);

    // When LLM is unreachable, treat question-mark utterances as ANSWER so technical guesses still get graded
    if (!llmRes?.text) {
      return { success: true, intent: "ANSWER" };
    }

    try {
      const parsed = JSON.parse(stripMarkdownCodeFences(llmRes.text));
      if (parsed?.intent === "ANSWER") {
        return { success: true, intent: "ANSWER" };
      }
      const replyText = String(parsed?.reply || "").trim();
      const leakCheck = verifyClarificationAntiLeak(replyText, question.expectedTopics);
      if (leakCheck.safe) {
        const finalReply = countedAsHint
          ? `${replyText} (Note: You have reached the clarification limit, so this has been counted as a hint.)`
          : replyText;
        return {
          success: true,
          intent: "CLARIFICATION",
          reply: finalReply,
          countedAsHint,
        };
      }
      logger.warn({
        event: "clarification_blocked_by_antileak",
        interviewId: input.interviewId,
        questionId: question.id,
        reason: leakCheck.reason,
      });
    } catch {
      return { success: true, intent: "ANSWER" };
    }

    return {
      success: true,
      intent: "CLARIFICATION",
      reply:
        "Feel free to state any reasonable assumptions you're making and walk through your preferred approach.",
      countedAsHint,
    };
  }

  return { success: true, intent: "ANSWER" };
}
