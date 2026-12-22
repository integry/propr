/** Trim only the specified characters, without reconsidering earlier matches. */
export function trimTrailing(text: string, characters: string): string {
    let end = text.length;
    while (end > 0 && characters.includes(text[end - 1])) end--;
    return text.slice(0, end);
}

/** Spaces and tabs at the edges of an inline source fragment; internal and other whitespace is literal. */
export function trimHorizontal(text: string): string {
    return trimTrailing(text.replace(/^[ \t]+/, ''), ' \t');
}
