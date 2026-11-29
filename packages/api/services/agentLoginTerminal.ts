/**
 * Parses terminal output for agent login sessions, dropping unsafe controls.
 * The plain-text transcript can also apply cursor movement for interactive prompts.
 *
 * OSC 8 hyperlinks (`ESC ] 8 ; params ; URI ST label ESC ] 8 ; ; ST`) are the
 * one escape whose payload matters: a CLI may show a shortened or wrapped
 * label for a sign-in URL. Unless the label already shows the whole target as
 * one unbroken run of text, the target is written out as plain text after the
 * label so a link never disappears or reaches the browser split in two.
 */

export type TerminalEscapeState = 'text' | 'escape' | 'escape_intermediate' | 'csi'
  | 'control_string' | 'control_string_escape';

export interface TerminalSanitizerState {
  escapeState: TerminalEscapeState;
  outputEndedWithCarriageReturn?: boolean;
  /** Body of the OSC being read; undefined for other control strings or once it is too long. */
  controlString?: string;
  /** The OSC 8 hyperlink whose label is being written. */
  hyperlink?: { uri: string; label: string };
}

type EscapeSequenceState = Exclude<TerminalEscapeState, 'text'>;
type TerminalParserState = TerminalSanitizerState & { csiParameters?: string };

interface TerminalDisplay {
  write(value: string): void;
  csi(parameters: string, command: string): void;
}

const CONTROL_STRING_STARTS = new Set([']', 'P', 'X', '^', '_']);
const C1_CONTROL_STRING_STARTS = new Set(['\u0090', '\u0098', '\u009d', '\u009e', '\u009f']);
const OSC_STARTS = new Set([']', '\u009d']);
const CSI_FINAL_CHARACTER = /[@-~]/u;
const ESCAPE_INTERMEDIATE_CHARACTER = /[ -/]/u;
const UNSAFE_CONTROL_RANGES = [[0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1a], [0x1c, 0x1f], [0x7f, 0x9f]];
/** Longer OSC bodies or labels are not tracked (an OAuth authorize URL is well under this). */
const MAX_TRACKED_LENGTH = 8192;
/** A printable URI with a scheme and no whitespace; anything else in an OSC 8 target is dropped. */
const HYPERLINK_TARGET = /^[a-z][a-z0-9+.-]*:\S+$/iu;

const ESCAPE_TRANSITIONS: Record<
  EscapeSequenceState,
  (value: string) => TerminalEscapeState
> = {
  escape: value => {
    if (value === '[') return 'csi';
    if (CONTROL_STRING_STARTS.has(value)) return 'control_string';
    return ESCAPE_INTERMEDIATE_CHARACTER.test(value) ? 'escape_intermediate' : 'text';
  },
  escape_intermediate: value => (
    ESCAPE_INTERMEDIATE_CHARACTER.test(value) ? 'escape_intermediate' : 'text'
  ),
  csi: value => CSI_FINAL_CHARACTER.test(value) ? 'text' : 'csi',
  control_string: value => {
    if (value === '\u0007' || value === '\u009c') return 'text';
    return value === '\u001b' ? 'control_string_escape' : 'control_string';
  },
  control_string_escape: value => {
    if (value === '\\' || value === '\u009c') return 'text';
    return value === '\u001b' ? 'control_string_escape' : 'control_string';
  },
};

function startEscapeSequence(value: string): EscapeSequenceState | undefined {
  if (value === '\u001b') return 'escape';
  if (value === '\u009b') return 'csi';
  if (C1_CONTROL_STRING_STARTS.has(value)) return 'control_string';
  return undefined;
}

function isUnsafeControlCharacter(value: string): boolean {
  const code = value.charCodeAt(0);
  return UNSAFE_CONTROL_RANGES.some(([start, end]) => code >= start && code <= end);
}

/**
 * Whether the label shows the whole target contiguously and ending at a word
 * boundary, so the browser's whitespace-delimited link detection finds it intact.
 * A label wrapped across rows has line breaks inside the URL and does not count.
 */
function labelShowsTarget(label: string, uri: string): boolean {
  for (let index = label.indexOf(uri); index !== -1; index = label.indexOf(uri, index + 1)) {
    const following = label.charAt(index + uri.length);
    if (following === '' || /\s/u.test(following)) return true;
  }
  return false;
}

/** Plain-text form of a closed hyperlink: its target, unless the label already shows it. */
function closeHyperlink(session: TerminalSanitizerState): string {
  const link = session.hyperlink;
  session.hyperlink = undefined;
  if (!link) return '';
  if (labelShowsTarget(link.label, link.uri)) return '';
  return `${/\S$/u.test(link.label) ? ' ' : ''}${link.uri}`;
}

/** Applies a finished OSC body; returns text to emit. Only OSC 8 (hyperlinks) has any. */
function finishOsc(session: TerminalSanitizerState, body: string): string {
  if (!body.startsWith('8;')) return '';
  const separator = body.indexOf(';', 2);
  if (separator === -1) return '';
  const uri = body.slice(separator + 1);
  const closed = closeHyperlink(session);
  if (HYPERLINK_TARGET.test(uri) && !Array.from(uri).some(isUnsafeControlCharacter)) session.hyperlink = { uri, label: '' };
  return closed;
}

function appendToControlString(session: TerminalSanitizerState, value: string): void {
  if (session.controlString === undefined) return;
  session.controlString = session.controlString.length < MAX_TRACKED_LENGTH ? session.controlString + value : undefined;
}

/** Advances an escape sequence by one character; returns text to emit when it completes an OSC 8. */
function advanceEscape(session: TerminalSanitizerState, state: EscapeSequenceState, value: string): string {
  const next = ESCAPE_TRANSITIONS[state](value);
  session.escapeState = next;
  if (state === 'escape' && next === 'control_string') {
    session.controlString = OSC_STARTS.has(value) ? '' : undefined;
    return '';
  }
  if (state !== 'control_string' && state !== 'control_string_escape') return '';
  if (next === 'text') {
    const body = session.controlString;
    session.controlString = undefined;
    return body === undefined ? '' : finishOsc(session, body);
  }
  if (next === 'control_string') appendToControlString(session, value);
  return '';
}

function writeVisible(session: TerminalSanitizerState, value: string): string {
  const link = session.hyperlink;
  if (link) {
    if (link.label.length < MAX_TRACKED_LENGTH) link.label += value;
    else session.hyperlink = undefined;
  }
  return value;
}

export function sanitizeTerminalChunk(session: TerminalSanitizerState, chunk: string): string {
  return parseTerminalChunk(session, chunk);
}

function trackCsi(
  session: TerminalParserState, display: TerminalDisplay, previousState: EscapeSequenceState, value: string,
): void {
  if (previousState !== 'csi') {
    if (session.escapeState === 'csi') session.csiParameters = '';
    return;
  }
  const parameters = session.csiParameters;
  if (parameters === undefined) return;
  if (session.escapeState === 'text') {
    display.csi(parameters, value);
    session.csiParameters = undefined;
  } else {
    session.csiParameters = parameters.length < 32 ? parameters + value : undefined;
  }
}

function parseTerminalChunk(
  session: TerminalParserState, chunk: string, display?: TerminalDisplay,
): string {
  let sanitized = '';
  const emit = (value: string) => {
    if (display) display.write(value);
    else sanitized += value;
  };
  for (const value of chunk) {
    const state = session.escapeState;
    if (state !== 'text') {
      const visible = advanceEscape(session, state, value);
      if (visible) emit(visible);
      if (display) trackCsi(session, display, state, value);
      continue;
    }
    const escapeState = startEscapeSequence(value);
    if (escapeState) {
      session.escapeState = escapeState;
      session.csiParameters = display && escapeState === 'csi' ? '' : undefined;
      session.controlString = value === '\u009d' ? '' : undefined;
      continue;
    }
    if (value === '\r') {
      writeVisible(session, '\n');
      emit(display ? '\r' : '\n');
      session.outputEndedWithCarriageReturn = true;
      continue;
    }
    if (value === '\n' && session.outputEndedWithCarriageReturn) {
      session.outputEndedWithCarriageReturn = false;
      display?.write('\n');
      continue;
    }
    session.outputEndedWithCarriageReturn = false;
    if (!isUnsafeControlCharacter(value)) emit(writeVisible(session, value));
    else if (value === '\b') display?.write(value);
  }
  return sanitized;
}

export function limitTerminalOutput(output: string, limit: number, earlierOutputRemoved = false): string {
  return earlierOutputRemoved || output.length > limit ? `[Earlier output removed]\n${output.slice(-limit)}` : output;
}

/** Plain-text terminal for OpenCode's prompts, which redraw rows in place. */
export class AgentLoginTerminal implements TerminalDisplay {
  private readonly parser: TerminalParserState = { escapeState: 'text' };
  private readonly lines = [''];
  private row = 0;
  private column = 0;
  private length = 0;
  private trimmed = false;

  constructor(private readonly limit: number, private readonly prefix = '') {}

  append(chunk: string): void {
    parseTerminalChunk(this.parser, chunk, this);
  }

  snapshot(status = ''): string {
    const display = this.lines.join('\n');
    const separator = display && status && !display.endsWith('\n') ? '\n' : '';
    const prefix = this.trimmed ? '' : this.prefix;
    return limitTerminalOutput(prefix + display + separator + status, this.limit, this.trimmed);
  }

  write(value: string): void {
    if (value === '\r') {
      this.column = 0;
    } else if (value === '\n') {
      this.moveDown(1);
      this.column = 0;
    } else if (value === '\b') {
      this.column = Math.max(0, this.column - 1);
    } else {
      const line = this.lines[this.row];
      const text = value.slice(0, this.limit);
      this.column = Math.min(this.column, this.limit - text.length);
      this.replaceLine(line.slice(0, this.column).padEnd(this.column) + text + line.slice(this.column + text.length));
      this.column += text.length;
    }
    this.trimHistory();
  }

  csi(parameters: string, command: string): void {
    if (!/^\d*$/u.test(parameters)) return;
    const count = Math.min(Number(parameters) || 1, this.limit);
    switch (command) {
      case 'A': this.row = Math.max(0, this.row - count); break;
      case 'B': this.moveDown(count); break;
      case 'C': this.column = Math.min(this.limit, this.column + count); break;
      case 'D': this.column = Math.max(0, this.column - count); break;
      case 'G': this.column = count - 1; break;
      case 'J':
        if (Number(parameters) !== 0) break;
        for (const line of this.lines.splice(this.row + 1)) this.length -= line.length + 1;
        this.replaceLine(this.lines[this.row].slice(0, this.column));
        break;
      case 'K':
        if (Number(parameters) === 0) this.replaceLine(this.lines[this.row].slice(0, this.column));
        if (parameters === '2') this.replaceLine('');
        break;
    }
    this.trimHistory();
  }

  private moveDown(count: number): void {
    this.row += count;
    while (this.lines.length <= this.row) {
      this.lines.push('');
      this.length++;
    }
  }

  private replaceLine(line: string): void {
    this.length += line.length - this.lines[this.row].length;
    this.lines[this.row] = line;
  }

  private trimHistory(): void {
    let remove = 0;
    while (this.length > this.limit && remove < this.row) {
      this.length -= this.lines[remove].length + 1;
      remove++;
    }
    if (remove) {
      this.lines.splice(0, remove);
      this.row -= remove;
      this.trimmed = true;
    }
  }
}
