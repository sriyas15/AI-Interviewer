import vm from "node:vm";
import ts from "typescript";
import {
  TestCase,
  TestCaseResult,
  CodeExecutionSummary,
  deepEqual,
  normalizeValue,
} from "../../src/lib/code-runner";

/**
 * Test-only local VM runner. Never imported in production src/ code.
 */
export function executeCodeAgainstTestCases(
  rawCode: string,
  testCases: TestCase[],
  language: string = "javascript"
): CodeExecutionSummary {
  const normLang = (language || "javascript").toLowerCase();
  if (normLang !== "javascript" && normLang !== "typescript") {
    return {
      passed: null,
      total: null,
      results: [],
      logs: [`Language ${language} does not use VM test runner; evaluation is performed by AI grader or Judge0.`],
    };
  }

  if (!testCases || testCases.length === 0) {
    return {
      passed: null,
      total: null,
      results: [],
      logs: ["No test cases configured for this question."],
    };
  }

  let executableCode = rawCode;
  if (normLang === "typescript") {
    try {
      const transpiled = ts.transpileModule(rawCode, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          removeComments: false,
        },
      });
      executableCode = transpiled.outputText;
    } catch (tsErr: any) {
      return {
        passed: 0,
        total: testCases.length,
        results: testCases.map((tc) => ({
          input: tc.input,
          expected: normalizeValue(tc.expectedOutput),
          actual: "CompileError",
          passed: false,
          isHidden: !!tc.isHidden,
          error: `TypeScript compilation error: ${tsErr.message}`,
        })),
        logs: [`TypeScript compile error: ${tsErr.message}`],
      };
    }
  }

  const logs: string[] = [];
  const sandbox = {
    console: {
      log: (...args: any[]) => logs.push(args.map(normalizeValue).join(" ")),
      error: (...args: any[]) => logs.push("[ERROR] " + args.map(normalizeValue).join(" ")),
      warn: (...args: any[]) => logs.push("[WARN] " + args.map(normalizeValue).join(" ")),
    },
    JSON,
    Math,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    process: undefined,
    require: undefined,
    global: undefined,
    globalThis: undefined,
  };

  const context = vm.createContext(sandbox);

  const fnRegex = /(?:function\s+([a-zA-Z0-9_$]+)|(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:function|\([^)]*\)\s*=>|[a-zA-Z0-9_$]+\s*=>))/g;
  const candidateNames: string[] = [];
  let match;
  while ((match = fnRegex.exec(executableCode)) !== null) {
    const name = match[1] || match[2];
    if (name && !candidateNames.includes(name)) {
      candidateNames.push(name);
    }
  }

  try {
    const wrappedScript = `
      "use strict";
      ${executableCode}
      ;
      (function() {
        var names = ${JSON.stringify(candidateNames)}.concat(["solution", "solve", "twoSum", "debounce", "isValid", "mergeIntervals"]);
        for (var i = 0; i < names.length; i++) {
          try {
            var f = eval(names[i]);
            if (typeof f === "function") return f;
          } catch(e) {}
        }
        return null;
      })()
    `;

    const script = new vm.Script(wrappedScript);
    const entryFn = script.runInContext(context, { timeout: 1500 });

    if (!entryFn || typeof entryFn !== "function") {
      const results: TestCaseResult[] = testCases.map((tc) => ({
        input: tc.input,
        expected: normalizeValue(tc.expectedOutput),
        actual: "No callable function found",
        passed: false,
        isHidden: !!tc.isHidden,
        error: "No declared function found in code",
      }));
      return {
        passed: 0,
        total: testCases.length,
        results,
        logs: ["No callable function detected. Please define a function (e.g. function solution(...) { ... })."],
      };
    }

    const results: TestCaseResult[] = [];
    let passedCount = 0;

    for (const tc of testCases) {
      try {
        let args: any[];
        try {
          args = vm.runInContext(`[${tc.input}]`, context, { timeout: 500 });
        } catch {
          try {
            args = [JSON.parse(tc.input)];
          } catch {
            args = [tc.input];
          }
        }
        if (!Array.isArray(args)) {
          args = [args];
        }

        const actual = entryFn.apply(null, args);
        const actualStr = normalizeValue(actual);
        const passed = deepEqual(actual, tc.expectedOutput);
        if (passed) passedCount++;

        results.push({
          input: tc.input,
          expected: normalizeValue(tc.expectedOutput),
          actual: actualStr,
          passed,
          isHidden: !!tc.isHidden,
        });
      } catch (tcErr: any) {
        results.push({
          input: tc.input,
          expected: normalizeValue(tc.expectedOutput),
          actual: `RuntimeError: ${tcErr.message}`,
          passed: false,
          isHidden: !!tc.isHidden,
          error: tcErr.message,
        });
      }
    }

    return {
      passed: passedCount,
      total: testCases.length,
      results,
      logs,
    };
  } catch (err: any) {
    return {
      passed: 0,
      total: testCases.length,
      results: testCases.map((tc) => ({
        input: tc.input,
        expected: normalizeValue(tc.expectedOutput),
        actual: `Error: ${err.message}`,
        passed: false,
        isHidden: !!tc.isHidden,
        error: err.message,
      })),
      logs: [`Execution failed: ${err.message}`],
      executionError: err.message,
    };
  }
}

