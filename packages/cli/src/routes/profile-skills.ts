/**
 * Admin API for MCP Skills V1 — per (tenant, profile) skills.
 *
 *   GET    /api/profiles/:name/skills              list + limits + runtime status + tool access
 *   GET    /api/profiles/:name/skills/:id          one skill
 *   POST   /api/profiles/:name/skills              create a DRAFT
 *          { mode: 'template' }                              « Retrouver une décision »
 *          { mode: 'import', file: { filename: 'SKILL.md', content } }
 *          { mode: 'markdown', slug, name, description, instructions }
 *   PATCH  /api/profiles/:name/skills/:id          edit slug / name / description / instructions
 *   POST   /api/profiles/:name/skills/:id/publish  prepared transition (see below)
 *   POST   /api/profiles/:name/skills/:id/disable  prepared transition (see below)
 *
 * Authorization: every route sits behind the admin session middleware AND
 * re-checks an active admin session in-handler. Isolation: the tenant comes
 * from {@link getTenantId}, the profile must exist in that tenant's profile
 * blob, and every store call binds both — another profile's or tenant's skill
 * answers 404 exactly like an unknown id.
 *
 * Publication is wired to the MCP runtime (SEP-2640, `serve/skills-runtime.ts`):
 * `app.ts` registers the route with `publicationEnabled: true`. Without that
 * option the transition routes answer 409 `skill_publication_unavailable`.
 * Publishing also follows the endpoint's own eligibility rule
 * (`skillPublicationBlocker`: authenticated profile, Node >= 20): otherwise
 * `POST …/publish` answers 409 `skill_publication_unavailable` with a `reason`
 * and leaves the status untouched. Drafts stay creatable and editable, and a
 * published skill can always be disabled.
 * Contract: docs/mcp-skills.md.
 */
import express, { type Express, type Request, type RequestHandler, type Response } from 'express';
import type { AppState } from '../state.js';
import type { CalameDatabase } from '../database.js';
import { parseCookies } from '../utils/cookies.js';
import { validateSession } from '../session.js';
import { getTenantId } from '../tenancy.js';
import {
  ProfileSkillStore,
  SKILL_LIMITS,
  SKILL_TRANSITIONS,
  getRetrouverDecisionTemplate,
  parseSkillImport,
  type ProfileSkill,
  type SkillAction,
  type SkillContent,
  type SkillError,
  type SkillErrorCode,
  type SkillOrigin,
  type SkillResult,
  type SkillScope,
} from '../profile-skills.js';
import {
  SKILL_CHECKED_TOOLS,
  detectSkillRequiredTools,
  missingSkillTools,
  resolveProfileSkillTools,
} from '../profile-skill-tools.js';
import {
  SKILLS_RUNTIME_SUPPORTED,
  skillPublicationBlocker,
  type SkillPublicationBlocker,
} from './serve/skills-runtime.js';

const ADMIN_COOKIE = 'calame_session';

/** JSON body limit for skill routes: an escaped 64 KiB SKILL.md exceeds the 100 KB default. */
export const SKILL_ROUTE_BODY_LIMIT = '512kb';

/** Express path matching every skill route (used to mount the body parser). */
export const SKILL_ROUTE_PATTERN = /^\/api\/profiles\/[^/]+\/skills(?:\/|$)/;

/**
 * JSON parser for the skill routes, to mount BEFORE the global `express.json()`
 * (body-parser skips already-parsed requests), like the branding parser.
 */
export function skillRoutesBodyParser(): RequestHandler {
  return express.json({ limit: SKILL_ROUTE_BODY_LIMIT });
}

export interface ProfileSkillsRouteOptions {
  /**
   * Allow the publish / disable transitions. `app.ts` passes `true`: the MCP
   * runtime serves published skills (SEP-2640). Defaults to `false`.
   */
  publicationEnabled?: boolean;
  /** Test hook: whether the MCP skills runtime runs here (default: Node >= 20). */
  runtimeSupported?: boolean;
}

const STATUS_BY_CODE: Record<SkillErrorCode, number> = {
  skill_invalid: 400,
  skill_slug_invalid: 400,
  skill_name_invalid: 400,
  skill_description_invalid: 400,
  skill_instructions_invalid: 400,
  skill_too_long: 400,
  skill_import_invalid: 400,
  skill_import_too_large: 413,
  skill_slug_taken: 409,
  skill_limit_reached: 409,
  skill_transition_invalid: 409,
  skill_not_found: 404,
};

function sendError(res: Response, err: SkillError): void {
  res.status(STATUS_BY_CODE[err.code] ?? 400).json({
    success: false,
    code: err.code,
    ...(err.field ? { field: err.field } : {}),
    message: err.message,
  });
}

/** Resolve the active admin user from the session cookie, or null. */
function getAdminUser(req: Request, state: AppState) {
  const sessionId = parseCookies(req.headers.cookie)[ADMIN_COOKIE];
  const session = sessionId ? validateSession(sessionId) : null;
  const user = session?.userId ? state.userManager?.getUserById(session.userId) : null;
  return user && user.role === 'admin' && user.status === 'active' ? user : null;
}

export function registerProfileSkillsRoute(
  app: Express,
  state: AppState,
  options: ProfileSkillsRouteOptions = {},
): void {
  const publicationEnabled = options.publicationEnabled === true;
  const runtimeSupported = options.runtimeSupported ?? SKILLS_RUNTIME_SUPPORTED;

  async function getDb(): Promise<CalameDatabase> {
    if (!state.db) {
      const dataDir = state.config?.dataDir ?? process.cwd();
      const { CalameDatabase } = await import('../database.js');
      state.db = new CalameDatabase(dataDir);
    }
    return state.db;
  }

  /** `profileName` from the profile blob of `tenantId`, or null when absent. */
  function loadProfile(
    db: CalameDatabase,
    tenantId: string,
    profileName: string,
  ): { authMode?: string } | null {
    const row = db.raw
      .prepare("SELECT data FROM profiles WHERE key = 'main' AND tenant_id = ?")
      .get(tenantId) as { data: string } | undefined;
    if (!row) return null;
    try {
      const data = JSON.parse(row.data) as { profiles?: Record<string, unknown> };
      if (!data.profiles || !Object.prototype.hasOwnProperty.call(data.profiles, profileName)) {
        return null;
      }
      const profile = data.profiles[profileName];
      return profile && typeof profile === 'object' ? (profile as { authMode?: string }) : {};
    } catch {
      return null;
    }
  }

  /**
   * Authorize the caller and resolve the (tenant, profile) scope, or answer
   * 401/403/404 and return null.
   */
  async function resolveScope(
    req: Request,
    res: Response,
  ): Promise<{
    db: CalameDatabase;
    store: ProfileSkillStore;
    scope: SkillScope;
    runtime: RuntimeStatus;
  } | null> {
    if (!getAdminUser(req, state)) {
      res.status(403).json({ success: false, message: 'Admin access required.' });
      return null;
    }
    const db = await getDb();
    const tenantId = getTenantId(req);
    const profileName = req.params.name as string;
    const profile = loadProfile(db, tenantId, profileName);
    if (!profile) {
      res.status(404).json({ success: false, message: `Profile "${profileName}" not found.` });
      return null;
    }
    return {
      db,
      store: new ProfileSkillStore(db),
      scope: { tenantId, profileName },
      runtime: runtimeStatus(profile.authMode),
    };
  }

  /**
   * Checked tools the profile effectively authorizes (read-only, never widened)
   * and, per skill, the tools its text names and those missing on the profile.
   */
  function toolAccess(db: CalameDatabase, scope: SkillScope) {
    const availableTools = resolveProfileSkillTools(db, scope.tenantId, scope.profileName);
    return {
      access: { checkedTools: SKILL_CHECKED_TOOLS, availableTools },
      view: (skill: ProfileSkill) => {
        const requiredTools = detectSkillRequiredTools(skill);
        return {
          ...skill,
          requiredTools,
          missingTools: missingSkillTools(requiredTools, availableTools),
        };
      },
    };
  }

  /** Audit a skill change — ids, slug and status only, never the skill text. */
  async function audit(scope: SkillScope, event: string, skill: ProfileSkill): Promise<void> {
    if (!state.auditLog) return;
    state.auditLog.addEntry({
      profileName: scope.profileName,
      toolName: `profile.skill.${event}`,
      toolArgs: { skillId: skill.id, slug: skill.slug },
      result: 'success',
      resultSummary: `Skill "${skill.slug}" ${event} on profile "${scope.profileName}"`,
      resultData: JSON.stringify({ skillId: skill.id, slug: skill.slug, status: skill.status }),
      durationMs: 0,
      tenantId: scope.tenantId,
    });
    await state.auditLog.save();
  }

  function handle(
    fn: (req: Request, res: Response) => Promise<void>,
  ): (req: Request, res: Response) => Promise<void> {
    return async (req, res) => {
      try {
        await fn(req, res);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        state.logger?.error('Profile skills error', {
          component: 'profile-skills',
          error: message,
        });
        res.status(500).json({ success: false, message: 'Failed to process the skill request.' });
      }
    };
  }

  interface RuntimeStatus {
    wired: true;
    publicationEnabled: boolean;
    /** Publish is offered: enabled and the profile's endpoint serves skills. */
    publishable: boolean;
    unavailableReason: SkillPublicationBlocker | null;
  }

  function runtimeStatus(authMode: string | undefined): RuntimeStatus {
    const blocker = skillPublicationBlocker(authMode, runtimeSupported);
    return {
      // The modern MCP transport serves `listPublished` (serve/skills-runtime.ts).
      wired: true,
      publicationEnabled,
      publishable: publicationEnabled && blocker === null,
      unavailableReason: blocker,
    };
  }

  app.get(
    '/api/profiles/:name/skills',
    handle(async (req, res) => {
      const ctx = await resolveScope(req, res);
      if (!ctx) return;
      const tools = toolAccess(ctx.db, ctx.scope);
      res.json({
        success: true,
        skills: ctx.store.list(ctx.scope).map(tools.view),
        limits: SKILL_LIMITS,
        runtime: ctx.runtime,
        toolAccess: tools.access,
      });
    }),
  );

  app.get(
    '/api/profiles/:name/skills/:id',
    handle(async (req, res) => {
      const ctx = await resolveScope(req, res);
      if (!ctx) return;
      const skill = ctx.store.get(ctx.scope, req.params.id as string);
      if (!skill) {
        sendError(res, {
          ok: false,
          code: 'skill_not_found',
          message: 'Skill not found for this profile.',
        });
        return;
      }
      const tools = toolAccess(ctx.db, ctx.scope);
      res.json({
        success: true,
        skill: tools.view(skill),
        runtime: ctx.runtime,
        toolAccess: tools.access,
      });
    }),
  );

  app.post(
    '/api/profiles/:name/skills',
    handle(async (req, res) => {
      const ctx = await resolveScope(req, res);
      if (!ctx) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      let content: SkillResult<SkillContent>;
      let origin: SkillOrigin;
      switch (body.mode) {
        case 'template':
          content = { ok: true, value: getRetrouverDecisionTemplate() };
          origin = 'template';
          break;
        case 'import':
          content = parseSkillImport(body.file);
          origin = 'import';
          break;
        case 'markdown':
          content = {
            ok: true,
            value: {
              slug: body.slug,
              name: body.name,
              description: body.description,
              instructions: body.instructions,
            } as SkillContent,
          };
          origin = 'markdown';
          break;
        default:
          res.status(400).json({
            success: false,
            code: 'skill_invalid',
            field: 'mode',
            message: 'mode must be one of "template", "import" or "markdown".',
          });
          return;
      }
      if (!content.ok) {
        sendError(res, content);
        return;
      }
      // The store validates the four fields again and always creates a draft.
      const created = ctx.store.create(ctx.scope, content.value, origin);
      if (!created.ok) {
        sendError(res, created);
        return;
      }
      await audit(ctx.scope, 'created', created.value);
      res.status(201).json({ success: true, skill: created.value, runtime: ctx.runtime });
    }),
  );

  app.patch(
    '/api/profiles/:name/skills/:id',
    handle(async (req, res) => {
      const ctx = await resolveScope(req, res);
      if (!ctx) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      // Only the four content fields are editable; status/origin/ids are ignored.
      const patch = {
        slug: body.slug,
        name: body.name,
        description: body.description,
        instructions: body.instructions,
      };
      const updated = ctx.store.update(ctx.scope, req.params.id as string, patch);
      if (!updated.ok) {
        sendError(res, updated);
        return;
      }
      await audit(ctx.scope, 'updated', updated.value);
      res.json({ success: true, skill: updated.value, runtime: ctx.runtime });
    }),
  );

  for (const action of Object.keys(SKILL_TRANSITIONS) as SkillAction[]) {
    app.post(
      `/api/profiles/:name/skills/:id/${action}`,
      handle(async (req, res) => {
        const ctx = await resolveScope(req, res);
        if (!ctx) return;
        if (!ctx.store.get(ctx.scope, req.params.id as string)) {
          sendError(res, {
            ok: false,
            code: 'skill_not_found',
            message: 'Skill not found for this profile.',
          });
          return;
        }
        if (!publicationEnabled) {
          res.status(409).json({
            success: false,
            code: 'skill_publication_unavailable',
            message:
              'Skill publication is not available yet: the MCP runtime does not serve profile skills.',
          });
          return;
        }
        const blocker = ctx.runtime.unavailableReason;
        if (action === 'publish' && blocker) {
          res.status(409).json({
            success: false,
            code: 'skill_publication_unavailable',
            reason: blocker,
            message:
              blocker === 'profile_unauthenticated'
                ? 'Skill publication requires an authenticated profile: an open profile does not serve skills.'
                : 'Skill publication requires Node.js 20 or later: this server cannot serve skills.',
          });
          return;
        }
        const result = ctx.store.transition(ctx.scope, req.params.id as string, action);
        if (!result.ok) {
          sendError(res, result);
          return;
        }
        await audit(ctx.scope, action === 'publish' ? 'published' : 'disabled', result.value);
        res.json({ success: true, skill: result.value, runtime: ctx.runtime });
      }),
    );
  }
}
