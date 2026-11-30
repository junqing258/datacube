import { type RequestSession } from './session.types';

export type InvocationOrigin = 'web' | 'api' | 'mcp';

/**
 * The identity a business service acts for. Browser sessions and MCP API keys
 * both resolve to this shape so permission checks never read cookies directly.
 */
export interface InvocationIdentity {
  spaceId: string;
  userId: string;
  role: string | null;
  /** API key used by an external client; null for browser calls. */
  keyId: string | null;
  origin: InvocationOrigin;
  /** Effective scopes for an MCP key (space configuration already intersected). */
  scopes: string[];
}

export function sessionIdentity(session: RequestSession, spaceId: string): InvocationIdentity {
  return {
    spaceId,
    userId: session.userId,
    role: session.role,
    keyId: null,
    origin: 'web',
    scopes: [],
  };
}

export function isMcp(identity: InvocationIdentity) {
  return identity.origin === 'mcp';
}

export function hasScope(identity: InvocationIdentity, ...scopes: string[]) {
  if (identity.origin !== 'mcp') return true;
  return scopes.every((scope) => identity.scopes.includes(scope));
}
