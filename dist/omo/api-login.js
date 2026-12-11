import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clearOmoCatalog } from './catalog.js';
import { callControl } from './sessions.js';
const API_KEY_DIRECTORY_PARTS = ['.dorimaki', 'api-keys'];
const SAFE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The owner-only directory where the bot imports API-key files from. */
export function getOmoApiKeyDirectory() {
    return path.join(os.homedir(), ...API_KEY_DIRECTORY_PARTS);
}
function assertOwnedAndPrivate(stats, description) {
    const uid = process.getuid?.();
    if (typeof uid !== 'number' || stats.uid !== uid) {
        throw new Error(`${description} must be owned by the bot user`);
    }
    if ((stats.mode & 0o077) !== 0) {
        throw new Error(`${description} must not be accessible to group or other users`);
    }
}
function assertSecretDirectory(stats) {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error('API-key directory must be a regular directory');
    }
    assertOwnedAndPrivate(stats, 'API-key directory');
}
function assertSecretFile(stats) {
    if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error('API-key file must be a regular file');
    }
    assertOwnedAndPrivate(stats, 'API-key file');
}
function assertSafeFileName(fileName) {
    if (typeof fileName !== 'string' || !SAFE_FILE_NAME.test(fileName)) {
        throw new Error('API-key file name must use only ASCII letters, digits, dots, underscores, or hyphens');
    }
}
async function readApiKeyFile(fileName) {
    assertSafeFileName(fileName);
    const directory = getOmoApiKeyDirectory();
    let directoryStats;
    try {
        directoryStats = await fs.lstat(directory);
    }
    catch {
        throw new Error('API-key directory is unavailable');
    }
    assertSecretDirectory(directoryStats);
    const filePath = path.join(directory, fileName);
    let fileStats;
    try {
        fileStats = await fs.lstat(filePath);
    }
    catch {
        throw new Error('API-key file is unavailable');
    }
    assertSecretFile(fileStats);
    let file;
    try {
        file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    }
    catch {
        throw new Error('API-key file is unavailable');
    }
    try {
        assertSecretFile(await file.stat());
        const key = (await file.readFile({ encoding: 'utf8' })).trim();
        if (!key)
            throw new Error('API-key file is empty');
        return key;
    }
    finally {
        await file.close();
    }
}
export async function listOmoApiKeyProviders() {
    const { data } = await callControl(os.homedir(), 'get_auth_providers');
    const rows = Array.isArray(data?.providers) ? data.providers : [];
    return rows
        .filter((row) => typeof row === 'object' && row !== null && !Array.isArray(row))
        .filter((row) => row.authType === 'api_key' && typeof row.id === 'string')
        .map((row) => ({
        id: String(row.id),
        name: typeof row.name === 'string' ? row.name : String(row.id),
        configured: typeof row.status === 'object' && row.status !== null && 'configured' in row.status && row.status.configured === true,
    }));
}
export async function loginOmoApiKeyFromFile(provider, fileName, region) {
    const key = await readApiKeyFile(fileName);
    await callControl(os.homedir(), 'login_api_key', { provider, key, ...(region ? { region } : {}) });
    clearOmoCatalog();
}
