import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordPlugin } from '../plugins/discord-plugin/src/index.js';
import { MetricsCache, VoiceServer } from '../src/server.js';

describe('VoiceServer HTTP endpoints', () => {
  let server: VoiceServer;
  let baseUrl: string;

  beforeEach(async () => {
    server = new VoiceServer(0, '127.0.0.1');
    await server.start();
    baseUrl = `http://127.0.0.1:${server.listeningPort}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
  });

  it('reports health with explicit unknowns for unconfigured dependencies', async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({
      checks: { database: 'unknown', discord_api: 'unknown', discord_bot: 'disconnected' },
    });
  });

  it('returns compact health without bypassing the status check', async () => {
    const healthy = await fetch(`${baseUrl}/health?detail=0`);
    expect(healthy.status).toBe(200);
    expect(healthy.headers.get('content-type')).toContain('text/plain');
    expect(await healthy.text()).toBe('OK');

    vi.spyOn(process, 'constrainedMemory').mockReturnValue(1);
    const detailed = await fetch(`${baseUrl}/health?detail=1`);
    const compact = await fetch(`${baseUrl}/health?detail=0`);
    expect(detailed.status).toBe(503);
    expect(await detailed.json()).toMatchObject({ status: 'unhealthy' });
    expect(compact.status).toBe(503);
    expect(await compact.text()).toBe('Unhealthy');
  });

  it('keeps liveness separate from Discord readiness', async () => {
    const live = await fetch(`${baseUrl}/live`);
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({ alive: true });

    const unready = await fetch(`${baseUrl}/ready`);
    expect(unready.status).toBe(503);
    expect(await unready.json()).toMatchObject({ ready: false });
    server.setDiscordPlugin(new DiscordPlugin({}));
    const ready = await fetch(`${baseUrl}/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ ready: true });
  });

  it('exports a histogram of actual duration observations in Prometheus format', async () => {
    const initial = await fetch(`${baseUrl}/metrics`);
    expect(initial.status).toBe(200);
    expect(initial.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    expect(await initial.text()).toContain('pipeline_request_duration_seconds_count 0\n');

    server.updateMetrics('duration', 'guild-1', 0.5);
    server.updateMetrics('duration', 'guild-2', '1.25');
    server.updateMetrics('duration', 'guild-1', 6);
    server.updateMetrics('duration', 'guild-1', Number.NaN);
    server.updateMetrics('duration', 'guild-1', -1);

    const metrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metrics).toContain('pipeline_request_duration_seconds_bucket{le="0.5"} 1\n');
    expect(metrics).toContain('pipeline_request_duration_seconds_bucket{le="2"} 2\n');
    expect(metrics).toContain('pipeline_request_duration_seconds_bucket{le="+Inf"} 3\n');
    expect(metrics).toContain('pipeline_request_duration_seconds_sum 7.75\n');
    expect(metrics).toContain('pipeline_request_duration_seconds_count 3\n');
  });

  it('reports connection and session metrics updated at runtime', async () => {
    server.updateMetrics('connection', 'guild-1', 3);
    server.updateMetrics('session', 'guild-1', 2);
    const metrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metrics).toContain('discord_voice_connect_total{guild_id="guild-1",status="success"} 3');
    expect(metrics).toContain('pipeline_active_sessions{guild_id="guild-1"} 2');
  });

  it('returns a real 404 for an unknown route', async () => {
    const response = await fetch(`${baseUrl}/missing`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not found' });
  });

  it('closes the listening socket and can start again', async () => {
    await Promise.all([server.stop(), server.stop()]);
    expect(server.listeningPort).toBeUndefined();
    await expect(fetch(`${baseUrl}/live`, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    await server.start();
    const response = await fetch(`http://127.0.0.1:${server.listeningPort}/live`);
    expect(response.status).toBe(200);
    await response.text();
  });

  it('rejects listen errors without leaving a listener open', async () => {
    const conflictingServer = new VoiceServer(server.listeningPort, '127.0.0.1');
    try {
      await expect(conflictingServer.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(conflictingServer.listeningPort).toBeUndefined();
    } finally {
      await conflictingServer.stop();
    }
  });
});

describe('MetricsCache', () => {
  let cache: MetricsCache;

  beforeEach(() => {
    vi.useFakeTimers();
    cache = new MetricsCache();
  });

  afterEach(() => {
    cache.stop();
    vi.useRealTimers();
  });

  it('aggregates repeated measurements and purges them after the rolling window', () => {
    cache.addMetric('guild-1', 2);
    cache.addMetric('guild-1', 6);
    expect(cache.getMetric('guild-1')).toBe(4);
    expect(cache.getAllMetrics().get('guild-1')).toEqual({ value: 4, count: 2 });
    vi.advanceTimersByTime(6 * 60 * 1000);
    expect(cache.size()).toBe(0);
    expect(cache.getMetric('guild-1')).toBeNull();
  });

  it('evicts the oldest key at capacity and permits clearing the cache', () => {
    cache.addMetric('old-guild', 1);
    vi.advanceTimersByTime(1);
    for (let index = 0; index < 1000; index++) {
      cache.addMetric(`guild-${index}`, index);
    }
    expect(cache.size()).toBe(1000);
    expect(cache.getMetric('old-guild')).toBeNull();
    expect(cache.getMetric('guild-999')).toBe(999);
    cache.clear();
    expect(cache.getAllMetrics().size).toBe(0);
  });
});
