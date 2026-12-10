import axios from 'axios';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), 'backend/.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../backend/.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

// Judge0 language IDs
export const LANGUAGE_IDS: Record<string, number> = {
  C: 50,       // C (GCC 9.2.0)
  JAVA: 62,    // Java (OpenJDK 13.0.1)
  PYTHON: 71,  // Python (3.8.1)
};

function getJudgeUrl(): string {
  const configured = (process.env.JUDGE_URL || process.env.JUDGE0_URL || '').trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  return 'https://ce.judge0.com';
}

const JUDGE_URL = getJudgeUrl();

const JUDGE_API_KEY = process.env.JUDGE_API_KEY || process.env.JUDGE0_API_KEY || '';
const JUDGE_HOST = process.env.JUDGE_HOST || process.env.JUDGE0_HOST || 'judge0-ce.p.rapidapi.com';

export interface SubmissionResult {
  status: {
    id: number;
    description: string;
  };
  stdout: string | null;
  stderr: string | null;
  compile_output: string | null;
  time: string | null;
  memory: number | null;
  token?: string;
}

export interface JudgeExecutionResult {
  passed: boolean;
  compilationError: boolean;
  compileOutput: string;
  stdout: string;
  stderr: string;
  statusDescription: string;
  token?: string;
}

export interface TestCase {
  input_data: string;
  expected_output: string;
  is_hidden?: boolean;
}

export interface EvaluationResult {
  compilationError: boolean;
  compileOutput: string;
  totalTests: number;
  passedTests: number;
  status: 'ACCEPTED' | 'WRONG_ANSWER' | 'COMPILE_ERROR' | 'RUNTIME_ERROR' | 'TIME_LIMIT_EXCEEDED';
  safeMessage: string;
}

function getHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (JUDGE_API_KEY) {
    headers['X-RapidAPI-Key'] = JUDGE_API_KEY;
    headers['X-RapidAPI-Host'] = JUDGE_HOST;
    headers['X-Auth-Token'] = JUDGE_API_KEY;
  }
  return headers;
}

function decodeBase64(s: string | null | undefined): string {
  if (!s) return '';
  try {
    return Buffer.from(s, 'base64').toString('utf8').trim();
  } catch {
    return s;
  }
}

/**
 * Submit code to an external sandboxed judge service.
 * Supports C, Java, and Python.
 * Never executes code inside the serverless runtime.
 */
export async function submitCode(
  language: string,
  sourceCode: string,
  stdin: string = '',
  expectedOutput?: string
): Promise<JudgeExecutionResult> {
  // Validate Judge0 URL configuration (throws clear error in production if missing)
  getJudgeUrl();

  const normalizedLang = language.toUpperCase();
  const languageId = LANGUAGE_IDS[normalizedLang];
  if (!languageId) {
    throw new Error(`Unsupported language: ${language}. Supported languages: C, JAVA, PYTHON`);
  }

  const payload: Record<string, any> = {
    language_id: languageId,
    source_code: Buffer.from(sourceCode).toString('base64'),
    stdin: Buffer.from(stdin).toString('base64'),
    cpu_time_limit: 5,
    cpu_extra_time: 1,
    wall_time_limit: 10,
    memory_limit: 128000,
    stack_limit: 64000,
    process_limit: 30,
    max_file_size: 1024,
    enable_network: false,
    base64_encoded: true,
  };

  if (expectedOutput !== undefined) {
    payload.expected_output = Buffer.from(expectedOutput).toString('base64');
  }

  try {
    const response = await axios.post(
      `${JUDGE_URL}/submissions?base64_encoded=true&wait=true`,
      payload,
      {
        headers: getHeaders(),
        timeout: 15000,
      }
    );

    let result: SubmissionResult = response.data;
    let statusId = result.status?.id;

    // Poll if Judge0 returned In Queue (1) or Processing (2)
    if ((statusId === 1 || statusId === 2) && result.token) {
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const pollResp = await axios.get(
          `${JUDGE_URL}/submissions/${result.token}?base64_encoded=true`,
          { headers: getHeaders(), timeout: 10000 }
        );
        result = pollResp.data;
        statusId = result.status?.id;
        if (statusId !== 1 && statusId !== 2) break;
      }
    }

    const compileOutput = decodeBase64(result.compile_output);
    const stderr = decodeBase64(result.stderr);
    const stdout = decodeBase64(result.stdout);

    const statusDescription = result.status?.description || 'Unknown';
    const compilationError = statusId === 6;

    // Normalize whitespace/newlines when comparing stdout to expectedOutput
    const normalizeOut = (s: string) =>
      s.replace(/\r\n/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').trim();

    let passed = statusId === 3;
    if (!passed && statusId === 4 && expectedOutput !== undefined) {
      passed = normalizeOut(stdout) === normalizeOut(expectedOutput);
    }

    return {
      passed,
      compilationError,
      compileOutput: compileOutput || '',
      stdout,
      stderr: stderr || '',
      statusDescription,
      token: result.token,
    };
  } catch (err: any) {
    const errorMessage = err.response?.data?.message || err.message || 'Judge execution failed';
    console.error(`Judge service error (${JUDGE_URL}):`, errorMessage);
    throw new Error(`Code judge error: ${errorMessage}`);
  }
}

/**
 * Check the status of an asynchronous submission by token.
 */
export async function checkStatus(token: string): Promise<JudgeExecutionResult> {
  try {
    const response = await axios.get(
      `${JUDGE_URL}/submissions/${token}?base64_encoded=true`,
      {
        headers: getHeaders(),
        timeout: 10000,
      }
    );

    let result: SubmissionResult = response.data;
    let statusId = result.status?.id;

    // Poll if Judge0 returned In Queue (1) or Processing (2)
    if ((statusId === 1 || statusId === 2) && result.token) {
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const pollResp = await axios.get(
          `${JUDGE_URL}/submissions/${result.token}?base64_encoded=true`,
          { headers: getHeaders(), timeout: 10000 }
        );
        result = pollResp.data;
        statusId = result.status?.id;
        if (statusId !== 1 && statusId !== 2) break;
      }
    }

    const compileOutput = decodeBase64(result.compile_output);
    const stderr = decodeBase64(result.stderr);
    const stdout = decodeBase64(result.stdout);

    const statusDescription = result.status?.description || 'Unknown';
    const compilationError = statusId === 6;

    // Normalize whitespace/newlines when comparing stdout to expectedOutput
    const normalizeOut = (s: string) =>
      s.replace(/\r\n/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').trim();

    const passed = statusId === 3;

    return {
      passed,
      compilationError,
      compileOutput: compileOutput || '',
      stdout,
      stderr: stderr || '',
      statusDescription,
      token: result.token,
    };
  } catch (err: any) {
    throw new Error(`Failed to check judge submission status: ${err.message}`);
  }
}

/**
 * Evaluates code against multiple test cases using the external sandboxed judge.
 */
export async function evaluateSubmission(
  language: string,
  sourceCode: string,
  testCases: TestCase[]
): Promise<EvaluationResult> {
  if (testCases.length === 0) {
    return {
      compilationError: false,
      compileOutput: '',
      totalTests: 0,
      passedTests: 0,
      status: 'WRONG_ANSWER',
      safeMessage: 'No test cases configured.',
    };
  }

  // 1. Run the first test case first to verify compilation quickly
  // Let network/config errors propagate so they are not masked as COMPILE_ERROR
  const firstResult = await submitCode(
    language,
    sourceCode,
    testCases[0].input_data,
    testCases[0].expected_output
  );

  // If compilation failed on first test case, return immediately without wasting judge bandwidth
  if (firstResult.compilationError) {
    return {
      compilationError: true,
      compileOutput: firstResult.compileOutput || '(Compilation errors found — check your code)',
      totalTests: testCases.length,
      passedTests: 0,
      status: 'COMPILE_ERROR',
      safeMessage: 'Compiled with error',
    };
  }

  // 2. Since code compiled, evaluate any remaining test cases concurrently in parallel
  const remainingTestCases = testCases.slice(1);
  const remainingResults = await Promise.all(
    remainingTestCases.map(async (tc) => {
      try {
        return await submitCode(language, sourceCode, tc.input_data, tc.expected_output);
      } catch {
        return null;
      }
    })
  );

  const allResults = [firstResult, ...remainingResults];
  let passedTests = 0;
  let overallStatus: 'ACCEPTED' | 'WRONG_ANSWER' | 'COMPILE_ERROR' | 'RUNTIME_ERROR' | 'TIME_LIMIT_EXCEEDED' = 'ACCEPTED';

  for (const result of allResults) {
    if (!result) {
      if (overallStatus === 'ACCEPTED') overallStatus = 'WRONG_ANSWER';
      continue;
    }

    if (result.statusDescription === 'Time Limit Exceeded') {
      overallStatus = 'TIME_LIMIT_EXCEEDED';
    } else if (
      result.statusDescription === 'Runtime Error' ||
      result.statusDescription === 'Runtime Error (NZEC)'
    ) {
      if (overallStatus !== 'TIME_LIMIT_EXCEEDED') {
        overallStatus = 'RUNTIME_ERROR';
      }
    } else if (!result.passed && overallStatus === 'ACCEPTED') {
      overallStatus = 'WRONG_ANSWER';
    }

    if (result.passed) {
      passedTests++;
    }
  }

  if (passedTests === testCases.length) {
    overallStatus = 'ACCEPTED';
  }

  return {
    compilationError: false,
    compileOutput: '',
    totalTests: testCases.length,
    passedTests,
    status: overallStatus,
    safeMessage: 'Compiled without error',
  };
}

// Preserve existing function signature for backwards compatibility across contestService & answers
export const evaluateCode = evaluateSubmission;

export const judgeService = {
  submitCode,
  checkStatus,
  evaluateSubmission,
  evaluateCode,
};

export default judgeService;
