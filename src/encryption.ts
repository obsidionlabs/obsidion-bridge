import { gcm } from "@noble/ciphers/aes"
import { concatBytes, utf8ToBytes } from "@noble/ciphers/utils"
import { getPublicKey, utils, getSharedSecret as getSharedSecretNoble } from "@noble/secp256k1"
import { hkdf } from "@noble/hashes/hkdf"
import { sha256 } from "@noble/hashes/sha2"
import { getRandomBytes } from "./crypto"
import type { EnvelopeVersion, KeyPair } from "./types"

export const LATEST_ENVELOPE_VERSION: EnvelopeVersion = 2

/**
 * Read an envelope version that came from outside: a connection string, a caller's options or a
 * handshake. Anything but a known version is refused, so that it never selects a version by accident.
 */
export function parseEnvelopeVersion(value: unknown): EnvelopeVersion {
  if (value === 1 || value === "1") return 1
  if (value === 2 || value === "2") return 2
  throw new Error(`Unsupported envelope version: ${String(value)}`)
}

const NONCE_LENGTH = 12
const TAG_LENGTH = 16
const ENVELOPE_V2 = 0x02
const DIRECTION_BYTE = { "creator-to-joiner": 0x01, "joiner-to-creator": 0x02 } as const

type Role = "creator" | "joiner"
type Direction = keyof typeof DIRECTION_BYTE

/**
 * Encrypts and decrypts the messages of one bridge session, in the envelope version the session uses.
 */
export class SessionCipher {
  private constructor(
    public readonly version: EnvelopeVersion,
    private readonly bridgeId: string,
    private readonly sendDirection: Direction,
    private readonly sendKey: Uint8Array,
    private readonly receiveDirection: Direction,
    private readonly receiveKey: Uint8Array
  ) {}

  public static forSession(options: {
    version: EnvelopeVersion
    role: Role
    bridgeId: string
    privateKey: Uint8Array
    publicKey: Uint8Array
    remotePublicKey: Uint8Array
  }): SessionCipher {
    const { version, role, bridgeId, privateKey, publicKey, remotePublicKey } = options
    const [sendDirection, receiveDirection]: Direction[] =
      role === "creator" ? ["creator-to-joiner", "joiner-to-creator"] : ["joiner-to-creator", "creator-to-joiner"]

    if (version === 1) {
      const sharedSecret = getSharedSecret(privateKey, remotePublicKey)
      return new SessionCipher(1, bridgeId, sendDirection, sharedSecret, receiveDirection, sharedSecret)
    }

    const [creatorPublicKey, joinerPublicKey] =
      role === "creator" ? [publicKey, remotePublicKey] : [remotePublicKey, publicKey]
    const keys = deriveDirectionKeys(privateKey, remotePublicKey, creatorPublicKey, joinerPublicKey)

    return new SessionCipher(2, bridgeId, sendDirection, keys[sendDirection], receiveDirection, keys[receiveDirection])
  }

  /**
   * @param messageId The id of the outer JSON-RPC message that will carry the result
   */
  public async encrypt(message: string, messageId: string): Promise<Uint8Array> {
    if (this.version === 1) {
      return encrypt(message, this.sendKey, this.bridgeId)
    }

    const nonce = getRandomBytes(NONCE_LENGTH)
    return sealEnvelopeV2(utf8ToBytes(message), this.sendKey, nonce, this.sendDirection, messageId)
  }

  /**
   * @param messageId The id of the outer JSON-RPC message that carried the envelope
   */
  public async decrypt(envelope: Uint8Array, messageId: string): Promise<string> {
    if (this.version === 1) {
      return decrypt(envelope, this.receiveKey, this.bridgeId)
    }

    const data = openEnvelopeV2(envelope, this.receiveKey, this.receiveDirection, messageId)
    return new TextDecoder().decode(data)
  }
}

/**
 * Derive the two AES-256-GCM keys of a version 2 session, one for each direction.
 */
export function deriveDirectionKeys(
  privateKey: Uint8Array,
  remotePublicKey: Uint8Array,
  creatorPublicKey: Uint8Array,
  joinerPublicKey: Uint8Array
): Record<Direction, Uint8Array> {
  // The x coordinate of the shared point
  const sharedSecret = getSharedSecretNoble(privateKey, remotePublicKey).slice(1, 33)
  const salt = concatBytes(creatorPublicKey, joinerPublicKey)
  const deriveKey = (direction: Direction) =>
    hkdf(sha256, sharedSecret, salt, utf8ToBytes(`obsidion-bridge v2 ${direction}`), 32)

  return { "creator-to-joiner": deriveKey("creator-to-joiner"), "joiner-to-creator": deriveKey("joiner-to-creator") }
}

/**
 * Build a version 2 envelope: version byte, nonce, ciphertext, tag.
 * The nonce must never repeat under the same key.
 */
export function sealEnvelopeV2(
  data: Uint8Array,
  key: Uint8Array,
  nonce: Uint8Array,
  direction: Direction,
  messageId: string
): Uint8Array {
  if (nonce.length !== NONCE_LENGTH) throw new Error(`Nonce must be ${NONCE_LENGTH} bytes`)
  const ciphertext = gcm(key, nonce, associatedData(direction, messageId)).encrypt(data)
  return concatBytes(Uint8Array.of(ENVELOPE_V2), nonce, ciphertext)
}

export function openEnvelopeV2(
  envelope: Uint8Array,
  key: Uint8Array,
  direction: Direction,
  messageId: string
): Uint8Array {
  if (envelope.length < 1 + NONCE_LENGTH + TAG_LENGTH || envelope[0] !== ENVELOPE_V2) {
    throw new Error("Not a version 2 envelope")
  }
  const nonce = envelope.subarray(1, 1 + NONCE_LENGTH)
  const ciphertext = envelope.subarray(1 + NONCE_LENGTH)
  return gcm(key, nonce, associatedData(direction, messageId)).decrypt(ciphertext)
}

function associatedData(direction: Direction, messageId: string): Uint8Array {
  return concatBytes(Uint8Array.of(ENVELOPE_V2, DIRECTION_BYTE[direction]), utf8ToBytes(messageId))
}

async function sha256Truncate(topic: string): Promise<Uint8Array> {
  const encoder = new TextEncoder()
  const data = encoder.encode(topic)
  const hashBuffer = await sha256(data)
  const fullHashArray = new Uint8Array(hashBuffer)
  const truncatedHashArray = fullHashArray.slice(0, 12)
  return truncatedHashArray
}

export function generateECDHKeyPair(): KeyPair {
  const privKey = utils.randomPrivateKey()
  const pubKey = getPublicKey(privKey)
  return { privateKey: privKey, publicKey: pubKey }
}

export function getSharedSecret(privateKey: Uint8Array, publicKey: Uint8Array) {
  const sharedSecret = getSharedSecretNoble(privateKey, publicKey)
  return sharedSecret.slice(0, 32)
}

export async function encrypt(message: string, sharedSecret: Uint8Array, nonce: string) {
  // Nonce must be 12 bytes
  const nonceBytes = await sha256Truncate(nonce)
  const aes = gcm(sharedSecret, nonceBytes)
  const data = utf8ToBytes(message)
  const ciphertext = aes.encrypt(data)
  return ciphertext
}

export async function decrypt(ciphertext: Uint8Array, sharedSecret: Uint8Array, nonce: string) {
  // Nonce must be 12 bytes, so we use a truncated SHA-256 hash of the nonce input
  const nonceBytes = await sha256Truncate(nonce)
  const aes = gcm(sharedSecret, nonceBytes)
  const data = aes.decrypt(ciphertext)
  const dataString = new TextDecoder().decode(data)
  return dataString
}
