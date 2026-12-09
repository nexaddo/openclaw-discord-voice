import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import type { DiscordPlugin } from '../plugins/discord-plugin/src/index.js';

// Fix 2e: Type definitions to replace `any`
interface HealthCheckResult {
  status: 'healthy' | 'degraded' | 'unhealthy';
  timestamp: string;
  uptime_seconds: number;
  checks: {
    database: 'ok' | 'error' | 'unknown';
    discord_api: 'ok' | 'error' | 'unknown';
    discord_bot: 'connected' | 'disconnected';
    memory_usage_percent: number;
    cpu_usage_percent: number;
  };
}

interface MetricsEntry {
  sum: number;
  count: number;
  timestamp: number;
}

interface MetricsData {
  discord_voice_connect_total: Map<string, MetricsEntry>;
  pipeline_active_sessions: Map<string, MetricsEntry>;
  pipeline_request_duration_seconds: Map<string, MetricsEntry>;
  lastCleanup: number;
}

/**
 * Fix 1c: Memory Leak Prevention
 * Time-windowed metrics cache with automatic cleanup
 * - 5-minute rolling window for metric data
 * - Aggregate by endpoint+method (not per-request)
 * - Maximum 1000 entries per metric type
 * - Cleanup every 60 seconds
 */
class MetricsCache {
  private readonly WINDOW_SIZE_MS = 5 * 60 * 1000; // 5 minutes
  private readonly CLEANUP_INTERVAL_MS = 60 * 1000; // 1 minute
  private readonly MAX_ENTRIES = 1000;
  private cache: Map<string, MetricsEntry>;
  private cleanupTimer?: NodeJS.Timeout;

  constructor() {
    this.cache = new Map();
    this.start();
  }

  addMetric(key: string, value: number): void {
    const now = Date.now();

    if (this.cache.has(key)) {
      const entry = this.cache.get(key)!;
      // Aggregate: track sum and count for proper averaging
      entry.sum += value;
      entry.count++;
      entry.timestamp = now;
    } else {
      this.cache.set(key, { sum: value, count: 1, timestamp: now });
    }

    // Enforce max entries
    if (this.cache.size > this.MAX_ENTRIES) {
      this.evictOldest();
    }
  }

  getMetric(key: string): number | null {
    const entry = this.cache.get(key);
    if (!entry) return null;

    const age = Date.now() - entry.timestamp;
    if (age > this.WINDOW_SIZE_MS) {
      this.cache.delete(key);
      return null;
    }

    return entry.sum / entry.count;
  }

  getAllMetrics(): Map<string, { value: number; count: number }> {
    const result = new Map<string, { value: number; count: number }>();
    const now = Date.now();

    for (const [key, entry] of this.cache.entries()) {
      const age = now - entry.timestamp;
      if (age <= this.WINDOW_SIZE_MS) {
        result.set(key, { value: entry.sum / entry.count, count: entry.count });
      }
    }

    return result;
  }

  private cleanup(): void {
    const now = Date.now();
    let removed = 0;

    for (const [key, entry] of this.cache.entries()) {
      const age = now - entry.timestamp;
      if (age > this.WINDOW_SIZE_MS) {
        this.cache.delete(key);
        removed++;
      }
    }

    if (removed > 0) {
      console.log(`[Metrics] Cleaned up ${removed} old entries (${this.cache.size} remaining)`);
    }
  }

  private evictOldest(): void {
    let oldest: { key: string; timestamp: number } | null = null;

    for (const [key, entry] of this.cache.entries()) {
      if (!oldest || entry.timestamp < oldest.timestamp) {
        oldest = { key, timestamp: entry.timestamp };
      }
    }

    if (oldest) {
      this.cache.delete(oldest.key);
    }
  }

  start(): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, this.CLEANUP_INTERVAL_MS);

    if (this.cleanupTimer.unref) {
      this.cleanupTimer.unref();
    }
  }

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
  }
}

const durationBuckets = [0.5, 1, 2, 5];

function sendJson(response: ServerResponse, status: number, data: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
}

class VoiceServer {
  private readonly server = createServer((request, response) => this.handleRequest(request, response));
  private startTime = Date.now();
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private readonly connections = new MetricsCache();
  private readonly sessions = new MetricsCache();
  private readonly durationCounts = durationBuckets.map(() => 0);
  private durationCount = 0;
  private durationSum = 0;
  private discordPlugin: DiscordPlugin | null = null;
  private readonly port: number;
  private readonly host: string;

  constructor(port = 3000, host = '0.0.0.0') {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('Port must be an integer between 0 and 65535');
    }
    this.port = port;
    this.host = host;
  }

  get listeningPort(): number | undefined {
    const address = this.server.address();
    return address && typeof address === 'object' ? address.port : undefined;
  }

  private handleRequest(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(`http://localhost${request.url?.startsWith('/') ? request.url : '/'}`);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 404, { error: 'Not found' });
      return;
    }
    switch (url.pathname) {
      case '/health': {
        const health = this.getHealthStatus();
        const status = health.status === 'unhealthy' ? 503 : 200;
        if (url.searchParams.get('detail') === '0') {
          response
            .writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
            .end(health.status === 'unhealthy' ? 'Unhealthy' : 'OK');
        } else {
          sendJson(response, status, health);
        }
        break;
      }
      case '/metrics':
        response
          .writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
          .end(this.formatMetrics());
        break;
      case '/ready': {
        const ready = this.discordPlugin !== null;
        sendJson(response, ready ? 200 : 503, { ready, timestamp: new Date().toISOString() });
        break;
      }
      case '/live':
        sendJson(response, 200, { alive: true, timestamp: new Date().toISOString() });
        break;
      default:
        sendJson(response, 404, { error: 'Not found' });
    }
  }

  /**
   * Get current health status
   */
  private getHealthStatus(): HealthCheckResult {
    const uptime = Math.floor((Date.now() - this.startTime) / 1000);
    const memUsage = process.memoryUsage();
    const memoryLimit = process.constrainedMemory() || os.totalmem();
    const memPercent = (memUsage.rss / memoryLimit) * 100;

    // Simulate CPU usage (in production, use os.cpus() with sampling)
    const cpuPercent = this.estimateCpuUsage();

    // Determine status based on checks
    let status: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';

    if (memPercent >= 95) {
      status = 'unhealthy';
    } else if (memPercent > 80 || cpuPercent > 70) {
      status = 'degraded';
    }

    // In production, add real database and Discord API checks
    const isDiscordConnected = !!this.discordPlugin;

    return {
      status,
      timestamp: new Date().toISOString(),
      uptime_seconds: uptime,
      checks: {
        database: 'unknown',
        discord_api: 'unknown',
        discord_bot: isDiscordConnected ? 'connected' : 'disconnected',
        memory_usage_percent: Math.round(memPercent * 100) / 100,
        cpu_usage_percent: cpuPercent,
      },
    };
  }

  /**
   * Estimate CPU usage (simplified)
   */
  private estimateCpuUsage(): number {
    const cpus = os.cpus();
    const avgLoad = os.loadavg()[0];
    const cpuCount = Math.max(cpus.length, 1);
    return Math.min((avgLoad / cpuCount) * 100, 100);
  }

  /**
   * Format metrics in Prometheus format
   * Uses aggregated metrics from time-windowed cache
   */
  private formatMetrics(): string {
    let output = '';

    // Discord voice connections counter
    output += '# HELP discord_voice_connect_total Discord voice connections\n';
    output += '# TYPE discord_voice_connect_total counter\n';

    const connectionMetrics = this.connections.getAllMetrics();
    if (connectionMetrics.size === 0) {
      output += 'discord_voice_connect_total{guild_id="default",status="success"} 0\n';
    } else {
      connectionMetrics.forEach((entry, key) => {
        output += `discord_voice_connect_total{guild_id="${key}",status="success"} ${Math.round(entry.value)}\n`;
      });
    }

    output += '\n';

    // Active pipeline sessions gauge
    output += '# HELP pipeline_active_sessions Active voice sessions\n';
    output += '# TYPE pipeline_active_sessions gauge\n';

    const sessionMetrics = this.sessions.getAllMetrics();
    if (sessionMetrics.size === 0) {
      output += 'pipeline_active_sessions{guild_id="default"} 0\n';
    } else {
      sessionMetrics.forEach((entry, key) => {
        output += `pipeline_active_sessions{guild_id="${key}"} ${Math.round(entry.value)}\n`;
      });
    }

    output += '\n';

    // Request duration histogram
    output += '# HELP pipeline_request_duration_seconds Request latency\n';
    output += '# TYPE pipeline_request_duration_seconds histogram\n';

    durationBuckets.forEach((limit, index) => {
      output += `pipeline_request_duration_seconds_bucket{le="${limit}"} ${this.durationCounts[index]}\n`;
    });
    output += `pipeline_request_duration_seconds_bucket{le="+Inf"} ${this.durationCount}\n`;
    output += `pipeline_request_duration_seconds_sum ${this.durationSum}\n`;
    output += `pipeline_request_duration_seconds_count ${this.durationCount}\n\n`;

    // Process metrics
    const memUsage = process.memoryUsage();
    output += '# HELP process_resident_memory_bytes Process resident memory in bytes\n';
    output += '# TYPE process_resident_memory_bytes gauge\n';
    output += `process_resident_memory_bytes ${memUsage.rss}\n`;

    output += '\n# HELP process_heap_alloc_bytes Allocated heap memory in bytes\n';
    output += '# TYPE process_heap_alloc_bytes gauge\n';
    output += `process_heap_alloc_bytes ${memUsage.heapUsed}\n`;

    return output;
  }

  /**
   * Update metrics
   * Aggregates metrics by endpoint+method to prevent memory leaks
   */
  updateMetrics(type: 'connection' | 'session' | 'duration', guildId: string, value: number | string): void {
    // Fix 2e: Type value parameter - convert to number if needed
    const numValue = typeof value === 'string' ? Number(value) : value;
    if (!Number.isFinite(numValue) || numValue < 0 || (typeof value === 'string' && value.trim() === '')) return;

    switch (type) {
      case 'connection':
        this.connections.addMetric(guildId, numValue);
        break;
      case 'session':
        this.sessions.addMetric(guildId, numValue);
        break;
      case 'duration':
        this.durationCount++;
        this.durationSum += numValue;
        durationBuckets.forEach((limit, index) => {
          if (numValue <= limit) this.durationCounts[index]++;
        });
        break;
      default:
        break;
    }
  }

  /**
   * Start the server
   */
  async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    if (this.server.listening) return undefined;

    this.starting = new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        this.startTime = Date.now();
        this.connections.start();
        this.sessions.start();
        resolve();
      });
    }).finally(() => {
      this.starting = undefined;
    });

    return this.starting;
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;

    this.stopping = (async () => {
      await this.starting?.catch(() => undefined);
      this.connections.stop();
      this.sessions.stop();
      if (this.server.listening) {
        await new Promise<void>((resolve, reject) => {
          this.server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    })().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  /**
   * Set Discord plugin reference
   * Fix 2e: Type plugin parameter with DiscordPlugin type
   */
  setDiscordPlugin(plugin: DiscordPlugin | null): void {
    this.discordPlugin = plugin;
  }
}

export { VoiceServer, HealthCheckResult, MetricsData, MetricsEntry, MetricsCache };
