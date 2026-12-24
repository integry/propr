import type { Command } from "commander";

/** Inert command paths and positional arity; no action handlers or option values. */
export function renderSlackCliCommandShapes(root: Command): string {
  const shapes = new Map<string, readonly [number, number]>();
  function visit(command: Command, parent: string[]): void {
    const required = command.registeredArguments.filter(arg => arg.required).length;
    // Even for variadic arguments, retain only the declared slots. Slack
    // treats surplus unquoted free text as prose rather than CLI intent.
    const slots = command.registeredArguments.length;
    for (const name of [command.name(), ...command.aliases()]) {
      const path = [...parent, name];
      shapes.set(path.join(" "), [required, slots]);
      for (const child of command.commands) visit(child, path);
    }
  }
  for (const command of root.commands) visit(command, []);
  return `// Generated from the registered CLI syntax. Do not edit by hand.
// Regenerate: node --import tsx packages/cli/scripts/generate-slack-command-shapes.ts
export const CLI_COMMAND_SHAPES: Readonly<Record<string, readonly [number, number]>> = {
${[...shapes.keys()].sort().map(path => `  ${JSON.stringify(path)}: ${JSON.stringify(shapes.get(path))},`).join("\n")}
};
`;
}
