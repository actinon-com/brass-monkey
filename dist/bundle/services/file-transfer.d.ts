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
export declare const TIER1_MAX_BYTES: number;
/** Largest file accepted as base64 written into a tool call. Beyond this a model cannot reliably carry it. */
export declare const INLINE_MAX_BYTES: number;
/**
 * Decodes base64 strictly, refusing what Node's lenient decoder would quietly
 * turn into junk bytes: file references, data URLs, stray characters and bad
 * lengths. Whitespace (line wrapping) is tolerated.
 */
export declare function decodeStrictBase64(value: string, label: string): Buffer;
/**
 * Validates a value about to be written to a binary field by create_record or
 * write_record. `false`/`null` clear the field and are allowed.
 *
 * Only ir.attachment.datas is capped at INLINE_MAX_BYTES, because upload_file is
 * the way in for those. Other binary fields (product images, signatures) have no
 * other route, so they are checked for validity but not capped.
 */
export declare function validateBinaryValue(model: string, field: string, value: unknown): void;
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
export declare function verifyAttachmentDatas(client: OdooClient, id: number, base64: string): Promise<void>;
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
export declare function attachFile(client: OdooClient, audit: AuditService, input: AttachFileInput): Promise<AttachFileResult>;
export declare function formatBytes(n: number): string;
