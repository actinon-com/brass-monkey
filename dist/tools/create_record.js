import { z } from 'zod';
import { OdooOrchestrator } from '../services/odoo-orchestrator.js';
import { withCompanyParam, scopeClient, companyDependentNote } from '../services/company-scope.js';
import { getModelMetadata } from '../services/metadata-resolver.js';
import { verifyAttachmentDatas } from '../services/file-transfer.js';
/**
 * Zod schema for create_record tool input.
 * Includes pre-processing to handle JSON-serialized values.
 */
export const CreateRecordSchema = z.object({
    model: z.string().describe('Technical model name (e.g., "res.partner")'),
    values: z.preprocess((val) => {
        if (typeof val === 'string') {
            try {
                return JSON.parse(val);
            }
            catch {
                return val;
            }
        }
        return val;
    }, z.record(z.string(), z.any())).describe('A dictionary of field values.'),
    justification: z.string().min(1).describe('Business justification for creating this record.'),
    with_translations: z.boolean().optional().default(false).describe("If True, a plain string written to a translatable field is applied to ALL active languages, and a [{value, langs}] list targets specific ones; the result lists the languages written. Without this flag only the user's language changes and other languages keep their old text."),
    with_company: withCompanyParam,
    instance_alias: z.string().optional().describe('Optional alias of the Odoo instance to use.'),
});
/**
 * Tool to create a new Odoo record with mandatory auditing.
 * @param manager The InstanceManager instance.
 * @param input The CreateRecordInput parameters.
 * @returns The database ID of the newly created record.
 */
export async function createRecord(manager, input) {
    const parsedInput = CreateRecordSchema.parse(input);
    const { model, values, justification, with_translations, with_company, instance_alias } = parsedInput;
    const client = await scopeClient(await manager.getClient(instance_alias), with_company);
    const audit = await manager.getAudit(instance_alias);
    const orchestrator = new OdooOrchestrator(client);
    // Identify translatable fields if flag is set
    let transFieldNames = [];
    if (with_translations) {
        const transFieldRecs = await client.executeKw('ir.model.fields', 'search_read', [[
                ['model_id.model', '=', model],
                ['name', 'in', Object.keys(values)],
                ['translate', '=', true]
            ]], { fields: ['name'] });
        transFieldNames = transFieldRecs.map((f) => f.name);
    }
    // Resolve natural language values (names to IDs, objects to command tuples)
    const resolvedValues = await orchestrator.resolveFieldValues(model, values);
    const { id: recordId, languagesWritten, skipped } = await orchestrator.applyBroadcastWrite(model, null, resolvedValues, transFieldNames);
    // An attachment must hold what was sent; a 0-byte or junk file once passed as success (issue #93)
    if (model === 'ir.attachment' && typeof resolvedValues.datas === 'string') {
        try {
            await verifyAttachmentDatas(client, recordId, resolvedValues.datas);
        }
        catch (error) {
            await client.executeKw('ir.attachment', 'unlink', [[recordId]]).catch(() => undefined);
            throw new Error(`${error.message} The attachment was deleted.`);
        }
    }
    // Log locally for agent history
    await audit.logLocalAction('create', model, recordId, resolvedValues, justification);
    // Log to global system logs
    await audit.logSystemEvent(`Created ${model}(${recordId}): ${justification}`);
    // Log to chatter (if supported by model)
    await audit.postChatterMessage(model, recordId, `<p>Created record with justification: ${justification}</p>`);
    // Name the company that company-dependent fields were written for
    let companyNote;
    if (client.isMultiCompany) {
        const metadata = await getModelMetadata(client, instance_alias || 'default', model);
        companyNote = await companyDependentNote(client, metadata, Object.keys(resolvedValues), 'written');
    }
    // Confirm which languages a translated create reached; plain creates keep the bare ID
    const hasTranslations = Object.keys(languagesWritten).length > 0;
    if (hasTranslations || companyNote) {
        return {
            id: recordId,
            ...(hasTranslations ? { translations: { languages_written: languagesWritten, ...(Object.keys(skipped).length > 0 ? { skipped_inactive: skipped } : {}) } } : {}),
            ...(companyNote ? { company_dependent: companyNote } : {})
        };
    }
    return recordId;
}
//# sourceMappingURL=create_record.js.map