const extraSecrets = new Set<string>();

export function registerLogSecret(secret: string): void {
  if (secret) extraSecrets.add(secret);
}

// Keep provider errors and ffmpeg diagnostics useful without retaining credentials.
export function redactLogText(text: string): string {
  let safe = text.replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s]*@/gi, '$1[REDACTED]@')
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]');
  const azureKeys = Object.keys(process.env).filter(key => /^AZURE_OPENAI_API_KEY(?:_|$)/.test(key));
  const names = ['RTSP_PASSWORD', 'RTSP_USERNAME', 'HOME_ASSISTANT_TOKEN'];
  const azureSecrets = azureKeys.flatMap(key => [process.env[key], process.env[key]?.trim()]);
  for (const secret of [...extraSecrets, ...azureSecrets, ...names.map(name => process.env[name])]) {
    if (!secret) continue;
    for (const value of new Set([secret, encodeURIComponent(secret)])) {
      safe = safe.split(value).join('[REDACTED]');
    }
  }
  return safe;
}

export function safeErrorDetails(error: unknown): { message: string; statusCode?: number } {
  const value = error as { message?: unknown; statusCode?: unknown; response?: { status?: unknown } } | null;
  const status = value?.statusCode ?? value?.response?.status;
  return {
    message: redactLogText(typeof value?.message === 'string' ? value.message : String(error)),
    ...(typeof status === 'number' ? { statusCode: status } : {}),
  };
}
