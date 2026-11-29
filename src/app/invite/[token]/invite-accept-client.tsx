"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { signOut } from "next-auth/react";
import { startInvitedInterviewAction } from "@/actions/invitation";
import { ArrowRight, Loader2, AlertCircle, AlertTriangle, UserCheck, LogOut, UserPlus, LogIn } from "lucide-react";

interface InviteAcceptClientProps {
  token: string;
  candidateEmail: string;
  candidateName?: string | null;
  currentSessionEmail?: string | null;
  accountExists: boolean;
}

export function InviteAcceptClient({
  token,
  candidateEmail,
  currentSessionEmail,
  accountExists,
}: InviteAcceptClientProps) {
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedSessionEmail = currentSessionEmail?.toLowerCase().trim() || "";
  const normalizedCandidateEmail = candidateEmail.toLowerCase().trim();

  const isSignedIn = Boolean(normalizedSessionEmail);
  const isMismatchedUser = isSignedIn && normalizedSessionEmail !== normalizedCandidateEmail;
  const isMatchingUser = isSignedIn && normalizedSessionEmail === normalizedCandidateEmail;

  const inviteCallback = encodeURIComponent(`/invite/${token}`);
  const encodedEmail = encodeURIComponent(normalizedCandidateEmail);
  const registerUrl = `/register?email=${encodedEmail}&callbackUrl=${inviteCallback}`;
  const loginUrl = `/login?email=${encodedEmail}&callbackUrl=${inviteCallback}`;
  const switchTargetUrl = accountExists ? loginUrl : registerUrl;

  async function handleStart() {
    setIsLoading(true);
    setError(null);

    try {
      const result = await startInvitedInterviewAction(token);

      if (!result.success || !result.interviewId) {
        setError(result.error || "Failed to initialize interview. Please try again.");
        setIsLoading(false);
        return;
      }

      router.push(`/interview/${result.interviewId}/start`);
    } catch (err: any) {
      console.error("handleStart error:", err);
      setError("An unexpected error occurred while launching the assessment.");
      setIsLoading(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
      {error && (
        <div className="auth-alert auth-alert-error">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}

      {/* Case 1: Different account is currently signed in -> ONLY allow Sign Out & Switch */}
      {isMismatchedUser && (
        <div
          className="auth-alert auth-alert-warning"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "0.75rem",
            backgroundColor: "rgba(245, 158, 11, 0.1)",
            border: "1px solid rgba(245, 158, 11, 0.3)",
            borderRadius: "var(--radius-md)",
            padding: "1rem",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", fontWeight: 600, color: "#f59e0b" }}>
            <AlertTriangle size={18} />
            <span>Different Account Signed In</span>
          </div>
          <p style={{ fontSize: "0.8125rem", color: "var(--text-secondary)", margin: 0, lineHeight: 1.5 }}>
            You are currently signed in as <strong>{currentSessionEmail}</strong>. This assessment was issued exclusively to{" "}
            <strong>{candidateEmail}</strong>. Please sign out and {accountExists ? "sign in" : "create an account"} with that email to continue.
          </p>
          <button
            type="button"
            onClick={() => signOut({ callbackUrl: switchTargetUrl })}
            className="btn btn-primary btn-sm"
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "0.5rem",
              fontSize: "0.8125rem",
            }}
          >
            <LogOut size={15} />
            <span>Sign Out &amp; Switch Account</span>
          </button>
        </div>
      )}

      {/* Case 2: Signed out -> Must register (email/password or Google OAuth) or sign in first */}
      {!isSignedIn && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "0.75rem",
            backgroundColor: "rgba(99, 102, 241, 0.08)",
            border: "1px solid rgba(99, 102, 241, 0.25)",
            borderRadius: "var(--radius-md)",
            padding: "1rem",
          }}
        >
          <p style={{ fontSize: "0.8125rem", color: "var(--text-secondary)", margin: 0, lineHeight: 1.5 }}>
            {accountExists
              ? `Please sign in as ${candidateEmail} (with password or Google) to start your assessment.`
              : `No account exists yet for ${candidateEmail}. Create your account using email/password or Google Sign-In to start your assessment.`}
          </p>
          <Link
            href={switchTargetUrl}
            className="btn btn-primary btn-lg"
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "0.5rem",
              fontWeight: 600,
              textDecoration: "none",
            }}
          >
            {accountExists ? <LogIn size={18} /> : <UserPlus size={18} />}
            <span>{accountExists ? "Sign In to Begin Assessment" : "Register to Begin Assessment"}</span>
          </Link>
        </div>
      )}

      {/* Case 3: Matching candidate is signed in -> Allow starting the interview */}
      {isMatchingUser && (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.4rem",
              fontSize: "0.75rem",
              color: "var(--color-success)",
              backgroundColor: "rgba(0, 214, 143, 0.1)",
              padding: "0.4rem 0.75rem",
              borderRadius: "var(--radius-md)",
              border: "1px solid rgba(0, 214, 143, 0.2)",
            }}
          >
            <UserCheck size={14} />
            <span>
              Verified Account: <strong>{candidateEmail}</strong>
            </span>
          </div>

          <button
            type="button"
            onClick={handleStart}
            disabled={isLoading}
            className="btn btn-primary btn-lg"
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "0.5rem",
              fontWeight: 600,
            }}
          >
            {isLoading ? (
              <>
                <Loader2 size={18} className="animate-spin" />
                <span>Setting up your session...</span>
              </>
            ) : (
              <>
                <span>Begin Assessment Now</span>
                <ArrowRight size={18} />
              </>
            )}
          </button>
        </>
      )}

      <p style={{ textAlign: "center", fontSize: "0.75rem", color: "var(--text-tertiary)" }}>
        Clicking begin will launch your interactive interview and initialize the test environment.
      </p>
    </div>
  );
}
