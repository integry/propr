/** When the selected model requires a newer bundled CLI, check the actual runtime binary. */
export function antigravityCliVersionGuard(model: string | undefined): readonly string[] {
    if (model !== 'gemini-helium') return [];
    // Run in the non-root agent shell without consuming the task's stdin.
    // Compare the stable version as three base-1,000,000 fields (1, 6, 1).
    return [
        'if ! agy_version=$(agy --version </dev/null 2>/dev/null) ||',
        String.raw`    ! [[ "$agy_version" =~ ^v?([0-9]{1,6})\.([0-9]{1,6})\.([0-9]{1,6})(\+[a-zA-Z0-9.-]+)?$ ]] ||`,
        '    (( 10#${BASH_REMATCH[1]} * 1000000000000 + 10#${BASH_REMATCH[2]} * 1000000 + 10#${BASH_REMATCH[3]} < 1000006000001 )); then',
        "    printf '%s\\n' 'Gemini Helium requires Antigravity CLI 1.6.1 or later. Update the agent runtime and retry.' >&2",
        '    exit 2',
        'fi',
    ];
}
