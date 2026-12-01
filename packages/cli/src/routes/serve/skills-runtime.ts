/**
 * MCP Skills extension (SEP-2640) on the profile's MCP endpoint, served with
 * the TypeScript server SDK v2 (`SkillsExtension` + `createMcpHandler`).
 *
 *   - only 2026-07-28 (modern) requests reach it — 2025-era traffic keeps the
 *     legacy v1 path, so the extension is never announced there;
 *   - requires Node >= 20 (the v2 SDK's engine floor; it relies on
 *     `globalThis.crypto` for the manifest digests) — inert on older runtimes;
 *   - serves exactly `ProfileSkillStore.listPublished` for the tenant and
 *     profile resolved by `serve.ts` from the route and the authenticated
 *     credential (never from client input). The store is queried on every
 *     request — discovery and each read — so a publication, a deactivation or
 *     an edit (back to draft) applies to the next request, even on a
 *     connection already open, without restart nor per-profile setting.
 *     Drafts, disabled skills and other profiles' or tenants' skills are never
 *     served. A skill is a method only: it grants no access;
 *   - on the same connection, re-exposes every enabled tool already
 *     registered on the profile's v1 server for this request (by
 *     `registerToolsViaAdapters` or the legacy `registerDynamicTools` path):
 *     same name, title, description (incl. the aiInstructions suffix), input
 *     and output schemas, annotations, `_meta` and handler closure — so the
 *     profile, source, folder, table, scope and masking checks are the
 *     existing ones. A tool the profile does not grant is never registered on
 *     the v1 server, hence simply absent here too. Skills never change it.
 *
 * `serve.ts` calls it only after authentication, rate limiting, the
 * active-profile check, configuration resolution and tool registration, and
 * only for non-`open` profiles.
 */
import type { Request, Response } from 'express';
import type { RegisteredTool as LegacyRegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { Skill } from '@modelcontextprotocol/server/ext/skills';
import type { CalameDatabase } from '../../database.js';
import { ProfileSkillStore, type ProfileSkill, type SkillScope } from '../../profile-skills.js';

/** The v2 SDK declares `engines.node >= 20`; below that the extension stays off. */
export const SKILLS_RUNTIME_SUPPORTED = Number(process.versions.node.split('.')[0]) >= 20;

/** Why a profile cannot publish skills (the MCP endpoint would not serve them). */
export type SkillPublicationBlocker = 'profile_unauthenticated' | 'node_unsupported';

/**
 * Single eligibility rule shared by the admin API (`POST …/publish`) and the
 * MCP endpoint (`serve.ts`): skills are served — hence publishable — only on
 * an authenticated profile (`authMode` other than `open`; unset means `token`,
 * like `serve.ts`) and on Node >= 20. Returns null when eligible.
 */
export function skillPublicationBlocker(
  authMode: string | undefined,
  runtimeSupported: boolean = SKILLS_RUNTIME_SUPPORTED,
): SkillPublicationBlocker | null {
  if ((authMode ?? 'token') === 'open') return 'profile_unauthenticated';
  if (!runtimeSupported) return 'node_unsupported';
  return null;
}

/** URI of a published skill's single file. */
export function skillMarkdownUri(slug: string): string {
  return `skill://${slug}/SKILL.md`;
}

/**
 * `SKILL.md` text served for a stored skill: frontmatter `name` (the slug) and
 * `description` (JSON-quoted, a valid YAML double-quoted scalar), then the
 * stored instructions verbatim — the inverse of `parseSkillMarkdown`.
 */
export function toSkillMarkdown(
  skill: Pick<ProfileSkill, 'slug' | 'description' | 'instructions'>,
): string {
  return [
    '---',
    `name: ${skill.slug}`,
    `description: ${JSON.stringify(skill.description)}`,
    '---',
    '',
    skill.instructions,
    '',
  ].join('\n');
}

type PublishedSkills = Map<string, { text: string; entry: Skill }>;

/** Published skills of the scope, read from the store now (no cached copy). */
async function loadPublishedSkills(
  db: CalameDatabase | null,
  scope: SkillScope,
  onInvalid: (slug: string, error: unknown) => void,
): Promise<PublishedSkills> {
  const published: PublishedSkills = new Map();
  if (!db) return published;
  const { skillEntry } = await import('@modelcontextprotocol/server/ext/skills');
  for (const skill of new ProfileSkillStore(db).listPublished(scope)) {
    const text = toSkillMarkdown(skill);
    try {
      published.set(skillMarkdownUri(skill.slug), {
        text,
        entry: await skillEntry(skill.slug, { 'SKILL.md': text }),
      });
    } catch (error) {
      onInvalid(skill.slug, error);
    }
  }
  return published;
}

/** Express (already body-parsed) request → web-standard Request. */
function toWebRequest(req: Request): globalThis.Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (['host', 'connection', 'content-length', 'transfer-encoding'].includes(key)) continue;
    if (typeof value === 'string') headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(', '));
  }
  const url = new URL(req.originalUrl, `http://${req.headers.host ?? 'localhost'}`);
  return new Request(url, { method: 'POST', headers, body: JSON.stringify(req.body ?? null) });
}

export interface ProfileSkillsOptions {
  /** Internal database holding `profile_skills` (null: no skill served). */
  db: CalameDatabase | null;
  /** Tenant resolved from the route and the authenticated credential. */
  tenantId: string;
  /** Called when a stored skill is rejected by the SDK rules (skipped). */
  onInvalidSkill?: (slug: string, error: unknown) => void;
  /** Same `initialize.instructions` text as the v1 server of this request. */
  instructions?: string;
  /** Tools registered on this request's v1 server, by name. */
  registeredTools: ReadonlyMap<string, LegacyRegisteredTool>;
}

/**
 * Serves the request through the v2 skills handler when it is a modern
 * (2026-07-28) request. Returns false — without touching `res` — for 2025-era
 * requests, which the caller then serves on the legacy path.
 */
export async function serveProfileSkills(
  req: Request,
  res: Response,
  profileName: string,
  { db, tenantId, onInvalidSkill, instructions, registeredTools }: ProfileSkillsOptions,
): Promise<boolean> {
  const { createMcpHandler, isLegacyRequest, McpServer } =
    await import('@modelcontextprotocol/server');
  const webRequest = toWebRequest(req);
  if (await isLegacyRequest(webRequest, req.body)) return false;

  const { SkillsExtension } = await import('@modelcontextprotocol/server/ext/skills');
  // Read once per HTTP request (each request is stateless): every discovery
  // or read sees the store as it is now.
  let pending: Promise<PublishedSkills> | undefined;
  const published = () =>
    (pending ??= loadPublishedSkills(db, { tenantId, profileName }, onInvalidSkill ?? (() => {})));
  // No `readDirectory`: the extension does not declare `directoryRead`.
  const skills = new SkillsExtension({
    source: {
      list: async () => ({ skills: [...(await published()).values()].map((s) => s.entry) }),
      get: async (uri) => (await published()).get(uri)?.entry,
      read: async (uri) => {
        const skill = (await published()).get(uri);
        return skill ? { text: skill.text, mimeType: 'text/markdown' } : undefined;
      },
    },
    onWarning: () => {},
  });

  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: `calame-${profileName}`, version: '2.0.0' },
        instructions ? { instructions } : undefined,
      );
      for (const [name, tool] of registeredTools) {
        if (!tool.enabled) continue;
        // Same calling convention as the v1 SDK: `(args, extra)` when the tool
        // declares an input schema, `(extra)` otherwise — the v2 SDK does the
        // same, so the argument list is forwarded untouched.
        const handler = tool.handler as (...a: unknown[]) => Promise<CallToolResult>;
        server.registerTool(
          name,
          {
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema as StandardSchemaWithJSON | undefined,
            outputSchema: tool.outputSchema as StandardSchemaWithJSON | undefined,
            annotations: tool.annotations,
            _meta: tool._meta,
          },
          // Delegates to the Calame handler registered on the v1 server.
          ((...args: unknown[]) => handler(...args)) as never,
        );
      }
      skills.attach(server);
      return server;
    },
    { legacy: 'reject' },
  );
  try {
    const response = await handler.fetch(webRequest, { parsedBody: req.body });
    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.send(Buffer.from(await response.arrayBuffer()));
  } finally {
    await handler.close();
  }
  return true;
}
