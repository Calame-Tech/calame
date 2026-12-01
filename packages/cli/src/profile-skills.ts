/**
 * MCP Skills V1 — per-profile skills (storage + validation).
 *
 * A skill is TEXT ONLY: a slug, a display name, a description and Markdown
 * instructions. No script, archive, attachment, global catalog or client-side
 * installation. Skills are scoped by (tenant, profile): every read and write
 * of {@link ProfileSkillStore} binds both, so a skill never resolves across
 * profiles or tenants.
 *
 * States (column `status`, migration v20):
 *   - `draft`     — created / edited by an admin, never served;
 *   - `published` — selected for the profile's MCP runtime once it is wired
 *                   (not yet: nothing in the transport reads this table);
 *   - `disabled`  — previously published, withdrawn by an admin.
 * Transitions ({@link SKILL_TRANSITIONS}): `publish` (draft|disabled →
 * published) and `disable` (published → disabled). Saving content never
 * publishes: an edit to a published or disabled skill puts it back to draft.
 *
 * Limits are counted in UTF-16 code units after trimming (like
 * `<textarea maxlength>`), except the import whose raw size is in UTF-8 bytes.
 * Over a limit the input is refused — never truncated. Invalid input never
 * creates nor alters a skill. Skill text must never reach logs or audit entries.
 */
import { randomUUID } from 'crypto';
import yaml from 'js-yaml';
import type { CalameDatabase } from './database.js';
import { RETROUVER_DECISION_SKILL_MD } from './routes/serve/skills-retrouver-decision.js';

export const SKILL_STATUSES = ['draft', 'published', 'disabled'] as const;
export type SkillStatus = (typeof SKILL_STATUSES)[number];

export const SKILL_ORIGINS = ['template', 'import', 'markdown'] as const;
export type SkillOrigin = (typeof SKILL_ORIGINS)[number];

export const SKILL_LIMITS = {
  slugMaxLength: 64,
  nameMaxLength: 120,
  descriptionMaxLength: 1024,
  instructionsMaxLength: 20_000,
  /** Raw size of an imported `SKILL.md`, in UTF-8 bytes. */
  importMaxBytes: 64 * 1024,
  maxSkillsPerProfile: 50,
} as const;

/** The only file name accepted by the import. */
export const SKILL_IMPORT_FILENAME = 'SKILL.md';

/** Lowercase letters, digits and single hyphens; no leading/trailing hyphen. */
export const SKILL_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type SkillAction = 'publish' | 'disable';

/** Allowed source states for each transition, and the resulting state. */
export const SKILL_TRANSITIONS: Record<SkillAction, { from: SkillStatus[]; to: SkillStatus }> = {
  publish: { from: ['draft', 'disabled'], to: 'published' },
  disable: { from: ['published'], to: 'disabled' },
};

export type SkillErrorCode =
  | 'skill_invalid'
  | 'skill_slug_invalid'
  | 'skill_slug_taken'
  | 'skill_name_invalid'
  | 'skill_description_invalid'
  | 'skill_instructions_invalid'
  | 'skill_too_long'
  | 'skill_import_invalid'
  | 'skill_import_too_large'
  | 'skill_limit_reached'
  | 'skill_not_found'
  | 'skill_transition_invalid';

export interface SkillError {
  ok: false;
  code: SkillErrorCode;
  /** Field concerned, when the error is about one field. */
  field?: 'slug' | 'name' | 'description' | 'instructions' | 'file';
  message: string;
}

export type SkillResult<T> = { ok: true; value: T } | SkillError;

export interface SkillContent {
  slug: string;
  name: string;
  description: string;
  instructions: string;
}

export interface SkillScope {
  tenantId: string;
  profileName: string;
}

export interface ProfileSkill extends SkillContent {
  id: string;
  tenantId: string;
  profileName: string;
  status: SkillStatus;
  origin: SkillOrigin;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  disabledAt: string | null;
}

function fail(code: SkillErrorCode, message: string, field?: SkillError['field']): SkillError {
  return field ? { ok: false, code, field, message } : { ok: false, code, message };
}

// Control characters other than tab / LF / CR.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

// ---------------------------------------------------------------------------
// Field validation
// ---------------------------------------------------------------------------

export function validateSkillSlug(raw: unknown): SkillResult<string> {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return fail('skill_slug_invalid', 'The skill slug is required.', 'slug');
  }
  const value = raw.trim();
  if (value.length > SKILL_LIMITS.slugMaxLength) {
    return fail(
      'skill_too_long',
      `The skill slug is limited to ${SKILL_LIMITS.slugMaxLength} characters (received ${value.length}).`,
      'slug',
    );
  }
  if (!SKILL_SLUG_PATTERN.test(value)) {
    return fail(
      'skill_slug_invalid',
      'The skill slug may only contain lowercase letters (a-z), digits and single hyphens, and must not start or end with a hyphen.',
      'slug',
    );
  }
  return { ok: true, value };
}

type TextField = 'name' | 'description' | 'instructions';

const TEXT_FIELDS: Record<
  TextField,
  { label: string; max: number; code: SkillErrorCode; singleLine: boolean }
> = {
  name: {
    label: 'name',
    max: SKILL_LIMITS.nameMaxLength,
    code: 'skill_name_invalid',
    singleLine: true,
  },
  description: {
    label: 'description',
    max: SKILL_LIMITS.descriptionMaxLength,
    code: 'skill_description_invalid',
    singleLine: false,
  },
  instructions: {
    label: 'instructions',
    max: SKILL_LIMITS.instructionsMaxLength,
    code: 'skill_instructions_invalid',
    singleLine: false,
  },
};

function validateTextField(field: TextField, raw: unknown): SkillResult<string> {
  const spec = TEXT_FIELDS[field];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return fail(spec.code, `The skill ${spec.label} is required and must be text.`, field);
  }
  const value = raw.trim();
  if (value.length > spec.max) {
    return fail(
      'skill_too_long',
      `The skill ${spec.label} is limited to ${spec.max} characters (received ${value.length}).`,
      field,
    );
  }
  if (CONTROL_CHARS.test(value) || (spec.singleLine && /[\r\n]/.test(value))) {
    return fail(
      spec.code,
      spec.singleLine
        ? `The skill ${spec.label} must be a single line of text without control characters.`
        : `The skill ${spec.label} must not contain control characters.`,
      field,
    );
  }
  return { ok: true, value };
}

export const validateSkillName = (raw: unknown) => validateTextField('name', raw);
export const validateSkillDescription = (raw: unknown) => validateTextField('description', raw);
export const validateSkillInstructions = (raw: unknown) => validateTextField('instructions', raw);

const VALIDATORS: Record<keyof SkillContent, (raw: unknown) => SkillResult<string>> = {
  slug: validateSkillSlug,
  name: validateSkillName,
  description: validateSkillDescription,
  instructions: validateSkillInstructions,
};

/** Validate the four fields of a skill. Stops at the first invalid field. */
export function validateSkillContent(raw: unknown): SkillResult<SkillContent> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(
      'skill_invalid',
      'A skill must be an object with slug, name, description and instructions.',
    );
  }
  const input = raw as Record<string, unknown>;
  const out: Partial<SkillContent> = {};
  for (const key of Object.keys(VALIDATORS) as Array<keyof SkillContent>) {
    const res = VALIDATORS[key](input[key]);
    if (!res.ok) return res;
    out[key] = res.value;
  }
  return { ok: true, value: out as SkillContent };
}

/** Validate a partial update: only the provided fields, at least one of them. */
export function validateSkillPatch(raw: unknown): SkillResult<Partial<SkillContent>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('skill_invalid', 'A skill update must be an object.');
  }
  const input = raw as Record<string, unknown>;
  const out: Partial<SkillContent> = {};
  for (const key of Object.keys(VALIDATORS) as Array<keyof SkillContent>) {
    if (input[key] === undefined) continue;
    const res = VALIDATORS[key](input[key]);
    if (!res.ok) return res;
    out[key] = res.value;
  }
  if (Object.keys(out).length === 0) {
    return fail(
      'skill_invalid',
      'Nothing to update: provide at least one of slug, name, description, instructions.',
    );
  }
  return { ok: true, value: out };
}

// ---------------------------------------------------------------------------
// SKILL.md import
// ---------------------------------------------------------------------------

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Parse the text of a `SKILL.md` (YAML frontmatter with `name` and
 * `description`, then the Markdown instructions). The frontmatter `name` is
 * the slug; the display name is the first `# ` heading of the body, falling
 * back to the slug. The YAML is read with the failsafe schema (strings, maps
 * and lists only — no custom types).
 */
export function parseSkillMarkdown(text: string): SkillResult<SkillContent> {
  const source = text.replace(/^\uFEFF/, '');
  const match = FRONTMATTER.exec(source);
  if (!match) {
    return fail(
      'skill_import_invalid',
      'SKILL.md must start with a YAML frontmatter block (---) declaring name and description.',
      'file',
    );
  }
  let meta: unknown;
  try {
    meta = yaml.load(match[1], { schema: yaml.FAILSAFE_SCHEMA });
  } catch {
    return fail('skill_import_invalid', 'The SKILL.md frontmatter is not valid YAML.', 'file');
  }
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    return fail(
      'skill_import_invalid',
      'The SKILL.md frontmatter must be a mapping with name and description.',
      'file',
    );
  }
  const fm = meta as Record<string, unknown>;
  const body = source.slice(match[0].length).trim();
  const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  const slug = typeof fm.name === 'string' ? fm.name.trim() : fm.name;
  return validateSkillContent({
    slug,
    name: heading ? heading[1].trim() : slug,
    description: fm.description,
    instructions: body,
  });
}

/**
 * Validate an import: exactly one file named `SKILL.md`, text content within
 * {@link SKILL_LIMITS.importMaxBytes}, then {@link parseSkillMarkdown}.
 * Expected shape: `{ filename: 'SKILL.md', content: '<text>' }`.
 */
export function parseSkillImport(raw: unknown): SkillResult<SkillContent> {
  if (Array.isArray(raw)) {
    return fail('skill_import_invalid', 'Import exactly one SKILL.md file.', 'file');
  }
  if (raw === null || typeof raw !== 'object') {
    return fail(
      'skill_import_invalid',
      'The import must provide a filename and a text content.',
      'file',
    );
  }
  const { filename, content } = raw as Record<string, unknown>;
  if (filename !== SKILL_IMPORT_FILENAME) {
    return fail(
      'skill_import_invalid',
      `Only a single file named ${SKILL_IMPORT_FILENAME} can be imported (no archive, script or attachment).`,
      'file',
    );
  }
  if (typeof content !== 'string') {
    return fail('skill_import_invalid', 'The SKILL.md content must be text.', 'file');
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > SKILL_LIMITS.importMaxBytes) {
    return fail(
      'skill_import_too_large',
      `SKILL.md is limited to ${SKILL_LIMITS.importMaxBytes} bytes (received ${bytes}).`,
      'file',
    );
  }
  if (content.includes('\u0000') || content.includes('\uFFFD')) {
    return fail('skill_import_invalid', 'SKILL.md must be a UTF-8 text file.', 'file');
  }
  return parseSkillMarkdown(content);
}

/** Content of the « Retrouver une décision » model, ready to be saved as a draft. */
export function getRetrouverDecisionTemplate(): SkillContent {
  const res = parseSkillMarkdown(RETROUVER_DECISION_SKILL_MD);
  /* c8 ignore next */
  if (!res.ok) throw new Error('The built-in skill template is invalid');
  return res.value;
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

export function nextSkillStatus(
  current: SkillStatus,
  action: SkillAction,
): SkillResult<SkillStatus> {
  const t = SKILL_TRANSITIONS[action];
  if (!t || !t.from.includes(current)) {
    return fail(
      'skill_transition_invalid',
      `Cannot ${String(action)} a skill whose status is "${current}".`,
    );
  }
  return { ok: true, value: t.to };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface SkillRow {
  id: string;
  tenant_id: string;
  profile_name: string;
  slug: string;
  name: string;
  description: string;
  instructions: string;
  status: SkillStatus;
  origin: SkillOrigin;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  disabled_at: string | null;
}

function toSkill(row: SkillRow): ProfileSkill {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    profileName: row.profile_name,
    slug: row.slug,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    status: row.status,
    origin: row.origin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
    disabledAt: row.disabled_at,
  };
}

const NOT_FOUND = (): SkillError => fail('skill_not_found', 'Skill not found for this profile.');

/**
 * Skills of one (tenant, profile), persisted in `profile_skills` (v20).
 * Authorization (who may call these methods) is the API layer's job; this
 * store guarantees the scoping: an id belonging to another profile or tenant
 * behaves exactly like an unknown id.
 */
export class ProfileSkillStore {
  constructor(
    private readonly db: CalameDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

  list(scope: SkillScope): ProfileSkill[] {
    const rows = this.db.raw
      .prepare(
        `SELECT * FROM profile_skills WHERE tenant_id = ? AND profile_name = ?
         ORDER BY created_at, slug`,
      )
      .all(scope.tenantId, scope.profileName) as SkillRow[];
    return rows.map(toSkill);
  }

  /** Published skills of the profile — the selection the runtime will serve. */
  listPublished(scope: SkillScope): ProfileSkill[] {
    return this.list(scope).filter((s) => s.status === 'published');
  }

  get(scope: SkillScope, id: string): ProfileSkill | null {
    const row = this.db.raw
      .prepare(`SELECT * FROM profile_skills WHERE id = ? AND tenant_id = ? AND profile_name = ?`)
      .get(id, scope.tenantId, scope.profileName) as SkillRow | undefined;
    return row ? toSkill(row) : null;
  }

  private slugTaken(scope: SkillScope, slug: string, exceptId?: string): boolean {
    const row = this.db.raw
      .prepare(
        `SELECT id FROM profile_skills WHERE tenant_id = ? AND profile_name = ? AND slug = ?`,
      )
      .get(scope.tenantId, scope.profileName, slug) as { id: string } | undefined;
    return row !== undefined && row.id !== exceptId;
  }

  private slugTakenError(slug: string): SkillError {
    return fail(
      'skill_slug_taken',
      `A skill with the slug "${slug}" already exists on this profile.`,
      'slug',
    );
  }

  /** Create a draft from unvalidated input. Never creates a published skill. */
  create(scope: SkillScope, input: unknown, origin: SkillOrigin): SkillResult<ProfileSkill> {
    if (!SKILL_ORIGINS.includes(origin)) return fail('skill_invalid', 'Unknown skill origin.');
    const valid = validateSkillContent(input);
    if (!valid.ok) return valid;
    const content = valid.value;
    return this.db.raw.transaction((): SkillResult<ProfileSkill> => {
      const count = this.db.raw
        .prepare(
          `SELECT COUNT(*) AS n FROM profile_skills WHERE tenant_id = ? AND profile_name = ?`,
        )
        .get(scope.tenantId, scope.profileName) as { n: number };
      if (count.n >= SKILL_LIMITS.maxSkillsPerProfile) {
        return fail(
          'skill_limit_reached',
          `A profile can hold at most ${SKILL_LIMITS.maxSkillsPerProfile} skills.`,
        );
      }
      if (this.slugTaken(scope, content.slug)) return this.slugTakenError(content.slug);
      const id = randomUUID();
      const at = this.now().toISOString();
      this.db.raw
        .prepare(
          `INSERT INTO profile_skills
             (id, tenant_id, profile_name, slug, name, description, instructions,
              status, origin, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
        )
        .run(
          id,
          scope.tenantId,
          scope.profileName,
          content.slug,
          content.name,
          content.description,
          content.instructions,
          origin,
          at,
          at,
        );
      return { ok: true, value: this.get(scope, id)! };
    })();
  }

  /**
   * Update some of the four fields. A real content change on a published or
   * disabled skill puts it back to draft (it must be published again).
   */
  update(scope: SkillScope, id: string, patch: unknown): SkillResult<ProfileSkill> {
    const valid = validateSkillPatch(patch);
    if (!valid.ok) return valid;
    return this.db.raw.transaction((): SkillResult<ProfileSkill> => {
      const current = this.get(scope, id);
      if (!current) return NOT_FOUND();
      const next: SkillContent = { ...pickContent(current), ...valid.value };
      const changed = (Object.keys(next) as Array<keyof SkillContent>).some(
        (k) => next[k] !== current[k],
      );
      if (!changed) return { ok: true, value: current };
      if (next.slug !== current.slug && this.slugTaken(scope, next.slug, id)) {
        return this.slugTakenError(next.slug);
      }
      this.db.raw
        .prepare(
          `UPDATE profile_skills
             SET slug = ?, name = ?, description = ?, instructions = ?,
                 status = 'draft', updated_at = ?
           WHERE id = ? AND tenant_id = ? AND profile_name = ?`,
        )
        .run(
          next.slug,
          next.name,
          next.description,
          next.instructions,
          this.now().toISOString(),
          id,
          scope.tenantId,
          scope.profileName,
        );
      return { ok: true, value: this.get(scope, id)! };
    })();
  }

  /** Apply a publication transition. Prepared for the runtime wiring (CALAME-15). */
  transition(scope: SkillScope, id: string, action: SkillAction): SkillResult<ProfileSkill> {
    return this.db.raw.transaction((): SkillResult<ProfileSkill> => {
      const current = this.get(scope, id);
      if (!current) return NOT_FOUND();
      const next = nextSkillStatus(current.status, action);
      if (!next.ok) return next;
      const at = this.now().toISOString();
      const column = next.value === 'published' ? 'published_at' : 'disabled_at';
      this.db.raw
        .prepare(
          `UPDATE profile_skills SET status = ?, ${column} = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND profile_name = ?`,
        )
        .run(next.value, at, at, id, scope.tenantId, scope.profileName);
      return { ok: true, value: this.get(scope, id)! };
    })();
  }
}

function pickContent(skill: SkillContent): SkillContent {
  return {
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    instructions: skill.instructions,
  };
}
