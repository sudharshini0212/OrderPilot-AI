import { AsyncLocalStorage } from 'async_hooks';
import type { UserRole } from '../../shared/types.ts';

export interface AuthSessionContext {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  isDemoSession: boolean;
}

export const authContextStorage = new AsyncLocalStorage<AuthSessionContext>();

export function getCurrentAuthContext(): AuthSessionContext | undefined {
  return authContextStorage.getStore();
}
