import crypto from 'node:crypto';
import path from 'node:path';
import { atomicWriteFile, getHotswapHome, readTextSafe } from '../core/fs-utils.mjs';

export function getTokenFilePath() {
  return path.join(getHotswapHome(), 'token');
}

export function getOrCreateToken() {
  const filePath = getTokenFilePath();
  const existing = readTextSafe(filePath, '')?.trim();
  if (existing && existing.length >= 24) {
    return existing;
  }
  return rotateToken();
}

export function rotateToken() {
  const token = `hs_${crypto.randomBytes(24).toString('hex')}`;
  atomicWriteFile(getTokenFilePath(), token + '\n', { mode: 0o600 });
  return token;
}
