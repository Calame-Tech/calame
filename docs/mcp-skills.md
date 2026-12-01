# MCP Skills V1 — per-profile skills (admin API and runtime contract)

Status: **storage, admin API, admin UI, runtime (SEP-2640) and publication
delivered.** The modern MCP transport serves the skills published in
`profile_skills` for the authenticated tenant and profile (see « Runtime
(SEP-2640) » below); the admin API and UI publish and disable them.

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
| `origin` | `import` \| `markdown` at creation; `template` is still read for skills created from the former built-in model (no longer offered). |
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
| `POST /api/profiles/:name/skills` | `{ mode: 'import', file: { filename: 'SKILL.md', content } }` | 201 `{ skill }` |
| | `{ mode: 'markdown', slug, name, description, instructions }` | 201 |
| `PATCH /api/profiles/:name/skills/:id` | any of `slug`, `name`, `description`, `instructions` | `{ skill }` |
| `POST /api/profiles/:name/skills/:id/publish` | — | `{ skill }` (`draft \| disabled → published`) |
| `POST /api/profiles/:name/skills/:id/disable` | — | `{ skill }` (`published → disabled`) |

`runtime` is `{ wired: true, publicationEnabled: true, publishable,
unavailableReason }` in production
(`registerProfileSkillsRoute(app, state, { publicationEnabled: true })` in
`app.ts`). Registered without the option, the transitions answer 409
`skill_publication_unavailable`. The UI must use it: while `wired` is `false`,
never show a skill as « Publié » and never offer a publish button.

**Publication eligibility** — one rule, `skillPublicationBlocker(authMode)` in
`serve/skills-runtime.ts`, decides both whether the MCP endpoint serves skills
and whether the admin API accepts a publication:

- the profile is authenticated (`authMode` `token` — the default when unset —,
  `oauth` or `external`; never `open`), and
- the server runs Node ≥ 20 (the v2 SDK's floor).

Otherwise `runtime.publishable` is `false` and `runtime.unavailableReason` is
`profile_unauthenticated` or `node_unsupported`; `POST …/publish` answers 409
`{ code: 'skill_publication_unavailable', reason }` and leaves the status
unchanged. Creating and editing drafts stay possible, and `POST …/disable`
stays allowed (to withdraw a skill published before the profile became open).
This prevents a « Publié » state that the endpoint would not serve.

Errors: `{ success: false, code, field?, reason?, message }` — 400 for invalid fields or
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

- every 2026-07-28 (modern) request of a profile eligible for publication
  (see « Publication eligibility »: non-`open`, Node ≥ 20) is served by the
  v2 SDK handler, after authentication, rate limiting, the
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
- no skill is built in: the former static fixture
  (`CALAME_EXPERIMENTAL_SKILLS_PROFILE`) and the « Retrouver une décision »
  creation model are gone. Only skills imported or written in Markdown, then
  published on a profile, are served — plus any skill already stored with the
  legacy origin `template`, which stays readable, editable, publishable and
  served like the others.

Tests: `routes/__tests__/serve-skills-runtime.test.ts` (discovery, direct read,
isolation, freshness, `tools/list` equality, legacy path),
`serve-skills-tool-parity.test.ts`, `serve-skills-document-tools.test.ts`, and
`serve-skills-e2e.test.ts` (one `createApp` server: publish through the admin
API, new SEP-2640 connection lists and reads the stored skill, `tools/list`
unchanged, withdrawn after disable and after an edit back to draft, refused
transition answered 409).

## Runtime wiring contract

The transitions exist in the store (`ProfileSkillStore.transition`) and in the
API; since CALAME-17 the routes are registered with `publicationEnabled: true`
(`registerProfileSkillsRoute` in `app.ts`) and `runtime.wired` is `true`.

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

- list, two creation modes (import of a single `SKILL.md`, Markdown), editor of the four fields, persistent draft;
- Markdown preview (`SkillMarkdownPreview.tsx`): no `rehype-raw`, `skipHtml`,
  links limited to `http(s):`, `mailto:`, relative and anchors (others are
  rendered as plain text), images never loaded (alt text shown);
- missing required tools, computed live from the edited text against the
  server's `toolAccess.availableTools` — informative only, rights unchanged;
- the exact Claude Code invocation, `/<server>:<slug>` typed in an interactive
  session, where `<server>` is the name given to the profile's MCP server in
  Claude Code (suggested: `calame-<profil>`, lowercased, other characters
  replaced by `-`). Claude Code names a skill discovered through SEP-2640
  `<server>:<frontmatter name>`, and the served `name` is the slug. A notice
  says when the skill is not published (the command will not find it);
- when `runtime.unavailableReason` is set (open profile, Node < 20): an FR/EN
  notice explains the reason, « Publier » is **not** offered, drafts remain
  editable, a stored published skill is labelled « Non servi » (never
  « Publié ») and can still be disabled; a 409 with a `reason` shows that
  reason as the error;
- when `runtime.wired`, `publicationEnabled` and `publishable`: « Publier » on a draft or
  disabled skill, « Désactiver » on a published one, the real « Brouillon » /
  « Publié » / « Désactivé » labels and a status notice. « Publier » stays
  disabled while the editor holds unsaved changes (the stored text is what is
  published). Saving a real change to a published skill shows that it went
  back to draft. A refusal (409 `skill_transition_invalid`,
  `skill_publication_unavailable`) or a failure is shown as an FR/EN error,
  never as a success, and the list is reloaded from the server;
- while `runtime.wired` is `false`: every skill is labelled « Brouillon », a
  « brouillon, non publié » notice is shown, and there is **no** publish or
  disable button (not even a disabled one).

## Remaining after CALAME-15 (to integrate and verify)

Items 1–5 and 7 are done (CALAME-17; real-client run of 7 on 2026-12-01);
6 remains.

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
4. **Turn publication on** (done) — register `registerProfileSkillsRoute(app, state,
   { publicationEnabled: true })` in `app.ts` and return `runtime.wired: true`
   from the routes, only once 1–3 pass.
5. **UI actions** (done) — then add publish/disable buttons in `SkillsSection.tsx`
   (calling `POST …/:id/publish|disable`), the real « Publié » / « Désactivé »
   labels (already gated on `runtime.wired`), and adjust the UI tests that
   currently assert their absence; reword `editor.draftNotice` /
   `example.notice`.
6. **Required tools** — optionally refuse or warn at publication when
   `missingTools` is not empty; extend the check to relational tools if needed
   (namespaced names must come from the same registration logic).
7. **End-to-end check** (done) — SDK part (`serve-skills-e2e.test.ts`) and the
   Claude Code recipe below, run on 2026-12-01 (see « Validation status »).

## Validation status (CALAME-17)

| Level | What | Result |
| --- | --- | --- |
| SDK tests (fixtures) | `serve-skills-e2e.test.ts`, `serve-skills-runtime.test.ts`, API and UI tests | pass (Node ≥ 20; the runtime suites are skipped on Node 18) |
| Eligibility (fixtures) | API: open profile and `runtimeSupported: false` → 409 `skill_publication_unavailable` + `reason`, status unchanged, drafts editable; MCP: open profile never serves a stored published skill; shared-rule unit test (all Node versions); UI: reason shown, no « Publier », « Non servi » | pass |
| Real client — Claude Code | recipe below, 2026-12-01, Claude Code 2.1.333 (interactive session, VS Code terminal), throwaway local instance of this branch on Node 22, token profile `test`, fictitious notes | **pass**: draft not served; after « Publier » the skill is listed and read with no restart; `/calame-test:retrouver-decision` is proposed under that exact name and runs, the answer follows the skill (profile's tools only, exact quotes, status, caveats); after « Désactiver » it is no longer served. A 2025-11-25 client gets no skills extension and keeps its tools. Limit: in non-interactive `claude -p`, the command is not found because the HTTP MCP server is still connecting when the prompt is parsed (Claude Code behaviour, not Calame) |
| Real client — VS Code Copilot / OpenCode | — | **not tried**: no signed-in Copilot account on the test machine; OpenCode is not installed |
| Documented compatibility only | Claude Code names a SEP-2640 skill `<server>:<frontmatter name>`; the invocation depends on the client supporting protocol 2026-07-28 and the skills extension | confirmed for Claude Code 2.1.333 (`<server>:<slug>`); other clients unverified |

## Interactive recipe — Claude Code (skills only)

Prerequisites: a local, throwaway Calame instance with a fictitious profile and
token, set up as in the CALAME-13 recipe (not repeated here). No real data,
no running instance, no permanent setting beyond the local Claude Code project.

1. Admin UI, fiche Profil MCP of the profile `<profil>` → Skills: « Saisir en
   Markdown » a small fictitious skill, e.g. slug `retrouver-decision`, name
   « Retrouver une décision », a one-line description, and instructions such
   as « Cherche avec `rag_search`, ouvre chaque note avec `rag_get_document`,
   cite le chemin et le passage exact. » Save the draft.
   Check the label « Brouillon » and the notice « n'est pas publié ».
2. Click « Publier ». Expect the « Publié » label and the success notice;
   reload the page: still « Publié ». Copy the command shown, e.g.
   `/calame-<profil>:retrouver-decision`.
3. In a terminal: `claude mcp add --transport http calame-<profil>
   http://localhost:<port>/mcp/<profil> --header "Authorization: Bearer <token
   fictif>"` (local scope; remove it at the end with `claude mcp remove
   calame-<profil>`).
4. Start `claude`, run `/mcp`: the server is connected. Type `/` and check that
   `calame-<profil>:retrouver-decision` is proposed, then run the copied
   command. Accept the normal tool confirmations; the answer follows the skill
   and uses only the profile's tools.
5. Back in the UI, click « Désactiver » (label « Désactivé »). Start a new
   `claude` session: the command is no longer proposed (an already open session
   may still show it from its cache; running it no longer reads the skill).
6. Optional: publish again, edit the description and save: the UI says the
   skill went back to draft; a new session no longer proposes it.

Record for each step: OK / KO, Claude Code version, and the exact command
wording seen in the `/` menu (to confirm or correct the example in the UI).
