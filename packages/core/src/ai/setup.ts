import { SamError } from '../errors.js';
import { assertLocalUrl } from './model.js';

/**
 * One-click AI setup: pick the right Granite model for the computer, check Ollama is
 * running, and download the model with progress.
 */
export const GRANITE_MODELS = {
  /** 2.2 GB download; for computers with less than 16 GB of memory. */
  small: 'granite4.2:3b',
  /** 5.3 GB download; the standard 16 GB client computer. */
  standard: 'granite4.2:8b',
} as const;

/** The model to use on a computer with this much memory (in bytes). */
export function recommendedModel(memoryBytes: number): string {
  return memoryBytes >= 15 * 1024 ** 3 ? GRANITE_MODELS.standard : GRANITE_MODELS.small;
}

export interface OllamaStatus {
  running: boolean;
  version: string | null;
  /** Names of downloaded models, e.g. "granite4.2:8b". */
  models: string[];
}

export async function ollamaStatus(
  options: { baseUrl?: string; fetch?: typeof fetch } = {},
): Promise<OllamaStatus> {
  const base = assertLocalUrl(options.baseUrl ?? 'http://127.0.0.1:11434');
  const fetchImpl = options.fetch ?? fetch;
  try {
    const signal = AbortSignal.timeout(5000);
    const version = (await (await fetchImpl(`${base}/api/version`, { signal })).json()) as {
      version?: string;
    };
    const tags = (await (await fetchImpl(`${base}/api/tags`, { signal })).json()) as {
      models?: { name?: string }[];
    };
    return {
      running: true,
      version: version.version ?? null,
      models: (tags.models ?? []).map((m) => m.name ?? '').filter((n) => n !== ''),
    };
  } catch {
    return { running: false, version: null, models: [] };
  }
}

export interface PullProgress {
  status: string;
  /** 0 to 100 while downloading, else null. */
  percent: number | null;
}

/**
 * Downloads a model, reporting progress as it goes. Downloading again is quick: Ollama
 * keeps what it already has.
 */
export async function pullModel(
  model: string,
  onProgress: (p: PullProgress) => void,
  options: { baseUrl?: string; fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<void> {
  if (!/^[a-z0-9][a-z0-9._/-]*(:[a-z0-9._-]+)?$/i.test(model)) {
    throw new SamError('VALIDATION', `"${model}" is not a model name`);
  }
  const base = assertLocalUrl(options.baseUrl ?? 'http://127.0.0.1:11434');
  const fetchImpl = options.fetch ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${base}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: true }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    throw new SamError('CONFLICT', 'Ollama is not running. Open it and try again.', {
      cause: error,
    });
  }
  if (!res.ok || res.body === null) {
    throw new SamError('CONFLICT', `Ollama could not download ${model} (${String(res.status)})`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const handle = (line: string) => {
    if (line.trim() === '') return;
    let msg: { status?: string; total?: number; completed?: number; error?: string };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (msg.error !== undefined) throw new SamError('CONFLICT', `Download failed: ${msg.error}`);
    const percent =
      msg.total !== undefined && msg.total > 0 && msg.completed !== undefined
        ? Math.min(100, Math.floor((msg.completed / msg.total) * 100))
        : null;
    onProgress({ status: msg.status ?? '', percent });
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) handle(line);
  }
  handle(buffer);
}
