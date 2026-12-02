import { z } from 'zod';
import path from 'path';
import { InstanceManager } from '../services/instance-manager.js';
/**
 * Zod schema for upload_file tool input.
 */
export declare const UploadFileSchema: z.ZodObject<{
    res_model: z.ZodString;
    res_id: z.ZodCoercedNumber<unknown>;
    source_path: z.ZodOptional<z.ZodString>;
    content_base64: z.ZodOptional<z.ZodString>;
    name: z.ZodOptional<z.ZodString>;
    mimetype: z.ZodOptional<z.ZodString>;
    post_message: z.ZodOptional<z.ZodString>;
    post_as: z.ZodDefault<z.ZodOptional<z.ZodEnum<{
        note: "note";
        message: "message";
    }>>>;
    justification: z.ZodString;
    with_company: z.ZodOptional<z.ZodCoercedNumber<unknown>>;
    instance_alias: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type UploadFileInput = z.infer<typeof UploadFileSchema>;
/**
 * Refuses paths that must never become an Odoo attachment: any dot-folder
 * directly under the home directory (~/.ssh, ~/.gnupg, ~/.config, ...),
 * ~/Library (macOS) and ~/AppData (Windows) apart from cloud-drive folders, and
 * the system folders above. Checked on the real path, so a symlink cannot route
 * around it.
 *
 * `paths` is the path module to use; tests pass path.win32 to check Windows.
 */
export declare function deniedPathReason(realPath: string, home?: string, paths?: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>): string | null;
/**
 * Tool to attach a file to an Odoo record, verified end to end.
 * @param manager The InstanceManager instance.
 * @param input The UploadFileInput parameters.
 * @returns What Odoo stored: attachment ID, size, checksum, and the chatter message if posted.
 */
export declare function uploadFile(manager: InstanceManager, input: UploadFileInput): Promise<import("../services/file-transfer.js").AttachFileResult>;
