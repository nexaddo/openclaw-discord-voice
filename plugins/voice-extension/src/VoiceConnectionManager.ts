/**
 * Voice Connection Manager
 * Manages voice connections for Discord guilds
 */

import { EventEmitter } from 'node:events';
import {
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import type { DiscordGatewayAdapterCreator, VoiceConnection } from '@discordjs/voice';
import {
  JoinVoiceChannelConfig,
  ConnectionStateType,
  ConnectionState,
  VoiceConnectionInfo,
  VoiceErrorType,
  VoiceConnectionError,
  VoiceConnectionManagerOptions,
} from './types.js';

const connectionStates: Record<VoiceConnectionStatus, ConnectionStateType> = {
  [VoiceConnectionStatus.Signalling]: ConnectionStateType.Signalling,
  [VoiceConnectionStatus.Connecting]: ConnectionStateType.Connecting,
  [VoiceConnectionStatus.Ready]: ConnectionStateType.Ready,
  [VoiceConnectionStatus.Disconnected]: ConnectionStateType.Disconnected,
  [VoiceConnectionStatus.Destroyed]: ConnectionStateType.Destroyed,
};

/**
 * Manages voice connections for Discord guilds
 *
 * This class handles:
 * - Joining voice channels
 * - Leaving voice channels
 * - Tracking connection state
 * - Managing reconnections
 * - Error handling and recovery
 *
 * Usage:
 * ```typescript
 * const manager = new VoiceConnectionManager(botClient, options);
 * const connection = await manager.connect(guildId, channelId);
 * await manager.disconnect(guildId);
 * ```
 */
export class VoiceConnectionManager extends EventEmitter {
  // ========================================
  // Properties
  // ========================================

  /**
   * Map of active voice connections: guildId -> VoiceConnection
   * @private
   */
  private readonly connections: Map<string, VoiceConnection> = new Map();

  /**
   * Map of connection metadata: guildId -> VoiceConnectionInfo
   * @private
   */
  private readonly connectionInfo: Map<string, VoiceConnectionInfo> = new Map();

  /**
   * Discord.js bot client
   * @private
   */
  private readonly botClient: any;

  /**
   * Configuration options
   * @private
   */
  private readonly options: Required<VoiceConnectionManagerOptions>;

  /**
   * Debug logger function
   * @private
   */
  private readonly logger: (message: string, data?: any) => void;

  private readonly pendingJoins = new Set<string>();

  /**
   * Map of state listeners: guildId -> listener functions
   * @private
   */
  private readonly stateListeners: Map<string, Set<(state: ConnectionState) => void>> = new Map();

  /**
   * Whether manager is destroyed
   * @private
   */
  private destroyed: boolean = false;

  // ========================================
  // Constructor
  // ========================================

  /**
   * Creates a new VoiceConnectionManager
   *
   * @param botClient - Discord.js bot client
   * @param options - Configuration options
   * @throws {VoiceConnectionError} If botClient is invalid
   */
  constructor(botClient: any, options?: VoiceConnectionManagerOptions) {
    super();

    if (!botClient || typeof botClient !== 'object') {
      throw new Error('Invalid bot client provided to VoiceConnectionManager');
    }

    this.botClient = botClient;
    this.options = this.normalizeOptions(options);
    this.logger = this.options.debug
      ? (msg: string, data?: any) => console.log(`[VoiceConnectionManager] ${msg}`, data || '')
      : () => {};

    this.logger('VoiceConnectionManager initialized', { options: this.options });
  }

  // ========================================
  // Core Methods
  // ========================================

  /**
   * Joins a voice channel and establishes connection
   *
   * @param guildId - ID of the guild
   * @param channelId - ID of the voice channel
   * @param config - Optional connection configuration
   * @returns Promise<VoiceConnection> - Active connection
   *
   * @throws {VoiceConnectionError}
   * - INVALID_GUILD: Guild not found
   * - INVALID_CHANNEL: Channel not found
   * - NO_PERMISSION: Bot lacks permissions
   * - ALREADY_CONNECTED: Bot already in a voice channel in this guild
   * - CONNECTION_TIMEOUT: Connection took too long
   * - ADAPTER_CREATION_FAILED: Failed to create gateway adapter
   * - DISCORD_API_ERROR: Unexpected API error
   */
  async connect(
    guildId: string,
    channelId: string,
    config?: Partial<JoinVoiceChannelConfig>,
  ): Promise<VoiceConnection> {
    this.logger('connect() called', { guildId, channelId, config });

    if (this.pendingJoins.has(guildId) || this.connections.has(guildId)) {
      const error = new VoiceConnectionError(
        VoiceErrorType.ALREADY_CONNECTED,
        `Already connected or connecting in guild ${guildId}`,
        { guildId, channelId },
      );
      this.tryEmitError(guildId, error);
      throw error;
    }

    this.pendingJoins.add(guildId);
    let connection: VoiceConnection | undefined;
    try {
      this.validateGuildAndChannel(guildId, channelId);
      if (!(await this.checkPermissions(guildId, channelId))) {
        throw new VoiceConnectionError(VoiceErrorType.NO_PERMISSION, 'Bot needs Connect and Speak permissions', {
          guildId,
          channelId,
        });
      }
      if (this.destroyed) {
        throw new VoiceConnectionError(VoiceErrorType.INVALID_STATE, 'Voice connection manager was destroyed', {
          guildId,
          channelId,
        });
      }

      const adapterCreator: DiscordGatewayAdapterCreator | undefined =
        this.botClient.guilds.cache.get(guildId)?.voiceAdapterCreator;
      if (typeof adapterCreator !== 'function') {
        throw new VoiceConnectionError(VoiceErrorType.ADAPTER_CREATION_FAILED, 'Discord voice adapter is unavailable', {
          guildId,
          channelId,
        });
      }
      const group = config?.group ?? 'default';
      if (getVoiceConnection(guildId, group)) {
        throw new VoiceConnectionError(VoiceErrorType.ALREADY_CONNECTED, 'A Discord voice connection already exists', {
          guildId,
          channelId,
        });
      }

      connection = joinVoiceChannel({
        guildId,
        channelId,
        adapterCreator,
        group,
        selfMute: config?.selfMute ?? false,
        selfDeaf: config?.selfDeaf ?? false,
        daveEncryption: this.options.daveEncryption,
      });
      this.connections.set(guildId, connection);
      if (connection.state.status === VoiceConnectionStatus.Disconnected) {
        throw new VoiceConnectionError(VoiceErrorType.ADAPTER_CREATION_FAILED, 'Discord gateway declined the join', {
          guildId,
          channelId,
        });
      }

      const now = Date.now();
      this.connectionInfo.set(guildId, {
        guildId,
        channelId,
        userId: this.botClient.user?.id || 'bot-user-id',
        state: { status: connectionStates[connection.state.status], timestamp: now },
        createdAt: now,
        lastStatusChange: now,
        rejoinAttempts: 0,
      });

      const lifecycle = new AbortController();
      this.setupConnectionListeners(guildId, connection, lifecycle);
      this.updateConnectionState(guildId, connectionStates[connection.state.status]);
      const timeout = AbortSignal.timeout(this.options.connectionTimeout);

      try {
        await entersState(connection, VoiceConnectionStatus.Ready, AbortSignal.any([lifecycle.signal, timeout]));
      } catch (error) {
        const type = timeout.aborted ? VoiceErrorType.CONNECTION_TIMEOUT : VoiceErrorType.INVALID_STATE;
        throw new VoiceConnectionError(type, `Discord voice connection did not become ready in guild ${guildId}`, {
          guildId,
          channelId,
          originalError: error instanceof Error ? error : undefined,
        });
      }

      if (this.connections.get(guildId) !== connection) {
        throw new VoiceConnectionError(VoiceErrorType.INVALID_STATE, 'Discord voice connection was closed', {
          guildId,
          channelId,
        });
      }
      return connection;
    } catch (error) {
      if (connection && this.connections.get(guildId) === connection) {
        this.cleanupConnection(guildId, connection);
      }
      const voiceError =
        error instanceof VoiceConnectionError
          ? error
          : new VoiceConnectionError(VoiceErrorType.DISCORD_API_ERROR, 'Failed to open Discord voice connection', {
              guildId,
              channelId,
              originalError: error instanceof Error ? error : undefined,
            });
      this.tryEmitError(guildId, voiceError);
      throw voiceError;
    } finally {
      this.pendingJoins.delete(guildId);
    }
  }

  /**
   * Disconnects from a voice channel
   *
   * @param guildId - ID of the guild to disconnect from
   * @returns Promise<void>
   *
   * @throws {VoiceConnectionError}
   * - INVALID_GUILD: No connection for this guild
   */
  async disconnect(guildId: string): Promise<void> {
    this.logger('disconnect() called', { guildId });

    const connection = this.connections.get(guildId);
    if (!connection) {
      throw new VoiceConnectionError(VoiceErrorType.INVALID_GUILD, `No connection found for guild ${guildId}`, {
        guildId,
      });
    }

    try {
      this.updateConnectionState(guildId, ConnectionStateType.Disconnected, 'User initiated disconnect');
      this.tryEmitDisconnected(guildId, 'User initiated disconnect');
    } finally {
      this.cleanupConnection(guildId, connection);
    }
  }

  /**
   * Retrieves an active connection for a guild
   *
   * @param guildId - ID of the guild
   * @returns VoiceConnection or null if not connected
   */
  getConnection(guildId: string): VoiceConnection | null {
    return this.connections.get(guildId) ?? null;
  }

  /**
   * Retrieves connection metadata
   *
   * @param guildId - ID of the guild
   * @returns VoiceConnectionInfo or null if not connected
   */
  getConnectionInfo(guildId: string): VoiceConnectionInfo | null {
    return this.connectionInfo.get(guildId) ?? null;
  }

  /**
   * Gets all active connections
   *
   * @returns Map<guildId, VoiceConnection>
   */
  getAllConnections(): Map<string, VoiceConnection> {
    return new Map(this.connections);
  }

  /**
   * Gets all connection info objects
   *
   * @returns Map<guildId, VoiceConnectionInfo>
   */
  getAllConnectionInfo(): Map<string, VoiceConnectionInfo> {
    return new Map(this.connectionInfo);
  }

  /**
   * Checks if connected to a specific guild
   *
   * @param guildId - ID of the guild
   * @returns boolean
   */
  isConnected(guildId: string): boolean {
    return this.connections.get(guildId)?.state.status === VoiceConnectionStatus.Ready;
  }

  /**
   * Gets current connection state for a guild
   *
   * @param guildId - ID of the guild
   * @returns ConnectionState or null if not connected
   */
  getConnectionState(guildId: string): ConnectionState | null {
    const info = this.connectionInfo.get(guildId);
    return info?.state ?? null;
  }

  // ========================================
  // Event Handling
  // ========================================

  /**
   * Listens for state changes on a connection
   *
   * @param guildId - Guild to listen to
   * @param listener - Callback function
   * @returns Unsubscribe function
   */
  onStateChange(guildId: string, listener: (state: ConnectionState) => void): () => void {
    if (!this.stateListeners.has(guildId)) {
      this.stateListeners.set(guildId, new Set());
    }

    this.stateListeners.get(guildId)!.add(listener);

    // Return unsubscribe function
    return () => {
      this.offStateChange(guildId, listener);
    };
  }

  /**
   * Removes state change listener
   *
   * @param guildId - Guild
   * @param listener - Listener to remove
   */
  offStateChange(guildId: string, listener: (state: ConnectionState) => void): void {
    const listeners = this.stateListeners.get(guildId);
    if (listeners) {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.stateListeners.delete(guildId);
      }
    }
  }

  // ========================================
  // Cleanup
  // ========================================

  /**
   * Disconnects from all voice channels
   *
   * @returns Promise<void>
   */
  async disconnectAll(): Promise<void> {
    this.logger('disconnectAll() called');

    const guildIds = Array.from(this.connections.keys());

    for (const guildId of guildIds) {
      try {
        await this.disconnect(guildId);
      } catch {
        // Ignore errors during bulk disconnect
      }
    }

    this.logger('disconnectAll() completed');
  }

  /**
   * Destroys the manager and cleans up resources
   *
   * @returns Promise<void>
   */
  async destroy(): Promise<void> {
    this.logger('destroy() called');

    if (this.destroyed) {
      return;
    }

    this.destroyed = true;

    // Disconnect all connections
    await this.disconnectAll();

    // Remove all listeners
    this.stateListeners.clear();
    this.removeAllListeners();

    // Clear maps
    this.connections.clear();
    this.connectionInfo.clear();

    this.logger('destroy() completed');
  }

  // ========================================
  // Private Methods
  // ========================================

  /**
   * Normalizes options with defaults
   * @private
   */
  private normalizeOptions(options?: VoiceConnectionManagerOptions): Required<VoiceConnectionManagerOptions> {
    return {
      connectionTimeout: options?.connectionTimeout ?? 15000,
      maxRejoinAttempts: options?.maxRejoinAttempts ?? 3,
      debug: options?.debug ?? false,
      daveEncryption: options?.daveEncryption ?? true,
      emitEvents: options?.emitEvents ?? true,
    };
  }

  private setupConnectionListeners(guildId: string, connection: VoiceConnection, lifecycle: AbortController): void {
    let recoveryTimeout: NodeJS.Timeout | undefined;

    const endConnection = (reason: string) => {
      if (this.connections.get(guildId) === connection) {
        try {
          this.tryEmitDisconnected(guildId, reason);
        } finally {
          this.cleanupConnection(guildId, connection);
        }
      }
    };

    connection.on('stateChange', (previous, current) => {
      if (current.status === VoiceConnectionStatus.Ready || current.status === VoiceConnectionStatus.Destroyed) {
        clearTimeout(recoveryTimeout);
        recoveryTimeout = undefined;
      }
      if (current.status === VoiceConnectionStatus.Destroyed) {
        lifecycle.abort();
      }
      if (this.connections.get(guildId) !== connection) {
        return;
      }

      if (previous.status !== current.status) {
        this.updateConnectionState(guildId, connectionStates[current.status]);
      }

      if (current.status === VoiceConnectionStatus.Disconnected) {
        if (current.reason === VoiceConnectionDisconnectReason.EndpointRemoved) {
          // A replacement voice server can arrive through the same gateway adapter.
          recoveryTimeout ??= setTimeout(
            () => endConnection('Discord voice server recovery timed out'),
            this.options.connectionTimeout,
          ).unref();
          return;
        }
        endConnection('Discord voice connection closed');
      } else if (current.status === VoiceConnectionStatus.Destroyed) {
        endConnection('Discord voice connection closed');
      } else if (current.status === VoiceConnectionStatus.Ready && previous.status !== current.status) {
        this.emit('ready', guildId, this.connectionInfo.get(guildId));
      }
    });

    connection.on('error', (error) => {
      if (this.connections.get(guildId) === connection) {
        this.tryEmitError(
          guildId,
          new VoiceConnectionError(VoiceErrorType.DISCORD_API_ERROR, error.message, {
            guildId,
            channelId: connection.joinConfig.channelId ?? undefined,
            originalError: error,
          }),
        );
      }
    });
  }

  /**
   * Updates connection state
   * @private
   */
  private updateConnectionState(guildId: string, status: ConnectionStateType, reason?: string): void {
    const info = this.connectionInfo.get(guildId);
    if (!info) {
      if (this.options.debug) {
        this.logger('updateConnectionState() called on non-existent connection', { guildId, status });
      }
      return;
    }

    const oldState = info.state;
    const now = Date.now();

    const newState: ConnectionState = {
      status,
      timestamp: now,
      reason,
    };

    info.state = newState;
    info.lastStatusChange = now;

    this.logger('updateConnectionState()', { guildId, oldStatus: oldState.status, newStatus: status });

    // Emit state change event
    if (this.options.emitEvents) {
      this.emitStateChange(guildId, newState, oldState);
    }
  }

  /**
   * Emits state change event
   * @private
   */
  private emitStateChange(guildId: string, newState: ConnectionState, oldState?: ConnectionState): void {
    this.logger('emitStateChange()', { guildId, status: newState.status });

    // Emit to EventEmitter listeners
    this.emit('stateChange', guildId, newState, oldState);

    // Emit to onStateChange listeners
    const listeners = this.stateListeners.get(guildId);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(newState);
        } catch (error) {
          this.logger('Error in state change listener', { guildId, error });
        }
      }
    }
  }

  /**
   * Validates guild and channel exist
   * @private
   */
  private validateGuildAndChannel(guildId: string, channelId: string): void {
    const guild = this.botClient.guilds?.cache?.get(guildId);

    if (!guild) {
      const error = new VoiceConnectionError(VoiceErrorType.INVALID_GUILD, `Guild ${guildId} not found`, {
        guildId,
        channelId,
      });
      throw error;
    }

    const channel = guild.channels?.cache?.get?.(channelId);

    if (!channel?.isVoiceBased?.()) {
      const error = new VoiceConnectionError(
        VoiceErrorType.INVALID_CHANNEL,
        `Channel ${channelId} not found in guild ${guildId}`,
        { guildId, channelId },
      );
      throw error;
    }
  }

  /**
   * Safely emits error event if there are listeners
   * @private
   */
  private tryEmitError(guildId: string, error: VoiceConnectionError): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', guildId, error);
    }
  }

  /**
   * Safely emits disconnected event if there are listeners
   * @private
   */
  private tryEmitDisconnected(guildId: string, reason: string): void {
    if (this.listenerCount('disconnected') > 0) {
      this.emit('disconnected', guildId, reason);
    }
  }

  /**
   * Checks if bot has permission to connect and speak in a specific channel
   * Uses channel.permissionsFor(botMember) to get effective permissions
   * considering channel-level permission overwrites
   * @private
   */
  private async checkPermissions(guildId: string, channelId: string): Promise<boolean> {
    try {
      const guild = this.botClient.guilds?.cache?.get(guildId);
      if (!guild) {
        this.logger('checkPermissions() - guild not found', { guildId, channelId });
        return false;
      }

      // Get the target channel
      const channel = guild.channels?.cache?.get?.(channelId);
      if (!channel) {
        this.logger('checkPermissions() - channel not found', { guildId, channelId });
        return false;
      }

      // Try to fetch the bot member's permissions
      if (typeof guild.members?.fetchMe === 'function') {
        const botMember = await guild.members.fetchMe();
        if (!botMember) {
          this.logger('checkPermissions() - failed to fetch bot member', { guildId, channelId });
          return false;
        }

        // Use channel.permissionsFor() to get effective permissions (including overwrites)
        if (typeof channel.permissionsFor === 'function') {
          const permissions = channel.permissionsFor(botMember);
          if (!permissions) {
            this.logger('checkPermissions() - failed to get channel permissions', { guildId, channelId });
            return false;
          }

          // Check for both CONNECT and SPEAK permissions
          const hasConnect = permissions.has('Connect');
          const hasSpeak = permissions.has('Speak');

          if (!hasConnect) {
            this.logger('checkPermissions() - missing CONNECT permission', { guildId, channelId });
            return false;
          }

          if (!hasSpeak) {
            this.logger('checkPermissions() - missing SPEAK permission', { guildId, channelId });
            return false;
          }

          this.logger('checkPermissions() - all permissions granted', { guildId, channelId });
          return true;
        }
      }

      // Fail closed: can't determine permissions, deny access
      this.logger('checkPermissions() - could not determine permissions', { guildId, channelId });
      return false;
    } catch (error) {
      // Log error for debugging
      this.logger('Error checking permissions', {
        guildId,
        channelId,
        error: error instanceof Error ? error.message : String(error),
      });
      // Fail closed: deny if we can't check
      return false;
    }
  }

  /**
   * Cleans up connection resources
   * @private
   */
  private cleanupConnection(guildId: string, connection: VoiceConnection): void {
    this.connections.delete(guildId);
    this.connectionInfo.delete(guildId);
    this.stateListeners.delete(guildId);
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) {
      connection.destroy();
    }
  }
}
