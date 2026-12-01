// Per-profile MCP Skills V1 section (text only): list of the profile's skills,
// three creation modes (« Retrouver une décision » template, import of a single
// SKILL.md, free Markdown) and an editor for slug / name / description /
// instructions saved as a persistent draft through the admin API
// (packages/cli/src/routes/profile-skills.ts, contract: docs/mcp-skills.md).
//
// The skill text is shown in form fields and in a safe Markdown preview
// (SkillMarkdownPreview: no active HTML, no dangerous link scheme). Required
// tools that the profile does not authorize are only reported — this section
// never changes the profile's rights. The Claude Code invocation shown is the
// exact slash command (`/<server>:<slug>`) a client uses once the skill is
// published (SEP-2640 on the profile's MCP endpoint).
// Publish / Disable call `POST …/:id/publish|disable` and are offered only when
// the server reports `runtime.wired` and `publicationEnabled`; a skill is never
// labelled as published while `runtime.wired` is false, and a refusal or a
// failure is always shown as an error, never as a success.
// Publish is offered only when the server also reports `publishable`: the MCP
// endpoint serves skills only on an authenticated profile under Node >= 20
// (`unavailableReason` otherwise, explained here); drafts stay editable and a
// stored published skill that is not served is labelled « Non servi ».

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'use-intl/react';
import { apiFetch } from '../lib/api.js';
import SkillMarkdownPreview from './SkillMarkdownPreview.js';

/** Mirrors `SKILL_LIMITS` in packages/cli/src/profile-skills.ts. */
export const SKILL_UI_LIMITS = {
  slugMaxLength: 64,
  nameMaxLength: 120,
  descriptionMaxLength: 1024,
  instructionsMaxLength: 20_000,
  importMaxBytes: 64 * 1024,
} as const;

type SkillStatus = 'draft' | 'published' | 'disabled';

export interface ProfileSkillView {
  id: string;
  slug: string;
  name: string;
  description: string;
  instructions: string;
  status: SkillStatus;
  origin: 'template' | 'import' | 'markdown';
  updatedAt: string;
}

type UnavailableReason = 'profile_unauthenticated' | 'node_unsupported';

interface RuntimeStatus {
  wired: boolean;
  publicationEnabled: boolean;
  /** Publish is possible: the profile's MCP endpoint serves skills. */
  publishable?: boolean;
  unavailableReason?: UnavailableReason | null;
}

const UNAVAILABLE_REASONS: readonly string[] = ['profile_unauthenticated', 'node_unsupported'];

/** Server-computed: tools checked in skill texts and those the profile authorizes. */
interface ToolAccess {
  checkedTools: string[];
  availableTools: string[];
}

/** Checked tool names mentioned in the text (same whole-word rule as the server). */
export function requiredSkillTools(
  fields: { description: string; instructions: string },
  checkedTools: readonly string[],
): string[] {
  const text = `${fields.description}\n${fields.instructions}`;
  return checkedTools.filter((tool) =>
    new RegExp(`(^|[^A-Za-z0-9_])${tool}(?![A-Za-z0-9_])`).test(text),
  );
}

type SkillFields = Pick<ProfileSkillView, 'slug' | 'name' | 'description' | 'instructions'>;

const EMPTY_FIELDS: SkillFields = { slug: '', name: '', description: '', instructions: '' };

const KNOWN_ERROR_CODES = [
  'skill_slug_invalid',
  'skill_slug_taken',
  'skill_name_invalid',
  'skill_description_invalid',
  'skill_instructions_invalid',
  'skill_too_long',
  'skill_import_invalid',
  'skill_import_too_large',
  'skill_limit_reached',
  'skill_not_found',
  'skill_transition_invalid',
  'skill_publication_unavailable',
] as const;

type SkillAction = 'publish' | 'disable';

/** Name suggested for the profile's MCP server in Claude Code (`claude mcp add <name> …`). */
export function claudeCodeServerName(profileName: string): string {
  const safe = profileName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `calame-${safe || 'profil'}`;
}

interface ApiErrorBody {
  success?: boolean;
  code?: string;
  field?: string;
  reason?: string;
  message?: string;
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsText(file);
  });
}

interface SkillsSectionProps {
  profileName: string;
}

export default function SkillsSection({ profileName }: SkillsSectionProps) {
  const t = useTranslations('mcpDetail.skills');
  const base = `/api/profiles/${encodeURIComponent(profileName)}/skills`;

  const [skills, setSkills] = useState<ProfileSkillView[]>([]);
  const [runtime, setRuntime] = useState<RuntimeStatus>({
    wired: false,
    publicationEnabled: false,
  });
  const [toolAccess, setToolAccess] = useState<ToolAccess | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // 'new' = free Markdown creation form; a skill id = editing that skill.
  const [editing, setEditing] = useState<string | null>(null);
  const [fields, setFields] = useState<SkillFields>(EMPTY_FIELDS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const errorMessage = useCallback(
    (body: ApiErrorBody, fallback: string): string => {
      const code = body.code as (typeof KNOWN_ERROR_CODES)[number] | undefined;
      if (
        code === 'skill_publication_unavailable' &&
        body.reason &&
        UNAVAILABLE_REASONS.includes(body.reason)
      ) {
        return t(`unavailable.${body.reason as UnavailableReason}`);
      }
      if (code && (KNOWN_ERROR_CODES as readonly string[]).includes(code)) {
        return t(`errors.${code}`, { field: body.field ?? '' });
      }
      return fallback;
    },
    [t],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const res = await apiFetch(base, { credentials: 'include' });
      const body = (await res.json().catch(() => ({}))) as {
        skills?: ProfileSkillView[];
        runtime?: RuntimeStatus;
        toolAccess?: ToolAccess;
      };
      if (!res.ok || !Array.isArray(body.skills)) {
        setLoadError(true);
        return [];
      }
      setSkills(body.skills);
      if (body.runtime) setRuntime(body.runtime);
      setToolAccess(
        body.toolAccess &&
          Array.isArray(body.toolAccess.checkedTools) &&
          Array.isArray(body.toolAccess.availableTools)
          ? body.toolAccess
          : null,
      );
      return body.skills;
    } catch {
      setLoadError(true);
      return [];
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    setEditing(null);
    setError(null);
    setNotice(null);
    void load();
  }, [load]);

  const openEditor = (skill: ProfileSkillView) => {
    setEditing(skill.id);
    setFields({
      slug: skill.slug,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
    });
    setError(null);
    setNotice(null);
  };

  /** POST a creation request; on success reload the list and open the new draft. */
  const create = async (payload: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as ApiErrorBody & {
        skill?: ProfileSkillView;
      };
      if (!res.ok || !body.skill) {
        setError(errorMessage(body, t('errors.createFailed')));
        return;
      }
      await load();
      openEditor(body.skill);
      setNotice(t('created'));
    } catch {
      setError(t('errors.createFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setNotice(null);
    if (file.size > SKILL_UI_LIMITS.importMaxBytes) {
      setError(t('errors.skill_import_too_large', { field: '' }));
      return;
    }
    let content: string;
    try {
      content = await readFileAsText(file);
    } catch {
      setError(t('errors.skill_import_invalid', { field: '' }));
      return;
    }
    // The server checks the file name, the size and that the content is text.
    await create({ mode: 'import', file: { filename: file.name, content } });
  };

  const handleSave = async () => {
    if (!editing) return;
    if (editing === 'new') {
      await create({ mode: 'markdown', ...fields });
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch(`${base}/${encodeURIComponent(editing)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(fields),
      });
      const body = (await res.json().catch(() => ({}))) as ApiErrorBody & {
        skill?: ProfileSkillView;
      };
      if (!res.ok || !body.skill) {
        setError(errorMessage(body, t('errors.saveFailed')));
        return;
      }
      const wasServed = skills.find((skill) => skill.id === editing)?.status === 'published';
      await load();
      openEditor(body.skill);
      setNotice(
        runtime.wired && wasServed && body.skill.status === 'draft'
          ? t('savedUnpublished')
          : t('saved'),
      );
    } catch {
      setError(t('errors.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  /** POST a publish / disable transition; on success reload and reopen the skill. */
  const transition = async (action: SkillAction) => {
    if (!editing || editing === 'new') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const fallback = action === 'publish' ? t('errors.publishFailed') : t('errors.disableFailed');
    try {
      const res = await apiFetch(`${base}/${encodeURIComponent(editing)}/${action}`, {
        method: 'POST',
        credentials: 'include',
      });
      const body = (await res.json().catch(() => ({}))) as ApiErrorBody & {
        skill?: ProfileSkillView;
      };
      const expected = action === 'publish' ? 'published' : 'disabled';
      if (!res.ok || body.success === false || body.skill?.status !== expected) {
        setError(errorMessage(body, fallback));
        await load();
        return;
      }
      await load();
      openEditor(body.skill);
      setNotice(action === 'publish' ? t('published') : t('disabled'));
    } catch {
      setError(fallback);
    } finally {
      setBusy(false);
    }
  };

  // Why this profile's endpoint does not serve skills (null: it does).
  const unavailableReason =
    runtime.unavailableReason && UNAVAILABLE_REASONS.includes(runtime.unavailableReason)
      ? runtime.unavailableReason
      : null;
  /** Status label; never « Publié » while the profile's endpoint does not serve skills. */
  const statusLabel = (status: SkillStatus) => {
    if (!runtime.wired) return t('status.draft');
    if (status === 'published' && unavailableReason) return t('status.notServed');
    return t(`status.${status}`);
  };

  const missingTools = toolAccess
    ? requiredSkillTools(fields, toolAccess.checkedTools).filter(
        (tool) => !toolAccess.availableTools.includes(tool),
      )
    : [];
  const editedSkill =
    editing && editing !== 'new' ? skills.find((skill) => skill.id === editing) : undefined;
  const canTransition = runtime.wired && runtime.publicationEnabled && !!editedSkill;
  const canPublish = canTransition && runtime.publishable === true && !unavailableReason;
  // Publishing applies to the stored text: unsaved edits must be saved first.
  const dirty =
    !!editedSkill &&
    (editedSkill.slug !== fields.slug ||
      editedSkill.name !== fields.name ||
      editedSkill.description !== fields.description ||
      editedSkill.instructions !== fields.instructions);
  const serverName = claudeCodeServerName(profileName);
  const exampleSlug = editedSkill?.slug ?? (fields.slug.trim() || 'mon-skill');
  const exampleCommand = `/${serverName}:${exampleSlug}`;

  const setField = (key: keyof SkillFields) => (value: string) => {
    setFields((prev) => ({ ...prev, [key]: value }));
    setNotice(null);
    if (error) setError(null);
  };

  const inputClass =
    'w-full rounded-lg bg-gray-900/60 border border-gray-700 px-3 py-1.5 text-sm text-gray-200 focus:outline-none focus:ring-2 focus:ring-os-500';
  const buttonClass =
    'px-3 py-1 rounded-lg bg-gray-700 hover:bg-gray-600 text-white text-xs font-medium transition-all duration-200 disabled:opacity-50';

  return (
    <div className="mt-4 pt-3 border-t border-gray-700/50" data-testid="skills-section">
      <h3 className="block text-xs text-gray-300">{t('heading')}</h3>
      <p className="text-xs text-gray-400 mt-0.5 mb-2">{t('hint')}</p>
      {!runtime.wired && (
        <p className="text-xs text-amber-300/90 mb-2" data-testid="skills-not-wired">
          {t('notWired')}
        </p>
      )}
      {runtime.wired && unavailableReason && (
        <p className="text-xs text-amber-300/90 mb-2" data-testid="skills-publication-unavailable">
          {t(`unavailable.${unavailableReason}`)}
        </p>
      )}

      {loading && skills.length === 0 ? (
        <p className="text-xs text-gray-400">{t('loading')}</p>
      ) : loadError ? (
        <p role="alert" className="text-xs text-red-400">
          {t('errors.loadFailed')}
        </p>
      ) : skills.length === 0 ? (
        <p className="text-xs text-gray-400">{t('empty')}</p>
      ) : (
        <ul className="space-y-1" data-testid="skills-list">
          {skills.map((skill) => (
            <li key={skill.id}>
              <button
                type="button"
                onClick={() => openEditor(skill)}
                aria-current={editing === skill.id ? 'true' : undefined}
                className={`w-full text-left flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs hover:bg-gray-800/60 ${
                  editing === skill.id ? 'bg-gray-800/60' : ''
                }`}
              >
                <span className="truncate text-gray-200">
                  {skill.name} <span className="font-mono text-gray-400">/{skill.slug}</span>
                </span>
                <span
                  className="shrink-0 rounded px-1.5 py-0.5 bg-gray-700/70 text-gray-300"
                  data-testid="skill-status"
                >
                  {statusLabel(skill.status)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={buttonClass}
          disabled={busy}
          onClick={() => void create({ mode: 'template' })}
        >
          {t('create.template')}
        </button>
        <label
          className={`${buttonClass} cursor-pointer ${busy ? 'opacity-50 pointer-events-none' : ''}`}
        >
          {t('create.import')}
          <input
            type="file"
            accept=".md,text/markdown,text/plain"
            className="sr-only"
            data-testid="skill-import-input"
            disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              void handleImport(file);
            }}
          />
        </label>
        <button
          type="button"
          className={buttonClass}
          disabled={busy}
          onClick={() => {
            setEditing('new');
            setFields(EMPTY_FIELDS);
            setError(null);
            setNotice(null);
          }}
        >
          {t('create.markdown')}
        </button>
      </div>
      <p className="text-xs text-gray-500 mt-1">
        {t('importHint', { max: Math.round(SKILL_UI_LIMITS.importMaxBytes / 1024) })}
      </p>

      {editing && (
        <form
          className="mt-3 space-y-2"
          data-testid="skill-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
        >
          <p className="text-xs text-gray-300">
            {editing === 'new' ? t('editor.newTitle') : t('editor.editTitle')}
          </p>
          <div>
            <label htmlFor="skill-name-input" className="block text-xs text-gray-400">
              {t('editor.name', { max: SKILL_UI_LIMITS.nameMaxLength })}
            </label>
            <input
              id="skill-name-input"
              value={fields.name}
              onChange={(e) => setField('name')(e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <label htmlFor="skill-slug-input" className="block text-xs text-gray-400">
              {t('editor.slug', { max: SKILL_UI_LIMITS.slugMaxLength })}
            </label>
            <input
              id="skill-slug-input"
              value={fields.slug}
              onChange={(e) => setField('slug')(e.target.value)}
              placeholder="retrouver-une-decision"
              className={`${inputClass} font-mono`}
            />
          </div>
          <div>
            <label htmlFor="skill-description-input" className="block text-xs text-gray-400">
              {t('editor.description', { max: SKILL_UI_LIMITS.descriptionMaxLength })}
            </label>
            <textarea
              id="skill-description-input"
              value={fields.description}
              onChange={(e) => setField('description')(e.target.value)}
              rows={2}
              className={inputClass}
            />
          </div>
          <div>
            <label htmlFor="skill-instructions-input" className="block text-xs text-gray-400">
              {t('editor.instructions', { max: SKILL_UI_LIMITS.instructionsMaxLength })}
            </label>
            <textarea
              id="skill-instructions-input"
              value={fields.instructions}
              onChange={(e) => setField('instructions')(e.target.value)}
              rows={8}
              className={`${inputClass} font-mono`}
            />
          </div>
          <div>
            <button
              type="button"
              className={buttonClass}
              aria-expanded={showPreview}
              onClick={() => setShowPreview((v) => !v)}
            >
              {showPreview ? t('preview.hide') : t('preview.show')}
            </button>
            {showPreview && (
              <div className="mt-2">
                <p className="text-xs text-gray-500 mb-1">{t('preview.hint')}</p>
                {fields.instructions.trim() ? (
                  <SkillMarkdownPreview content={fields.instructions} />
                ) : (
                  <p className="text-xs text-gray-400">{t('preview.empty')}</p>
                )}
              </div>
            )}
          </div>
          {missingTools.length > 0 && (
            <div
              role="status"
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
              data-testid="skill-missing-tools"
            >
              <p>{t('missingTools.title')}</p>
              <ul className="mt-1 flex flex-wrap gap-1">
                {missingTools.map((tool) => (
                  <li key={tool}>
                    <code className="rounded bg-gray-800 px-1 font-mono">{tool}</code>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-amber-200/80">{t('missingTools.hint')}</p>
            </div>
          )}
          <div data-testid="skill-example-command">
            <p className="text-xs text-gray-400">{t('example.title')}</p>
            <pre className="mt-1 rounded-lg bg-gray-900 p-2 font-mono text-xs text-gray-400 overflow-x-auto whitespace-pre-wrap break-all">
              {exampleCommand}
            </pre>
            <p className="text-xs text-gray-500 mt-1">
              {t('example.notice', { server: serverName })}
            </p>
            {runtime.wired && (editedSkill?.status !== 'published' || unavailableReason) && (
              <p className="text-xs text-amber-300/90 mt-1">{t('example.notServed')}</p>
            )}
          </div>
          {!runtime.wired ? (
            <p className="text-xs text-gray-400" data-testid="skill-editor-status">
              {t('editor.draftNotice')}
            </p>
          ) : (
            editedSkill && (
              <p className="text-xs text-gray-400" data-testid="skill-editor-status">
                {unavailableReason
                  ? t('editor.unavailableNotice', { status: statusLabel(editedSkill.status) })
                  : t(`editor.statusNotice.${editedSkill.status}`)}
              </p>
            )
          )}
          {canPublish && dirty && (
            <p className="text-xs text-amber-300/90" data-testid="skill-save-before-publish">
              {t('editor.saveBeforePublish')}
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              className={buttonClass}
              disabled={busy}
              onClick={() => {
                setEditing(null);
                setError(null);
                setNotice(null);
              }}
            >
              {t('editor.close')}
            </button>
            {canTransition && editedSkill.status === 'published' && (
              <button
                type="button"
                className={buttonClass}
                disabled={busy}
                onClick={() => void transition('disable')}
              >
                {t('actions.disable')}
              </button>
            )}
            {canPublish && editedSkill.status !== 'published' && (
              <button
                type="button"
                className="px-3 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-medium transition-all duration-200 disabled:opacity-50"
                disabled={busy || dirty}
                onClick={() => void transition('publish')}
              >
                {t('actions.publish')}
              </button>
            )}
            <button
              type="submit"
              disabled={busy}
              className="px-3 py-1 rounded-lg bg-os-700 hover:bg-os-600 text-white text-xs font-medium transition-all duration-200 disabled:opacity-50"
            >
              {busy ? t('editor.saving') : t('editor.saveDraft')}
            </button>
          </div>
        </form>
      )}

      {error && (
        <p role="alert" className="text-xs text-red-400 mt-1">
          {error}
        </p>
      )}
      {notice && !error && <p className="text-xs text-green-400 mt-1">{notice}</p>}
    </div>
  );
}
