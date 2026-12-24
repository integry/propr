import { CLI_COMMAND_SHAPES } from './cliCommandShapes.js';

const knownPath = (path: string): boolean => Object.hasOwn(CLI_COMMAND_SHAPES, path);
const isOption = (arg: string): boolean => arg === '--' || /^-{1,2}[a-z]/i.test(arg);

/** Recognize only clear CLI-shaped text for refusal. Never evaluate shell
 * syntax, execute commands, unquote their contents or dispatch CLI actions.
 *
 * Exact paths and positional arities follow the generated CLI snapshot.
 * Quoted arguments count as one slot. Extra unquoted free text, including
 * variadic prose, remains an issue request rather than an implicit command;
 * a user can always mark unsupported CLI intent with "/" or "propr-cli".
 */
export function explicitProprCommand(plain: string): boolean {
  const [name, ...args] = plain.trim().match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? [];
  if (name !== 'propr') return false;
  if (!args.length || isOption(args[0])) return true;
  if (args[0] === 'help') return args.length === 1 || isOption(args[1]) || knownPath(args.slice(1).join(' '));

  // Paths include their parent groups and aliases, so stop at the first
  // non-command token instead of interpreting any following prose as a path.
  let path = '', consumed = 0;
  for (const token of args) {
    const next = path ? path + ' ' + token : token;
    if (!knownPath(next)) break;
    path = next;
    consumed++;
  }
  if (!path) return false;
  const [required, slots] = CLI_COMMAND_SHAPES[path];
  const positional = args.slice(consumed);
  // A flag in a syntactically plausible position is explicit CLI syntax;
  // prose that mentions a flag after excess words stays prose.
  const option = positional.findIndex(isOption);
  if (option >= 0) return option <= slots;
  // An exact registered path, even if a required argument is missing, is
  // clearly command-shaped (and should not accidentally start new work).
  return positional.length === 0 || (positional.length >= required && positional.length <= slots);
}
