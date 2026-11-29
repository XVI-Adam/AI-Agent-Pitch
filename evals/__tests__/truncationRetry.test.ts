// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { complete } from '../src/groq.ts';

// A generation that spends the whole max_tokens ceiling on reasoning comes back
// as a non-retryable 400. jd-004 (2026-11-25) and jd-003 (2026-11-28) each hit
// it once at 4000 and passed on the other nights, and one errored case makes a
// nightly INCOMPLETE. So the client retries that one 400, once.

const params = {
  model: 'm',
  temperature: 0,
  max_tokens: 4000,
  messages: [{ role: 'user' as const, content: 'rate this JD' }],
  response_format: { type: 'json_object' as const },
};

const truncated = (generation = '') =>
  new Response(
    JSON.stringify({ error: { message: 'Failed to validate JSON. Please adjust your prompt.', failed_generation: generation } }),
    { status: 400 },
  );
const invalid = () =>
  new Response(
    JSON.stringify({ error: { message: 'Failed to validate JSON. Please adjust your prompt.', failed_generation: '{"a": 1,}' } }),
    { status: 400 },
  );
const ok = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: {} }), { status: 200 });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(onRetry?: Parameters<typeof complete>[1]['onRetry']) {
  const pending = complete(params, { apiKey: 'k', noCache: true, onRetry });
  const settled = pending.then(
    (value) => ({ value }),
    (error: Error) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return settled;
}

describe('a truncated generation', () => {
  it('is retried once and the second sample is used', async () => {
    fetchMock.mockResolvedValueOnce(truncated()).mockResolvedValueOnce(ok());
    const reasons: string[] = [];
    const result = await run(({ reason }) => reasons.push(reason));
    expect('value' in result && result.value.text).toBe('{"ok":true}');
    expect('value' in result && result.value.retries).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reasons).toEqual([expect.stringMatching(/^TRUNCATED at max_tokens 4000, retrying once/)]);
  });

  it('fails with the hint if it truncates again', async () => {
    fetchMock.mockResolvedValueOnce(truncated()).mockResolvedValueOnce(truncated('{"overall": 7'));
    const result = await run();
    expect('error' in result && result.error.message).toMatch(/not retryable — TRUNCATED at max_tokens 4000/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('is not confused with invalid JSON, which is not retried', async () => {
    fetchMock.mockResolvedValueOnce(invalid());
    const result = await run();
    expect('error' in result && result.error.message).toMatch(/INVALID JSON from the model/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
