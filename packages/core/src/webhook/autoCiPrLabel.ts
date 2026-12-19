/** Only the configured pull-request label opts a PR into automatic CI repairs.
 * Unlike ordinary comment triggers, neither an issue-processing label nor a keyword is enough. */
export async function hasAutoCiPrLabel(labels: unknown): Promise<boolean> {
    if (!Array.isArray(labels) || !labels.length) return false;
    const { loadPrLabel } = await import('../config/configManager.js');
    const required = await loadPrLabel({ fresh: true });
    return typeof required === 'string' && required.trim().length > 0
        && labels.some(label => (typeof label === 'string' ? label : label?.name) === required);
}
