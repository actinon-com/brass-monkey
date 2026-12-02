import { describe, it, expect } from 'vitest';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../dist/bundle/index.js');

// MCP Integration Test - Verifies the server lifecycle and protocol compliance.
// Increased timeout to 15s for CI stability.
describe('MCP Server Integration', () => {
  it('should start and respond to list_tools request without polluting stdout', async () => {
    const server = spawn('node', [SERVER_PATH]);
    
    let stdoutData = '';
    let stderrData = '';

    server.stdout.on('data', (data) => {
      stdoutData += data.toString();
    });

    server.stderr.on('data', (data) => {
      stderrData += data.toString();
    });

    // 1. Send tools/list request
    const request = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {}
    }) + '\n';

    server.stdin.write(request);

    // 2. Wait for response (with longer timeout for CI)
    const response = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        server.kill();
        reject(new Error(`Timeout waiting for MCP response after 10s.\nStdout: ${stdoutData}\nStderr: ${stderrData}`));
      }, 10000);

      server.stdout.on('data', () => {
        if (stdoutData.includes('"result"') && stdoutData.includes('"jsonrpc"')) {
          clearTimeout(timeout);
          resolve(stdoutData);
        }
      });

      server.on('error', (err) => {
        clearTimeout(timeout);
        reject(new Error(`Server process error: ${err.message}`));
      });

      server.on('exit', (code) => {
        if (code !== 0 && !stdoutData.includes('"result"')) {
          clearTimeout(timeout);
          reject(new Error(`Server exited with code ${code}.\nStdout: ${stdoutData}\nStderr: ${stderrData}`));
        }
      });
    });

    server.kill();

    // 3. Validate response
    const jsonResponse = JSON.parse(response);
    expect(jsonResponse.id).toBe(1);
    expect(jsonResponse.result.tools).toBeDefined();

    // Enhanced Validation: Ensure schemas are valid and don't contain "any" type
    const tools = jsonResponse.result.tools;
    expect(tools.length).toBeGreaterThan(0);
    
    tools.forEach((tool: any) => {
      if (!tool.inputSchema || tool.inputSchema.type !== 'object') {
        console.log(`DEBUG: Tool "${tool.name}" has invalid schema:`, JSON.stringify(tool.inputSchema, null, 2));
      }
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe('object');
      
      // Check for the "any" type bug that regression 1.2.7 introduced
      const schemaString = JSON.stringify(tool.inputSchema);
      expect(schemaString).not.toContain('"type":"any"');
    });

    // Specifically check setup_instance (which we reverted to Zod)
    const setupTool = tools.find((t: any) => t.name === 'setup_instance');
    expect(setupTool).toBeDefined();
    expect(setupTool.inputSchema.properties.alias.type).toBe('string');

    // upload_file is advertised with its static schema (issue #93)
    const uploadTool = tools.find((t: any) => t.name === 'upload_file');
    expect(uploadTool, 'upload_file missing from tools/list').toBeDefined();
    expect(uploadTool.inputSchema.required).toEqual(['res_model', 'res_id', 'justification']);
    expect(uploadTool.inputSchema.properties.source_path.type).toBe('string');

    // Irreversible/unbounded tools must advertise requiresUserInteraction, which
    // forces Claude Code to prompt a human even in auto and bypassPermissions
    // modes. Without it, execute_action's acknowledge_unsafe gate can be
    // satisfied by the agent retrying its own refusal.
    const MUST_PROMPT = ['unlink_record', 'execute_action'];
    for (const name of MUST_PROMPT) {
      const tool = tools.find((t: any) => t.name === name);
      expect(tool, `${name} missing from tools/list`).toBeDefined();
      expect(tool._meta?.['anthropic/requiresUserInteraction'], `${name} must require user interaction`).toBe(true);
    }

    // The annotation forces a prompt on every call, so it must stay off the
    // routine tools or auto mode becomes unusable for ordinary data work.
    for (const tool of tools) {
      if (!MUST_PROMPT.includes(tool.name)) {
        expect(tool._meta?.['anthropic/requiresUserInteraction'], `${tool.name} should not require user interaction`).toBeUndefined();
      }
    }

    // 4. Ensure NO pollution on stdout
    expect(stdoutData.trim().startsWith('{')).toBe(true);
    
    // Check for any stderr that might have been ignored but present
    if (stderrData.trim().length > 0) {
        console.warn('MCP Server Stderr (non-fatal):', stderrData);
    }
  }, 15000); // 15s Vitest timeout

  it('should return structuredContent in tool call responses', async () => {
    const server = spawn('node', [SERVER_PATH]);
    
    let stdoutData = '';

    server.stdout.on('data', (data) => {
      stdoutData += data.toString();
    });

    // Send tools/call request for list_instances (which should return a string if unconfigured)
    const request = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'list_instances',
        arguments: {}
      }
    }) + '\n';

    server.stdin.write(request);

    // Wait for response
    const response = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        server.kill();
        reject(new Error(`Timeout waiting for tools/call response.\nStdout: ${stdoutData}`));
      }, 5000);

      server.stdout.on('data', () => {
        if (stdoutData.includes('"result"') && stdoutData.includes('"jsonrpc"')) {
          clearTimeout(timeout);
          resolve(stdoutData);
        }
      });
    });

    server.kill();

    const jsonResponse = JSON.parse(response);
    expect(jsonResponse.id).toBe(2);
    expect(jsonResponse.result.content).toBeDefined();
    expect(jsonResponse.result.structuredContent).toBeDefined();
    
    // list_instances returns a string if no instances are configured, or an array if they are.
    // Our wrapResult should have put it in 'value' or 'items' respectively.
    if (jsonResponse.result.structuredContent.items) {
      expect(Array.isArray(jsonResponse.result.structuredContent.items)).toBe(true);
    } else {
      expect(jsonResponse.result.structuredContent).toHaveProperty('value');
      expect(typeof jsonResponse.result.structuredContent.value).toBe('string');
    }
  });

  it('should shut down cleanly when stdin is closed', async () => {
    const server = spawn('node', [SERVER_PATH]);

    const exitPromise = new Promise((resolve) => {
      server.on('exit', (code) => {
        resolve(code);
      });
    });

    // Close stdin to trigger shutdown
    server.stdin.end();

    const exitCode = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Server failed to exit after 5s on stdin close')), 5000))
    ]);

    expect(exitCode).toBe(0);
  });

  it('should shut down cleanly when SIGTERM is received', async () => {
    // Skip on Windows if signals aren't fully supported for child processes in this environment
    if (process.platform === 'win32') {
        // On Windows, SIGTERM is not supported as a signal but we can test it 
        // if the process is configured to handle it via Node's internal emulation.
    }

    const server = spawn('node', [SERVER_PATH]);

    const exitPromise = new Promise((resolve) => {
      server.on('exit', (code) => {
        resolve(code);
      });
    });

    // Send SIGTERM
    server.kill('SIGTERM');

    const exitCode = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Server failed to exit after 5s on SIGTERM')), 5000))
    ]);

    // On many platforms, child_process.kill('SIGTERM') results in a null exitCode
    // because the process was terminated by a signal, even if a handler is present.
    expect(exitCode === 0 || exitCode === null).toBe(true);
  });
});
