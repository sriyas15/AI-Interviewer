import assert from "node:assert/strict";
import { db } from "../src/lib/db";
import { processInterviewCompletion } from "../src/lib/queue";
import { calculateHintPenalty } from "../src/lib/scoring";
import { InvitationStatus, InterviewStatus, QuestionType, Role } from "@prisma/client";

async function runRealDbIntegrationTests() {
  console.log("=========================================");
  console.log("  Real PostgreSQL Integration Tests");
  console.log("=========================================");

  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const adminEmail = `ci-admin-${suffix}@example.com`;
  const candidateEmail = `ci-candidate-${suffix}@example.com`;
  const token = `ci-invite-${suffix}`;

  let adminId = "";
  let candidateId = "";
  let interviewId = "";

  try {
    // 1. Seed real users & invitation
    const admin = await db.user.create({
      data: {
        email: adminEmail,
        name: "CI Admin",
        role: Role.ADMIN,
      },
    });
    adminId = admin.id;

    const candidate = await db.user.create({
      data: {
        email: candidateEmail,
        name: "CI Candidate",
        role: Role.CANDIDATE,
        emailVerified: new Date(),
      },
    });
    candidateId = candidate.id;

    const invitation = await db.interviewInvitation.create({
      data: {
        token,
        candidateEmail,
        candidateName: "CI Candidate",
        jobRole: "Backend Engineer",
        invitedById: admin.id,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    // 2. Atomic conditional claim + Interview creation
    const claimResult = await db.$transaction(async (tx) => {
      const updated = await tx.interviewInvitation.updateMany({
        where: { id: invitation.id, status: InvitationStatus.INVITED },
        data: { status: InvitationStatus.STARTED },
      });
      if (updated.count === 0) return null;

      const created = await tx.interview.create({
        data: {
          userId: candidate.id,
          title: "Backend Engineer Assessment",
          jobRole: "Backend Engineer",
          topics: ["Node.js", "Algorithms"],
          status: InterviewStatus.IN_PROGRESS,
          mode: "ASSESSMENT",
          startedAt: new Date(),
          questions: {
            create: [
              {
                orderIndex: 1,
                type: QuestionType.CODING,
                content: "Merge overlapping intervals.",
                expectedTopics: ["Sorting", "Intervals"],
                hints: ["Sort by start time", "Compare end times"],
                hintsRevealed: 1,
                entryPoint: "mergeIntervals",
                testCases: [
                  { input: "[[1,3],[2,6]]", expectedOutput: [[1, 6]], isHidden: false },
                ],
              },
            ],
          },
        },
        include: { questions: true },
      });

      await tx.interviewInvitation.update({
        where: { id: invitation.id },
        data: { interviewId: created.id },
      });

      return created;
    });

    assert.ok(claimResult, "First atomic claim should succeed");
    interviewId = claimResult.id;
    assert.equal(claimResult.questions[0]?.entryPoint, "mergeIntervals");

    // Concurrent second claim must update 0 rows
    const secondClaim = await db.interviewInvitation.updateMany({
      where: { id: invitation.id, status: InvitationStatus.INVITED },
      data: { status: InvitationStatus.STARTED },
    });
    assert.equal(secondClaim.count, 0, "Second claim must not succeed");
    console.log("  ✔ Real Postgres atomic invite claim passed");

    // 3. Persist Response + Hint Penalty + Evaluation
    const question = claimResult.questions[0]!;
    const { finalScore } = calculateHintPenalty(90, question.hintsRevealed);
    assert.equal(finalScore, 85.5);

    const response = await db.response.create({
      data: {
        questionId: question.id,
        content: "Sorted by start time and merged overlapping ranges.",
        code: "function mergeIntervals(intervals) { return intervals; }",
        language: "javascript",
        hintsUsed: question.hintsRevealed,
        evaluation: {
          create: {
            score: finalScore,
            feedback: "Good approach.",
            strengths: ["Clear logic"],
            weaknesses: [],
          },
        },
      },
    });
    assert.ok(response.id);
    console.log("  ✔ Real Postgres response + hint penalty persistence passed");

    // 4. Run queue completion worker function against real Postgres rows
    await db.interview.update({
      where: { id: interviewId },
      data: { status: InterviewStatus.COMPLETED, completedAt: new Date() },
    });

    await processInterviewCompletion(interviewId);

    const completedInterview = await db.interview.findUnique({
      where: { id: interviewId },
      include: { report: true },
    });

    assert.ok(completedInterview?.report, "Report row must be generated in Postgres");
    assert.equal(completedInterview?.reportStatus, "COMPLETED");
    console.log("  ✔ Real Postgres queue report generation passed");

    console.log("✅ ALL REAL POSTGRES INTEGRATION TESTS PASSED");
  } finally {
    // Cleanup test records
    if (interviewId) {
      await db.interview.deleteMany({ where: { id: interviewId } }).catch(() => {});
    }
    await db.interviewInvitation.deleteMany({ where: { token } }).catch(() => {});
    if (candidateId) {
      await db.user.deleteMany({ where: { id: candidateId } }).catch(() => {});
    }
    if (adminId) {
      await db.user.deleteMany({ where: { id: adminId } }).catch(() => {});
    }
    await db.$disconnect();
  }
}

runRealDbIntegrationTests().catch((err) => {
  console.error("❌ Real Postgres integration test failed:", err);
  process.exit(1);
});
