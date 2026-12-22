/** Exit codes are part of the CLI contract (see `reel llms`). */
export const ExitCode = {
  ok: 0,
  error: 1,
  invalidInput: 2,
  budgetExceeded: 3,
  awaitingReview: 4,
  providerFailure: 5,
  policyRefusal: 6,
} as const;
export type ExitCodeName = keyof typeof ExitCode;

export interface Issue {
  file?: string;
  path?: string;
  message: string;
}

export class ReelError extends Error {
  readonly code: ExitCodeName;
  readonly issues: Issue[];
  readonly details: unknown;
  constructor(code: ExitCodeName, message: string, opts: { issues?: Issue[]; details?: unknown; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'ReelError';
    this.code = code;
    this.issues = opts.issues ?? [];
    this.details = opts.details;
  }
  get exitCode(): number {
    return ExitCode[this.code];
  }
}

export const invalid = (message: string, issues: Issue[] = []) => new ReelError('invalidInput', message, { issues });
export const policy = (message: string, details?: unknown) => new ReelError('policyRefusal', message, { details });
