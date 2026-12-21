const { isPrivateIp, isSafeUrl, resolveAndCheck } = require('../../src/utils/ssrf');

// The old per-file isSafeUrl copies string-matched a few literal prefixes.
// These tests pin the full range table: CGNAT, the complete loopback /8,
// link-local beyond the single metadata IP, documentation ranges, and
// IPv4-mapped IPv6 all count as private.

describe('isPrivateIp', () => {
    it.each([
        '127.0.0.1', '127.53.0.9', '10.1.2.3', '172.16.0.1', '172.31.255.255',
        '192.168.1.1', '169.254.169.254', '169.254.0.5', '100.64.0.1', '100.127.255.255',
        '0.0.0.0', '192.0.2.10', '198.51.100.7', '203.0.113.9', '224.0.0.1', '255.255.255.255',
        '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1',
        '::ffff:10.0.0.8', '2001:db8::1'
    ])('flags %s as private', (ip) => {
        expect(isPrivateIp(ip)).toBe(true);
    });

    it.each([
        '8.8.8.8', '1.1.1.1', '93.184.216.34', '100.63.255.255', '100.128.0.1',
        '172.15.0.1', '172.32.0.1', '192.169.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'
    ])('flags %s as public', (ip) => {
        expect(isPrivateIp(ip)).toBe(false);
    });

    it('treats non-IP input as private', () => {
        expect(isPrivateIp('example.com')).toBe(true);
        expect(isPrivateIp('')).toBe(true);
        expect(isPrivateIp(undefined)).toBe(true);
    });
});

describe('isSafeUrl (synchronous, literal checks)', () => {
    it('accepts public http/https URLs', () => {
        expect(isSafeUrl('https://cdn.example.com/movie.mp4')).toBe(true);
        expect(isSafeUrl('http://8.8.8.8/file')).toBe(true);
    });

    it('rejects non-http schemes and garbage', () => {
        expect(isSafeUrl('file:///etc/passwd')).toBe(false);
        expect(isSafeUrl('gopher://example.com/')).toBe(false);
        expect(isSafeUrl('not a url')).toBe(false);
    });

    it('rejects local hostnames and private literals', () => {
        expect(isSafeUrl('http://localhost:7005/admin')).toBe(false);
        expect(isSafeUrl('http://printer.local/x')).toBe(false);
        expect(isSafeUrl('http://127.0.0.1/x')).toBe(false);
        expect(isSafeUrl('http://[::1]/x')).toBe(false);
        expect(isSafeUrl('http://[::ffff:10.0.0.1]/x')).toBe(false);
        expect(isSafeUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
    });
});

describe('resolveAndCheck (IP literals and local names, no DNS needed)', () => {
    it('rejects private literals and local names', async () => {
        await expect(resolveAndCheck('http://10.0.0.5/x')).resolves.toBe(false);
        await expect(resolveAndCheck('http://localhost/x')).resolves.toBe(false);
        await expect(resolveAndCheck('https://[fd00::1]/x')).resolves.toBe(false);
    });

    it('accepts a public IP literal', async () => {
        await expect(resolveAndCheck('https://8.8.8.8/x')).resolves.toBe(true);
    });
});
