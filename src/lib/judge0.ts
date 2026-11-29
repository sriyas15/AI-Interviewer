import { TestCase, CodeExecutionSummary, deepEqual } from "./code-runner";
import { logger } from "./logger";

export const JUDGE0_LANGUAGE_IDS: Record<string, number> = {
  javascript: 63,
  typescript: 74,
  python: 71,
  java: 62,
  cpp: 54,
  c: 50,
};

const HARNESS_SUPPORTED_LANGUAGES = new Set(["python", "javascript", "typescript"]);
const PREFERRED_ENTRY_NAMES = new Set(["solution", "solve", "twoSum", "merge", "main"]);

export interface Judge0SubmissionRequest {
  source_code: string;
  language_id: number;
  stdin?: string;
  cpu_time_limit?: number;
  memory_limit?: number;
}

export interface Judge0SubmissionResponse {
  token: string;
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
  message?: string | null;
  status?: {
    id: number;
    description: string;
  };
}

/**
 * Extracts candidate entry-point function name from source code.
 * Uses explicit entryPoint when provided; otherwise prefers known entry names
 * or the last top-level function so helper functions defined above are not called.
 */
export function detectFunctionName(
  code: string,
  language: string,
  entryPoint?: string
): string {
  if (entryPoint && entryPoint.trim()) {
    return entryPoint.trim();
  }

  const normLang = language.toLowerCase();
  const matches: string[] = [];

  if (normLang === "python") {
    const regex = /^def\s+([a-zA-Z0-9_]+)\s*\(/gm;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(code)) !== null) {
      matches.push(m[1]);
    }
  } else {
    // JS/TS top-level or named functions
    const regex = /(?:function\s+([a-zA-Z0-9_$]+)|(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s*)?(?:function|\([^)]*\)\s*=>|[a-zA-Z0-9_$]+\s*=>))/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(code)) !== null) {
      const name = m[1] || m[2];
      if (name) matches.push(name);
    }
  }

  if (matches.length === 0) return "solution";

  const preferred = matches.find((name) => PREFERRED_ENTRY_NAMES.has(name));
  if (preferred) return preferred;

  return matches[matches.length - 1];
}

/**
 * Parses Judge0 stdout by extracting the dedicated `__RESULT__:{json}` marker line,
 * so candidate debug `print()` / `console.log()` calls never break grading.
 */
export function parseJudge0Stdout(stdout: string): { value: any; display: string } {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("__RESULT__:")) {
      const payload = line.slice("__RESULT__:".length).trim();
      try {
        return { value: JSON.parse(payload), display: payload };
      } catch {
        return { value: payload, display: payload };
      }
    }
  }

  const trimmed = stdout.trim();
  if (!trimmed) return { value: "", display: "" };
  try {
    return { value: JSON.parse(trimmed), display: trimmed };
  } catch {
    return { value: trimmed, display: trimmed };
  }
}

/**
 * Wraps function-style candidate solution into a standalone executable program
 * suitable for Judge0 execution. Returns null for languages without a harness.
 */
export function buildJudge0ExecutableSource(
  code: string,
  language: string,
  testCaseInput: string,
  entryPoint?: string
): string | null {
  const normLang = language.toLowerCase();
  if (!HARNESS_SUPPORTED_LANGUAGES.has(normLang)) {
    return null;
  }

  const fnName = detectFunctionName(code, normLang, entryPoint);

  if (normLang === "python") {
    return `
# Candidate Solution
${code}

# Judge0 Test Harness
import json, sys

def __judge0_harness():
    try:
        fn_name = "${fnName}"
        fn = globals().get(fn_name)
        if not callable(fn):
            print(f"Error: Function '{fn_name}' not defined", file=sys.stderr)
            sys.exit(1)

        raw_input = ${JSON.stringify(testCaseInput)}
        try:
            args = eval(f"({raw_input},)")
        except Exception:
            args = (eval(raw_input),)

        res = fn(*args)
        # Print JSON-serialized result on a marked line so debug print()s do not break grading
        print(f"__RESULT__:{json.dumps(res, separators=(',', ':'))}")
    except Exception as e:
        print(f"RuntimeError: {e}", file=sys.stderr)
        sys.exit(1)

if __name__ == "__main__":
    __judge0_harness()
`;
  }

  return `
// Candidate Solution
${code}

// Judge0 Test Harness
try {
  const rawInput = ${JSON.stringify(testCaseInput)};
  let args;
  try {
    args = eval("[" + rawInput + "]");
  } catch {
    args = [eval(rawInput)];
  }

  const fnName = "${fnName}";
  let fn = null;
  try { fn = eval(fnName); } catch(e) {}
  if (typeof fn !== "function" && typeof solution === "function") fn = solution;
  if (typeof fn !== "function" && typeof solve === "function") fn = solve;
  if (typeof fn !== "function" && typeof twoSum === "function") fn = twoSum;

  if (typeof fn !== "function") {
    console.error("Error: Function '" + fnName + "' not defined");
    process.exit(1);
  }

  const res = fn.apply(null, args);
  console.log("__RESULT__:" + JSON.stringify(res));
} catch (err) {
  console.error("RuntimeError: " + err);
  process.exit(1);
}
`;
}

/**
 * Polls Judge0 batch submissions until all items have finished processing.
 */
async function pollJudge0Batch(
  judge0Url: string,
  tokens: string[],
  headers: Record<string, string>
): Promise<Judge0SubmissionResponse[]> {
  const maxAttempts = 20;
  const pollDelayMs = 400;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetch(
      `${judge0Url}/submissions/batch?tokens=${encodeURIComponent(tokens.join(","))}&base64_encoded=false`,
      { method: "GET", headers }
    );
    if (!res.ok) {
      throw new Error(`Judge0 batch poll failed with HTTP ${res.status}`);
    }

    const data = await res.json();
    const submissions: Judge0SubmissionResponse[] = Array.isArray(data)
      ? data
      : data.submissions || [];

    const allDone =
      submissions.length === tokens.length &&
      submissions.every((s) => s.status && s.status.id > 2);

    if (allDone) {
      return submissions;
    }

    await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
  }

  throw new Error("Judge0 batch execution timed out");
}

/**
 * Runs candidate code against test cases using Judge0 CE batch API.
 * When Judge0 is offline or the language has no harness, returns NOT_EVALUATED
 * so untrusted user code NEVER runs directly in the host server process.
 */
export async function executeCodeOnServer(
  code: string,
  testCases: TestCase[],
  language: string = "javascript",
  entryPoint?: string
): Promise<CodeExecutionSummary & { status?: string }> {
  const judge0Url = process.env.JUDGE0_URL?.replace(/\/$/, "");
  const judge0ApiKey = process.env.JUDGE0_API_KEY;

  const normLang = (language || "javascript").toLowerCase();
  const langId = JUDGE0_LANGUAGE_IDS[normLang];

  if (!testCases || testCases.length === 0) {
    return {
      passed: null,
      total: 0,
      results: [],
      logs: ["No automated test cases configured for this question."],
      status: "NO_TESTS",
    };
  }

  if (!HARNESS_SUPPORTED_LANGUAGES.has(normLang)) {
    return {
      passed: null,
      total: testCases.length,
      results: testCases.map((tc) => ({
        input: tc.input,
        expected: String(tc.expectedOutput),
        actual: `Not evaluated (${normLang} harness unavailable)`,
        passed: false,
        isHidden: !!tc.isHidden,
        error: `Automated test execution is not supported for ${normLang}. Code preserved for interviewer review.`,
      })),
      logs: [
        `Automated test evaluation skipped: ${normLang} harness is not supported. Code solution will be evaluated by interviewer / AI.`,
      ],
      status: "NOT_EVALUATED",
    };
  }

  if (judge0Url && langId) {
    try {
      logger.info({ event: "judge0_execution_start", language: normLang, testCaseCount: testCases.length });

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (judge0ApiKey) {
        headers["X-RapidAPI-Key"] = judge0ApiKey;
        headers["X-RapidAPI-Host"] = new URL(judge0Url).host;
      }

      const submissions = testCases.map((tc) => ({
        source_code: buildJudge0ExecutableSource(code, normLang, tc.input, entryPoint)!,
        language_id: langId,
        stdin: tc.input,
        cpu_time_limit: 2,
      }));

      const batchCreateRes = await fetch(`${judge0Url}/submissions/batch?base64_encoded=false`, {
        method: "POST",
        headers,
        body: JSON.stringify({ submissions }),
      });

      if (!batchCreateRes.ok) {
        throw new Error(`Judge0 batch create responded with HTTP ${batchCreateRes.status}`);
      }

      const createdTokens: Array<{ token: string }> = await batchCreateRes.json();
      const tokens = createdTokens.map((t) => t.token).filter(Boolean);
      if (tokens.length !== testCases.length) {
        throw new Error("Judge0 batch create did not return tokens for all test cases");
      }

      const batchResults = await pollJudge0Batch(judge0Url, tokens, headers);
      let passedCount = 0;

      const results = testCases.map((tc, idx) => {
        const subData = batchResults[idx];
        const rawStdout = (subData?.stdout || "").trim();
        const exitedCleanly = subData?.status?.id === 3;
        const parsed = parseJudge0Stdout(rawStdout);
        const passed = exitedCleanly && deepEqual(parsed.value, tc.expectedOutput);
        if (passed) passedCount++;

        return {
          input: tc.input,
          expected: typeof tc.expectedOutput === "string" ? tc.expectedOutput : JSON.stringify(tc.expectedOutput),
          actual: parsed.display || (subData?.stderr || subData?.compile_output || "").trim(),
          passed,
          isHidden: !!tc.isHidden,
          error: !exitedCleanly
            ? (subData?.stderr || subData?.compile_output || subData?.status?.description || "Execution failed")
            : undefined,
        };
      });

      logger.info({ event: "judge0_execution_complete", passed: passedCount, total: testCases.length });
      return {
        passed: passedCount,
        total: testCases.length,
        results,
        logs: [`Executed ${testCases.length} test cases via Judge0 batch sandbox [${normLang}].`],
        status: "COMPLETED",
      };
    } catch (err: any) {
      logger.warn({
        event: "judge0_offline_safe_mode",
        message: "Judge0 endpoint error or unreachable. Host process will not execute untrusted code.",
        error: err.message,
      });
    }
  }

  // Safe fallback: when Judge0 is down or not configured, return "not evaluated"
  // Untrusted candidate code MUST NOT run inside the Next.js process via node:vm
  return {
    passed: null,
    total: testCases.length,
    results: testCases.map((tc) => ({
      input: tc.input,
      expected: String(tc.expectedOutput),
      actual: "Not evaluated (Judge0 sandbox offline)",
      passed: false,
      isHidden: !!tc.isHidden,
      error: "Automated execution offline. Code preserved for interviewer review.",
    })),
    logs: [
      `Automated test evaluation is offline (Judge0 sandbox unavailable). Code solution will be evaluated by interviewer / AI.`,
    ],
    status: "NOT_EVALUATED",
  };
}
