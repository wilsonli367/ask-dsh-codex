import type { ViewMode } from "../shared/types.ts";

export interface SurfaceLockState {
  initializedSurface: boolean;
  isGlobalSurface: boolean;
  lockedRootConversationId: string | null;
}

export function canCrossSession(
  lock: Pick<SurfaceLockState, "initializedSurface" | "isGlobalSurface">
): boolean {
  return lock.initializedSurface && lock.isGlobalSurface;
}

export function resolveEffectiveView(
  view: ViewMode,
  lock: Pick<SurfaceLockState, "initializedSurface" | "isGlobalSurface">
): ViewMode {
  return canCrossSession(lock) ? view : "session";
}

export interface SessionNodeRef {
  conversationId: string;
  parentConversationId: string | null;
}

export interface ActiveSessionRef {
  summary: SessionNodeRef;
  children?: readonly { conversationId: string }[];
  externalCosts?: {
    runs?: readonly { fromSubagent: boolean; sourceConversationId?: string }[];
  };
}

export function findRootConversationId(
  sessions: readonly SessionNodeRef[],
  conversationId: string,
  activeSession?: ActiveSessionRef | null
): string {
  const parentById = new Map<string, string | null>();
  for (const s of sessions) {
    parentById.set(s.conversationId, s.parentConversationId ?? null);
  }
  if (activeSession?.summary) {
    parentById.set(
      activeSession.summary.conversationId,
      activeSession.summary.parentConversationId ?? null
    );
  }
  let current = conversationId;
  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    const parent = parentById.get(current) ?? null;
    if (!parent) break;
    current = parent;
  }
  return current;
}

export function isConversationAllowedInSidePane(
  candidateId: string,
  lockedRootConversationId: string | null,
  sessions: readonly SessionNodeRef[],
  activeSession?: ActiveSessionRef | null
): boolean {
  if (!candidateId) return false;
  if (!lockedRootConversationId) return true;
  if (candidateId === lockedRootConversationId) return true;
  if (findRootConversationId(sessions, candidateId, activeSession) === lockedRootConversationId) {
    return true;
  }
  if (activeSession?.summary) {
    const activeInTree =
      activeSession.summary.conversationId === lockedRootConversationId ||
      findRootConversationId(sessions, activeSession.summary.conversationId, activeSession) ===
        lockedRootConversationId;
    if (activeInTree) {
      if (activeSession.children?.some((c) => c.conversationId === candidateId)) return true;
      if (activeSession.summary.parentConversationId === candidateId) return true;
      if (
        activeSession.externalCosts?.runs?.some(
          (r) => r.fromSubagent && r.sourceConversationId === candidateId
        )
      ) {
        return true;
      }
    }
  }
  return false;
}
