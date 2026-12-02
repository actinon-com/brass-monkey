import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createHash } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path, { join } from 'path';
import {
  attachFile,
  decodeStrictBase64,
  validateBinaryValue,
  verifyAttachmentDatas,
  INLINE_MAX_BYTES,
  TIER1_MAX_BYTES,
} from '../src/services/file-transfer.js';
import { uploadFile, deniedPathReason } from '../src/tools/upload_file.js';
import { createRecord } from '../src/tools/create_record.js';

const sha1 = (b: Buffer) => createHash('sha1').update(b).digest('hex');

/**
 * An Odoo stand-in that stores attachments faithfully unless told to corrupt
 * them, so the read-back check is exercised against real arithmetic.
 */
function fakeOdoo(opts: { corrupt?: boolean; failPost?: boolean } = {}) {
  const store = new Map<number, Buffer>();
  let nextId = 500;
  const calls: any[] = [];
  const executeKw = vi.fn(async (model: string, method: string, args: any[] = [], kwargs: any = {}) => {
    calls.push({ model, method, args, kwargs });
    if (model === 'ir.model.fields' && method === 'search_read') {
      return [{ name: 'datas', ttype: 'binary', relation: false }, { name: 'name', ttype: 'char', relation: false }];
    }
    if (model === 'res.lang') return [{ code: 'en_US' }];
    if (model === 'ir.attachment' && method === 'create') {
      const id = nextId++;
      const bytes = Buffer.from(args[0].datas, 'base64');
      store.set(id, opts.corrupt ? Buffer.alloc(0) : bytes);
      return id;
    }
    if (model === 'ir.attachment' && method === 'read') {
      const b = store.get(args[0][0]) ?? Buffer.alloc(0);
      return [{ file_size: b.length, checksum: b.length ? sha1(b) : false, mimetype: 'application/pdf' }];
    }
    if (model === 'ir.attachment' && method === 'unlink') {
      for (const id of args[0]) store.delete(id);
      return true;
    }
    if (method === 'message_post') {
      if (opts.failPost) throw new Error('model has no chatter');
      return 900;
    }
    return true;
  });
  return { client: { executeKw } as any, store, calls };
}

function fakeAudit() {
  return {
    logSystemEvent: vi.fn().mockResolvedValue(true),
    postChatterMessage: vi.fn().mockResolvedValue(true),
    logLocalAction: vi.fn().mockResolvedValue(true),
  } as any;
}

describe('decodeStrictBase64', () => {
  it('decodes valid base64, including JPEG content that starts with a slash', () => {
    const jpegHead = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    expect(jpegHead.toString('base64').startsWith('/9j/')).toBe(true);
    expect(decodeStrictBase64(jpegHead.toString('base64'), 'x')).toEqual(jpegHead);
  });

  it('tolerates line wrapping', () => {
    expect(decodeStrictBase64('dGVzdCBj\nb250ZW50', 'x').toString()).toBe('test content');
  });

  it.each([
    ['sha256:abc123:/home/user/report.pdf', "'sha256:' reference"],
    ['file:///home/user/report.pdf', "'file://' reference"],
    ['data:application/pdf;base64,JVBERi0=', "'data:' reference"],
    ['', 'is empty'],
    ['not base64!', 'not valid base64'],
    ['abc', 'not valid base64'],
  ])('refuses %s', (value, message) => {
    expect(() => decodeStrictBase64(value, 'field')).toThrow(message);
  });
});

describe('validateBinaryValue', () => {
  it('allows false and null, which clear the field', () => {
    expect(() => validateBinaryValue('res.partner', 'image_1920', false)).not.toThrow();
    expect(() => validateBinaryValue('res.partner', 'image_1920', null)).not.toThrow();
  });

  it('caps inline ir.attachment.datas and points to upload_file', () => {
    const big = Buffer.alloc(INLINE_MAX_BYTES + 1, 1).toString('base64');
    expect(() => validateBinaryValue('ir.attachment', 'datas', big)).toThrow('upload_file');
  });

  it('does not cap other binary fields, which have no other route in', () => {
    const big = Buffer.alloc(INLINE_MAX_BYTES * 4, 1).toString('base64');
    expect(() => validateBinaryValue('product.template', 'image_1920', big)).not.toThrow();
  });

  it('refuses non-string values', () => {
    expect(() => validateBinaryValue('res.partner', 'image_1920', 42)).toThrow('base64 text');
  });
});

describe('attachFile', () => {
  const pdf = Buffer.from('%PDF-1.7 test document body');

  it('creates the attachment with image post-processing off, verifies it and audits it', async () => {
    const { client, calls } = fakeOdoo();
    const audit = fakeAudit();
    const result = await attachFile(client, audit, {
      bytes: pdf, name: 'report.pdf', res_model: 'project.task', res_id: 7, justification: 'FAT report',
    });

    const create = calls.find((c) => c.method === 'create');
    expect(create.kwargs.context.image_no_postprocess).toBe(true);
    expect(create.args[0]).toMatchObject({ name: 'report.pdf', res_model: 'project.task', res_id: 7 });
    expect(result).toMatchObject({ attachment_id: 500, size_bytes: pdf.length, checksum: sha1(pdf) });
    expect(result.message_id).toBeUndefined();
    expect(audit.logSystemEvent).toHaveBeenCalledWith(expect.stringContaining('FAT report'));
    expect(audit.postChatterMessage).toHaveBeenCalledWith('project.task', 7, expect.stringContaining('report.pdf'));
  });

  it('deletes and raises when Odoo stores something other than what was sent', async () => {
    const { client, store, calls } = fakeOdoo({ corrupt: true });
    await expect(attachFile(client, fakeAudit(), {
      bytes: pdf, name: 'report.pdf', res_model: 'project.task', res_id: 7, justification: 'x',
    })).rejects.toThrow('did not arrive intact');
    expect(calls.some((c) => c.method === 'unlink')).toBe(true);
    expect(store.size).toBe(0);
  });

  it('posts an internal note by default, and a follower message on request', async () => {
    for (const [postAs, subtype] of [[undefined, 'mail.mt_note'], ['message', 'mail.mt_comment']] as const) {
      const { client, calls } = fakeOdoo();
      const result = await attachFile(client, fakeAudit(), {
        bytes: pdf, name: 'r.pdf', res_model: 'project.task', res_id: 7, justification: 'x',
        post_message: 'Report attached', post_as: postAs,
      });
      const post = calls.find((c) => c.method === 'message_post');
      expect(post.kwargs).toMatchObject({ attachment_ids: [500], subtype_xmlid: subtype, body: 'Report attached' });
      expect(result.message_id).toBe(900);
    }
  });

  it('keeps the attachment and says so when the chatter post fails', async () => {
    const { client, store } = fakeOdoo({ failPost: true });
    const result = await attachFile(client, fakeAudit(), {
      bytes: pdf, name: 'r.pdf', res_model: 'res.partner.category', res_id: 1, justification: 'x', post_message: 'hi',
    });
    expect(store.size).toBe(1);
    expect(result.message_error).toContain('posting it to the chatter failed');
  });

  it('refuses empty and oversized files before touching Odoo', async () => {
    const { client } = fakeOdoo();
    await expect(attachFile(client, fakeAudit(), {
      bytes: Buffer.alloc(0), name: 'e', res_model: 'm', res_id: 1, justification: 'x',
    })).rejects.toThrow('0 bytes');
    const tooBig = { length: TIER1_MAX_BYTES + 1 } as unknown as Buffer;
    await expect(attachFile(client, fakeAudit(), {
      bytes: tooBig, name: 'big.zip', res_model: 'm', res_id: 1, justification: 'x',
    })).rejects.toThrow('not yet supported');
    expect(client.executeKw).not.toHaveBeenCalled();
  });
});

describe('uploadFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-upload-'));
  const file = join(dir, 'drawing.pdf');
  writeFileSync(file, Buffer.from('%PDF-1.7 drawing'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  let fake: ReturnType<typeof fakeOdoo>;
  let manager: any;
  beforeEach(() => {
    fake = fakeOdoo();
    manager = { getClient: vi.fn().mockResolvedValue(fake.client), getAudit: vi.fn().mockResolvedValue(fakeAudit()) };
  });

  it('reads a local file itself and names the attachment after it', async () => {
    const result = await uploadFile(manager, {
      res_model: 'project.task', res_id: 7, source_path: file, justification: 'x',
    } as any);
    expect(result).toMatchObject({ name: 'drawing.pdf', size_bytes: 16 });
  });

  it('accepts small inline content with a name', async () => {
    const result = await uploadFile(manager, {
      res_model: 'project.task', res_id: 7, content_base64: Buffer.from('hello').toString('base64'), name: 'h.txt', justification: 'x',
    } as any);
    expect(result).toMatchObject({ name: 'h.txt', size_bytes: 5 });
  });

  it.each([
    [{ justification: 'x' }, 'exactly one'],
    [{ source_path: 'relative.pdf', justification: 'x' }, 'absolute'],
    [{ source_path: '/etc/hostname', justification: 'x' }, 'Refused'],
    [{ source_path: '/no/such/file.pdf', justification: 'x' }, 'not found'],
    [{ content_base64: 'aGVsbG8=', justification: 'x' }, 'name is required'],
    [{ content_base64: Buffer.alloc(INLINE_MAX_BYTES + 1).toString('base64'), name: 'b', justification: 'x' }, 'source_path instead'],
  ])('refuses %o', async (input, message) => {
    await expect(uploadFile(manager, { res_model: 'project.task', res_id: 7, ...input } as any)).rejects.toThrow(message);
    expect(fake.client.executeKw).not.toHaveBeenCalled();
  });
});

describe('deniedPathReason', () => {
  it('refuses hidden folders directly under home and system folders', () => {
    expect(deniedPathReason('/home/u/.ssh/id_ed25519', '/home/u')).toContain('~/.ssh');
    expect(deniedPathReason('/home/u/.config/gcloud/creds.json', '/home/u')).toContain('~/.config');
    expect(deniedPathReason('/proc/self/environ', '/home/u')).toContain('/proc');
    expect(deniedPathReason('/private/etc/master.passwd', '/Users/u')).toContain('/private/etc');
  });

  it('allows ordinary files, including hidden folders deeper in a project', () => {
    expect(deniedPathReason('/home/u/org/customers/lapwing/report.pdf', '/home/u')).toBeNull();
    expect(deniedPathReason('/home/u/projects/x/.claude/worktrees/y/report.pdf', '/home/u')).toBeNull();
    expect(deniedPathReason('/tmp/report.pdf', '/home/u')).toBeNull();
  });

  it('refuses ~/Library on macOS but keeps cloud-drive folders open', () => {
    expect(deniedPathReason('/Users/u/Library/Keychains/login.keychain-db', '/Users/u')).toContain('~/Library');
    expect(deniedPathReason('/Users/u/Library/Application Support/Google/Chrome/Default/Cookies', '/Users/u')).toContain('~/Library');
    expect(deniedPathReason('/Users/u/Library/CloudStorage/GoogleDrive-u@x.com/Shared drives/a.SLDPRT', '/Users/u')).toBeNull();
    expect(deniedPathReason('/Users/u/Library/Mobile Documents/com~apple~CloudDocs/a.pdf', '/Users/u')).toBeNull();
  });

  it('refuses ~/AppData on Windows, in any case', () => {
    const w = path.win32;
    expect(deniedPathReason('C:\\Users\\u\\AppData\\Roaming\\gcloud\\credentials.db', 'C:\\Users\\u', w)).toContain('~/AppData');
    expect(deniedPathReason('C:\\Users\\u\\appdata\\Local\\x.json', 'C:\\Users\\u', w)).toContain('~/appdata');
    expect(deniedPathReason('C:\\Users\\u\\.ssh\\id_ed25519', 'C:\\Users\\u', w)).toContain('~/.ssh');
    expect(deniedPathReason('C:\\Users\\u\\OneDrive\\Drawings\\a.SLDASM', 'C:\\Users\\u', w)).toBeNull();
  });
});

describe('verifyAttachmentDatas', () => {
  const sent = Buffer.alloc(3000, 7).toString('base64');
  const client = (file_size: number, mimetype: string) => ({ executeKw: vi.fn().mockResolvedValue([{ file_size, mimetype }]) }) as any;

  it('accepts an image Odoo shrank, as its own UI would', async () => {
    await expect(verifyAttachmentDatas(client(1200, 'image/png'), 1, sent)).resolves.toBeUndefined();
  });

  it('refuses a changed size on anything but an image', async () => {
    await expect(verifyAttachmentDatas(client(1200, 'application/pdf'), 1, sent)).rejects.toThrow('did not arrive intact');
  });

  it('refuses an empty stored image', async () => {
    await expect(verifyAttachmentDatas(client(0, 'image/png'), 1, sent)).rejects.toThrow('did not arrive intact');
  });
});

describe('create_record on ir.attachment', () => {
  it('refuses a file reference in datas before creating anything', async () => {
    const { client, calls } = fakeOdoo();
    const manager = { getClient: vi.fn().mockResolvedValue(client), getAudit: vi.fn().mockResolvedValue(fakeAudit()) };
    await expect(createRecord(manager as any, {
      model: 'ir.attachment',
      values: { name: 'r.pdf', datas: 'sha256:abc:/home/u/r.pdf' },
      justification: 'x',
    } as any)).rejects.toThrow('upload_file');
    expect(calls.some((c) => c.method === 'create')).toBe(false);
  });

  it('deletes and raises when the stored attachment does not match', async () => {
    const { client, store } = fakeOdoo({ corrupt: true });
    const manager = { getClient: vi.fn().mockResolvedValue(client), getAudit: vi.fn().mockResolvedValue(fakeAudit()) };
    await expect(createRecord(manager as any, {
      model: 'ir.attachment',
      values: { name: 'r.pdf', datas: Buffer.from('content').toString('base64') },
      justification: 'x',
    } as any)).rejects.toThrow('deleted');
    expect(store.size).toBe(0);
  });
});
