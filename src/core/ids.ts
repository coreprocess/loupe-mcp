import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** A job ID: 128 random bits, base62-encoded, with the prefix `j_`. Unguessable and URL-safe. */
export const newJobId = (): string => {
    let n = BigInt(`0x${randomBytes(16).toString('hex')}`);
    let out = '';
    for (let i = 0; i < 22; i++) {
        out = ALPHABET[Number(n % 62n)] + out;
        n /= 62n;
    }
    return `j_${out}`;
};

export const isJobId = (value: string): boolean => /^j_[0-9A-Za-z]{22}$/.test(value);
