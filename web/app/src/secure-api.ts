export interface SecureUser {
  id: string;
  email: string;
  name: string;
}
export class SecureError extends Error {
  status: number;
  code: string;
  retryable: boolean;
  constructor(message: string, status: number, code: string, retryable: boolean) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}
export const IDENTITY_LOST = "sessionvault-identity-lost";
export function identityLost(): never {
  window.dispatchEvent(new Event(IDENTITY_LOST));
  throw new SecureError(
    "Your account changed or your session expired. Sign in again.",
    401,
    "IDENTITY_CHANGED",
    false,
  );
}
export async function api<T>(path: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : method,
    credentials: "same-origin",
    cache: "no-store",
    headers: body === undefined ? {} : { "Content-Type": "application/json", "X-SessionVault-Request": "1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) {
    const error = value?.error;
    throw new SecureError(
      error?.message ?? value?.message ?? "The server could not complete this request. Please retry.",
      response.status,
      error?.code ?? value?.code ?? "REQUEST_FAILED",
      error?.retryable === true,
    );
  }
  return value as T;
}
export async function getIdentity(): Promise<SecureUser | null> {
  try {
    const value = await api<{ user: SecureUser } | null>("/api/auth/get-session");
    return value?.user ?? null;
  } catch (failure) {
    if (failure instanceof SecureError && failure.status === 401) return null;
    throw failure;
  }
}
/** Validate before and after requests: another tab can change the shared auth cookie. */
export async function ownerRequest<T>(
  userId: string,
  path: string,
  body?: unknown,
  method = "POST",
): Promise<T> {
  if ((await getIdentity())?.id !== userId) identityLost();
  try {
    const value = await api<T>(path, body, method);
    if ((await getIdentity())?.id !== userId) identityLost();
    return value;
  } catch (error) {
    if (
      error instanceof SecureError &&
      (error.status === 401 ||
        /WRONG_USER|OWNER_MISMATCH|IDENTITY_CHANGED|USER_MISMATCH|ACCOUNT_MISMATCH/i.test(error.code))
    )
      identityLost();
    throw error;
  }
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Request failed. Keep this tab open and retry.";
}
