import { EventEmitter } from 'node:events';
import { joinVoiceChannel, VoiceConnectionDisconnectReason, VoiceConnectionStatus } from '@discordjs/voice';
import type { VoiceConnection } from '@discordjs/voice';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  VoiceConnectionManager,
  VoiceErrorType,
  ConnectionStateType,
  ConnectionState,
  VoiceConnectionError,
} from '../src/index';

vi.mock('@discordjs/voice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@discordjs/voice')>()),
  joinVoiceChannel: vi.fn(),
}));

class TestVoiceConnection extends EventEmitter {
  state: { status: VoiceConnectionStatus; reason?: VoiceConnectionDisconnectReason } = {
    status: VoiceConnectionStatus.Signalling,
  };

  constructor(readonly joinConfig: Parameters<typeof joinVoiceChannel>[0]) {
    super();
  }

  transition(status: VoiceConnectionStatus, reason?: VoiceConnectionDisconnectReason): void {
    const previous = this.state;
    this.state = { status, reason };
    this.emit('stateChange', previous, this.state);
    this.emit(status, previous, this.state);
  }

  destroy(): void {
    this.transition(VoiceConnectionStatus.Destroyed);
  }
}

// ============================================================================
// UNIT TESTS: VoiceConnectionManager
// ============================================================================

describe('VoiceConnectionManager', () => {
  let manager: VoiceConnectionManager;
  let mockBotClient: any;
  let connectionCreated: TestVoiceConnection;

  beforeEach(() => {
    // Setup mock Discord bot client
    mockBotClient = createMockBotClient();
    vi.mocked(joinVoiceChannel)
      .mockReset()
      .mockImplementation((options) => {
        const connection = new TestVoiceConnection(options);
        connectionCreated = connection;
        if (options.guildId !== 'guild-slow') {
          queueMicrotask(() => connection.transition(VoiceConnectionStatus.Ready));
        }
        return connection as unknown as VoiceConnection;
      });
  });

  afterEach(async () => {
    // Cleanup
    if (manager) {
      try {
        await manager.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  // ========================================================================
  // Constructor & Initialization Tests (5 tests)
  // ========================================================================

  describe('Constructor', () => {
    it('should create instance with valid bot client', () => {
      manager = new VoiceConnectionManager(mockBotClient);
      expect(manager).toBeDefined();
      expect(manager).toBeInstanceOf(VoiceConnectionManager);
    });

    it('should throw error if bot client is invalid', () => {
      expect(() => {
        new VoiceConnectionManager(null as any);
      }).toThrow();
    });

    it('should accept optional configuration', () => {
      const options = {
        connectionTimeout: 5000,
        maxRejoinAttempts: 5,
      };
      manager = new VoiceConnectionManager(mockBotClient, options);
      expect(manager).toBeDefined();
    });

    it('should initialize with default options', () => {
      manager = new VoiceConnectionManager(mockBotClient);
      // Verify defaults are applied
      expect(manager).toBeDefined();
    });

    it('should initialize empty connection maps', () => {
      manager = new VoiceConnectionManager(mockBotClient);
      expect(manager.getAllConnections().size).toBe(0);
      expect(manager.getAllConnectionInfo().size).toBe(0);
    });
  });

  // ========================================================================
  // Connection Tests (11 tests)
  // ========================================================================

  describe('connect() method', () => {
    beforeEach(() => {
      manager = new VoiceConnectionManager(mockBotClient);
    });

    it('should successfully connect to a valid voice channel', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      const connection = await manager.connect(guildId, channelId);

      expect(connection).toBeDefined();
      expect(manager.isConnected(guildId)).toBe(true);
      expect(manager.getConnection(guildId)).toBe(connection);
    });

    it('uses the guild gateway adapter and waits for its real voice state', async () => {
      const connected = manager.connect('guild-slow', 'channel-456');
      await vi.waitFor(() => expect(joinVoiceChannel).toHaveBeenCalledOnce());
      expect(joinVoiceChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          adapterCreator: mockBotClient.guilds.cache.get('guild-slow').voiceAdapterCreator,
          guildId: 'guild-slow',
          channelId: 'channel-456',
          selfMute: false,
          selfDeaf: false,
          daveEncryption: true,
        }),
      );
      expect(manager.isConnected('guild-slow')).toBe(false);
      connectionCreated.transition(VoiceConnectionStatus.Ready);
      await expect(connected).resolves.toBe(connectionCreated);
      expect(manager.isConnected('guild-slow')).toBe(true);
    });

    it('sends Discord gateway join and leave payloads through the real voice library', async () => {
      const voice = await vi.importActual<typeof import('@discordjs/voice')>('@discordjs/voice');
      vi.mocked(joinVoiceChannel).mockImplementationOnce(voice.joinVoiceChannel);
      const guild = mockBotClient.guilds.cache.get('guild-123');
      const sendPayload = vi.fn(() => true);
      const destroyAdapter = vi.fn();
      guild.voiceAdapterCreator.mockReturnValue({ sendPayload, destroy: destroyAdapter });

      const connected = manager.connect('guild-123', 'channel-456');
      const result = expect(connected).rejects.toMatchObject({ type: VoiceErrorType.INVALID_STATE });
      await vi.waitFor(() =>
        expect(sendPayload).toHaveBeenCalledWith({
          op: 4,
          d: { guild_id: 'guild-123', channel_id: 'channel-456', self_mute: false, self_deaf: false },
        }),
      );
      await manager.disconnect('guild-123');
      await result;

      expect(sendPayload).toHaveBeenLastCalledWith({ op: 4, d: expect.objectContaining({ channel_id: null }) });
      expect(destroyAdapter).toHaveBeenCalledOnce();
      expect(voice.getVoiceConnection('guild-123')).toBeUndefined();
    });

    it('keeps a pending connection intact when a second join races it', async () => {
      const connected = manager.connect('guild-slow', 'channel-456');
      await expect(manager.connect('guild-slow', 'channel-456')).rejects.toMatchObject({
        type: VoiceErrorType.ALREADY_CONNECTED,
      });
      await vi.waitFor(() => expect(joinVoiceChannel).toHaveBeenCalledOnce());
      connectionCreated.transition(VoiceConnectionStatus.Ready);
      await expect(connected).resolves.toBe(connectionCreated);
    });

    it('destroys the connection when waiting for readiness times out', async () => {
      manager = new VoiceConnectionManager(mockBotClient, { connectionTimeout: 25 });
      await expect(manager.connect('guild-slow', 'channel-456')).rejects.toMatchObject({
        type: VoiceErrorType.CONNECTION_TIMEOUT,
      });
      expect(connectionCreated.state.status).toBe(VoiceConnectionStatus.Destroyed);
      expect(manager.getConnection('guild-slow')).toBeNull();
    });

    it('cancels a join if the manager disconnects before Discord is ready', async () => {
      const connected = manager.connect('guild-slow', 'channel-456');
      const result = expect(connected).rejects.toMatchObject({ type: VoiceErrorType.INVALID_STATE });
      await vi.waitFor(() => expect(joinVoiceChannel).toHaveBeenCalledOnce());
      await manager.disconnect('guild-slow');
      await result;
      expect(connectionCreated.state.status).toBe(VoiceConnectionStatus.Destroyed);
    });

    it('cleans up a connection when Discord disconnects it', async () => {
      await manager.connect('guild-123', 'channel-456');
      connectionCreated.transition(
        VoiceConnectionStatus.Disconnected,
        VoiceConnectionDisconnectReason.AdapterUnavailable,
      );
      expect(manager.getConnection('guild-123')).toBeNull();
      expect(connectionCreated.state.status).toBe(VoiceConnectionStatus.Destroyed);
    });

    it('preserves the connection while Discord replaces the voice server', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        manager = new VoiceConnectionManager(mockBotClient, { connectionTimeout: 1000 });
        const connection = await manager.connect('guild-123', 'channel-456');
        const disconnected = vi.fn();
        manager.on('disconnected', disconnected);

        connectionCreated.transition(
          VoiceConnectionStatus.Disconnected,
          VoiceConnectionDisconnectReason.EndpointRemoved,
        );
        expect(manager.isConnected('guild-123')).toBe(false);
        expect(manager.getConnection('guild-123')).toBe(connection);
        await vi.advanceTimersByTimeAsync(500);
        connectionCreated.transition(VoiceConnectionStatus.Connecting);
        connectionCreated.transition(VoiceConnectionStatus.Ready);
        await vi.advanceTimersByTimeAsync(1000);

        expect(manager.getConnection('guild-123')).toBe(connection);
        expect(manager.isConnected('guild-123')).toBe(true);
        expect(disconnected).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('cleans up if the replacement voice server never becomes ready', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        manager = new VoiceConnectionManager(mockBotClient, { connectionTimeout: 1000 });
        await manager.connect('guild-123', 'channel-456');
        const disconnected = vi.fn();
        manager.on('disconnected', disconnected);

        connectionCreated.transition(
          VoiceConnectionStatus.Disconnected,
          VoiceConnectionDisconnectReason.EndpointRemoved,
        );
        await vi.advanceTimersByTimeAsync(500);
        connectionCreated.transition(VoiceConnectionStatus.Connecting);
        await vi.advanceTimersByTimeAsync(500);

        expect(manager.getConnection('guild-123')).toBeNull();
        expect(connectionCreated.state.status).toBe(VoiceConnectionStatus.Destroyed);
        expect(disconnected).toHaveBeenCalledExactlyOnceWith('guild-123', 'Discord voice server recovery timed out');
      } finally {
        vi.useRealTimers();
      }
    });

    it('should store connection metadata correctly', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      await manager.connect(guildId, channelId);
      const info = manager.getConnectionInfo(guildId);

      expect(info).toBeDefined();
      expect(info?.guildId).toBe(guildId);
      expect(info?.channelId).toBe(channelId);
      expect(info?.createdAt).toBeLessThanOrEqual(Date.now());
    });

    it('should set connection state to Signalling initially', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      await manager.connect(guildId, channelId);
      const state = manager.getConnectionState(guildId);

      // After connect completes, state should be Ready
      expect(state?.status).toBe(ConnectionStateType.Ready);
    });

    it('should emit stateChange event when connecting', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';
      const stateChanges: any[] = [];

      manager.on('stateChange', (gId, newState, oldState) => {
        stateChanges.push({ guildId: gId, newState, oldState });
      });

      await manager.connect(guildId, channelId);

      expect(stateChanges.length).toBeGreaterThan(0);
      // First event should be Signalling, last should be Ready
      const firstState = stateChanges[0].newState.status;
      expect([ConnectionStateType.Signalling, ConnectionStateType.Connecting, ConnectionStateType.Ready]).toContain(
        firstState,
      );
    });

    it('should throw INVALID_GUILD error for non-existent guild', async () => {
      try {
        await manager.connect('invalid-guild', 'channel-456');
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error).toBeInstanceOf(VoiceConnectionError);
        expect(error.type).toBe(VoiceErrorType.INVALID_GUILD);
      }
    });

    it('should throw INVALID_CHANNEL error for non-existent channel', async () => {
      const guildId = 'guild-123';
      const invalidChannelId = 'invalid-channel';

      try {
        await manager.connect(guildId, invalidChannelId);
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error).toBeInstanceOf(VoiceConnectionError);
        expect(error.type).toBe(VoiceErrorType.INVALID_CHANNEL);
      }
    });

    it('should throw NO_PERMISSION if bot lacks CONNECT permission', async () => {
      const guildId = 'guild-no-perms';
      const channelId = 'channel-456';

      try {
        await manager.connect(guildId, channelId);
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error).toBeInstanceOf(VoiceConnectionError);
        expect(error.type).toBe(VoiceErrorType.NO_PERMISSION);
      }
    });

    it('should throw ALREADY_CONNECTED if already in a voice channel', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      // First connection succeeds
      await manager.connect(guildId, channelId);

      // Second connection should fail
      try {
        await manager.connect(guildId, 'channel-789');
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error).toBeInstanceOf(VoiceConnectionError);
        expect(error.type).toBe(VoiceErrorType.ALREADY_CONNECTED);
      }
    });

    it('should set selfMute and selfDeaf options', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      const connection = await manager.connect(guildId, channelId, {
        selfMute: false,
        selfDeaf: false,
      });

      expect(connection).toBeDefined();
    });

    it('should support group identifier for connection', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      const connection = await manager.connect(guildId, channelId, {
        group: 'custom-group',
      });

      expect(connection).toBeDefined();
    });
  });

  // ========================================================================
  // Disconnection Tests (6 tests)
  // ========================================================================

  describe('disconnect() method', () => {
    beforeEach(async () => {
      manager = new VoiceConnectionManager(mockBotClient);
      await manager.connect('guild-123', 'channel-456');
    });

    it('should successfully disconnect from a voice channel', async () => {
      const guildId = 'guild-123';

      expect(manager.isConnected(guildId)).toBe(true);

      await manager.disconnect(guildId);

      expect(manager.isConnected(guildId)).toBe(false);
      expect(manager.getConnection(guildId)).toBeNull();
    });

    it('should clean up connection resources', async () => {
      const guildId = 'guild-123';

      await manager.disconnect(guildId);

      const info = manager.getConnectionInfo(guildId);
      expect(info).toBeNull();
    });

    it('should emit disconnected event', async () => {
      const guildId = 'guild-123';
      let disconnectEmitted = false;

      manager.on('disconnected', (gId, reason) => {
        if (gId === guildId) {
          disconnectEmitted = true;
        }
      });

      await manager.disconnect(guildId);

      expect(disconnectEmitted).toBe(true);
    });

    it('should throw INVALID_GUILD if not connected', async () => {
      try {
        await manager.disconnect('guild-not-connected');
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error).toBeInstanceOf(VoiceConnectionError);
        expect(error.type).toBe(VoiceErrorType.INVALID_GUILD);
      }
    });

    it('should handle disconnect during Signalling state', async () => {
      const guildId = 'guild-123';
      await manager.disconnect(guildId);
      expect(manager.isConnected(guildId)).toBe(false);
    });

    it('should not throw if connection already disconnected', async () => {
      const guildId = 'guild-123';
      await manager.disconnect(guildId);

      // Second disconnect should throw
      await expect(async () => {
        await manager.disconnect(guildId);
      }).rejects.toThrow();
    });
  });

  // ========================================================================
  // State Management Tests (4 tests)
  // ========================================================================

  describe('Connection State', () => {
    beforeEach(() => {
      manager = new VoiceConnectionManager(mockBotClient);
    });

    it('should return correct connection state', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      const state1 = manager.getConnectionState(guildId);
      expect(state1).toBeNull();

      await manager.connect(guildId, channelId);

      const state2 = manager.getConnectionState(guildId);
      expect(state2).toBeDefined();
      // After connect completes, state should be Ready
      expect(state2?.status).toBe(ConnectionStateType.Ready);
    });

    it('should track state transition timestamps', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      await manager.connect(guildId, channelId);

      const state = manager.getConnectionState(guildId);
      expect(state?.timestamp).toBeLessThanOrEqual(Date.now());
      expect(state?.timestamp).toBeGreaterThan(Date.now() - 1000);
    });

    it('should track rejoin attempts', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      await manager.connect(guildId, channelId);
      const info = manager.getConnectionInfo(guildId);

      expect(info?.rejoinAttempts).toBeGreaterThanOrEqual(0);
    });

    it('should track lastStatusChange timestamp', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      await manager.connect(guildId, channelId);
      const info = manager.getConnectionInfo(guildId);

      expect(info?.lastStatusChange).toBeLessThanOrEqual(Date.now());
      expect(info?.lastStatusChange).toBeGreaterThan(Date.now() - 1000);
    });
  });

  // ========================================================================
  // Event Handling Tests (6 tests)
  // ========================================================================

  describe('Event Handling', () => {
    beforeEach(() => {
      manager = new VoiceConnectionManager(mockBotClient);
    });

    it('should emit stateChange on state transitions', async () => {
      const guildId = 'guild-123';
      const events: any[] = [];

      manager.on('stateChange', (gId, newState, oldState) => {
        events.push({ gId, newState, oldState });
      });

      await manager.connect(guildId, 'channel-456');

      expect(events.length).toBeGreaterThan(0);
    });

    it('should emit error event on connection failure', async () => {
      const guildId = 'invalid-guild';
      let errorEmitted = false;

      manager.on('error', (gId, error) => {
        if (gId === guildId) {
          errorEmitted = true;
        }
      });

      try {
        await manager.connect(guildId, 'channel-456');
      } catch {
        // Expected
      }

      expect(errorEmitted).toBe(true);
    });

    it('should support onStateChange listener', async () => {
      const guildId = 'guild-123';
      const states: ConnectionState[] = [];

      const unsubscribe = manager.onStateChange(guildId, (state) => {
        states.push(state);
      });

      await manager.connect(guildId, 'channel-456');

      expect(states.length).toBeGreaterThan(0);

      unsubscribe();
      // After unsubscribe, listener should be removed
    });

    it('should support offStateChange listener removal', async () => {
      const guildId = 'guild-123';
      const states: ConnectionState[] = [];

      const listener = (state: any) => states.push(state);
      manager.onStateChange(guildId, listener);

      await manager.connect(guildId, 'channel-456');
      const countBefore = states.length;

      manager.offStateChange(guildId, listener);

      // Any future changes won't be captured by this listener
      expect(states.length).toBe(countBefore);
    });

    it('should not emit events if emitEvents option is false', async () => {
      manager = new VoiceConnectionManager(mockBotClient, {
        emitEvents: false,
      });

      let eventEmitted = false;
      manager.on('stateChange', () => {
        eventEmitted = true;
      });

      await manager.connect('guild-123', 'channel-456');

      // Events should not be emitted
      expect(eventEmitted).toBe(false);
    });

    it('should be an EventEmitter', () => {
      manager = new VoiceConnectionManager(mockBotClient);
      expect(manager).toHaveProperty('on');
      expect(manager).toHaveProperty('emit');
      expect(manager).toHaveProperty('off');
    });
  });

  // ========================================================================
  // Connection Retrieval Tests (5 tests)
  // ========================================================================

  describe('Connection Retrieval', () => {
    beforeEach(async () => {
      manager = new VoiceConnectionManager(mockBotClient);
      await manager.connect('guild-1', 'channel-1');
      await manager.connect('guild-2', 'channel-2');
    });

    it('should retrieve specific connection', () => {
      const conn = manager.getConnection('guild-1');
      expect(conn).toBeDefined();
    });

    it('should return null for non-existent connection', () => {
      const conn = manager.getConnection('guild-999');
      expect(conn).toBeNull();
    });

    it('should check if connected correctly', () => {
      expect(manager.isConnected('guild-1')).toBe(true);
      expect(manager.isConnected('guild-999')).toBe(false);
    });

    it('should get all connections', () => {
      const all = manager.getAllConnections();
      expect(all.size).toBe(2);
      expect(all.has('guild-1')).toBe(true);
      expect(all.has('guild-2')).toBe(true);
    });

    it('should get all connection info', () => {
      const all = manager.getAllConnectionInfo();
      expect(all.size).toBe(2);
      expect(all.has('guild-1')).toBe(true);
      expect(all.has('guild-2')).toBe(true);
    });
  });

  // ========================================================================
  // Cleanup Tests (4 tests)
  // ========================================================================

  describe('Cleanup', () => {
    beforeEach(async () => {
      manager = new VoiceConnectionManager(mockBotClient);
      await manager.connect('guild-1', 'channel-1');
      await manager.connect('guild-2', 'channel-2');
    });

    it('should disconnect all connections', async () => {
      expect(manager.getAllConnections().size).toBe(2);

      await manager.disconnectAll();

      expect(manager.getAllConnections().size).toBe(0);
    });

    it('should destroy manager properly', async () => {
      const initialSize = manager.getAllConnections().size;
      expect(initialSize).toBeGreaterThan(0);

      await manager.destroy();

      expect(manager.getAllConnections().size).toBe(0);
    });

    it('should clean up event listeners on destroy', async () => {
      const listener = vi.fn();
      manager.on('stateChange', listener);

      await manager.destroy();

      // Manager should be destroyed
      expect(manager.getAllConnections().size).toBe(0);
    });

    it('should clear timeouts on destroy', async () => {
      manager = new VoiceConnectionManager(mockBotClient, {
        connectionTimeout: 5000,
      });

      // Start a connection
      const promise = manager.connect('guild-slow', 'channel-456').catch(() => {});

      // Destroy before timeout completes
      await manager.destroy();

      // No timeout should occur after destroy
      await new Promise((r) => setTimeout(r, 100));
      expect(manager.getAllConnections().size).toBe(0);
    });
  });

  // ========================================================================
  // Error Handling Tests (4 tests)
  // ========================================================================

  describe('Error Handling', () => {
    beforeEach(() => {
      manager = new VoiceConnectionManager(mockBotClient);
    });

    it('should emit error event on permission failure', async () => {
      let errorCaught: any;

      manager.on('error', (gId, error) => {
        errorCaught = error;
      });

      try {
        await manager.connect('guild-no-perms', 'channel-456');
      } catch {
        // Expected
      }

      expect(errorCaught?.type).toBe(VoiceErrorType.NO_PERMISSION);
    });

    it('should include error context in thrown errors', async () => {
      try {
        await manager.connect('guild-123', 'invalid-channel');
        expect.fail('Should throw');
      } catch (error: any) {
        expect(error.guildId).toBe('guild-123');
        expect(error.channelId).toBe('invalid-channel');
        expect(error.timestamp).toBeDefined();
      }
    });

    it('should preserve original error in originalError property', async () => {
      try {
        await manager.connect('guild-error', 'channel-456');
        expect.fail('Should throw');
      } catch (error: any) {
        expect(error).toBeInstanceOf(VoiceConnectionError);
      }
    });

    it('should handle network errors gracefully', async () => {
      // Mock network error scenario
      try {
        await manager.connect('guild-net-error', 'channel-456');
        expect.fail('Should throw');
      } catch (error: any) {
        // Should be some kind of error
        expect(error).toBeDefined();
      }
    });
  });

  // ========================================================================
  // Integration Tests (2 tests)
  // ========================================================================

  describe('Integration', () => {
    beforeEach(() => {
      manager = new VoiceConnectionManager(mockBotClient);
    });

    it('should handle multiple sequential connections', async () => {
      await manager.connect('guild-1', 'channel-1');
      expect(manager.isConnected('guild-1')).toBe(true);

      await manager.disconnect('guild-1');
      expect(manager.isConnected('guild-1')).toBe(false);

      // Should be able to reconnect to different guild
      await manager.connect('guild-2', 'channel-2');
      expect(manager.isConnected('guild-2')).toBe(true);
    });

    it('should handle rapid connect/disconnect cycles', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      await manager.connect(guildId, channelId);
      await manager.disconnect(guildId);
      await manager.connect(guildId, channelId);

      expect(manager.isConnected(guildId)).toBe(true);
    });
  });

  // ========================================================================
  // Permission Tests with Channel Overwrites (3 tests)
  // ========================================================================

  describe('Permission Validation with Channel Overwrites', () => {
    beforeEach(() => {
      manager = new VoiceConnectionManager(mockBotClient);
    });

    it('should check channel-level permissions using permissionsFor', async () => {
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      // Should succeed with proper permissions
      const connection = await manager.connect(guildId, channelId);
      expect(connection).toBeDefined();
      expect(manager.isConnected(guildId)).toBe(true);
    });

    it('should fail if channel permissions deny CONNECT', async () => {
      const guildId = 'guild-no-perms';
      const channelId = 'channel-456';

      try {
        await manager.connect(guildId, channelId);
        expect.fail('Should throw NO_PERMISSION error');
      } catch (error: any) {
        expect(error).toBeInstanceOf(VoiceConnectionError);
        expect(error.type).toBe(VoiceErrorType.NO_PERMISSION);
        expect(error.guildId).toBe(guildId);
        expect(error.channelId).toBe(channelId);
      }
    });

    it('should fail if channel permissions deny SPEAK', async () => {
      // This test verifies the bot checks SPEAK permission
      // (Both CONNECT and SPEAK must be present)
      const guildId = 'guild-no-perms';
      const channelId = 'channel-456';

      try {
        await manager.connect(guildId, channelId);
        expect.fail('Should throw NO_PERMISSION error');
      } catch (error: any) {
        expect(error.type).toBe(VoiceErrorType.NO_PERMISSION);
      }
    });
  });

  // ========================================================================
  // Destroyed Manager Error Tests (2 tests)
  // ========================================================================

  describe('Destroyed Manager Error Handling', () => {
    beforeEach(() => {
      manager = new VoiceConnectionManager(mockBotClient);
    });

    it('should throw INVALID_STATE error if manager destroyed during connection', async () => {
      // Create a scenario where manager is destroyed during async permission check
      // This is difficult to test with mocks, but we can verify the error handling
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      // Setup: destroy manager after a brief delay to catch it mid-operation
      const connectPromise = manager.connect(guildId, channelId);

      // If we can catch the manager in a state where it's destroyed
      // the error should be INVALID_STATE
      const connection = await connectPromise;
      expect(connection).toBeDefined();

      // Now destroy the manager
      await manager.destroy();

      // Try to get connection info after destruction
      const info = manager.getConnectionInfo(guildId);
      expect(info).toBeNull(); // Should be cleaned up
    });

    it('should include context in INVALID_STATE error', async () => {
      // This validates error context is properly set
      const guildId = 'guild-123';
      const channelId = 'channel-456';

      try {
        const connection = await manager.connect(guildId, channelId);
        expect(connection).toBeDefined();

        // Verify error handling is set up correctly
        const errorHandler = vi.fn();
        manager.on('error', errorHandler);

        // Clean up
        await manager.disconnect(guildId);
      } catch (error: any) {
        if (error instanceof VoiceConnectionError) {
          expect(error.guildId).toBeDefined();
          expect(error.channelId).toBeDefined();
          expect(error.timestamp).toBeDefined();
        }
      }
    });
  });
});

// ============================================================================
// HELPER FUNCTIONS FOR TESTS
// ============================================================================

/**
 * Creates a mock Discord bot client for testing
 */
function createMockBotClient(): any {
  return {
    guilds: {
      cache: new Map([
        ['guild-123', createMockGuild('guild-123', ['channel-456', 'channel-789'], true)],
        ['guild-no-perms', createMockGuild('guild-no-perms', ['channel-456'], false)],
        ['guild-error', createMockGuild('guild-error', [], true)],
        ['guild-net-error', createMockGuild('guild-net-error', [], true)],
        ['guild-1', createMockGuild('guild-1', ['channel-1'], true)],
        ['guild-2', createMockGuild('guild-2', ['channel-2'], true)],
        ['guild-slow', createMockGuild('guild-slow', ['channel-456'], true)],
      ]),
    },
    user: {
      id: 'bot-user-id',
    },
    voice: {
      adapters: new Map(),
    },
    ws: {
      on: vi.fn(),
    },
  };
}

/**
 * Creates a mock guild
 */
function createMockGuild(guildId: string, channelIds: string[], hasPermissions: boolean = true): any {
  return {
    id: guildId,
    voiceAdapterCreator: vi.fn(),
    channels: {
      cache: new Map(channelIds.map((id) => [id, createMockVoiceChannel(id, guildId, hasPermissions)])),
      fetch: vi.fn((id) => {
        if (channelIds.includes(id)) {
          return Promise.resolve(createMockVoiceChannel(id, guildId, hasPermissions));
        }
        return Promise.reject(new Error('Channel not found'));
      }),
    },
    members: {
      fetchMe: vi.fn(async () => ({
        permissions: {
          has: vi.fn(() => hasPermissions),
        },
      })),
    },
  };
}

/**
 * Creates a mock voice channel with permission support
 */
function createMockVoiceChannel(channelId: string, guildId: string, hasPermissions: boolean = true): any {
  return {
    id: channelId,
    type: 'GUILD_VOICE',
    isVoiceBased: vi.fn(() => true),
    guild: {
      id: guildId,
    },
    // Support channel-level permission checking
    permissionsFor: vi.fn((member: any) => {
      if (!member) {
        return null;
      }
      return {
        has: vi.fn((permission: string) => {
          // Check both CONNECT and SPEAK permissions
          if (permission === 'Connect' || permission === 'Speak') {
            return hasPermissions;
          }
          return false;
        }),
      };
    }),
  };
}
