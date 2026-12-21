import { bytesToHex } from "@noble/ciphers/utils"
import { BridgeConnection } from "./bridge-connection"
import { generateECDHKeyPair, parseEnvelopeVersion } from "./encryption"
import { WebSocketClient } from "./websocket"
import debug from "debug"
import type { EnvelopeVersion, KeyPair } from "./types"
import { BridgeDisconnectedEvent, FailedToConnectEvent } from "./types"

/**
 * Options for creating a bridge
 */
export interface CreateOptions {
  origin?: string
  bridgeId?: string
  keyPair?: KeyPair
  resume?: boolean
  remotePublicKey?: Uint8Array
  autoconnect?: boolean
  reconnect?: boolean
  keepalive?: boolean
  debug?: boolean
  pingInterval?: number
  bridgeUrl?: string
  originOnConnect?: boolean
  /** Ask the server for everything sent on this bridge since this time. Use 1 for everything. */
  replayFrom?: number
  /** The envelope version of the session being resumed. Only used with resume. Defaults to 1. */
  envelopeVersion?: EnvelopeVersion
  /** Refuse joiners that use an older envelope version than this. Defaults to 1. */
  minEnvelopeVersion?: EnvelopeVersion
}

/**
 * Options for joining a bridge
 */
export interface JoinOptions {
  keyPair?: KeyPair
  resume?: boolean
  reconnect?: boolean
  keepalive?: boolean
  debug?: boolean
  pingInterval?: number
  bridgeUrl?: string
  originOnConnect?: boolean
  pinOrigin?: boolean
  /** Defaults to the version in the connection string, or 1 if it names none. */
  envelopeVersion?: EnvelopeVersion
}

/**
 * Functional bridge interface returned by create() and join()
 */
export interface BridgeInterface extends Disposable {
  websocket: WebSocketClient | undefined
  connection: BridgeConnection
  onConnect: (callback: (reconnection: boolean) => void) => () => void
  onFailedToConnect: (callback: (event: FailedToConnectEvent) => void) => () => void
  onSecureChannelEstablished: (callback: () => void) => () => void
  onRawMessage: (callback: (message: any) => void) => () => void
  onSecureMessage: (callback: (message: any) => void) => () => void
  onError: (callback: (error: string) => void) => () => void
  onDisconnect: (callback: (event: BridgeDisconnectedEvent) => void) => () => void
  isBridgeConnected: () => boolean
  isSecureChannelEstablished: () => boolean
  sendMessage: (method: string, params?: any) => Promise<boolean>
  connectionString: string
  origin: string | undefined
  bridgeId: string
  getPublicKey: () => string
  getRemotePublicKey: () => string
  getKeyPair: () => KeyPair
  getEnvelopeVersion: () => EnvelopeVersion
  // TODO: Deprecate close() and use cleanup() instead
  close: () => void
  cleanup: () => void
}

/**
 * Main Bridge class - provides static methods for creating and joining bridges
 */
export class Bridge {
  /**
   * Create a new bridge connection as the creator
   * @param options Options for creating a bridge
   * @returns A promise that resolves to a functional bridge interface
   */
  public static async create(options: CreateOptions = {}): Promise<BridgeInterface> {
    // Enable debug mode if requested
    if (options.debug) debug.enable("bridge*")

    // Set autoconnect default to true
    const autoconnect = options.autoconnect ?? true

    // Get origin
    if (options.origin && typeof window !== "undefined") {
      throw new Error("Origin can't be specified when running in browser")
    }
    if (!options.origin && typeof window === "undefined") {
      options.origin = "nodejs"
    }
    const origin = options.origin || window?.location?.protocol + "//" + window?.location?.hostname

    // Handle arguments for resuming an existing bridge session
    if (options.remotePublicKey && !options.resume) {
      throw new Error("Can only provide remotePublicKey when resuming a bridge session")
    }
    if (options.resume && (!options.keyPair || !options.remotePublicKey)) {
      throw new Error("Resuming a bridge session requires a keyPair and remotePublicKey")
    }

    // Use provided key pair or generate a new one
    const keyPair = options.keyPair || generateECDHKeyPair()

    // Use creator's public key as the bridge ID
    const bridgeId = bytesToHex(keyPair.publicKey)

    // Create connection instance with creator role
    const connection = new BridgeConnection({
      role: "creator",
      origin,
      bridgeId,
      keyPair,
      reconnect: options.reconnect,
      keepalive: options.keepalive,
      pingInterval: options.pingInterval,
      bridgeUrl: options.bridgeUrl,
      originOnConnect: options.originOnConnect ?? true,
      replayFrom: options.replayFrom,
      envelopeVersion:
        options.resume && options.envelopeVersion !== undefined
          ? parseEnvelopeVersion(options.envelopeVersion)
          : undefined,
      minEnvelopeVersion:
        options.minEnvelopeVersion !== undefined ? parseEnvelopeVersion(options.minEnvelopeVersion) : undefined,
    })

    // Resume existing bridge session if requested
    if (options.resume) {
      // Set remote public key
      connection.setRemotePublicKey(options.remotePublicKey!)
      // Compute shared secret
      await connection.computeSharedSecret()
      connection.resume()
    }

    // Connect to the bridge service if autoconnect option is true (default behaviour)
    if (options.resume || autoconnect) {
      await connection.connect(await connection._getWsConnectionUrl())
    }

    // Return functional interface
    return {
      websocket: connection.getWebSocket(),
      connection: connection,
      onConnect: (callback) => connection.onConnect(callback),
      onFailedToConnect: (callback) => connection.onFailedToConnect(callback),
      onSecureChannelEstablished: (callback) => connection.onSecureChannelEstablished(callback),
      onRawMessage: (callback) => connection.onRawMessage(callback),
      onSecureMessage: (callback) => connection.onSecureMessage(callback),
      onError: (callback) => connection.onError(callback),
      onDisconnect: (callback) => connection.onDisconnect(callback),
      isBridgeConnected: () => connection.isBridgeConnected(),
      isSecureChannelEstablished: () => connection.isSecureChannelEstablished(),
      sendMessage: (method, params) => connection.sendSecureMessage(method, params || {}),
      connectionString: connection.connectionString,
      bridgeId: connection.getBridgeId(),
      origin: connection.bridgeOrigin,
      getKeyPair: () => connection.keyPair,
      getEnvelopeVersion: () => connection.getEnvelopeVersion(),
      getPublicKey: () => connection.getPublicKey(),
      // TODO: Deprecate close() and use cleanup() instead
      getRemotePublicKey: () => connection.getRemotePublicKey(),
      close: () => connection.cleanup(),
      cleanup: () => connection.cleanup(),
      [Symbol.dispose]: () => connection.cleanup(),
    }
  }

  /**
   * Join an existing bridge connection as the joiner
   * @param uri The connection string from the creator
   * @param options Options for joining a bridge
   * @returns A promise that resolves to a functional bridge interface
   */
  public static async join(uri: string, options: JoinOptions = {}): Promise<BridgeInterface> {
    // Enable debug mode if requested
    if (options.debug) {
      debug.enable("bridge*")
    }

    // Handle arguments for resuming an existing bridge session
    if (options.resume && !options.keyPair) {
      throw new Error("Resuming a bridge session requires a keyPair")
    }

    // Use provided key pair or generate a new one
    const keyPair = options.keyPair || generateECDHKeyPair()

    // Parse URL parameters
    const { domain, pubkey, ooc, envelopeVersion } = Bridge.parseConnectionString(uri)

    // Determine originOnConnect: use explicit option if provided, otherwise use value from connection string
    const originOnConnect = options.originOnConnect !== undefined ? options.originOnConnect : ooc

    if (options.pinOrigin === false && (!originOnConnect || options.resume)) {
      throw new Error("pinOrigin: false requires originOnConnect and cannot be combined with resume")
    }

    // Create connection instance with joiner role and domain
    const connection = new BridgeConnection({
      role: "joiner",
      domain: domain,
      bridgeId: pubkey,
      keyPair,
      reconnect: options.reconnect,
      keepalive: options.keepalive,
      pingInterval: options.pingInterval,
      bridgeUrl: options.bridgeUrl,
      originOnConnect,
      pinOrigin: options.pinOrigin,
      envelopeVersion:
        options.envelopeVersion !== undefined ? parseEnvelopeVersion(options.envelopeVersion) : envelopeVersion,
    })

    // Set remote public key
    connection.setRemotePublicKey(new Uint8Array(Buffer.from(pubkey, "hex")))

    // Compute shared secret
    await connection.computeSharedSecret()

    // Resume existing bridge session if requested
    if (options.resume) connection.resume()

    // Connect to the bridge service
    await connection.connect(await connection._getWsConnectionUrl())

    // Return functional interface
    return {
      websocket: connection.getWebSocket(),
      connection: connection,
      onConnect: (callback) => connection.onConnect(callback),
      onFailedToConnect: (callback) => connection.onFailedToConnect(callback),
      onSecureChannelEstablished: (callback) => connection.onSecureChannelEstablished(callback),
      onRawMessage: (callback) => connection.onRawMessage(callback),
      onSecureMessage: (callback) => connection.onSecureMessage(callback),
      onError: (callback) => connection.onError(callback),
      onDisconnect: (callback) => connection.onDisconnect(callback),
      isBridgeConnected: () => connection.isBridgeConnected(),
      isSecureChannelEstablished: () => connection.isSecureChannelEstablished(),
      sendMessage: (method, params) => connection.sendSecureMessage(method, params || {}),
      get connectionString() {
        return connection.connectionString
      },
      bridgeId: connection.getBridgeId(),
      get origin() {
        return connection.bridgeOrigin
      },
      getKeyPair: () => connection.keyPair,
      getEnvelopeVersion: () => connection.getEnvelopeVersion(),
      getPublicKey: () => connection.getPublicKey(),
      getRemotePublicKey: () => connection.getRemotePublicKey(),
      // TODO: Deprecate close() and use cleanup() instead
      close: () => connection.cleanup(),
      cleanup: () => connection.cleanup(),
      [Symbol.dispose]: () => connection.cleanup(),
    }
  }

  private static parseConnectionString(uri: string): {
    domain: string
    pubkey: string
    ooc: boolean
    envelopeVersion: EnvelopeVersion
  } {
    const parsedUri = new URL(uri)
    const pubkey = parsedUri.pathname
    let domain = parsedUri.searchParams.get("d")
    const ooc = parsedUri.searchParams.has("ooc")
    if (!domain || !pubkey) {
      throw new Error("Invalid connection string: missing required parameters")
    }
    // Default to https if no protocol is specified
    if (domain !== "nodejs" && !domain.startsWith("http")) domain = "https://" + domain
    // A connection string that names no version comes from a creator that only knows version 1
    const versions = parsedUri.searchParams.getAll("bv")
    if (versions.length > 1) {
      throw new Error("Invalid connection string: more than one envelope version")
    }
    const envelopeVersion = versions.length === 1 ? parseEnvelopeVersion(versions[0]) : 1
    return { domain, pubkey, ooc, envelopeVersion }
  }

  /**
   * Generate a new ECDH key pair
   * @returns A promise that resolves to a key pair
   */
  public static async generateKeyPair(): Promise<KeyPair> {
    return generateECDHKeyPair()
  }
}
