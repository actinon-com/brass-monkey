// Services
export * from './services/odoo-client.js';
export * from './services/instance-manager.js';
export * from './services/config-store.js';
export * from './services/credential-store.js';
export * from './services/audit-service.js';
export * from './services/execution-guard.js';
export * from './services/response-pruner.js';
export * from './services/metadata-cache.js';
export * from './services/metadata-resolver.js';
export * from './services/file-transfer.js';
// Static JSON schemas for MCP discovery. Exported so hosts such as snow-monkey
// need not deep-import dist/tools/schemas.js.
export * from './tools/schemas.js';
// Tools
export * from './tools/setup_instance.js';
export * from './tools/list_instances.js';
export * from './tools/switch_instance.js';
export * from './tools/remove_instance.js';
export * from './tools/list_models.js';
export * from './tools/inspect_model.js';
export * from './tools/get_menu.js';
export * from './tools/get_action.js';
export * from './tools/get_view.js';
export * from './tools/search_records.js';
export * from './tools/get_record.js';
export * from './tools/create_record.js';
export * from './tools/write_record.js';
export * from './tools/unlink_record.js';
export * from './tools/execute_action.js';
export * from './tools/execute_method.js';
export * from './tools/list_reports.js';
export * from './tools/download_report.js';
export * from './tools/download_file.js';
export * from './tools/upload_file.js';
export * from './tools/get_info.js';
export * from './tools/get_environment.js';
export * from './tools/trace_ui_path.js';
export * from './tools/aggregate_records.js';
export * from './tools/get_audit_log.js';
// Tool exports are consumed by the shared MCP server (src/mcp-server.ts), which
// every host launches identically. Each ecosystem's manifest (Gemini CLI, Claude
// Code plugin, Claude Desktop bundle) points at that same server; skills live in
// the top-level skills/ directory.
//# sourceMappingURL=index.js.map