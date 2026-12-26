export type AndroidErrorCode =
  | "INVALID_ARGUMENT"
  | "TOOLS_MISSING"
  | "ADB_ERROR"
  | "DEVICE_NOT_FOUND"
  | "DEVICE_OFFLINE"
  | "DEVICE_NOT_ATTACHED"
  | "DEVICE_BUSY"
  | "DEVICE_CHANGED"
  | "NO_DEVICE"
  | "BOOT_TIMEOUT"
  | "EMULATOR_EXIT"
  | "BOOT_NOT_APPROVED"
  | "NOT_FOUND"
  | "AMBIGUOUS"
  | "NO_SNAPSHOT"
  | "TIMEOUT"
  | "UNSUPPORTED"
  | "WORKSPACE"
  | "CANCELLED";

export interface AndroidErrorData {
  code: AndroidErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export class AndroidError extends Error {
  readonly code: AndroidErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AndroidErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AndroidError";
    this.code = code;
    this.details = details;
  }

  toJSON(): AndroidErrorData {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isAndroidError(err: unknown): err is AndroidError {
  return err instanceof AndroidError;
}

export function asAndroidError(err: unknown, fallbackCode: AndroidErrorCode = "ADB_ERROR"): AndroidError {
  if (isAndroidError(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new AndroidError(fallbackCode, message);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
