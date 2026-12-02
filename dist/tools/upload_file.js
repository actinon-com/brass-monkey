import { z } from 'zod';
import { readFile, realpath, stat } from 'fs/promises';
import { basename, isAbsolute, relative, sep } from 'path';
import { homedir } from 'os';
import { withCompanyParam, scopeClient } from '../services/company-scope.js';
import { attachFile, decodeStrictBase64, formatBytes, INLINE_MAX_BYTES, TIER1_MAX_BYTES, } from '../services/file-transfer.js';
/**
 * Zod schema for upload_file tool input.
 */
export const UploadFileSchema = z.object({
    res_model: z.string().describe('Technical model of the record to attach the file to (e.g. "project.task").'),
    res_id: z.coerce.number().describe('Database ID of the record to attach the file to.'),
    source_path: z.string().optional().describe('Absolute path of a local file to upload. The server reads it; do not encode it yourself.'),
    content_base64: z.string().optional().describe(`Small files only (up to ${INLINE_MAX_BYTES / 1024} KB): the file as base64. Prefer source_path.`),
    name: z.string().optional().describe('File name as it should appear in Odoo. Defaults to the source file name; required with content_base64.'),
    mimetype: z.string().optional().describe('MIME type. Odoo detects it from the name and content when omitted.'),
    post_message: z.string().optional().describe('Optional chatter message posted with the file attached.'),
    post_as: z.enum(['note', 'message']).optional().default('note').describe("'note' (default) is internal. 'message' notifies the record's followers, which may include customers."),
    justification: z.string().min(1).describe('Business justification for attaching this file.'),
    with_company: withCompanyParam,
    instance_alias: z.string().optional().describe('Optional alias of the Odoo instance to use.'),
});
/** System folders refused as upload sources. /private/etc is macOS's real path for /etc. */
const DENIED_SYSTEM_ROOTS = ['/proc', '/sys', '/dev', '/etc', '/private/etc'];
/**
 * Refuses paths that must never become an Odoo attachment: any dot-folder
 * directly under the home directory (~/.ssh, ~/.gnupg, ~/.config, ...) and the
 * system folders above. Checked on the real path, so a symlink cannot route
 * around it.
 */
export function deniedPathReason(realPath, home = homedir()) {
    for (const root of DENIED_SYSTEM_ROOTS) {
        if (realPath === root || realPath.startsWith(root + sep)) {
            return `files under ${root} cannot be uploaded`;
        }
    }
    const rel = relative(home, realPath);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        const first = rel.split(sep)[0];
        if (first.startsWith('.')) {
            return `files in ~/${first} cannot be uploaded (hidden folders in the home directory hold keys and configuration)`;
        }
    }
    return null;
}
async function readLocalFile(sourcePath) {
    if (!isAbsolute(sourcePath)) {
        throw new Error(`source_path must be an absolute path: ${sourcePath}`);
    }
    let real;
    try {
        real = await realpath(sourcePath);
    }
    catch {
        throw new Error(`File not found: ${sourcePath}`);
    }
    // Check against the home directory both as named and as resolved, so a
    // symlinked home cannot route around the dot-folder rule.
    const home = homedir();
    const realHome = await realpath(home).catch(() => home);
    const reason = deniedPathReason(real, home) ?? deniedPathReason(real, realHome);
    if (reason)
        throw new Error(`Refused: ${reason}.`);
    const info = await stat(real);
    if (!info.isFile())
        throw new Error(`Not a regular file: ${sourcePath}`);
    if (info.size > TIER1_MAX_BYTES) {
        throw new Error(`'${basename(sourcePath)}' is ${formatBytes(info.size)}, over the ${formatBytes(TIER1_MAX_BYTES)} limit for an Odoo ` +
            `attachment (Act refuses larger requests). Larger files are not yet supported by these tools: ask the user to ` +
            `attach it in Odoo, or to share it from Google Drive.`);
    }
    return readFile(real);
}
/**
 * Tool to attach a file to an Odoo record, verified end to end.
 * @param manager The InstanceManager instance.
 * @param input The UploadFileInput parameters.
 * @returns What Odoo stored: attachment ID, size, checksum, and the chatter message if posted.
 */
export async function uploadFile(manager, input) {
    const parsed = UploadFileSchema.parse(input);
    const { res_model, res_id, source_path, content_base64, mimetype, post_message, post_as, justification, with_company, instance_alias } = parsed;
    if ((source_path ? 1 : 0) + (content_base64 ? 1 : 0) !== 1) {
        throw new Error('Give exactly one of source_path (preferred) or content_base64.');
    }
    let bytes;
    let name = parsed.name;
    if (source_path) {
        bytes = await readLocalFile(source_path);
        name = name || basename(source_path);
    }
    else {
        if (!name)
            throw new Error('name is required with content_base64.');
        bytes = decodeStrictBase64(content_base64, 'content_base64');
        if (bytes.length > INLINE_MAX_BYTES) {
            throw new Error(`content_base64 carries ${formatBytes(bytes.length)}, over the ${formatBytes(INLINE_MAX_BYTES)} inline limit. ` +
                `Pass source_path instead and the server will read the file.`);
        }
    }
    const client = await scopeClient(await manager.getClient(instance_alias), with_company);
    const audit = await manager.getAudit(instance_alias);
    return attachFile(client, audit, {
        bytes,
        name: name,
        res_model,
        res_id,
        justification,
        mimetype,
        post_message,
        post_as,
    });
}
//# sourceMappingURL=upload_file.js.map