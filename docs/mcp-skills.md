# MCP Skills V1 — per-profile skills (admin API and runtime contract)

Status: **storage, admin API, admin UI and runtime (SEP-2640) delivered; publication
NOT yet enabled in the admin API/UI.** The modern MCP transport serves the
skills published in `profile_skills` for the authenticated tenant and profile
(see « Runtime (SEP-2640) » below); the admin routes still answer
`skill_publication_unavailable` until publication is switched on.

A skill is **text only**: a slug, a display name, a description and Markdown
instructions. No script, archive, attachment, global catalog or client-side
installation.

## Data model

Table `profile_skills` (migration v20), module `packages/cli/src/profile-skills.ts`.

| Field | Notes |
| --- | --- |
| `tenant_id`, `profile_name` | Scope. Every read/write binds both. |
| `slug` | `^[a-z0-9]+(?:-[a-z0-9]+)*$`, ≤ 64 chars, unique per (tenant, profile). |
| `name` | single line, ≤ 120 chars. |
| `description` | ≤ 1,024 chars. |
| `instructions` | Markdown, ≤ 20,000 chars. |
| `status` | `draft` \| `published` \| `disabled`. |
| `origin` | `template` \| `import` \| `markdown`. |
| `published_at`, `disabled_at` | set by the transitions. |

Other limits: an imported `SKILL.md` is ≤ 64 KiB (UTF-8 bytes); at most 50
skills per profile. Lengths are counted after trimming; over a limit the input
is refused, never truncated. Invalid input never creates nor alters a skill.

## States and transitions

```
create / edit ──► draft ──publish──► published ──disable──► disabled
                    ▲                    │                     │
                    └──── edit content ──┴──── edit content ───┘
disabled ──publish──► published
```

- Creation (any mode) always yields a `draft`; a client-sent `status` is ignored.
- `publish`: `draft | disabled → published`. `disable`: `published → disabled`.
  Any other transition is refused (`skill_transition_invalid`).
- A real content change on a `published` or `disabled` skill puts it back to
  `draft`: it must be published again. Saving a draft never publishes it.

## Admin API

All routes are behind the admin session middleware **and** re-check an active
admin session in the handler (401 without session, 403 for a non-admin). The
tenant is resolved with `getTenantId(req)`; the profile must exist in that
tenant's profile blob (404 otherwise). A skill of another profile or tenant
answers 404 exactly like an unknown id.

| Method & path | Body | Success |
| --- | --- | --- |
| `GET /api/profiles/:name/skills` | — | `{ skills, limits, runtime, toolAccess }` |
| `GET /api/profiles/:name/skills/:id` | — | `{ skill, runtime, toolAccess }` |
| `POST /api/profiles/:name/skills` | `{ mode: 'template' }` (« Retrouver une décision ») | 201 `{ skill }` |
| | `{ mode: 'import', file: { filename: 'SKILL.md', content } }` | 201 |
| | `{ mode: 'markdown', slug, name, description, instructions }` | 201 |
| `PATCH /api/profiles/:name/skills/:id` | any of `slug`, `name`, `description`, `instructions` | `{ skill }` |
| `POST /api/profiles/:name/skills/:id/publish` | — | 409 `skill_publication_unavailable` (see below) |
| `POST /api/profiles/:name/skills/:id/disable` | — | 409 `skill_publication_unavailable` |

`runtime` is `{ wired: false, publicationEnabled: false }` in production. The UI
must use it: while `wired` is `false`, never show a skill as « Publié » and
never offer an active publish button.

Errors: `{ success: false, code, field?, message }` — 400 for invalid fields or
import (`skill_invalid`, `skill_slug_invalid`, `skill_name_invalid`,
`skill_description_invalid`, `skill_instructions_invalid`, `skill_too_long`,
`skill_import_invalid`), 413 `skill_import_too_large`, 409 `skill_slug_taken`,
`skill_limit_reached`, `skill_transition_invalid`,
`skill_publication_unavailable`, 404 `skill_not_found`.

Import: exactly one object `{ filename: 'SKILL.md', content: <text> }` (an
array, another file name, non-text or binary content is refused). The YAML
frontmatter `name` becomes the slug, `description` the description, the first
`# ` heading of the body the display name (fallback: the slug), the body the
instructions.

Required tools (read-only, `packages/cli/src/profile-skill-tools.ts`): the GET
routes add `requiredTools` and `missingTools` to each skill and return
`toolAccess: { checkedTools, availableTools }`. `requiredTools` are the checked
tool names the description or instructions mention (whole word). V1 checks the
document tools only (`rag_search`, `rag_list_sources`, `rag_list_folders`,
`rag_list_documents`, `rag_get_document`, `rag_write_document`,
`rag_append_note`); namespaced relational tools are not checked.
`availableTools` mirrors the registration rules: read tools when the profile
has a document scope (own `scopes` or merged configurations) on a live,
non-deleted source of the same tenant; write tools only if additionally
`documentWrite.enabled` lists a local source among them. Computing it never
writes the profile; a skill grants no right.

Audit: `profile.skill.created|updated|published|disabled` with the skill id,
slug and status — never the skill text.

## Runtime (SEP-2640)

`packages/cli/src/routes/serve/skills-runtime.ts`, called by `serve.ts` on the
same endpoint (`/mcp/<profile>` or `/mcp/<tenant>/<profile>`):

- every 2026-07-28 (modern) request of a non-`open` profile is served by the
  v2 SDK handler (Node ≥ 20), after authentication, rate limiting, the
  active-profile check and tool registration. 2025-era requests keep the
  legacy v1 path, where the extension is never announced;
- the `io.modelcontextprotocol/skills` extension (no `directoryRead`) lists
  and reads exactly `ProfileSkillStore.listPublished({ tenantId, profileName })`
  for the tenant/profile resolved from the route and the credential. Each skill
  is one file, `skill://<slug>/SKILL.md`: frontmatter `name` (slug) and
  `description`, then the stored instructions verbatim;
- the store is read on every request (discovery and each read): no cache, no
  restart, no per-profile server setting. A disable or an edit (back to draft)
  withdraws the skill from later lists and reads, even on a connection already
  open — what a client has already cached is not purged;
- the tools are the ones registered on the v1 server for the request
  (CALAME-15 parity) and `initialize.instructions` is the same text: a
  published skill changes neither `tools/list` nor the rights;
- the former static fixture (`CALAME_EXPERIMENTAL_SKILLS_PROFILE`, constant
  `retrouver-decision`) is gone: « Retrouver une décision » is only served once
  created from the template and published on a profile.

Tests: `routes/__tests__/serve-skills-runtime.test.ts` (discovery, direct read,
isolation, freshness, `tools/list` equality, legacy path),
`serve-skills-tool-parity.test.ts`, `serve-skills-document-tools.test.ts`.

## Runtime wiring contract

The transitions exist in the store (`ProfileSkillStore.transition`) and in the
API, but the routes are registered with `publicationEnabled: false`
(`registerProfileSkillsRoute` in `app.ts`). Turning publication on is part of
the runtime wiring, not of this ticket.

1. **Selection.** The runtime serves, for an MCP session of tenant `T` and
   profile `P`, exactly `new ProfileSkillStore(db).listPublished({ tenantId: T,
   profileName: P })` — never `draft` nor `disabled` skills, never another
   profile's or tenant's skills. `T` and `P` must come from the session's
   resolved route/auth (the same values that select the profile's tools), not
   from client input.
2. **Preservation of the profile's tools.** Skills are added *alongside* the
   profile's authorized tools. Publishing, disabling or editing a skill must
   never replace, remove nor widen the tools of the profile; a skill's text
   grants no right. If a skill mentions a tool the profile does not allow, the
   tool stays unavailable.
3. **Freshness.** A transition or edit must be visible to new MCP sessions of
   the profile without a server restart (no stale in-memory copy).
4. **Enabling publication.** Only once 1–3 are in place and tested on the
   modern transport: register the route with `publicationEnabled: true` and set
   `runtime.wired` to `true`, so the UI can show the publish/disable actions
   and the « Publié » state.

## Admin UI (fiche Profil MCP)

`packages/web/src/components/SkillsSection.tsx`, below « Consignes pour l'IA »:

- list, three creation modes, editor of the four fields, persistent draft;
- Markdown preview (`SkillMarkdownPreview.tsx`): no `rehype-raw`, `skipHtml`,
  links limited to `http(s):`, `mailto:`, relative and anchors (others are
  rendered as plain text), images never loaded (alt text shown);
- missing required tools, computed live from the edited text against the
  server's `toolAccess.availableTools` — informative only, rights unchanged;
- an example Claude Code command (`claude -p "Applique le skill <slug> du
  serveur MCP Calame « <profil> »."`), labelled as usable only after
  publication and wiring;
- while `runtime.wired` is `false`: every skill is labelled « Brouillon », a
  « brouillon, non publié » notice is shown, and there is **no** publish or
  disable button (not even a disabled one).

## Remaining after CALAME-15 (to integrate and verify)

Items 1–3 are done (CALAME-17, see « Runtime (SEP-2640) »); 4–7 remain.

1. **Runtime selection** (done) — in the modern transport, for the session's resolved
   tenant/profile, serve `ProfileSkillStore.listPublished({ tenantId,
   profileName })` (SEP-2640 resources or the chosen mechanism), replacing the
   static `skills-prototype.ts` fixture. Verify: drafts/disabled never served;
   another profile's or tenant's skills never served; tenant/profile never
   taken from client input.
2. **Tool preservation** (done) — skills are added next to the profile's tools: the
   `tools/list` of the profile must be identical with and without published
   skills (test on the modern transport, after CALAME-15 parity).
3. **Freshness** (done) — publish/disable/edit visible to new sessions without
   restart (no cached copy), and an edit of a published skill (back to draft)
   withdraws it.
4. **Turn publication on** — register `registerProfileSkillsRoute(app, state,
   { publicationEnabled: true })` in `app.ts` and return `runtime.wired: true`
   from the routes, only once 1–3 pass.
5. **UI actions** — then add publish/disable buttons in `SkillsSection.tsx`
   (calling `POST …/:id/publish|disable`), the real « Publié » / « Désactivé »
   labels (already gated on `runtime.wired`), and adjust the UI tests that
   currently assert their absence; reword `editor.draftNotice` /
   `example.notice`.
6. **Required tools** — optionally refuse or warn at publication when
   `missingTools` is not empty; extend the check to relational tools if needed
   (namespaced names must come from the same registration logic).
7. **End-to-end check** — after wiring, one Claude Code run against a fictitious
   profile with a published skill (the CALAME-13 recipe is not redone here),
   and confirm the example command wording matches how clients invoke skills.
