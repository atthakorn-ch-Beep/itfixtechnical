import type { UserRole } from '../shared/srs';

export interface AuthUser {
  user_id: string;
  email: string;
  display_name: string;
  role: UserRole;
  linked_entity_id?: string;
  is_preview?: boolean;
}

export interface AuthStatusResponse {
  envPasscodeConfigured: boolean;
  adminClaimed: boolean;
  setupRequired: boolean;
  sampleCenters: { center_id: string; center_name: string }[];
  sampleTechnicians: { technician_id: string; technician_name: string; center_id: string }[];
}

// Held strictly in JS memory (never localStorage or sessionStorage)
let memoryToken: string | null = null;

export function setAuthToken(token: string | null): void {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

export class ApiError extends Error {
  public status: number;
  public errorCode: string;
  public fieldErrors?: Record<string, string[]>;

  constructor(status: number, message: string, errorCode = 'API_ERROR', fieldErrors?: Record<string, string[]>) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
    this.fieldErrors = fieldErrors;
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (memoryToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }

  const res = await fetch(path, { ...options, headers });
  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    if (contentType.includes('application/json')) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(
        res.status,
        data.message ?? `เกิดข้อผิดพลาด (${res.status})`,
        data.errorCode ?? 'API_ERROR',
        data.fieldErrors,
      );
    }
    throw new ApiError(res.status, `เกิดข้อผิดพลาดในการเชื่อมต่อ (${res.status})`);
  }
  if (contentType.includes('application/json')) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}

export async function downloadAuthorizedFile(path: string, filename: string): Promise<void> {
  const headers = new Headers();
  if (memoryToken) headers.set('Authorization', `Bearer ${memoryToken}`);
  const res = await fetch(path, { headers });
  if (!res.ok) {
    throw new ApiError(res.status, 'ไม่สามารถดาวน์โหลดไฟล์สำรองได้');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
