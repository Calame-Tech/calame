/**
 * Experimental prototype of the MCP Skills extension (SEP-2640), served with
 * the TypeScript server SDK v2 (`SkillsExtension` + `createMcpHandler`).
 *
 * Scope is deliberately tiny:
 *   - disabled by default; enabled only by `CALAME_EXPERIMENTAL_SKILLS_PROFILE`
 *     naming exactly one profile (`<profile>` for the default tenant, or
 *     `<tenant>/<profile>`);
 *   - only 2026-07-28 (modern) requests reach it — 2025-era traffic on the same
 *     profile keeps the legacy v1 path, so the extension is never announced there;
 *   - requires Node >= 20 (the v2 SDK's engine floor; it relies on
 *     `globalThis.crypto` for the manifest digests) — inert on older runtimes;
 *   - serves one static skill, `retrouver-decision/SKILL.md` (« Retrouver une
 *     décision et la sourcer »), embedded as a constant in
 *     `skills-retrouver-decision.ts`. It is a method only: it grants no access;
 *   - on the same connection, re-exposes every enabled tool already
 *     registered on the profile's v1 server for this request (by
 *     `registerToolsViaAdapters` or the legacy `registerDynamicTools` path):
 *     same name, title, description (incl. the aiInstructions suffix), input
 *     and output schemas, annotations, `_meta` and handler closure — so the
 *     profile, source, folder, table, scope and masking checks are the
 *     existing ones. A tool the profile does not grant is never registered on
 *     the v1 server, hence simply absent here too.
 *
 * `serve.ts` calls it only after authentication, rate limiting, the
 * active-profile check, configuration resolution and tool registration, and
 * only for non-`open` profiles.
 */
import type { Request, Response } from 'express';
import type { RegisteredTool as LegacyRegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { Skill } from '@modelcontextprotocol/server/ext/skills';
import { DEFAULT_TENANT_ID } from '../../tenancy.js';
import {
  RETROUVER_DECISION_SKILL_MD,
  RETROUVER_DECISION_SKILL_NAME,
} from './skills-retrouver-decision.js';

export const SKILLS_PROTOTYPE_ENV = 'CALAME_EXPERIMENTAL_SKILLS_PROFILE';

/** Document tools the skill relies on (all v1 tools are bridged, these included). */
export const SKILLS_PROTOTYPE_DOCUMENT_TOOLS = ['rag_search', 'rag_get_document'] as const;

const SKILL_NAME = RETROUVER_DECISION_SKILL_NAME;
const SKILL_MD_URI = `skill://${SKILL_NAME}/SKILL.md`;
const SEGMENT = /^[A-Za-z0-9_-]+$/;

/** The v2 SDK declares `engines.node >= 20`; below that the prototype stays off. */
export const SKILLS_PROTOTYPE_SUPPORTED = Number(process.versions.node.split('.')[0]) >= 20;

/** The single (tenant, profile) the prototype is enabled for, or null when disabled. */
export function getSkillsPrototypeTarget(): { tenantId: string; profileName: string } | null {
  if (!SKILLS_PROTOTYPE_SUPPORTED) return null;
  const raw = process.env[SKILLS_PROTOTYPE_ENV]?.trim();
  if (!raw) return null;
  const parts = raw.split('/');
  if (parts.length > 2 || !parts.every((p) => SEGMENT.test(p))) return null;
  return parts.length === 2
    ? { tenantId: parts[0], profileName: parts[1] }
    : { tenantId: DEFAULT_TENANT_ID, profileName: parts[0] };
}

export function isSkillsPrototypeProfile(tenantId: string, profileName: string): boolean {
  const target = getSkillsPrototypeTarget();
  return target !== null && target.tenantId === tenantId && target.profileName === profileName;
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

let fixturePromise: Promise<{ text: string; entry: Skill }> | undefined;

function loadFixture(): Promise<{ text: string; entry: Skill }> {
  fixturePromise ??= (async () => {
    const { skillEntry } = await import('@modelcontextprotocol/server/ext/skills');
    const text = RETROUVER_DECISION_SKILL_MD;
    return { text, entry: await skillEntry(SKILL_NAME, { 'SKILL.md': text }) };
  })();
  fixturePromise.catch(() => {
    fixturePromise = undefined;
  });
  return fixturePromise;
}

export interface SkillsPrototypeOptions {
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
export async function serveSkillsPrototype(
  req: Request,
  res: Response,
  profileName: string,
  { instructions, registeredTools }: SkillsPrototypeOptions,
): Promise<boolean> {
  const { createMcpHandler, isLegacyRequest, McpServer } =
    await import('@modelcontextprotocol/server');
  const webRequest = toWebRequest(req);
  if (await isLegacyRequest(webRequest, req.body)) return false;

  const { SkillsExtension } = await import('@modelcontextprotocol/server/ext/skills');
  const { text, entry } = await loadFixture();
  // No `readDirectory`: the extension does not declare `directoryRead`.
  const skills = new SkillsExtension({
    source: {
      list: async () => ({ skills: [entry] }),
      get: async (uri) => (uri === SKILL_MD_URI ? entry : undefined),
      read: async (uri) => (uri === SKILL_MD_URI ? { text, mimeType: 'text/markdown' } : undefined),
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
