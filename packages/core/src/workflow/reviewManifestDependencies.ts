/** Exact name extraction for manifests whose dependency sections may be far
 * outside a normal three-line diff hunk. Only names, never values, leave this
 * parser. Comparing whole documents also distinguishes additions from bumps
 * and moves between dependency groups. */
import { parse as parseToml } from 'smol-toml';
import { parseDocument } from 'yaml';

export type ReviewManifestKind = 'pyproject' | 'cargo' | 'pipfile' | 'pubspec';

export function reviewManifestKind(path: string): ReviewManifestKind | undefined {
    switch (path.split('/').pop()?.toLowerCase()) {
    case 'pyproject.toml': return 'pyproject';
    case 'cargo.toml': return 'cargo';
    case 'pipfile': return 'pipfile';
    case 'pubspec.yaml': return 'pubspec';
    default: return undefined;
    }
}

type Table = Record<string, unknown>;
const own = (table: Table, key: string): unknown => Object.hasOwn(table, key) ? table[key] : undefined;
function asTable(value: unknown): Table {
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unsupported dependency manifest structure');
    return value as Table;
}
const section = (table: Table, key: string): Table => asTable(own(table, key));
const PACKAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
function validName(name: string): string {
    if (!PACKAGE_NAME.test(name)) throw new Error('Unsupported dependency name');
    return name;
}

function mapNames(table: Table, key: string): string[] {
    return Object.keys(section(table, key)).map(validName);
}

const REQUIREMENT_NAME = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?=\s|[<>=!~;@[]|$)/;
function requirementNames(value: unknown, includes = false): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error('Unsupported dependency requirements');
    const names: string[] = [];
    for (const requirement of value) {
        // PEP 735 group references are not package declarations. Their actual
        // requirements are already collected from the referenced groups.
        if (includes && requirement && typeof requirement === 'object' && !Array.isArray(requirement)
            && Object.keys(requirement).length === 1 && typeof own(requirement as Table, 'include-group') === 'string') continue;
        const name = typeof requirement === 'string' ? REQUIREMENT_NAME.exec(requirement)?.[1] : undefined;
        if (!name) throw new Error('Unsupported dependency requirement');
        names.push(validName(name));
    }
    return names;
}

function poetryNames(poetry: Table): string[] {
    const direct = [...mapNames(poetry, 'dependencies'), ...mapNames(poetry, 'dev-dependencies')];
    const groups = Object.values(section(poetry, 'group')).flatMap(group => mapNames(asTable(group), 'dependencies'));
    // Poetry's Python interpreter constraint is not a package dependency.
    return [...direct, ...groups].filter(name => name.toLowerCase() !== 'python');
}

function pyprojectNames(root: Table): string[] {
    const project = section(root, 'project');
    const optional = Object.values(section(project, 'optional-dependencies')).flatMap(value => requirementNames(value));
    const groups = Object.values(section(root, 'dependency-groups')).flatMap(value => requirementNames(value, true));
    const poetry = section(section(root, 'tool'), 'poetry');
    const build = requirementNames(own(section(root, 'build-system'), 'requires'));
    return [...requirementNames(own(project, 'dependencies')), ...optional, ...groups, ...poetryNames(poetry), ...build];
}

function cargoNames(root: Table): string[] {
    // Dotted dependency tables and target-specific dependencies are represented
    // by the parser as ordinary named keys in their containing dependency map.
    const scopes = [root, section(root, 'workspace'), ...Object.values(section(root, 'target')).map(asTable)];
    return scopes.flatMap(scope => ['dependencies', 'dev-dependencies', 'build-dependencies'].flatMap(key => mapNames(scope, key)));
}

function parsePubspec(content: string): unknown {
    // Refuse YAML alias expansion rather than materializing an unbounded graph.
    // Keep diagnostics private: parser warnings may quote manifest values.
    const document = parseDocument(content, { logLevel: 'silent', uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error('Unsupported pubspec manifest');
    return document.toJS({ maxAliasCount: 0 });
}

function manifestNames(kind: ReviewManifestKind, content: string): string[] {
    if (!content.trim()) return [];
    const parsed: unknown = kind === 'pubspec' ? parsePubspec(content) : parseToml(content);
    const root = asTable(parsed === null && kind === 'pubspec' ? undefined : parsed);
    switch (kind) {
    case 'pyproject': return pyprojectNames(root);
    case 'cargo': return cargoNames(root);
    case 'pipfile': return [...mapNames(root, 'packages'), ...mapNames(root, 'dev-packages')];
    case 'pubspec': return [...mapNames(root, 'dependencies'), ...mapNames(root, 'dev_dependencies')];
    }
}

/** Both inputs must be complete manifest texts (empty for a missing side).
 * Syntax errors or unsupported dependency structures throw, never report an
 * apparently complete empty result. */
export function manifestDependencyAdditions(kind: ReviewManifestKind, before: string, after: string): string[] {
    const canonical = (name: string) => kind === 'pyproject' || kind === 'pipfile'
        ? name.toLowerCase().replace(/[-_.]+/g, '-') : name.toLowerCase();
    const known = new Set(manifestNames(kind, before).map(canonical));
    const added: string[] = [];
    for (const name of manifestNames(kind, after)) {
        const key = canonical(name);
        if (known.has(key)) continue;
        known.add(key);
        added.push(name);
    }
    return added;
}
