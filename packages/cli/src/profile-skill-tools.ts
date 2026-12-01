/**
 * MCP Skills V1 — « required tools » of a skill versus the tools the profile
 * effectively authorizes. Read-only: nothing here changes a profile's rights.
 *
 * Scope of the check (V1): the Calame document tools, whose MCP names are
 * stable and unprefixed. Relational tools are namespaced per source and are
 * not checked (documented in docs/mcp-skills.md).
 *
 * The availability rules mirror `registerToolsViaAdapters`
 * (routes/serve/registration.ts) without importing nor changing it:
 *   - read tools: the profile has at least one document scope (its own
 *     `scopes` or its configurations' merged document scopes) on a live,
 *     non-deleted source of the SAME tenant;
 *   - write tools: additionally `documentWrite.enabled === true` and at least
 *     one listed writable source is one of those sources and of type `local`.
 */
import type { ScopeSelection, ServeConfiguration } from '@calame/core';
import type { CalameDatabase } from './database.js';
import { lookupLiveRagSource } from './rag-source-lookup.js';
import { readConfigurationsFile } from './routes/configurations.js';
import { mergeConfigurations } from './routes/serve/tool-merger.js';

export const SKILL_DOCUMENT_READ_TOOLS = [
  'rag_search',
  'rag_list_sources',
  'rag_list_folders',
  'rag_list_documents',
  'rag_get_document',
] as const;

export const SKILL_DOCUMENT_WRITE_TOOLS = ['rag_write_document', 'rag_append_note'] as const;

/** Every tool name a skill text is checked against, in display order. */
export const SKILL_CHECKED_TOOLS: readonly string[] = [
  ...SKILL_DOCUMENT_READ_TOOLS,
  ...SKILL_DOCUMENT_WRITE_TOOLS,
];

/**
 * Tool names a skill relies on: every checked tool named in its description or
 * instructions (whole-word match), in {@link SKILL_CHECKED_TOOLS} order.
 */
export function detectSkillRequiredTools(content: {
  description: string;
  instructions: string;
}): string[] {
  const text = `${content.description}\n${content.instructions}`;
  return SKILL_CHECKED_TOOLS.filter((tool) =>
    new RegExp(`(^|[^A-Za-z0-9_])${tool}(?![A-Za-z0-9_])`).test(text),
  );
}

interface StoredProfile {
  sources?: string[];
  scopes?: Record<string, ScopeSelection>;
  configurations?: string[];
  documentWrite?: { enabled?: boolean; sources?: Record<string, unknown> };
}

function readProfile(
  db: CalameDatabase,
  tenantId: string,
  profileName: string,
): StoredProfile | null {
  const row = db.raw
    .prepare("SELECT data FROM profiles WHERE key = 'main' AND tenant_id = ?")
    .get(tenantId) as { data: string } | undefined;
  if (!row) return null;
  try {
    const data = JSON.parse(row.data) as { profiles?: Record<string, StoredProfile> };
    if (!data.profiles || !Object.prototype.hasOwnProperty.call(data.profiles, profileName)) {
      return null;
    }
    return data.profiles[profileName] ?? null;
  } catch {
    return null;
  }
}

/**
 * Checked tools the profile of `tenantId` effectively authorizes. Unknown
 * profile, unreadable data or no live document source → no tool (the check
 * never overstates a right).
 */
export function resolveProfileSkillTools(
  db: CalameDatabase,
  tenantId: string,
  profileName: string,
): string[] {
  const profile = readProfile(db, tenantId, profileName);
  if (!profile) return [];

  const scopes: Record<string, ScopeSelection> = { ...(profile.scopes ?? {}) };
  let configScopes: Record<string, ScopeSelection> = {};
  if (profile.configurations && profile.configurations.length > 0) {
    try {
      const file = readConfigurationsFile(db, tenantId);
      const configs = profile.configurations
        .map((name) => file.configurations[name])
        .filter(Boolean) as ServeConfiguration[];
      if (configs.length > 0) configScopes = mergeConfigurations(configs).documentScopes;
    } catch {
      configScopes = {};
    }
    Object.assign(scopes, configScopes);
  }

  const ids = profile.sources
    ? new Set([...profile.sources, ...Object.keys(configScopes)])
    : new Set(Object.keys(scopes));

  const liveDocumentSources = new Map<string, string>(); // id → adapter type
  for (const id of ids) {
    if (scopes[id]?.kind !== 'document') continue;
    const lookup = lookupLiveRagSource(db, id, tenantId);
    if (lookup.status === 'ok') liveDocumentSources.set(id, lookup.source.type);
  }
  if (liveDocumentSources.size === 0) return [];

  const tools: string[] = [...SKILL_DOCUMENT_READ_TOOLS];
  const writable =
    profile.documentWrite?.enabled === true &&
    Object.keys(profile.documentWrite.sources ?? {}).some(
      (id) => liveDocumentSources.get(id) === 'local',
    );
  if (writable) tools.push(...SKILL_DOCUMENT_WRITE_TOOLS);
  return tools;
}

/** Required tools that are not in `available`, order preserved. */
export function missingSkillTools(required: readonly string[], available: readonly string[]) {
  const allowed = new Set(available);
  return required.filter((tool) => !allowed.has(tool));
}
