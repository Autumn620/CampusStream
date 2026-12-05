import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  DEFAULT_MAX_FILE_BYTES,
  FileTransferManager,
  resolveDefaultReceiveDir,
  sanitizeFilename,
} from '../../transport/file_transfer.js';

function tryCreateFileSymlink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

describe('transport/file_transfer', () => {
  it('resolveDefaultReceiveDir points to ~/Downloads/CampusStream-Received', () => {
    assert.equal(
      resolveDefaultReceiveDir(),
      path.join(os.homedir(), 'Downloads', 'CampusStream-Received')
    );
    assert.equal(DEFAULT_MAX_FILE_BYTES, 500 * 1024 * 1024);
  });

  it('sanitizeFilename blocks path traversal, control/forbidden chars, and reserved Windows names', () => {
    assert.equal(sanitizeFilename('../evil.txt'), 'evil.txt');
    assert.equal(sanitizeFilename('..\\..\\evil.txt'), 'evil.txt');
    assert.equal(sanitizeFilename('C:\\Windows\\System32\\cmd.exe'), 'cmd.exe');
    assert.equal(sanitizeFilename('/etc/passwd'), 'passwd');
    assert.equal(sanitizeFilename('foo..bar.txt'), 'foo_bar.txt');
    assert.equal(sanitizeFilename('....secret.txt'), '__secret.txt');
    assert.equal(sanitizeFilename('..'), 'received_file');
    assert.equal(sanitizeFilename('.'), 'received_file');
    assert.equal(sanitizeFilename(''), 'received_file');
    assert.equal(sanitizeFilename(null), 'received_file');

    assert.equal(sanitizeFilename('a<b>c:d"e|f?g*h.txt'), 'a_b_c_d_e_f_g_h.txt');
    assert.equal(sanitizeFilename('hello\x00world\n.txt'), 'hello_world_.txt');
    assert.equal(sanitizeFilename('trailing. . '), 'trailing');

    for (const reserved of ['CON', 'prn', 'Aux', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9']) {
      assert.equal(sanitizeFilename(reserved), `_${reserved}`);
      assert.equal(sanitizeFilename(`${reserved}.txt`), `_${reserved}.txt`);
    }

    assert.equal(sanitizeFilename('课堂笔记 (final).pdf'), '课堂笔记 (final).pdf');
  });

  it('saveReceivedFile saves atomically, resolves non-colliding names, and rejects > maxFileBytes with 413', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-ft-save-'));
    const receiveDir = path.join(tmpDir, 'recv');

    try {
      const fm = new FileTransferManager({ receiveDir, maxFileBytes: 64 });
      assert.equal(fm.getReceiveDir(), path.resolve(receiveDir));

      // Path traversal attempt is safely sanitized inside receiveDir
      const r1 = fm.saveReceivedFile('../../notes.txt', Buffer.from('hello world', 'utf8'));
      assert.equal(r1.ok, true);
      assert.equal(r1.savedName, 'notes.txt');
      assert.equal(r1.sizeBytes, 11);
      assert.equal(path.dirname(r1.savedPath), fs.realpathSync(receiveDir));
      assert.equal(fs.readFileSync(r1.savedPath, 'utf8'), 'hello world');

      // Collision resolution: notes (1).txt, notes (2).txt
      const r2 = fm.saveReceivedFile('notes.txt', Buffer.from('v2', 'utf8'));
      assert.equal(r2.ok, true);
      assert.equal(r2.savedName, 'notes (1).txt');
      assert.equal(fs.readFileSync(r2.savedPath, 'utf8'), 'v2');

      const r3 = fm.saveReceivedFile('notes.txt', Buffer.from('v3', 'utf8'));
      assert.equal(r3.ok, true);
      assert.equal(r3.savedName, 'notes (2).txt');

      // Exceeding maxFileBytes -> 413 ERR_FILE_TOO_LARGE
      const tooBig = fm.saveReceivedFile('big.bin', Buffer.alloc(65, 0xaa));
      assert.equal(tooBig.ok, false);
      assert.equal(tooBig.statusCode, 413);
      assert.equal(tooBig.error, 'ERR_FILE_TOO_LARGE');
      assert.equal(fs.existsSync(path.join(receiveDir, 'big.bin')), false);

      // No leftover .tmp files
      const entries = fs.readdirSync(receiveDir);
      assert.equal(entries.some((n) => n.endsWith('.tmp')), false);
      assert.equal(fm.listReceivedFiles().length, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('beginReceiveStream enforces expectedBytes and streaming maxFileBytes and supports pipeFrom', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-ft-stream-'));
    const receiveDir = path.join(tmpDir, 'recv');

    try {
      const fm = new FileTransferManager({ receiveDir, maxFileBytes: 32 });

      // 1. Upfront expectedBytes > maxFileBytes -> 413
      const upfrontReject = fm.beginReceiveStream('huge.zip', 33);
      assert.equal(upfrontReject.ok, false);
      assert.equal(upfrontReject.statusCode, 413);
      assert.equal(upfrontReject.error, 'ERR_FILE_TOO_LARGE');

      // 2. Normal chunked stream write + end
      const s1 = fm.beginReceiveStream('..\\dir\\chunked.bin', 10);
      assert.equal(s1.ok, true);
      assert.equal(s1.write(Buffer.from('12345')), true);
      assert.equal(s1.write(Buffer.from('67890')), true);
      const res1 = await s1.end();
      assert.equal(res1.ok, true);
      assert.equal(res1.savedName, 'chunked.bin');
      assert.equal(res1.sizeBytes, 10);
      assert.equal(fs.readFileSync(res1.savedPath, 'utf8'), '1234567890');

      // 3. Unknown expectedBytes exceeds maxFileBytes mid-stream -> 413 + temp cleanup
      const s2 = fm.beginReceiveStream('overflow.bin');
      assert.equal(s2.ok, true);
      assert.equal(s2.write(Buffer.alloc(20, 1)), true);
      assert.equal(s2.write(Buffer.alloc(20, 2)), false);
      const res2 = await s2.end();
      assert.equal(res2.ok, false);
      assert.equal(res2.statusCode, 413);
      assert.equal(res2.error, 'ERR_FILE_TOO_LARGE');
      assert.equal(fs.existsSync(path.join(receiveDir, 'overflow.bin')), false);

      // 4. pipeFrom Readable stream success + oversize reject
      const s3 = fm.beginReceiveStream('piped.txt');
      const res3 = await s3.pipeFrom(Readable.from([Buffer.from('abc'), Buffer.from('def')]));
      assert.equal(res3.ok, true);
      assert.equal(res3.savedName, 'piped.txt');
      assert.equal(fs.readFileSync(res3.savedPath, 'utf8'), 'abcdef');

      const s4 = fm.beginReceiveStream('piped-big.txt');
      const res4 = await s4.pipeFrom(Readable.from([Buffer.alloc(20, 3), Buffer.alloc(20, 4)]));
      assert.equal(res4.ok, false);
      assert.equal(res4.statusCode, 413);
      assert.equal(res4.error, 'ERR_FILE_TOO_LARGE');

      // 5. Explicit abort cleans up temp file
      const s5 = fm.beginReceiveStream('aborted.txt');
      s5.write(Buffer.from('partial'));
      await s5.abort();

      const files = fs.readdirSync(receiveDir);
      assert.equal(files.some((n) => n.endsWith('.tmp')), false);
      assert.deepEqual(files.sort(), ['chunked.bin', 'piped.txt']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses symlinked receiveDir / junctions and never overwrites symlinks inside receiveDir', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-ft-sym-'));
    const outsideDir = path.join(tmpDir, 'outside');
    const junctionDir = path.join(tmpDir, 'recv-junction');
    const safeRecvDir = path.join(tmpDir, 'recv-safe');

    try {
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(safeRecvDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');

      // Directory junction/symlink as receiveDir MUST be rejected
      fs.symlinkSync(outsideDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
      const fmBadDir = new FileTransferManager({ receiveDir: junctionDir });
      const badSave = fmBadDir.saveReceivedFile('pwn.txt', Buffer.from('x'));
      assert.equal(badSave.ok, false);
      assert.equal(badSave.statusCode, 403);
      assert.equal(badSave.error, 'ERR_SYMLINK_REJECTED');

      const badStream = fmBadDir.beginReceiveStream('pwn.txt', 1);
      assert.equal(badStream.ok, false);
      assert.equal(badStream.statusCode, 403);
      assert.equal(badStream.error, 'ERR_SYMLINK_REJECTED');

      // If a file symlink (or junction) named 'target.txt' exists inside receiveDir, saving 'target.txt' must not overwrite it
      const fmSafe = new FileTransferManager({ receiveDir: safeRecvDir });
      const trapPath = path.join(safeRecvDir, 'target.txt');
      const createdFileSym = tryCreateFileSymlink(path.join(outsideDir, 'secret.txt'), trapPath);
      if (!createdFileSym) {
        fs.symlinkSync(outsideDir, trapPath, 'junction');
      }
      const saved = fmSafe.saveReceivedFile('target.txt', Buffer.from('SAFE_DATA'));
      assert.equal(saved.ok, true);
      assert.equal(saved.savedName, 'target (1).txt');
      assert.equal(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8'), 'OUTSIDE_SECRET');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('shared download registry exposes only explicitly shared regular files and blocks arbitrary paths', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-ft-share-'));
    const receiveDir = path.join(tmpDir, 'recv');
    const hostFile = path.join(tmpDir, 'slides.pdf');
    const subDir = path.join(tmpDir, 'folder');

    try {
      fs.writeFileSync(hostFile, 'PDF-BYTES', 'utf8');
      fs.mkdirSync(subDir, { recursive: true });

      const fm = new FileTransferManager({ receiveDir });
      const shared = fm.shareFile(hostFile);
      assert.ok(shared.id);
      assert.equal(shared.name, 'slides.pdf');
      assert.equal(shared.sizeBytes, 9);

      // listSharedFiles does not leak host absolute path
      const list = fm.listSharedFiles();
      assert.equal(list.length, 1);
      assert.equal(list[0].id, shared.id);
      assert.equal('filePath' in list[0], false);

      // getSharedFile resolves explicitly shared ID, never arbitrary paths
      const fetched = fm.getSharedFile(shared.id);
      assert.equal(fetched?.filePath, fs.realpathSync(hostFile));
      assert.equal(fm.getSharedFile('../slides.pdf'), null);
      assert.equal(fm.getSharedFile(hostFile), null);
      assert.equal(fm.getSharedFile('non-existent-id'), null);

      // Directory & missing file refused
      assert.throws(() => fm.shareFile(subDir), (e) => e.code === 'ERR_NOT_REGULAR_FILE');
      assert.throws(
        () => fm.shareFile(path.join(tmpDir, 'missing.txt')),
        (e) => e.code === 'ERR_FILE_NOT_FOUND'
      );

      // Symlink refusal if file symlink permitted
      const symFile = path.join(tmpDir, 'link.pdf');
      if (tryCreateFileSymlink(hostFile, symFile)) {
        assert.throws(() => fm.shareFile(symFile), (e) => e.code === 'ERR_SYMLINK_REJECTED');
      }

      // Deleting file on disk invalidates share automatically
      fs.unlinkSync(hostFile);
      assert.equal(fm.getSharedFile(shared.id), null);
      assert.deepEqual(fm.listSharedFiles(), []);

      // Recreate and verify unshareFile
      fs.writeFileSync(hostFile, 'PDF-2', 'utf8');
      const shared2 = fm.shareFile(hostFile);
      assert.equal(fm.unshareFile(shared2.id), true);
      assert.equal(fm.unshareFile(shared2.id), false);
      assert.equal(fm.getSharedFile(shared2.id), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
