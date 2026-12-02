import { createHash } from 'crypto';
import type { OdooClient } from './odoo-client.js';
import type { AuditService } from './audit-service.js';

/**
 * Shared file-transfer core (docs/file-transfer-design.md §3.1, issue #93).
 *
 * Every route that puts a file into Odoo ends here, whatever brought the bytes:
 * a local path (brass-monkey's upload_file), a staged upload (snow-monkey), or
 * inline base64. One copy of the checks, so the hosts cannot drift apart.
 *
 * The point of it is that a failed upload can no longer look like a success:
 * Odoo is asked what it actually stored, and anything other than the bytes
 * sent is deleted and reported.
 */

/** Largest file put into Odoo as an attachment. Act accepted 60 MB and refused 80 MB (2 Dec 2026). */
export const TIER1_MAX_BYTES = 50 * 1024 * 1024;

/** Largest file accepted as base64 written into a tool call. Beyond this a model cannot reliably carry it. */
export const INLINE_MAX_BYTES = 50 * 1024;

const STRICT_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const REFERENCE_PREFIXES = ['sha256:', 'file://', 'data:'];

/**
 * Decodes base64 strictly, refusing what Node's lenient decoder would quietly
 * turn into junk bytes: file references, data URLs, stray characters and bad
 * lengths. Whitespace (line wrapping) is tolerated.
 */
export function decodeStrictBase64(value: string, label: string): Buffer {
  const trimmed = value.trim();
  const prefix = REFERENCE_PREFIXES.find((p) => trimmed.toLowerCase().startsWith(p));
  if (prefix) {
    throw new Error(
      `${label} is a '${prefix}' reference, not file content. Odoo would store the reference text as the file. ` +
      `Use the upload_file tool if this server offers it; otherwise ask the user to attach the file in Odoo.`
    );
  }
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length === 0) {
    throw new Error(`${label} is empty. To clear a file field write false; to attach a file use upload_file if this server offers it.`);
  }
  if (compact.length % 4 !== 0 || !STRICT_BASE64.test(compact)) {
    throw new Error(
      `${label} is not valid base64 (expected only A–Z, a–z, 0–9, '+', '/', '=' padding, length a multiple of 4). ` +
      `Use the upload_file tool if this server offers it; otherwise ask the user to attach the file in Odoo.`
    );
  }
  return Buffer.from(compact, 'base64');
}

/**
 * Validates a value about to be written to a binary field by create_record or
 * write_record. `false`/`null` clear the field and are allowed.
 *
 * Only ir.attachment.datas is capped at INLINE_MAX_BYTES, because upload_file is
 * the way in for those. Other binary fields (product images, signatures) have no
 * other route, so they are checked for validity but not capped.
 */
export function validateBinaryValue(model: string, field: string, value: unknown): void {
  if (value === false || value === null || value === undefined) return;
  // ir.attachment.raw is the bytes view of datas, not base64; leave it to Odoo.
  if (model === 'ir.attachment' && field === 'raw') return;
  const label = `${model}.${field}`;
  if (typeof value !== 'string') {
    throw new Error(`${label} must be base64 text (or false to clear), not ${typeof value}.`);
  }
  const bytes = decodeStrictBase64(value, label);
  if (model === 'ir.attachment' && field === 'datas' && bytes.length > INLINE_MAX_BYTES) {
    throw new Error(
      `${label} carries ${formatBytes(bytes.length)} inline, over the ${formatBytes(INLINE_MAX_BYTES)} limit for content ` +
      `written into a tool call. Use the upload_file tool if this server offers it; otherwise ask the user to attach ` +
      `the file in Odoo.`
    );
  }
}

/**
 * Reads back an attachment's stored size and checks it against the base64 that
 * was written, for create_record/write_record. Throws when the file did not
 * arrive intact; the caller decides whether to delete.
 *
 * Images are the exception: these tools send no image_no_postprocess context,
 * so Odoo may legitimately shrink an image over 1920 px, exactly as it does for
 * an upload through its own UI. A changed size on an image/* attachment is
 * therefore accepted. Zero bytes stored is always a failure.
 */
export async function verifyAttachmentDatas(client: OdooClient, id: number, base64: string): Promise<void> {
  const expected = Buffer.from(base64.replace(/\s+/g, ''), 'base64').length;
  const [rec] = await client.executeKw('ir.attachment', 'read', [[id], ['file_size', 'mimetype']]);
  const stored = rec?.file_size ?? 0;
  if (stored === expected) return;
  const resizedImage = stored > 0 && typeof rec?.mimetype === 'string' && rec.mimetype.startsWith('image/');
  if (resizedImage) return;
  throw new Error(
    `ir.attachment ${id} stored ${stored} bytes but ${expected} were sent. The file did not arrive intact.`
  );
}

export interface AttachFileInput {
  bytes: Buffer;
  name: string;
  res_model: string;
  res_id: number;
  justification: string;
  mimetype?: string;
  /** Text of a chatter post carrying the file. Omit to attach silently. */
  post_message?: string;
  /** 'note' is internal; 'message' notifies the record's followers (which may include customers). */
  post_as?: 'note' | 'message';
}

export interface AttachFileResult {
  attachment_id: number;
  name: string;
  mimetype: string | null;
  size_bytes: number;
  checksum: string;
  res_model: string;
  res_id: number;
  message_id?: number;
  message_error?: string;
}

/**
 * Creates an ir.attachment from bytes and proves it landed intact.
 *
 * 1. Create, with image post-processing off so Odoo stores exactly these bytes
 *    (it otherwise shrinks large images, which would fail the check below).
 * 2. Read back file_size and checksum (Odoo's SHA-1) and compare.
 * 3. On mismatch, delete the attachment and throw.
 * 4. Optionally post it to the record's chatter.
 * 5. Audit: ir.logging, a chatter note and the local trail, as every write does.
 */
export async function attachFile(
  client: OdooClient,
  audit: AuditService,
  input: AttachFileInput,
): Promise<AttachFileResult> {
  const { bytes, name, res_model, res_id, justification, mimetype, post_message, post_as = 'note' } = input;

  if (bytes.length === 0) {
    throw new Error(`'${name}' is empty (0 bytes). Nothing was attached.`);
  }
  if (bytes.length > TIER1_MAX_BYTES) {
    throw new Error(
      `'${name}' is ${formatBytes(bytes.length)}, over the ${formatBytes(TIER1_MAX_BYTES)} limit for an Odoo attachment ` +
      `(Act refuses larger requests). Larger files are not yet supported by these tools: ask the user to attach it in ` +
      `Odoo, or to share it from Google Drive.`
    );
  }

  const sha1 = createHash('sha1').update(bytes).digest('hex');
  const values: Record<string, any> = {
    name,
    datas: bytes.toString('base64'),
    res_model,
    res_id,
  };
  if (mimetype) values.mimetype = mimetype;

  let id = await client.executeKw('ir.attachment', 'create', [values], {
    context: { image_no_postprocess: true },
  });
  if (Array.isArray(id)) id = id[0];

  const [stored] = await client.executeKw('ir.attachment', 'read', [[id], ['file_size', 'checksum', 'mimetype']]);
  const storedSize = stored?.file_size ?? 0;
  const storedChecksum = stored?.checksum ?? null;
  if (storedSize !== bytes.length || storedChecksum !== sha1) {
    await client.executeKw('ir.attachment', 'unlink', [[id]]).catch(() => undefined);
    throw new Error(
      `Upload of '${name}' did not arrive intact: sent ${bytes.length} bytes (SHA-1 ${sha1}), Odoo stored ` +
      `${storedSize} bytes (SHA-1 ${storedChecksum}). The faulty attachment ${id} was deleted.`
    );
  }

  const result: AttachFileResult = {
    attachment_id: id,
    name,
    mimetype: stored?.mimetype ?? mimetype ?? null,
    size_bytes: storedSize,
    checksum: sha1,
    res_model,
    res_id,
  };

  if (post_message) {
    try {
      const messageId = await client.executeKw(res_model, 'message_post', [res_id], {
        body: post_message,
        attachment_ids: [id],
        message_type: 'comment',
        subtype_xmlid: post_as === 'message' ? 'mail.mt_comment' : 'mail.mt_note',
      });
      result.message_id = Array.isArray(messageId) ? messageId[0] : messageId;
    } catch (error: any) {
      // The file is attached either way; say plainly that the post did not happen.
      result.message_error =
        `The file was attached, but posting it to the chatter failed: ${error?.message ?? error}`;
    }
  }

  await audit.logLocalAction('create', 'ir.attachment', id, { name, size_bytes: storedSize, sha1, res_model, res_id }, justification);
  await audit.logSystemEvent(`Uploaded '${name}' (${storedSize} bytes) to ${res_model}(${res_id}) as ir.attachment ${id}: ${justification}`);
  await audit.postChatterMessage(
    res_model,
    res_id,
    `<p>Attached file <strong>${escapeHtml(name)}</strong> (${formatBytes(storedSize)}) with justification: ${escapeHtml(justification)}</p>`
  );

  return result;
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} bytes`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
