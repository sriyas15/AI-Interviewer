export interface TestCase {
  input: string;
  expectedOutput: any;
  isHidden?: boolean;
  explanation?: string;
}

export interface TestCaseResult {
  input: string;
  expected: string;
  actual: string;
  passed: boolean;
  isHidden: boolean;
  error?: string;
}

export interface CodeExecutionSummary {
  passed: number | null;
  total: number | null;
  results: TestCaseResult[];
  logs: string[];
  executionError?: string;
}

export function normalizeValue(val: any): string {
  if (val === undefined) return "undefined";
  if (val === null) return "null";
  if (typeof val === "object") {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

/**
 * Strict structural deep equality comparator.
 * Enforces strict type consistency:
 * - "[1, 2]" vs [1, 2] FAILS (string !== array)
 * - "TRUE" vs true FAILS (string !== boolean)
 * - Strict array and object structural recursion
 */
export function deepEqual(actual: any, expected: any): boolean {
  let parsedExpected = expected;
  if (typeof expected === "string") {
    const trimmed = expected.trim();
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      trimmed === "true" ||
      trimmed === "false" ||
      trimmed === "null" ||
      (!isNaN(Number(trimmed)) && trimmed !== "")
    ) {
      try {
        parsedExpected = JSON.parse(trimmed);
      } catch {
        parsedExpected = expected;
      }
    }
  }

  return strictEqual(actual, parsedExpected);
}

export function strictEqual(a: any, b: any): boolean {
  if (a === b) return true;

  if (typeof a !== typeof b) return false;

  if (a === null || b === null || a === undefined || b === undefined) {
    return a === b;
  }

  if (typeof a === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return a === b;
  }

  if (typeof a !== "object") {
    return a === b;
  }

  const aIsArr = Array.isArray(a);
  const bIsArr = Array.isArray(b);
  if (aIsArr !== bIsArr) return false;

  if (aIsArr && bIsArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!strictEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;

  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i];
    if (key !== bKeys[i]) return false;
    if (!strictEqual(a[key], b[key])) return false;
  }

  return true;
}
