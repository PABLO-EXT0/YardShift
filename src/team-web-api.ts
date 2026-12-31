import type { BoardSnapshot, MutationResult } from './types';

export const isTeamWeb = (): boolean => import.meta.env.VITE_YARDSHIFT_TEAM_WEB === '1';

export interface WebMember {
  id: string;
  name: string;
  device: string;
  role: 'owner' | 'team_admin' | 'dispatcher' | 'viewer';
  joined_at: string;
}
export interface WebSession {
  ready: boolean;
  workspace: string | null;
  revision: number | null;
  preferences_revision: number | null;
  member: WebMember | null;
}
export interface WebChange {
  id: string;
  revision: number;
  timestamp: string;
  name: string;
  device: string;
  summary: string;
}
export interface WebAccountSummary {
  member: WebMember;
  has_password: boolean;
  recovery_enabled: boolean;
}
export interface WebPasswordPrompt {
  needs_password: true;
  member_name: string;
  code: string | null;
}

export class WebRequestError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

let boardRevision: () => number | undefined = () => undefined;
export function bindTeamWebBoardRevision(read: () => number | undefined): void { boardRevision = read; }

export async function webRequest<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch('/web/' + path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  });
  if (!response.ok) {
    let extra: { message?: string } = {};
    if (response.headers.get('content-type')?.includes('application/json')) {
      extra = await response.json().catch(() => ({}));
    }
    const message = extra.message && !['Unauthorized','Forbidden','Conflict'].includes(extra.message)
      ? extra.message
      : ({
        400: 'Check the information you entered.',
      401: 'That password or recovery code is not valid.',
        403: 'Your account does not have permission for this action.',
        409: 'That request conflicts with existing workspace data.',
        422: 'Choose a less predictable password.',
      429: 'Too many attempts. Wait a while, then try again.',
      } as Record<number, string>)[response.status] || 'YardShift could not complete this request.';
    if (response.status === 401 && !['login','enroll','recover','password'].includes(path)) {
      window.dispatchEvent(new Event('ys:web-session-ended'));
    }
    throw new WebRequestError(response.status, message);
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export function webBoard(date: string): Promise<BoardSnapshot> {
  return webRequest('board/' + encodeURIComponent(date));
}

export function webRead<T>(kind: string, input: object): Promise<T> {
  return webRequest('read', 'POST', { ...input, kind });
}

export function webAction(kind: string, date: string, input: object): Promise<MutationResult> {
  const revision = boardRevision();
  if (revision === undefined) throw new Error('Wait for the shared board to load first.');
  return webRequest('action', 'POST', { ...input, kind, date, revision });
}
