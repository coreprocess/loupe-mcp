const MAX_PATH_BYTES = 1000;
const MAX_SEGMENT_BYTES = 255;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rule refuses
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\\]/;

/**
 * Whether a file may have this path in an artifact: relative, separated by `/`, without empty, `.` or
 * `..` segments, backslashes and control characters, and short enough for every file system.
 */
export const isArtifactPath = (path: string): boolean =>
    path.isWellFormed() &&
    !FORBIDDEN.test(path) &&
    Buffer.byteLength(path) <= MAX_PATH_BYTES &&
    path
        .split('/')
        .every(
            (segment) =>
                segment !== '' && segment !== '.' && segment !== '..' && Buffer.byteLength(segment) <= MAX_SEGMENT_BYTES
        );

/** The path as it appears in an address: every segment percent-encoded. */
export const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');
