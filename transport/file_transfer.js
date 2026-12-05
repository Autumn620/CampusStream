import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MAX_FILE_BYTES = 500 * 1024 * 1024;
const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MAX_FILENAME_LENGTH = 200;

export function resolveDefaultReceiveDir() {
  return path.join(os.homedir(), 'Downloads', 'CampusStream-Received');
}

export function sanitizeFilename(rawName) {
  if (typeof rawName !== 'string') {
    return 'received_file';
  }

  // Strip control characters first and normalize backslashes so POSIX & Windows strip dirs identically.
  const withoutControls = rawName.replace(/[\x00-\x1f\x7f]/g, '_');
  const slashNormalized = withoutControls.replace(/\\/g, '/').replace(/\/+$/g, '');
  let base = path.posix.basename(slashNormalized);

  if (!base || base === '.' || base === '..') {
    return 'received_file';
  }

  // Replace Windows forbidden chars and collapse any '..' sequences iteratively.
  let clean = base.replace(/[<>:"/\\|?*]/g, '_');
  while (clean.includes('..')) {
    clean = clean.replace(/\.\./g, '_');
  }

  // Windows silently strips trailing spaces and dots, which can bypass checks or turn CON. into CON.
  clean = clean.replace(/^\s+/g, '').replace(/[\s.]+$/g, '');

  if (!clean || clean === '.' || clean === '..') {
    return 'received_file';
  }

  if (clean.length > MAX_FILENAME_LENGTH) {
    const ext = path.posix.extname(clean);
    if (ext && ext.length < 32 && ext.length < MAX_FILENAME_LENGTH) {
      clean = `${clean.slice(0, MAX_FILENAME_LENGTH - ext.length)}${ext}`;
    } else {
      clean = clean.slice(0, MAX_FILENAME_LENGTH);
    }
    clean = clean.replace(/[\s.]+$/g, '');
    if (!clean) return 'received_file';
  }

  const firstDot = clean.indexOf('.');
  const deviceStem = firstDot === -1 ? clean : clean.slice(0, firstDot);
  if (WINDOWS_RESERVED_NAME_RE.test(deviceStem)) {
    clean = `_${clean}`;
  }

  return clean;
}

function isSameOrSubpath(parentReal, childReal) {
  const isWin = process.platform === 'win32';
  const parentCmp = isWin ? parentReal.toLowerCase() : parentReal;
  const childCmp = isWin ? childReal.toLowerCase() : childReal;
  if (childCmp === parentCmp) return true;
  const prefix = parentCmp.endsWith(path.sep) ? parentCmp : `${parentCmp}${path.sep}`;
  return childCmp.startsWith(prefix);
}

function isStrictlyInsideDir(dirReal, targetReal) {
  const isWin = process.platform === 'win32';
  const dirCmp = isWin ? dirReal.toLowerCase() : dirReal;
  const targetCmp = isWin ? targetReal.toLowerCase() : targetReal;
  const prefix = dirCmp.endsWith(path.sep) ? dirCmp : `${dirCmp}${path.sep}`;
  return targetCmp.startsWith(prefix) && targetCmp !== dirCmp;
}

function splitNameAndExt(filename) {
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0) {
    return { stem: filename, ext: '' };
  }
  return {
    stem: filename.slice(0, lastDot),
    ext: filename.slice(lastDot),
  };
}

function safeUnlink(filePath) {
  try {
    if (filePath) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup failures
  }
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export class FileTransferManager {
  constructor({
    receiveDir = null,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    nowFn = () => Date.now(),
  } = {}) {
    this.receiveDir = receiveDir ? path.resolve(String(receiveDir)) : resolveDefaultReceiveDir();
    const parsedMax = Number(maxFileBytes);
    if (!Number.isFinite(parsedMax) || parsedMax <= 0) {
      throw new Error(`Invalid maxFileBytes: ${maxFileBytes}`);
    }
    this.maxFileBytes = Math.floor(parsedMax);
    this._nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    this._shared = new Map();
  }

  getReceiveDir() {
    return this.receiveDir;
  }

  _ensureSafeReceiveDir() {
    const existing = lstatOrNull(this.receiveDir);
    if (existing) {
      if (existing.isSymbolicLink()) {
        return {
          ok: false,
          statusCode: 403,
          error: 'ERR_SYMLINK_REJECTED',
          message: 'Receive directory cannot be a symlink',
        };
      }
      if (!existing.isDirectory()) {
        return {
          ok: false,
          statusCode: 400,
          error: 'ERR_INVALID_RECEIVE_DIR',
          message: 'Receive path is not a directory',
        };
      }
    } else {
      fs.mkdirSync(this.receiveDir, { recursive: true });
      const created = fs.lstatSync(this.receiveDir);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        return {
          ok: false,
          statusCode: 403,
          error: 'ERR_SYMLINK_REJECTED',
          message: 'Receive directory cannot be a symlink',
        };
      }
    }

    const receiveReal = fs.realpathSync(this.receiveDir);
    return { ok: true, receiveReal };
  }

  _openTempFile(receiveReal, id) {
    const tmpName = `.campus-upload-${id}.tmp`;
    const tmpPath = path.join(receiveReal, tmpName);
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
    try {
      const lst = fs.lstatSync(tmpPath);
      const st = fs.fstatSync(fd);
      const tmpReal = fs.realpathSync(tmpPath);
      if (lst.isSymbolicLink() || !st.isFile() || !isStrictlyInsideDir(receiveReal, tmpReal)) {
        fs.closeSync(fd);
        safeUnlink(tmpPath);
        return {
          ok: false,
          statusCode: 403,
          error: 'ERR_FORBIDDEN_PATH',
          message: 'Temp file failed containment verification',
        };
      }
      return { ok: true, fd, tmpPath };
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      safeUnlink(tmpPath);
      throw err;
    }
  }

  _commitTempFile(tmpPath, receiveReal, sanitizedName, id, sizeBytes) {
    const tmpLst = lstatOrNull(tmpPath);
    if (!tmpLst || tmpLst.isSymbolicLink() || !tmpLst.isFile()) {
      safeUnlink(tmpPath);
      return {
        ok: false,
        statusCode: 403,
        error: 'ERR_SYMLINK_REJECTED',
        message: 'Refusing symlink or non-regular temp file',
      };
    }

    const tmpReal = fs.realpathSync(tmpPath);
    if (!isStrictlyInsideDir(receiveReal, tmpReal)) {
      safeUnlink(tmpPath);
      return {
        ok: false,
        statusCode: 403,
        error: 'ERR_FORBIDDEN_PATH',
        message: 'Temp file escaped receive directory',
      };
    }

    const { stem, ext } = splitNameAndExt(sanitizedName);
    for (let counter = 0; counter < 10_000; counter += 1) {
      const candidateName = counter === 0 ? sanitizedName : `${stem} (${counter})${ext}`;
      const candidatePath = path.join(receiveReal, candidateName);
      const parentReal = fs.realpathSync(path.dirname(candidatePath));
      if (!isSameOrSubpath(receiveReal, parentReal)) {
        safeUnlink(tmpPath);
        return {
          ok: false,
          statusCode: 403,
          error: 'ERR_FORBIDDEN_PATH',
          message: 'Target path escaped receive directory',
        };
      }

      // lstat detects dangling symlinks too so we never clobber or follow one.
      if (lstatOrNull(candidatePath) !== null) {
        continue;
      }

      let linked = false;
      try {
        fs.linkSync(tmpPath, candidatePath);
        linked = true;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          continue;
        }
        if (!err || (err.code !== 'EPERM' && err.code !== 'ENOTSUP' && err.code !== 'EXDEV')) {
          safeUnlink(tmpPath);
          throw err;
        }
      }

      if (linked) {
        safeUnlink(tmpPath);
      } else {
        if (lstatOrNull(candidatePath) !== null) {
          continue;
        }
        fs.renameSync(tmpPath, candidatePath);
      }

      const finalLst = fs.lstatSync(candidatePath);
      const finalReal = fs.realpathSync(candidatePath);
      if (finalLst.isSymbolicLink() || !finalLst.isFile() || !isStrictlyInsideDir(receiveReal, finalReal)) {
        safeUnlink(candidatePath);
        return {
          ok: false,
          statusCode: 403,
          error: 'ERR_SYMLINK_REJECTED',
          message: 'Committed file failed containment verification',
        };
      }

      return {
        ok: true,
        id,
        savedName: candidateName,
        sizeBytes,
        savedPath: finalReal,
      };
    }

    safeUnlink(tmpPath);
    return {
      ok: false,
      statusCode: 409,
      error: 'ERR_FILENAME_EXHAUSTED',
      message: 'Could not resolve a non-colliding filename',
    };
  }

  saveReceivedFile(rawName, buffer) {
    let buf;
    if (Buffer.isBuffer(buffer)) {
      buf = buffer;
    } else if (buffer instanceof Uint8Array || buffer instanceof ArrayBuffer) {
      buf = Buffer.from(buffer);
    } else {
      return {
        ok: false,
        statusCode: 400,
        error: 'ERR_INVALID_PAYLOAD',
        message: 'Payload must be a Buffer or Uint8Array',
      };
    }

    if (buf.length > this.maxFileBytes) {
      return {
        ok: false,
        statusCode: 413,
        error: 'ERR_FILE_TOO_LARGE',
        maxFileBytes: this.maxFileBytes,
        message: `File size ${buf.length} exceeds limit of ${this.maxFileBytes} bytes`,
      };
    }

    const dirCheck = this._ensureSafeReceiveDir();
    if (!dirCheck.ok) return dirCheck;

    const sanitizedName = sanitizeFilename(rawName);
    const id = crypto.randomUUID();
    const tmp = this._openTempFile(dirCheck.receiveReal, id);
    if (!tmp.ok) return tmp;

    try {
      let offset = 0;
      while (offset < buf.length) {
        const written = fs.writeSync(tmp.fd, buf, offset, buf.length - offset);
        offset += written;
      }
      fs.closeSync(tmp.fd);
    } catch (err) {
      try {
        fs.closeSync(tmp.fd);
      } catch {
        // ignore
      }
      safeUnlink(tmp.tmpPath);
      throw err;
    }

    return this._commitTempFile(tmp.tmpPath, dirCheck.receiveReal, sanitizedName, id, buf.length);
  }

  beginReceiveStream(rawName, expectedBytes = null) {
    if (expectedBytes !== null && expectedBytes !== undefined && expectedBytes !== '') {
      const numExpected = Number(expectedBytes);
      if (!Number.isFinite(numExpected) || numExpected < 0) {
        return {
          ok: false,
          statusCode: 400,
          error: 'ERR_INVALID_SIZE',
          message: `Invalid expectedBytes: ${expectedBytes}`,
        };
      }
      if (numExpected > this.maxFileBytes) {
        return {
          ok: false,
          statusCode: 413,
          error: 'ERR_FILE_TOO_LARGE',
          maxFileBytes: this.maxFileBytes,
          message: `Expected size ${numExpected} exceeds limit of ${this.maxFileBytes} bytes`,
        };
      }
    }

    const dirCheck = this._ensureSafeReceiveDir();
    if (!dirCheck.ok) return dirCheck;

    const sanitizedName = sanitizeFilename(rawName);
    const id = crypto.randomUUID();
    const tmp = this._openTempFile(dirCheck.receiveReal, id);
    if (!tmp.ok) return tmp;

    const writeStream = fs.createWriteStream(tmp.tmpPath, {
      fd: tmp.fd,
      autoClose: true,
    });

    let bytesWritten = 0;
    let settledError = null;
    let aborted = false;
    let ended = false;
    let streamErrored = null;

    writeStream.on('error', (err) => {
      streamErrored = err;
    });

    const cleanupTemp = () => {
      writeStream.once('close', () => safeUnlink(tmp.tmpPath));
      try {
        writeStream.destroy();
      } catch {
        // ignore
      }
      safeUnlink(tmp.tmpPath);
    };

    const maxBytes = this.maxFileBytes;
    const manager = this;

    const write = (chunk) => {
      if (aborted || ended || settledError) return false;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array || chunk instanceof ArrayBuffer
          ? Buffer.from(chunk)
          : Buffer.from(String(chunk), 'utf8');

      if (bytesWritten + buf.length > maxBytes) {
        settledError = {
          ok: false,
          statusCode: 413,
          error: 'ERR_FILE_TOO_LARGE',
          maxFileBytes: maxBytes,
          message: `Streamed bytes exceed limit of ${maxBytes} bytes`,
        };
        aborted = true;
        cleanupTemp();
        return false;
      }

      bytesWritten += buf.length;
      if (buf.length === 0) return true;
      return writeStream.write(buf);
    };

    const writeAsync = async (chunk) => {
      const canContinue = write(chunk);
      if (settledError || aborted) return false;
      if (!canContinue) {
        await new Promise((resolve) => {
          const onDrain = () => {
            writeStream.off('close', onClose);
            writeStream.off('error', onErr);
            resolve();
          };
          const onClose = () => {
            writeStream.off('drain', onDrain);
            writeStream.off('error', onErr);
            resolve();
          };
          const onErr = () => {
            writeStream.off('drain', onDrain);
            writeStream.off('close', onClose);
            resolve();
          };
          writeStream.once('drain', onDrain);
          writeStream.once('close', onClose);
          writeStream.once('error', onErr);
        });
      }
      return !settledError && !aborted && !streamErrored;
    };

    const abort = async () => {
      if (ended) return;
      aborted = true;
      await new Promise((resolve) => {
        if (writeStream.closed || writeStream.destroyed) {
          resolve();
          return;
        }
        writeStream.once('close', resolve);
        writeStream.destroy();
      });
      safeUnlink(tmp.tmpPath);
    };

    const end = async () => {
      if (settledError) {
        await abort();
        return settledError;
      }
      if (aborted) {
        await abort();
        return {
          ok: false,
          statusCode: 499,
          error: 'ERR_UPLOAD_ABORTED',
          message: 'Upload stream was aborted',
        };
      }
      if (ended) {
        return {
          ok: false,
          statusCode: 400,
          error: 'ERR_ALREADY_ENDED',
          message: 'Receive stream already ended',
        };
      }
      ended = true;

      await new Promise((resolve) => {
        if (writeStream.closed || writeStream.destroyed) {
          resolve();
          return;
        }
        writeStream.once('close', resolve);
        writeStream.end();
      });

      if (streamErrored) {
        safeUnlink(tmp.tmpPath);
        return {
          ok: false,
          statusCode: 500,
          error: streamErrored.code || 'ERR_WRITE_FAILED',
          message: streamErrored.message || String(streamErrored),
        };
      }

      return manager._commitTempFile(
        tmp.tmpPath,
        dirCheck.receiveReal,
        sanitizedName,
        id,
        bytesWritten
      );
    };

    const pipeFrom = async (readable) => {
      try {
        for await (const chunk of readable) {
          const ok = await writeAsync(chunk);
          if (!ok) {
            if (typeof readable.destroy === 'function') {
              readable.destroy();
            }
            return await end();
          }
        }
        return await end();
      } catch (err) {
        await abort();
        return {
          ok: false,
          statusCode: err?.statusCode || 400,
          error: err?.code || 'ERR_UPLOAD_ABORTED',
          message: err?.message || String(err),
        };
      }
    };

    return {
      ok: true,
      id,
      sanitizedName,
      maxFileBytes: maxBytes,
      write,
      writeAsync,
      end,
      abort,
      pipeFrom,
    };
  }

  listReceivedFiles() {
    const dirCheck = this._ensureSafeReceiveDir();
    if (!dirCheck.ok) return [];
    const entries = fs.readdirSync(dirCheck.receiveReal, { withFileTypes: true });
    const out = [];
    for (const ent of entries) {
      if (ent.name.startsWith('.campus-upload-') && ent.name.endsWith('.tmp')) continue;
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      const fullPath = path.join(dirCheck.receiveReal, ent.name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        out.push({
          name: ent.name,
          sizeBytes: st.size,
          modifiedAtMs: st.mtimeMs,
          savedPath: fullPath,
        });
      } catch {
        // skip vanished entry
      }
    }
    out.sort((a, b) => b.modifiedAtMs - a.modifiedAtMs);
    return out;
  }

  shareFile(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      const err = new Error('filePath is required');
      err.code = 'ERR_INVALID_PATH';
      err.statusCode = 400;
      throw err;
    }

    const resolved = path.resolve(filePath);
    const lstat = lstatOrNull(resolved);
    if (!lstat) {
      const err = new Error(`File not found: ${resolved}`);
      err.code = 'ERR_FILE_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    if (lstat.isSymbolicLink()) {
      const err = new Error('Refusing to share symbolic link');
      err.code = 'ERR_SYMLINK_REJECTED';
      err.statusCode = 403;
      throw err;
    }
    if (!lstat.isFile()) {
      const err = new Error('Shared path must be a regular file');
      err.code = 'ERR_NOT_REGULAR_FILE';
      err.statusCode = 400;
      throw err;
    }

    const realPath = fs.realpathSync(resolved);
    for (const existing of this._shared.values()) {
      const isWin = process.platform === 'win32';
      const same = isWin
        ? existing.filePath.toLowerCase() === realPath.toLowerCase()
        : existing.filePath === realPath;
      if (same) {
        existing.sizeBytes = lstat.size;
        return {
          id: existing.id,
          name: existing.name,
          sizeBytes: existing.sizeBytes,
        };
      }
    }

    const id = crypto.randomUUID();
    const name = sanitizeFilename(path.basename(realPath));
    const entry = {
      id,
      name,
      sizeBytes: lstat.size,
      filePath: realPath,
      createdAt: this._nowFn(),
    };
    this._shared.set(id, entry);
    return {
      id: entry.id,
      name: entry.name,
      sizeBytes: entry.sizeBytes,
    };
  }

  unshareFile(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    return this._shared.delete(id.trim());
  }

  _verifySharedEntry(entry) {
    if (!entry) return null;
    const lstat = lstatOrNull(entry.filePath);
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) {
      this._shared.delete(entry.id);
      return null;
    }
    const realPath = fs.realpathSync(entry.filePath);
    const isWin = process.platform === 'win32';
    const matches = isWin
      ? realPath.toLowerCase() === entry.filePath.toLowerCase()
      : realPath === entry.filePath;
    if (!matches) {
      this._shared.delete(entry.id);
      return null;
    }
    entry.sizeBytes = lstat.size;
    return entry;
  }

  listSharedFiles() {
    const out = [];
    for (const entry of Array.from(this._shared.values())) {
      const valid = this._verifySharedEntry(entry);
      if (!valid) continue;
      out.push({
        id: valid.id,
        name: valid.name,
        sizeBytes: valid.sizeBytes,
        createdAt: valid.createdAt,
      });
    }
    return out;
  }

  getSharedFile(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const entry = this._shared.get(id.trim());
    const valid = this._verifySharedEntry(entry);
    if (!valid) return null;
    return {
      id: valid.id,
      name: valid.name,
      sizeBytes: valid.sizeBytes,
      filePath: valid.filePath,
      createdAt: valid.createdAt,
    };
  }
}
