# File transfer into and out of Act — change design

Status: **Approved — rulings recorded in section 6** · 1 Dec 2026 · Tier 1 limit 50 MB, measured 2 Dec 2026 (section 3.6) · Fixes [actinon-com/brass-monkey#93](https://github.com/actinon-com/brass-monkey/issues/93)

Covers both servers at once: **brass-monkey** (local, runs on the user's machine) and
**snow-monkey** (the cloud "Act" connector, which runs brass-monkey's code on Cloud Run).

---

## 1. The problem in one paragraph

To put a file into Odoo, an agent today must write the entire file, encoded as text (base64),
into the `datas` field of a `create_record` call. That works for a few KB and fails for an
ordinary PDF. When it fails it fails **silently**: Odoo has been left holding a 0-byte file, and
a 111-byte junk file made from a file reference the server misread as content. Nothing checks
what Odoo stored. Downloads have the mirror problem on snow-monkey, which refuses anything over
about 75 KB.

## 2. The constraint that shapes everything

The two servers sit in different places relative to the file.

| | brass-monkey (local) | snow-monkey (cloud) |
|---|---|---|
| Where it runs | Same machine as the agent and the file | Google Cloud Run, Singapore |
| Can it open `/home/mcm/report.pdf`? | **Yes** | **No** — it cannot see anyone's disk |
| How bytes can reach it | Read the file directly | Only through the network: a tool call, or an HTTP upload |
| Clients | Claude Code, Claude Desktop | claude.ai, Claude Desktop, Claude Code, Cowork |

So "upload" cannot be the same *mechanism* in both. The design makes it the same **tool, same
checks and same result**, with only the way the bytes arrive differing — the same split the
repos already use for `download_file` (upstream writes to disk; snow-monkey's adapter in
`src/mcp/download-inline.ts` returns inline).

## 3. The design: one core, three ways in

```
                    ┌──────────────── way in (differs by host) ────────────────┐
  local path  ──►   │ brass-monkey: server reads the file from disk            │
  staged upload ─►  │ snow-monkey: client PUTs the file to a one-time URL      │──► bytes
  inline text ──►   │ both: base64 in the call, small files only (≤ 50 KB)     │
                    └──────────────────────────────────────────────────────────┘
                                                │
                                                ▼
             ┌──────────── shared core, in brass-monkey (one copy) ────────────┐
             │ attachFile(): create ir.attachment → read back → compare size    │
             │ and checksum → delete and raise if wrong → optional chatter post  │
             │ → audit log with justification                                    │
             └──────────────────────────────────────────────────────────────────┘
```

### 3.1 Shared core — `src/services/file-transfer.ts` (brass-monkey)

One function both servers call, so the checks cannot drift apart:

1. Create the `ir.attachment` with `name`, `mimetype`, `res_model`, `res_id`, `datas`.
2. **Read back `file_size` and `checksum`.** Odoo stores a SHA-1 checksum of every attachment.
   Compare both with the bytes sent. **Images are the exception:** Odoo shrinks images over
   1920 px on save (`base.image_autoresize_max_px`), so their size legitimately changes. Either
   send `image_no_postprocess` in the context, or report a changed image as "resized by Odoo"
   rather than a failure — to be settled against Act's Odoo version during build. Zero bytes
   stored is always a failure.
3. **On mismatch: delete the attachment and raise an error** naming expected and stored sizes.
   This is what closes the silent-failure hole.
4. If `post_message` is given, post it on the record's chatter with the file attached
   (`message_post` with `attachment_ids`). This is the "distribute from the chatter" case in #93.
5. Audit: `ir.logging` + chatter note carrying the justification, as every write does today.
6. Return `{attachment_id, name, size_bytes, checksum, res_model, res_id, message_id?}` —
   proof of what landed, not a bare ID.

### 3.2 One tool, `upload_file`, in both servers

Same name and same core parameters everywhere:

| Parameter | Meaning |
|---|---|
| `res_model`, `res_id` | The record to attach to (e.g. `project.task`, 4211) |
| `name` | File name as it should appear in Odoo (defaults to the source file's name) |
| `mimetype` | Optional; detected from the name when absent |
| `post_message` | Optional chatter message to send with the file attached |
| `justification` | Required, as for every write |
| **one source** | `source_path` · staged (`sha256` + `size`, then `requestState`) · `content_base64` — see 3.3 |

Each server advertises only the sources it can honour, so an agent is never offered a route that
cannot work.

### 3.3 The three sources

| Source | brass-monkey | snow-monkey | Size |
|---|---|---|---|
| `source_path` — absolute path on the server's machine | **Yes** (primary) | Not offered | Tier 1 only (≤ 50 MB); larger files are refused with a pointer to the Act connector |
| staged — metadata first, bytes by HTTPS PUT, then `requestState` | Not needed | **Yes** (primary) | Any size: tier 1 into Act, tier 2 to Drive (3.6) |
| `content_base64` — file written into the call | Yes | Yes | ≤ 50 KB, enforced |

**Staged upload (snow-monkey) — built to Anthropic's file-transfer shape.** Anthropic has a
beta file-transfer extension for connectors (`io.modelcontextprotocol/files`, section 7). We
build the staged upload in **that extension's shape**, so the same server code serves two
callers:

| Step | Agent-driven (works now) | Client-driven (extension, later) |
|---|---|---|
| 1. Metadata | Agent calls `upload_file` with `name`, `size`, `sha256`, no bytes | Claude does the same automatically |
| 2. Server answers | `upload_required`: a one-time PUT URL + `requestState` | Same |
| 3. Bytes | Agent runs `curl -T report.pdf '<url>'` | Claude sends the file itself |
| 4. Finish | Agent repeats the call with `requestState` | Claude repeats the call |

On step 4 snow-monkey fetches the staged bytes, checks size and SHA-256 against step 1, and
hands them to the shared core. `requestState` is signed and bound to the user, the file and 60
minutes, so it needs no database record. The upload is claimed **before** the attachment is
created (a create-only marker that then records the outcome), so a retried step 4 cannot attach
the file twice and is told truthfully what happened last time. A bucket rule deletes anything
left after 24 h.

**The PUT URL is on a host Actinon owns** — e.g. `uploads.act-mcp.services.actinon.com` — not
a raw `storage.googleapis.com` signed URL. Two reasons: Anthropic refuses "shared CDN hosts"
for its file transfer, and allowing `storage.googleapis.com` in the claude.ai sandbox would open
every GCS bucket in the world to it. Two ways to build it:

| Option | How | Trade-off |
|---|---|---|
| A. Route on snow-monkey | `PUT /uploads/<id>/<part>` streams each part into a private bucket | Simple; bytes pass through Cloud Run, so files go in 10 MB parts (each PUT must finish inside the service's 120 s timeout; the request limit is 32 MiB), joined at the finishing call |
| B. Load balancer in front of the bucket | Signed URL on our own domain | Bytes never touch Cloud Run; a load balancer costs about US$18/month |

Decided: **A**, with parts. The `upload_required` answer lists one PUT URL per part, so the agent
runs one `curl` per part; the client-driven flow (phase 4) does the same automatically.

**As built** (snow-monkey 1.2.0 and 1.2.1, 2–3 Dec 2026; its `dev/DECISIONS.md` has the detail):

- **10 MB parts, not 30 MB.** A part must arrive within the 120 s request timeout: 10 MB needs
  an uplink of about 1 Mbit/s, 30 MB about 2 Mbit/s. A 50 MB file is five parts.
- **60 minutes, not 15.** The window includes the time a person takes to approve each tool call
  in the Claude apps. In the live test the finishing calls arrived 43 and 66 minutes after the
  start, and 15 minutes refused uploads that had done nothing wrong.
- **Refusals say why**: an expiry gives its start and deadline; an altered or wrong-kind token
  says so.
- **Live result, 3 Dec 2026:** a 303 KB file uploaded through the staged route was attached to
  an Odoo record, with its size and checksum verified.
- **New tools reach Claude late.** `upload_file` appeared in Claude sessions about two hours after
  the deploy, though the server sent it on every fetch. Allow for this before debugging
  permissions.

**Who can do step 3 today:** an agent with a shell and open network. That means Claude Code, and
claude.ai's sandbox only if the admin allows the upload host (section 7). The client-driven
column needs a directory listing (section 6, ruling 1).

### 3.4 Silent-failure guard on the existing tools

`create_record` and `write_record` keep accepting base64 in binary fields (small images work
today and must keep working), but:

1. **Refuse** a binary value that is empty, starts `sha256:` or `file://`, or is not strict
   base64 (base64 alphabet only, length a multiple of 4, padding only at the end). The error
   points to `upload_file`. No "looks like a path" test: every JPEG's base64 begins `/9j/`, so a
   leading `/` proves nothing.
2. **Refuse** base64 over 50 KB in a binary field, pointing to `upload_file`.
3. After a write to `ir.attachment.datas`, **read back `file_size`** and raise on mismatch.

This lives in the orchestrator's `resolveFieldValues`, which both servers already use.

### 3.5 Downloads — same mechanism, reversed (proposed as phase 3)

snow-monkey's 75 KB ceiling has the same cause. The staging bucket gives a fix for free:
`download_file` on snow-monkey returns a signed GET URL (15 min) for files over the inline limit,
instead of refusing. brass-monkey's local `download_file` already handles any size and is
unchanged apart from a size/checksum check after writing.

### 3.6 Large files — two tiers (ruled 1 Dec 2026)

SolidWorks assemblies and project zips often run to hundreds of MB. Odoo takes a file as base64
text in one request, a third bigger than the file, and Act's hosting refuses requests somewhere
between 80 and 107 MB (measured below). So a file over roughly 60–80 MB cannot become an ordinary
Act attachment, however the bytes reach the server.

The agent calls `upload_file` the same way for every size. The server picks the tier:

| Tier | Size | Where the file goes | What Act shows |
|---|---|---|---|
| 1 | up to **50 MB** | Into Act, as an `ir.attachment` | The file itself, in attachments and chatter |
| 2 | above it | Shared Drive "Act large files", written by snow-monkey's Google service account | An `ir.attachment` of type `url` on the same record, opening the file in Drive |

Both tiers verify (tier 2 against Drive's `sha256Checksum` and `size`), carry the justification,
and can post to the chatter. Tier 2 fits the filing rule that Drive is the master for drawings.
Zip files need nothing special; size alone decides the tier.

**Tier 2 is snow-monkey only.** brass-monkey has no Google credentials; for a file over the tier 1
ceiling it refuses and names the Act connector, which Claude Code can use to upload any size.

**The tier 1 limit is measured, not assumed.** `working/upload-limit-test.mjs` (gitignored)
created unlinked test attachments of random data over XML-RPC, verified size and SHA-1, and
deleted each. Run on Act, 2 Dec 2026:

| File size | Request (base64) | Result | Time |
|---|---|---|---|
| 1 MB | 1.3 MB | Accepted, verified | 1.0 s |
| 20 MB | 27 MB | Accepted, verified | 9.6 s |
| 40 MB | 53 MB | Accepted, verified | 18.0 s |
| 60 MB | 80 MB | Accepted, verified | 24.0 s |
| 80 MB | 107 MB | **Refused in 0.7 s** ("socket hang up") | — |

The instant refusal means Act's hosting (Odoo.sh) turns the request away at the door on size,
somewhere between 80 and 107 MB of request — below Odoo's own 128 MB default. All four test
attachments were deleted; none remain.

**Decided: tier 1 limit 50 MB.** That leaves a clear margin below the largest size accepted
(60 MB), in case Odoo.sh tightens its limit. It also keeps each upload under about 25 s, well
inside claude.ai's 240 s tool timeout. Anything larger goes to tier 2.

## 4. Tool-chain cross-check — everything that has to change

### 4.1 brass-monkey

| # | File / place | Change |
|---|---|---|
| 1 | `src/services/file-transfer.ts` | **New.** Shared core (3.1) and binary-value guard (3.4) |
| 2 | `src/tools/upload_file.ts` | **New.** Zod schema, `source_path` + `content_base64` sources, path safeguard (section 6, question 4) |
| 3 | `src/tools/schemas.ts` | `UPLOAD_FILE_SCHEMA` (static schema used for MCP discovery) |
| 4 | `src/mcp-server.ts` | Register `upload_file`; description names when to use it |
| 5 | `src/index.ts` | Export `upload_file`, the core, **and `tools/schemas.ts`** — snow-monkey deep-imports schemas today (`dev/BRASS-MONKEY.md` upstream item 1) |
| 6 | `src/services/odoo-orchestrator.ts` | Call the binary guard in `resolveFieldValues` |
| 7 | `src/tools/create_record.ts`, `write_record.ts` | Read-back check after an `ir.attachment.datas` write |
| 8 | `src/services/audit-service.ts` | `postChatterMessage` gains optional `attachment_ids` |
| 9 | `tests/upload-file.test.ts` | **New.** Path, inline, size cap, mismatch → delete + raise, chatter post |
| 10 | `tests/crud-tools.test.ts`, `write_record_orchestration.test.ts` | Guard cases: empty, junk, `sha256:` ref, oversize |
| 11 | `skills/odoo-documents/SKILL.md` | "How to attach a file" section pointing at `upload_file` |
| 12 | `skills/odoo-data-ops/SKILL.md` | Add `upload_file` row to the tool table (line 114) |
| 13 | `README.md` | Tools table (line 214) |
| 14 | `CLAUDE.md`, `GEMINI.md` | Mention the file-transfer core under Architecture |
| 15 | Version sync | `npm run sync-version` (package.json → manifest.json, plugin.json, gemini-extension.json, server default). Minor bump: **2.3.0** |
| 16 | `dist/` | Rebuild and commit — every route runs `dist/` |
| 17 | `manifest.json` (Desktop `.mcpb`) | No edit: `tools_generated: true`. Rebuilt by `release.yml` on tag |
| 18 | Release | Tag `v2.3.0` after merge; GitHub Release triggers snow-monkey's `deps-refresh` |

### 4.2 snow-monkey

| # | File / place | Change |
|---|---|---|
| 1 | `package.json` | Pin bump to v2.3.0 — arrives as the automated `deps/brass-monkey-v2.3.0` PR |
| 2 | `src/mcp/upload-staged.ts` | **New.** The staged source of `upload_file` (`upload_required` → `requestState`). Calls brass-monkey's **core directly, never upstream's `upload_file` handler**, whose `source_path` would let a model attach the container's own files (e.g. `/proc/self/environ`) to an Odoo record |
| 3 | `src/mcp/registry.ts` | Register `upload_file` with `access: 'write'` (policy engine and `odoo:write` scope then gate it); drop the schemas deep-import once upstream exports it; fix the stale doc comment that still lists `download_file` as not exposed |
| 3a | `src/app.ts` | `PUT /uploads/<id>/<part>` route (option A), outside the 4 MB JSON parser, streaming each part to the bucket |
| 3b | `src/services/drive-store.ts` | **New.** Tier 2: resumable upload from the bucket to the shared Drive, checksum check, link attachment in Act |
| 3c | Cloud Run service config | Memory raised for tier 1 (base64 of a 50 MB file is held in memory while sent to Odoo) |
| 4 | `src/mcp/download-inline.ts` | Phase 3: signed GET URL above the inline limit |
| 5 | `src/mcp/transport.ts` | Phase 4 only: advertise `io.modelcontextprotocol/files` and the `x-mcp-file` schema marker; needs MCP revision 2026-07-28 support in the SDK |
| 6 | Infrastructure (`tools/setup-cicd.sh` or a new script) | Private GCS bucket, 24 h lifecycle delete, `uploads.` subdomain mapped to the service; shared Drive "Act large files" with the service account as a content manager |
| 7 | `tests/transport.test.ts` | Registry assertions for `upload_file` and its access level. No test compares upstream's tool list with `toolRegistry`, so the pin bump will not fail — and will not expose the tool either; registration is a deliberate step |
| 8 | `tests/` | New tests: `source_path` refused; expired, tampered or another user's `requestState` refused; size/hash mismatch; retried call 2 attaches once |
| 9 | `dev/DESIGN.md` | New subsection under §5.1 (MCP resource server); §10 cost line for the bucket; §13 security note |
| 10 | `dev/DECISIONS.md` | Entry recording this design and the 75 KB download change |
| 11 | `dev/BRASS-MONKEY.md` | Seams table gains the upload row; upstream item 1 marked done |
| 12 | `/admin/audit` | Upload events visible (they flow through the same audit path) |
| 13 | Deploy | `dev` → `main` PR, Matt merges, deploy workflow runs |

### 4.3 Release reach (per the four routes)

| Route | What gets the change |
|---|---|
| Claude Code plugin | `claude plugin marketplace update odoo-actinon` + `claude plugin update brass-monkey@odoo-actinon`; restart sessions |
| claude.ai "Act" connector | snow-monkey deploy (4.2 #13) |
| Claude Desktop `.mcpb` | `release.yml` on the `v2.3.0` tag |
| Gemini CLI | Not in use; no action |

## 5. Phasing

| Phase | Repo | Delivers | Can ship alone? |
|---|---|---|---|
| 1 | brass-monkey 2.3.0 | Shared core, `upload_file` (path + inline), silent-failure guard, skills | **Yes** — fixes Claude Code / Desktop immediately; snow-monkey gets the guard via the pin. **Done**: 2.3.0, plus 2.3.1 (`~/Library`, AppData refused) |
| 2 | snow-monkey | Bucket, upload route with parts, staged `upload_file`, tier 1 | After phase 1 is released. **Done**: snow-monkey 1.2.0, 1.2.1; live 3 Dec 2026 |
| 2b | snow-monkey | Tier 2: shared Drive and link attachments | After phase 2 |
| 3 | snow-monkey | Large downloads by signed URL | Independent of phase 2's tools, needs its bucket |
| 4 | snow-monkey | Claude sends files itself (extension) | **Deferred** — see ruling 1 |

## 6. Decisions (ruled by Matt, 1 Dec 2026)

1. **Directory listing — not now.** Phase 4 is deferred until Anthropic's file-transfer feature
   leaves beta; revisit then. Until then, uploads through Act come from agents that can run
   commands (Claude Code).
2. **claude.ai sandbox network — allow our upload host.** The claude.ai admin allows
   `uploads.act-mcp.services.actinon.com` and nothing else, so chat agents can upload to Act.
3. **Size — two tiers, no flat cap.** Tier 1 into Act up to 50 MB (set from the 2 Dec test);
   tier 2 to Google Drive with a link in Act above it (section 3.6). Replaces the 25 MB proposal,
   which did not cover SolidWorks drawings or large zips.
4. **Local path safeguard — deny-list.** brass-monkey refuses `source_path` under `~/.ssh`,
   `~/.gnupg`, `~/.config` and other dot-folders. No per-upload prompt, so unattended
   workflows keep working. **Widened 2 Dec 2026 (2.3.1):** `~/Library` (macOS) and `~/AppData`
   (Windows) are refused too, except `~/Library/CloudStorage` and `~/Library/Mobile Documents`,
   where Google Drive, OneDrive, Dropbox and iCloud Drive keep the user's own files.

Default adopted without a separate ruling: anyone holding `odoo:write` may upload, with Odoo's
own record rules deciding whether they can attach to that record; a group deny list can withhold
the tool.

## 7. Client capabilities (checked 1 Dec 2026)

Sources: <https://claude.com/docs/connectors/building/files.md>,
<https://support.claude.com/en/articles/12111783-create-and-edit-files-with-claude>,
<https://code.claude.com/docs/en/mcp.md>.

1. **Anthropic's file transfer is beta and directory-only.** Claude sends files only to
   connectors added from the Connectors Directory. For a connector added by URL — snow-monkey
   today — "Claude sends it no files … Your server receives no error." That explains #93's
   observation 3: the file reference arrived as plain text.
2. **Its shape:** an `x-mcp-file` marker on the tool argument; call 1 carries metadata;
   the server answers `resultType: "upload_required"` with a PUT URL and `requestState`; Claude
   PUTs the bytes and repeats the call. Storage hosts must be approved by Anthropic
   (mcp-review@anthropic.com). Needs MCP revision 2026-07-28. "Expect breaking changes."
3. **No `sha256:<hash>:<path>` syntax is documented** for custom connectors.
4. **Tool results:** about 150,000 characters on claude.ai and Desktop; 25,000 tokens by
   default in Claude Code. That is why inline transfer stays capped at 50 KB.
5. **claude.ai sandbox network:** Team and Enterprise plans have it off by default; an owner can
   allow listed domains. Agent-driven upload from claude.ai needs our own upload host
   (`uploads.act-mcp.services.actinon.com`) allowed — one domain we control, not all of GCS.
6. **Local stdio servers** are untouched by any of this; brass-monkey reads the path itself.
7. snow-monkey's `/mcp` request body limit is 4 MB (`express.json({ limit: '4mb' })` in
   `src/app.ts`). It is irrelevant to staged uploads, which bypass Cloud Run.
