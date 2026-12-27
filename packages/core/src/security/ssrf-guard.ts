export class SsrfViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfViolationError';
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  '0.0.0.0',
  '::1',
  '[::1]',
  'metadata.google.internal',
  'metadata',
  'postgres',
  'builtin-ai',
  'redis',
  'customer_service_postgres',
  'customer_service_builtin_ai',
  'customer_service_api',
]);

/**
 * Server-Side Request Forgery (SSRF) Guard.
 * Blocks loopback, RFC1918 private networks, AWS/GCP/Azure link-local metadata IPs (169.254.169.254),
 * internal Docker Compose service hostnames, and non-HTTP(S) schemes.
 */
export class SsrfGuard {
  public static assertSafeExternalUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new SsrfViolationError(`SSRFBlocked: Invalid URL '${rawUrl}'.`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new SsrfViolationError(
        `SSRFBlocked: Disallowed URL scheme '${parsed.protocol}'. Only http: and https: are permitted.`
      );
    }

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

    if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
      throw new SsrfViolationError(
        `SSRFBlocked: Access to internal or loopback host '${host}' is forbidden.`
      );
    }

    // Check IPv4 private, loopback, and cloud metadata ranges
    const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const [a, b] = ipv4Match.slice(1).map(Number);
      const isLoopback = a === 127 || a === 0;
      const isPrivate10 = a === 10;
      const isPrivate172 = a === 172 && b >= 16 && b <= 31;
      const isPrivate192 = a === 192 && b === 168;
      const isLinkLocalMetadata = a === 169 && b === 254;
      const isAlibabaMetadata = a === 100 && b >= 64 && b <= 127;

      if (
        isLoopback ||
        isPrivate10 ||
        isPrivate172 ||
        isPrivate192 ||
        isLinkLocalMetadata ||
        isAlibabaMetadata
      ) {
        throw new SsrfViolationError(
          `SSRFBlocked: Access to private, loopback, or cloud metadata IP '${host}' is forbidden.`
        );
      }
    }

    // Check IPv6 loopback / unspecified / unique-local / link-local / IPv4-mapped
    if (host.includes(':')) {
      if (
        host === '::' ||
        host === '::1' ||
        host.startsWith('fc') ||
        host.startsWith('fd') ||
        host.startsWith('fe80')
      ) {
        throw new SsrfViolationError(
          `SSRFBlocked: Access to private or loopback IPv6 address '${host}' is forbidden.`
        );
      }

      // Check IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or Node URL normalized ::ffff:7f00:1)
      if (host.startsWith('::ffff:')) {
        const mapped = host.slice('::ffff:'.length);
        let mappedIpv4: string | null = null;
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(mapped)) {
          mappedIpv4 = mapped;
        } else {
          const hexParts = mapped.split(':');
          if (hexParts.length === 2) {
            const hi = parseInt(hexParts[0], 16);
            const lo = parseInt(hexParts[1], 16);
            if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
              mappedIpv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
            }
          }
        }
        if (mappedIpv4) {
          SsrfGuard.assertSafeExternalUrl(`${parsed.protocol}//${mappedIpv4}/`);
        }
      }
    }

    return parsed;
  }
}
