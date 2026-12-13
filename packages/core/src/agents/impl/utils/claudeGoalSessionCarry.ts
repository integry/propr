import fs from 'node:fs';
import path from 'node:path';
import type { GoalSessionCarry, GoalSessionLayout } from '../../runtime/goalSessionState.js';

/**
 * Claude Code goals on runtimes without bind mounts (Sprites, Fly Machines).
 *
 * A Claude session is one transcript, `~/.claude/projects/<cwd key>/<session
 * id>.jsonl`, and `--resume <id>` continues it from that file alone: it holds
 * the conversation and the native goal's `goal_status` records. The cwd key
 * comes from the working directory, which is `/home/node/workspace` on every
 * runtime, so a transcript written by a Docker goal resumes remotely and back.
 *
 * On Docker the agent's configuration is mounted as `~/.claude`, so the
 * transcript is already there. A remote step gets a per-run credential copy
 * instead, and only the goal's transcript is carried into and out of it (see
 * goalSessionState.ts). The worker keeps it in the same place Docker does, the
 * agent configuration's project directory, so the goal protocol reads it from
 * one path whatever the runtime.
 */

/** The project key of `/home/node/workspace`: Claude replaces `/` with `-`. */
export const CLAUDE_WORKSPACE_PROJECT_KEY = '-home-node-workspace';
/** The project directory inside a remote run, the root of the carried store. */
export const CLAUDE_REMOTE_PROJECT_DIR = `/home/node/.claude/projects/${CLAUDE_WORKSPACE_PROJECT_KEY}`;

/** The session ID becomes a file name, so it must be one Claude assigns (a UUID). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CLAUDE_GOAL_SESSION_OUTGROWN_ADVICE = 'The Claude Code session has outgrown what a remote goal step can carry. '
    + 'Continue this goal on the Docker runtime, which resumes the same session, or start a new goal.';

/** The goal session's transcript file name. */
export function claudeGoalTranscriptName(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) throw new Error(`Invalid Claude session ID for a remote goal step: ${JSON.stringify(sessionId)}`);
    return `${sessionId}.jsonl`;
}

/** Only the goal's own transcript travels; other sessions in the project directory never do. */
export function claudeGoalSessionLayout(sessionId: string): GoalSessionLayout {
    return { include: [claudeGoalTranscriptName(sessionId)], outgrownAdvice: CLAUDE_GOAL_SESSION_OUTGROWN_ADVICE };
}

/** How the in-run wrapper carries the transcript; SIGINT ends Claude's turn as Ctrl+C does, with the transcript written. */
export function claudeGoalSessionCarry(sessionId: string): GoalSessionCarry {
    return { ...claudeGoalSessionLayout(sessionId), root: CLAUDE_REMOTE_PROJECT_DIR, interruptSignal: 'SIGINT' };
}

/** The worker's copy of the project directory, where Docker goals keep their transcripts too; created if missing. */
export function prepareClaudeGoalSessionStore(configPath: string): string {
    const dir = path.join(configPath, 'projects', CLAUDE_WORKSPACE_PROJECT_KEY);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`The Claude project directory ${dir} is not a directory`);
    return dir;
}
