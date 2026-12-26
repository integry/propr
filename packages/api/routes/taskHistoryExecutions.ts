type Row = Record<string, unknown>;

/** The original metadata stays intact even if no execution can be attributed. */
export function historyMetadata(row: Row): Row | null {
  return row.metadata
    ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata as Row)
    : null;
}

function identity(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value !== 'unknown' ? value : null;
}

function timestamp(value: unknown): number | null {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function rowId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

interface Marker {
  id: number;
  session: string;
  at: number;
  preparingSince: number | null;
  nextBoundary: number | null;
  completionOnly: boolean;
  reserved: boolean;
}

const terminal = new Set(['completed', 'failed', 'cancelled', 'post_processing', 'pending']);
function annotation(metadata: Row | null, state: unknown): boolean {
  if (typeof metadata?.previousState === 'string' && metadata.previousState !== state) return false;
  return !!(metadata?.event || metadata?.agentWatchdog || metadata?.autoMergeDecision || metadata?.syntheticRouting);
}

function completionMarker(row: Row): boolean {
  return terminal.has(String(row.state)) || (typeof row.reason === 'string' && /\bexecution completed\b/i.test(row.reason));
}

function closesMarker(row: Row, active: Marker, session: string | null): boolean {
  return session !== null && active.session === session && completionMarker(row);
}

/**
 * A session-start history entry, not every copy of a session id. The normal
 * worker writes a second "execution completed" entry for the same call;
 * goal steps write repeated start entries as their saved session resumes.
 * Keep the first marker of a run and close its window at a later lifecycle
 * boundary. A completion-only marker can supply evidence if no start survived.
 */
function runMarkers(history: Row[], reserved: Set<number>): Marker[] {
  const markers: Marker[] = [];
  let active: Marker | null = null;
  let preparingSince: number | null = null;
  // The route reads timestamp ASC, history_id ASC. State timestamps are
  // assigned before asynchronous SQLite publication, so append ids alone
  // can invert real lifecycle transitions and associate a later run's metrics
  // with an earlier session marker.
  for (const row of history) {
    const meta = historyMetadata(row);
    const id = rowId(row.history_id);
    const at = timestamp(row.timestamp);
    if (id === null || at === null || annotation(meta, row.state)) continue;

    const session = identity(meta?.sessionId);
    if (active && closesMarker(row, active, session)) {
      active.nextBoundary = at;
      active.reserved ||= reserved.has(id);
      active = null;
      preparingSince = null;
      continue;
    }
    const previousPreparation = preparingSince;
    if (row.state === 'processing' || terminal.has(String(row.state))) {
      if (active) {
        active.nextBoundary = at;
        active = null;
      }
      preparingSince = row.state === 'processing' ? preparingSince ?? at : null;
    }
    if (!session) continue;
    if (active) active.nextBoundary = at;
    const completionOnly = completionMarker(row);
    const marker: Marker = {
      id, session, at, preparingSince: completionOnly ? previousPreparation : preparingSince,
      nextBoundary: completionOnly ? at : null, completionOnly, reserved: reserved.has(id),
    };
    markers.push(marker);
    active = completionOnly ? null : marker;
    preparingSince = null;
  }
  return markers;
}

function executionInterval(row: Row): { start: number; end: number } | null {
  const start = timestamp(row.start_time);
  if (start === null) return null;
  const duration = typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms) && row.duration_ms >= 0
    ? row.duration_ms : null;
  const end = row.end_time === undefined || row.end_time === null
    ? (duration === null ? start : start + duration)
    : timestamp(row.end_time);
  return end !== null && Number.isFinite(end) && end >= start ? { start, end } : null;
}

function belongsToMarker(marker: Marker, interval: { start: number; end: number }): boolean {
  const { start, end } = interval;
  const { at, preparingSince, nextBoundary, completionOnly } = marker;
  if (nextBoundary !== null && (nextBoundary < at || end > nextBoundary)) return false;
  if (preparingSince !== null && (preparingSince > at || start < preparingSince)) return false;
  if (completionOnly) return preparingSince !== null || end === at;
  // The persisted execution start is estimated from the duration at recording
  // time. The callback may precede that estimate; a complete lifecycle window
  // can still establish ownership, even when the timestamps do not overlap.
  return (start <= at && end >= at) ||
    (preparingSince !== null && nextBoundary !== null && start >= at && start < nextBoundary);
}

function exactMatches(history: Row[], executions: Row[]): Map<number, Row[]> {
  const knownIds = new Set(history.map(row => rowId(row.history_id)).filter((id): id is number => id !== null));
  const exact = new Map<number, Row[]>();
  for (const execution of executions) {
    const id = rowId(execution.history_id);
    if (id === null || !knownIds.has(id)) continue;
    const group = exact.get(id) ?? [];
    group.push(execution);
    exact.set(id, group);
  }
  return exact;
}

function markersBySession(history: Row[], reserved: Set<number>): Map<string, Marker[]> {
  const bySession = new Map<string, Marker[]>();
  for (const marker of runMarkers(history, reserved)) {
    const group = bySession.get(marker.session) ?? [];
    group.push(marker);
    bySession.set(marker.session, group);
  }
  for (const markers of bySession.values()) {
    // At one timestamp there is no evidence which resumed step was meant.
    // Exact ids already matched above remain authoritative.
    const counts = new Map<number, number>();
    for (const marker of markers) counts.set(marker.at, (counts.get(marker.at) ?? 0) + 1);
    for (const marker of markers) if ((counts.get(marker.at) ?? 0) > 1) marker.reserved = true;
  }
  return bySession;
}

function legacyMatches(bySession: Map<string, Marker[]>, executions: Row[]): Map<number, Row> {
  const matches = new Map<number, Array<{ execution: Row; unique: boolean }>>();
  for (const execution of executions) {
    if (execution.history_id !== undefined && execution.history_id !== null) continue;
    const session = identity(execution.session_id);
    const interval = executionInterval(execution);
    if (!session || !interval) continue;
    const candidates = (bySession.get(session) ?? []).filter(marker => belongsToMarker(marker, interval));
    for (const marker of candidates) {
      if (marker.reserved) continue;
      const group = matches.get(marker.id) ?? [];
      group.push({ execution, unique: candidates.length === 1 });
      matches.set(marker.id, group);
    }
  }
  const result = new Map<number, Row>();
  for (const [id, group] of matches) {
    if (group.length === 1 && group[0].unique) result.set(id, group[0].execution);
  }
  return result;
}

/**
 * Match exact persisted history ids first. A legacy row has no durable edge;
 * match only when both the run marker and the execution have exactly one
 * possible counterpart. Never repeat an execution on several same-session
 * rows, nor arbitrarily choose between tied or overlapping candidates.
 */
export function attributeHistoryExecutions(history: Row[], executions: Row[]): Map<number, Row> {
  const exact = exactMatches(history, executions);
  const result = legacyMatches(markersBySession(history, new Set(exact.keys())), executions);
  for (const [id, group] of exact) if (group.length === 1) result.set(id, group[0]);
  return result;
}
