import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { GoogleHomeConfig } from "./config";

const CODE_TTL_MS = 10 * 60_000;
export const ACCESS_TOKEN_TTL_SECONDS = 3600;

const grantSchema = z.object({ clientId: z.string(), refreshTokenHash: z.string().regex(/^[0-9a-f]{64}$/) });

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const newToken = (): string => randomBytes(32).toString("base64url");

/** Hashing first gives timingSafeEqual equal-length inputs. */
export function sameSecret(actual: string, expected: string): boolean {
  return timingSafeEqual(Buffer.from(hash(actual)), Buffer.from(hash(expected)));
}

/**
 * The single owner's Google link. Only the refresh token hash is persisted: after
 * a restart Google gets a 401 for its old access token and refreshes it. File
 * operations are synchronous so that revocation cannot interleave with a refresh.
 */
export class GoogleHomeGrants {
  private readonly codes = new Map<string, { clientId: string; redirectUri: string; expiresAt: number }>();
  private readonly accessTokens = new Map<string, number>();
  private grant: z.infer<typeof grantSchema> | undefined;

  constructor(
    private readonly config: Pick<GoogleHomeConfig, "clientId" | "grantFile">,
    private readonly now: () => number = Date.now
  ) {
    try {
      this.grant = grantSchema.parse(JSON.parse(fs.readFileSync(config.grantFile, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("[GoogleHome] Stored link is unreadable; link the account again");
      }
    }
  }

  issueCode(redirectUri: string): string {
    for (const [key, { expiresAt }] of this.codes) {
      if (expiresAt <= this.now()) this.codes.delete(key);
    }
    const code = newToken();
    this.codes.set(hash(code), {
      clientId: this.config.clientId,
      redirectUri,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    return code;
  }

  /** Consumes the code even when validation fails. A new link replaces the previous one. */
  exchangeCode(code: string, clientId: string, redirectUri: string) {
    const issued = this.codes.get(hash(code));
    this.codes.delete(hash(code));
    if (
      !issued ||
      issued.expiresAt <= this.now() ||
      issued.clientId !== clientId ||
      issued.redirectUri !== redirectUri
    ) {
      return undefined;
    }
    const refreshToken = newToken();
    const grant = { clientId, refreshTokenHash: hash(refreshToken) };
    const temporary = `${this.config.grantFile}.tmp`;
    fs.mkdirSync(path.dirname(this.config.grantFile), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(grant), { mode: 0o600 });
    fs.renameSync(temporary, this.config.grantFile);
    this.grant = grant;
    this.accessTokens.clear();
    return { accessToken: this.issueAccessToken(), refreshToken };
  }

  refresh(refreshToken: string, clientId: string): string | undefined {
    if (
      !this.grant ||
      this.grant.clientId !== clientId ||
      !timingSafeEqual(Buffer.from(hash(refreshToken)), Buffer.from(this.grant.refreshTokenHash))
    ) {
      return undefined;
    }
    return this.issueAccessToken();
  }

  isAccessTokenValid(token: string): boolean {
    return (this.accessTokens.get(hash(token)) ?? 0) > this.now();
  }

  revoke(): void {
    // Keep the current link retryable if the persisted grant cannot be removed.
    fs.rmSync(this.config.grantFile, { force: true });
    this.grant = undefined;
    this.accessTokens.clear();
    this.codes.clear();
  }

  private issueAccessToken(): string {
    for (const [key, expiresAt] of this.accessTokens) {
      if (expiresAt <= this.now()) this.accessTokens.delete(key);
    }
    const token = newToken();
    this.accessTokens.set(hash(token), this.now() + ACCESS_TOKEN_TTL_SECONDS * 1000);
    return token;
  }
}
