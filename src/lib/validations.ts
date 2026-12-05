// ─────────────────────────────────────────────────────────────
// Zod Validation Schemas
// ─────────────────────────────────────────────────────────────
// Zod schemas validate data at RUNTIME (TypeScript only
// checks at compile time). This prevents bad data from
// reaching the database.
//
// Used in: API routes, form validation, LLM output parsing
// ─────────────────────────────────────────────────────────────

import { z } from "zod";

// ─── Enums ───────────────────────────────────────────────────

export const difficultySchema = z.enum(["EASY", "MEDIUM", "HARD"]);

export const questionTypeSchema = z.enum([
  "BEHAVIORAL",
  "TECHNICAL",
  "CODING",
  "SYSTEM_DESIGN",
]);

export const interviewStatusSchema = z.enum([
  "PENDING",
  "IN_PROGRESS",
  "COMPLETED",
  "CANCELLED",
]);

export const activityTypeSchema = z.enum([
  "TAB_SWITCH",
  "COPY",
  "PASTE",
  "FULLSCREEN_EXIT",
  "WINDOW_BLUR",
  "SUSPICIOUS_TYPING",
]);

// ─── Input Schemas ───────────────────────────────────────────

export const createInterviewSchema = z.object({
  title: z
    .string()
    .min(3, "Title must be at least 3 characters")
    .max(100, "Title must be less than 100 characters"),
  jobRole: z
    .string()
    .min(2, "Job role is required")
    .max(50, "Job role must be less than 50 characters"),
  difficulty: difficultySchema,
  topics: z
    .array(z.string().min(1).max(30))
    .min(1, "Select at least one topic")
    .max(10, "Maximum 10 topics"),
});

export const submitResponseSchema = z.object({
  questionId: z.string().cuid(),
  content: z
    .string()
    .min(1, "Response cannot be empty")
    .max(10000, "Response is too long"),
  code: z.string().max(50000).optional(),
  language: z.string().max(20).optional(),
  durationMs: z.number().int().positive().optional(),
});

export const activityEventSchema = z.object({
  interviewId: z.string().cuid(),
  type: activityTypeSchema,
  description: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

// ─── LLM Output Schemas ─────────────────────────────────────
// These schemas validate the structured JSON output from LLMs.
// Used with Vercel AI SDK's `generateObject()`.

export const questionGenerationSchema = z.object({
  content: z.string().describe("The interview question text"),
  type: questionTypeSchema.describe("The type of question"),
  context: z
    .string()
    .optional()
    .describe("Additional context or code snippet"),
  expectedTopics: z
    .array(z.string())
    .describe("Topics the answer should ideally cover"),
  hints: z.array(z.string()).optional(),
  starterCode: z.string().optional(),
  testCases: z
    .array(
      z.object({
        input: z.string(),
        expectedOutput: z.any(),
        isHidden: z.boolean().default(false),
        explanation: z.string().optional(),
      })
    )
    .optional(),
});

export const evaluationSchema = z.object({
  score: z.number().min(0).max(10).describe("Score from 0-10"),
  feedback: z.string().describe("Detailed feedback on the response"),
  strengths: z
    .array(z.string())
    .describe("What the candidate did well"),
  weaknesses: z
    .array(z.string())
    .describe("Areas for improvement"),
  shouldFollowUp: z
    .boolean()
    .describe("Whether a follow-up question is needed"),
  followUpTarget: z
    .string()
    .nullable()
    .optional()
    .describe("The specific missing or weak expected topic targeted by the follow-up"),
  followUpQuestion: z
    .string()
    .optional()
    .describe("Follow-up question if needed"),
  coverage: z
    .record(z.string(), z.enum(["covered", "weak", "missing"]))
    .optional()
    .describe("Topic coverage map for each expected topic"),
  modelName: z.string().nullable().optional(),
  promptVersion: z.string().nullable().optional(),
  tokenCount: z.number().nullable().optional(),
  estimatedCost: z.number().nullable().optional(),
  codeCorrectness: z.number().nullable().optional(),
  codeEfficiency: z.number().nullable().optional(),
  codeReadability: z.number().nullable().optional(),
});

export const reportSchema = z.object({
  overallScore: z.number().min(0).max(100),
  summary: z.string().describe("Executive summary of the interview"),
  technicalScore: z.number().min(0).max(100),
  communicationScore: z.number().min(0).max(100),
  problemSolvingScore: z.number().min(0).max(100),
  codeQualityScore: z.number().min(0).max(100).nullable().optional(),
  strengths: z.array(z.string()),
  weaknesses: z.array(z.string()),
  recommendations: z
    .array(z.string())
    .describe("Actionable suggestions for improvement"),
  modelName: z.string().nullable().optional(),
  promptVersion: z.string().nullable().optional(),
  tokenCount: z.number().nullable().optional(),
  estimatedCost: z.number().nullable().optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address"),
  password: z.string().trim().min(8, "Password must be at least 8 characters"),
});

export const registerSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(50),
    email: z.string().trim().email("Please enter a valid email address"),
    password: z
      .string().trim()
      .min(8, "Password must be at least 8 characters")
      .regex(
        /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
        "Password must contain uppercase, lowercase, and a number"
      ),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  });

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address"),
});

export const resetPasswordSchema = z
  .object({
    token: z.string().min(1, "Reset token is required"),
    password: z
      .string().trim()
      .min(8, "Password must be at least 8 characters")
      .regex(
        /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
        "Password must contain uppercase, lowercase, and a number"
      ),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  });

// ─── Inferred Types ──────────────────────────────────────────
// These types are auto-generated from the Zod schemas above.

export type CreateInterviewInput = z.infer<typeof createInterviewSchema>;
export type SubmitResponseInput = z.infer<typeof submitResponseSchema>;
export type ActivityEventInput = z.infer<typeof activityEventSchema>;
export type QuestionGeneration = z.infer<typeof questionGenerationSchema>;
export type EvaluationOutput = z.infer<typeof evaluationSchema>;
export type ReportOutput = z.infer<typeof reportSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
