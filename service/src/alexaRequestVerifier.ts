import { X509Certificate, verify } from "crypto";
import { rootCertificates } from "tls";

const CERT_HOST = "s3.amazonaws.com";
const CERT_PATH_PREFIX = "/echo.api/";
const CERT_SAN = "DNS:echo-api.amazon.com";
const CERT_DOWNLOAD_TIMEOUT_MS = 2000;

export type AlexaSignatureVerifier = (
  body: Buffer,
  certChainUrl: string | undefined,
  signature: string | undefined
) => Promise<void>;

export interface AlexaSignatureVerifierOptions {
  downloadChain?: (url: string) => Promise<string>;
  trustedRoots?: readonly string[];
  now?: () => number;
}

/** Validates and normalizes the untrusted URL before anything is downloaded. */
export function normalizeCertChainUrl(value: string): string {
  const url = new URL(value);
  const path = url.pathname.replace(/\/{2,}/g, "/");
  if (
    url.protocol !== "https:" ||
    url.hostname !== CERT_HOST ||
    url.port !== "" ||
    !path.startsWith(CERT_PATH_PREFIX)
  ) {
    throw new Error("The signing certificate URL is not an Alexa URL.");
  }
  return `https://${CERT_HOST}${path}`;
}

async function downloadCertChain(url: string): Promise<string> {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(CERT_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Signing certificate download failed (${response.status}).`);
  }
  return response.text();
}

function parseChain(pem: string): X509Certificate[] {
  const blocks =
    pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ??
    [];
  return blocks.map((block) => new X509Certificate(block));
}

function isIssuedBy(cert: X509Certificate, issuer: X509Certificate): boolean {
  return issuer.ca && cert.checkIssued(issuer) && cert.verify(issuer.publicKey);
}

function assertTrustedChain(
  chain: X509Certificate[],
  roots: X509Certificate[],
  now: number
): void {
  const isCurrent = (cert: X509Certificate) =>
    now >= Date.parse(cert.validFrom) && now <= Date.parse(cert.validTo);

  if (!chain[0]?.subjectAltName?.split(", ").includes(CERT_SAN)) {
    throw new Error("The signing certificate is not for the Alexa service.");
  }
  // Stop at the first certificate issued by a trusted root. Amazon also sends
  // cross-signed roots whose legacy issuer is no longer in Node's root store.
  for (const [index, cert] of chain.entries()) {
    if (!isCurrent(cert)) {
      throw new Error("The signing certificate chain is outside its validity period.");
    }
    if (roots.some((root) => isCurrent(root) && isIssuedBy(cert, root))) return;
    const issuer = chain[index + 1];
    if (!issuer || !isIssuedBy(cert, issuer)) break;
  }
  throw new Error("The signing certificate chain is not trusted.");
}

/**
 * Verifies Alexa's Signature-256 header over the exact request bytes. This does
 * not use ask-sdk-express-adapter because its last release rejects Amazon's
 * published chain on current Node versions; see docs/alexa-skill.md.
 */
export function createAlexaSignatureVerifier(
  options: AlexaSignatureVerifierOptions = {}
): AlexaSignatureVerifier {
  const downloadChain = options.downloadChain ?? downloadCertChain;
  const now = options.now ?? Date.now;
  const roots = (options.trustedRoots ?? rootCertificates).map(
    (pem) => new X509Certificate(pem)
  );
  let cached: { url: string; chain: X509Certificate[] } | undefined;

  return async (body, certChainUrl, signature) => {
    if (!certChainUrl || !signature) {
      throw new Error("The Alexa signature headers are missing.");
    }
    const url = normalizeCertChainUrl(certChainUrl);
    const chain =
      cached?.url === url ? cached.chain : parseChain(await downloadChain(url));
    assertTrustedChain(chain, roots, now());
    cached = { url, chain };
    if (
      !verify("sha256", body, chain[0].publicKey, Buffer.from(signature, "base64"))
    ) {
      throw new Error("The Alexa request signature does not match.");
    }
  };
}
