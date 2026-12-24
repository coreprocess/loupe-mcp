import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { LoupeError } from '../core/errors.ts';
import { writeChecked } from './content.ts';
import { isArtifactPath } from './paths.ts';
import type { FileSource, OutputFile, Publication, SourceFile } from './types.ts';

/** Files and directories of this machine, in place of links when Loupe runs locally (stdio). */

const MAX_FILES = 10_000;

/** Reserves a directory while an export writes into it. */
const LOCK_FILE = '.loupe-export';

const codeOf = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined);

/** The regular files below a directory; hidden files and symbolic links are left out. */
const filesBelow = async (root: string): Promise<SourceFile[]> => {
    const files: SourceFile[] = [];
    const walk = async (prefix: string): Promise<void> => {
        const entries = await readdir(join(root, prefix), { withFileTypes: true });
        for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
            if (entry.name.startsWith('.')) continue;
            const path = `${prefix}${entry.name}`;
            if (entry.isDirectory()) await walk(`${path}/`);
            if (!entry.isFile()) continue;
            if (files.length >= MAX_FILES) {
                throw new LoupeError('limit_exceeded', `'${root}' holds more than ${MAX_FILES} files`);
            }
            files.push({ path, size: (await stat(join(root, path))).size });
        }
    };
    await walk('');
    return files;
};

/** One file, or every file of a directory with its path below it. */
export const openLocal = async (path: string): Promise<FileSource> => {
    const full = resolve(path);
    const info = await stat(full).catch((error: unknown) => {
        if (codeOf(error) === 'ENOENT') throw new LoupeError('not_found', `There is no file or directory '${full}'`);
        throw error;
    });
    if (!info.isDirectory() && !info.isFile()) {
        throw new LoupeError('invalid_argument', `'${full}' is neither a file nor a directory`);
    }
    const root = info.isDirectory() ? full : dirname(full);
    return {
        origin: { path: full },
        files: info.isDirectory() ? await filesBelow(root) : [{ path: basename(full), size: info.size }],
        copy: (file, write, signal) =>
            writeChecked(
                createReadStream(join(root, file.path), { signal }),
                { size: file.size, mismatch: `'${file.path}' changed while it was copied` },
                write
            ),
    };
};

/** Creates the directory and those above it that are missing; returns the new ones, the topmost first. */
const makeDirectory = async (path: string): Promise<string[]> => {
    const topmost = await mkdir(path, { recursive: true });
    const created: string[] = [];
    for (let directory = path; topmost && directory.length >= topmost.length; directory = dirname(directory)) {
        created.unshift(directory);
    }
    return created;
};

/** Writes the files below `root`; when it fails, what it created goes again, but nothing that others put there. */
const writeFiles = async (root: string, files: readonly OutputFile[], signal: AbortSignal): Promise<void> => {
    const directories: string[] = [];
    const written: string[] = [];
    try {
        for (const file of files) {
            signal.throwIfAborted();
            const target = join(root, file.path);
            directories.push(...(await makeDirectory(dirname(target))));
            const content = await file.read(signal);
            const handle = await open(target, 'wx');
            written.push(target);
            try {
                await handle.writeFile(content);
            } finally {
                await handle.close();
            }
        }
    } catch (error) {
        for (const path of written) await rm(path, { force: true });
        for (const path of directories.reverse()) {
            await rmdir(path).catch((failure: unknown) => {
                if (codeOf(failure) !== 'ENOTEMPTY' && codeOf(failure) !== 'ENOENT') throw failure;
            });
        }
        throw error;
    }
};

/**
 * Writes the files into a directory that is missing or empty. A lock file reserves it, so of several
 * exports into one directory only one writes.
 */
export const writeLocal = async (
    directory: string,
    files: readonly OutputFile[],
    signal: AbortSignal
): Promise<Publication> => {
    const root = resolve(directory);
    const invalid = files.find((file) => !isArtifactPath(file.path));
    if (invalid) throw new LoupeError('internal', `Invalid path '${invalid.path}'`);
    const occupied = () =>
        new LoupeError(
            'conflict',
            `'${root}' is not empty, or another export writes into it; name a directory that is missing or empty`
        );
    await mkdir(root, { recursive: true }).catch((error: unknown) => {
        if (codeOf(error) === 'EEXIST' || codeOf(error) === 'ENOTDIR') {
            throw new LoupeError('invalid_argument', `'${root}' is not a directory`);
        }
        throw error;
    });
    const lock = join(root, LOCK_FILE);
    await writeFile(lock, '', { flag: 'wx' }).catch((error: unknown) => {
        throw codeOf(error) === 'EEXIST' ? occupied() : error;
    });
    try {
        if ((await readdir(root)).length > 1) throw occupied();
        await writeFiles(root, files, signal);
    } finally {
        await rm(lock, { force: true });
    }
    return { directory: root, files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) };
};
