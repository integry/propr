import { Argument, InvalidArgumentError } from "commander";
import { requireNonBlankId } from "./identifiers.js";

/** Commander only invokes this parser for explicitly supplied values. Empty
 * optional IDs are errors, but an omitted optional ID keeps its old default. */
export function parseIdentifier(value: string): string {
  try {
    return requireNonBlankId(value, "Identifier");
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
}

/** Declare an identifier positional argument at its existing schema location. */
export function identifierArgument(syntax: string): Argument {
  return new Argument(syntax).argParser(parseIdentifier);
}
