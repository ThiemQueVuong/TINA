/** Resolve once per capture; only summary crosses the client boundary. */
export interface TranscriptionSummary {
  backend: string;
  label: string;
  model: string;
  source: 'user' | 'platform' | 'environment';
}
export interface TranscriptionConfig {
  url: string;
  token: string;
  model: string;
  asrScope?: string;
  summary: TranscriptionSummary;
}
export interface IdentitySettings { url: string; secret: string; apiKey?: string; }

export class TranscriptionSettingsError extends Error {
  constructor(message: string, public status = 503) { super(message); }
}

function rewriteLocalDockerHost(raw: string): string {
  if (!raw) return raw;
  let url: URL;
  try { url = new URL(raw); } catch { return raw; }
  if (url.hostname === 'host.docker.internal') {
    url.hostname = '127.0.0.1';
  } else if (url.hostname === 'tinyasr' && (url.port === '8000' || url.port === '')) {
    const hostPort = process.env.TINYASR_HOST_PORT?.trim();
    url.hostname = '127.0.0.1';
    url.port = hostPort && /^\d+$/.test(hostPort) ? hostPort : '18008';
  }
  return url.toString().replace(/\/+$/, '');
}

export function transcriptionResolver(defaults: { url: string; token: string; model: string }, identity?: IdentitySettings) {
  const fallback = (): TranscriptionConfig => ({
    ...defaults,
    url: rewriteLocalDockerHost(defaults.url),
    summary: {
      backend: 'deployment', label: 'Deployment endpoint', model: defaults.model, source: 'environment',
    },
  });
  return async (apiKey = ''): Promise<TranscriptionConfig> => {
    if (!identity) return fallback();
    if (!identity.url || !identity.secret) throw new TranscriptionSettingsError('TINA identity URL and internal secret are required');
    let response: Response;
    try {
      response = await fetch(`${identity.url.replace(/\/+$/, '')}/internal/transcription/resolve`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': identity.secret },
        body: JSON.stringify({ token: apiKey || identity.apiKey || '' }),
      });
    } catch { throw new TranscriptionSettingsError('TINA settings service is unavailable'); }
    if (!response.ok) {
      if (response.status === 401) throw new TranscriptionSettingsError('Capture API key is invalid or expired', 401);
      if (response.status === 403) throw new TranscriptionSettingsError('Capture API key or settings access was refused', 403);
      throw new TranscriptionSettingsError('Could not resolve the selected transcription backend');
    }
    let config: any;
    try { config = await response.json(); } catch { throw new TranscriptionSettingsError('Invalid transcription settings response'); }
    if (config?.disabled) throw new TranscriptionSettingsError('Transcription is stopped for this account; start it in Settings', 409);
    if (!['deployment', 'custom', 'funasr', 'sherpa', 'tinyasr'].includes(config?.backend)) {
      throw new TranscriptionSettingsError('Invalid transcription backend');
    }
    const rawScope = typeof config.asr_scope === 'string' ? config.asr_scope.trim() : '';
    const asrScope = rawScope && /^[A-Za-z0-9_.:-]{1,64}$/.test(rawScope) && config.backend !== 'custom' ? rawScope : undefined;
    if (!config.url && config.backend === 'deployment') {
      const fb = fallback();
      return asrScope ? { ...fb, asrScope } : fb;
    }
    if (typeof config.url !== 'string' || (config.token != null && typeof config.token !== 'string')) {
      throw new TranscriptionSettingsError('The selected transcription backend is not configured');
    }
    let url: URL;
    try { url = new URL(config.url); } catch { throw new TranscriptionSettingsError('Invalid transcription endpoint'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new TranscriptionSettingsError('Invalid transcription endpoint');
    }
    // Settings are shared with Docker bots; the native Desktop reaches the same host over loopback.
    const resolvedUrl = rewriteLocalDockerHost(url.toString());
    const summary = config.summary;
    if (!summary || !['user', 'platform', 'environment'].includes(summary.source)
        || typeof summary.label !== 'string' || summary.label.length > 180) {
      throw new TranscriptionSettingsError('Invalid transcription settings summary');
    }
    const model = typeof config.model === 'string' && config.model ? config.model : 'whisper-1';
    return {
      url: resolvedUrl, token: config.token || '', model,
      ...(asrScope ? { asrScope } : {}),
      summary: { backend: config.backend, label: summary.label, model, source: summary.source },
    };
  };
}
