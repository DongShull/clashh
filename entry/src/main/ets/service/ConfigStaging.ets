// ConfigStaging：大配置的受控临时暂存。
// 暂存根固定为 <homeDir>/config-staging，token 为 32 位小写 hex，文件名为 <token>.json。
// 调用方须在 finally 中只删除本次生成的 token 文件；错误信息不含配置正文。

import { fileIo } from '@kit.CoreFileKit';

// 完整 JSON 请求超过该长度才走暂存，保证小于 1MiB 的请求仍走既有直连路径。
export const CONFIG_STAGING_THRESHOLD: number = 200000;
export const CONFIG_STAGING_DIR_NAME: string = 'config-staging';

const TOKEN_HEX_LENGTH: number = 32;
const TOKEN_PATTERN: RegExp = /^[0-9a-f]{32}$/;
const MAX_TOKEN_ATTEMPTS: number = 8;
let tokenSequence: number = 0;

export function isValidConfigStagingToken(token: string): boolean {
  return typeof token === 'string' && token.length === TOKEN_HEX_LENGTH && TOKEN_PATTERN.test(token);
}

function stagingDirectory(homeDir: string): string {
  return `${homeDir}/${CONFIG_STAGING_DIR_NAME}`;
}

function stagingFilePath(homeDir: string, token: string): string {
  return `${stagingDirectory(homeDir)}/${token}.json`;
}

export function createConfigStagingToken(): string {
  tokenSequence = (tokenSequence + 1) >>> 0;
  const timePart = (Date.now() >>> 0).toString(16).padStart(8, '0');
  const sequencePart = tokenSequence.toString(16).padStart(8, '0');
  const randomPart1 = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  const randomPart2 = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  return (timePart + sequencePart + randomPart1 + randomPart2).toLowerCase();
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xDC00 && code <= 0xDFFF;
}

function utf8ByteLength(text: string): number {
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
      length += 4;
      i++;
    } else if (isHighSurrogate(code) || isLowSurrogate(code)) {
      // 孤立代理项在 UTF-8 中按 U+FFFD 编码为三字节，与 TextEncoder 保持一致。
      length += 3;
    } else if (code < 0x80) {
      length += 1;
    } else if (code < 0x800) {
      length += 2;
    } else {
      length += 3;
    }
  }
  return length;
}

function encodeUtf8(text: string): Uint8Array {
  const bytes = new Uint8Array(utf8ByteLength(text));
  let offset = 0;
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
        code = 0x10000 + ((code - 0xD800) << 10) + (text.charCodeAt(i + 1) - 0xDC00);
        i++;
      } else {
        code = 0xFFFD;
      }
    } else if (isLowSurrogate(code)) {
      code = 0xFFFD;
    }
    if (code < 0x80) {
      bytes[offset++] = code;
    } else if (code < 0x800) {
      bytes[offset++] = 0xC0 | (code >> 6);
      bytes[offset++] = 0x80 | (code & 0x3F);
    } else if (code < 0x10000) {
      bytes[offset++] = 0xE0 | (code >> 12);
      bytes[offset++] = 0x80 | ((code >> 6) & 0x3F);
      bytes[offset++] = 0x80 | (code & 0x3F);
    } else {
      bytes[offset++] = 0xF0 | (code >> 18);
      bytes[offset++] = 0x80 | ((code >> 12) & 0x3F);
      bytes[offset++] = 0x80 | ((code >> 6) & 0x3F);
      bytes[offset++] = 0x80 | (code & 0x3F);
    }
  }
  return bytes;
}

const WRITE_CHUNK_BYTES: number = 256 * 1024;

/**
 * fileIo.write 可能只写入前几个字节，甚至跨多字节 UTF-8 字符边界。
 * 每次传入独立 ArrayBuffer 的连续补写；只有全部实际字节写完才算成功。
 * 零进展、越界或非整数返回值立即失败，避免死循环与把截断内容当成功。
 */
async function writeAllBytes(fd: number, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  let chunkSize = WRITE_CHUNK_BYTES;
  while (offset < bytes.length) {
    const end = Math.min(offset + chunkSize, bytes.length);
    const part: Uint8Array = bytes.slice(offset, end);
    const written: number = await fileIo.write(fd, part.buffer as ArrayBuffer);
    if (typeof written !== 'number' || !Number.isInteger(written) || written <= 0 || written > part.length) {
      throw new Error('CONFIG_STAGING_WRITE_FAILED');
    }
    offset += written;
    if (written < part.length) {
      // 持续短写时按实际进展缩小下一次拷贝，避免每次重拷贝大块导致平方级开销。
      chunkSize = Math.max(1, written);
    } else if (chunkSize < WRITE_CHUNK_BYTES) {
      chunkSize = Math.min(WRITE_CHUNK_BYTES, chunkSize * 2);
    }
  }
}

export async function writeConfigStagingFile(homeDir: string, payload: string): Promise<string> {
  if (typeof homeDir !== 'string' || homeDir.length === 0 || typeof payload !== 'string') {
    throw new Error('CONFIG_STAGING_UNAVAILABLE');
  }
  const bytes: Uint8Array = encodeUtf8(payload);
  const dir = stagingDirectory(homeDir);
  try {
    if (!(await fileIo.access(dir))) {
      await fileIo.mkdir(dir, true);
    }
  } catch (error) {
    throw new Error('CONFIG_STAGING_UNAVAILABLE');
  }
  for (let attempt = 0; attempt < MAX_TOKEN_ATTEMPTS; attempt++) {
    const token = createConfigStagingToken();
    if (!isValidConfigStagingToken(token)) continue;
    const path = stagingFilePath(homeDir, token);
    let exists = false;
    try {
      exists = await fileIo.access(path);
    } catch (error) {
      exists = false;
    }
    if (exists) continue;
    let file: fileIo.File | null = null;
    let opened = false;
    try {
      file = await fileIo.open(path,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC | fileIo.OpenMode.WRITE_ONLY);
      opened = true;
      await writeAllBytes(file.fd, bytes);
      return token;
    } catch (error) {
      if (file !== null) {
        try { await fileIo.close(file); } catch (_) { /* best effort close */ }
        file = null;
      }
      if (opened) {
        try { await fileIo.unlink(path); } catch (_) { /* only own token file */ }
      }
      throw new Error('CONFIG_STAGING_WRITE_FAILED');
    } finally {
      if (file !== null) {
        try { await fileIo.close(file); } catch (_) { /* best effort close */ }
      }
    }
  }
  throw new Error('CONFIG_STAGING_UNAVAILABLE');
}

export async function deleteConfigStagingFile(homeDir: string, token: string): Promise<void> {
  if (typeof homeDir !== 'string' || homeDir.length === 0 || !isValidConfigStagingToken(token)) return;
  try {
    const path = stagingFilePath(homeDir, token);
    if (await fileIo.access(path)) {
      await fileIo.unlink(path);
    }
  } catch (error) {
    // 清理失败不泄露正文；残留文件由 Go 初始化阶段按严格 token 规则清理。
  }
}
