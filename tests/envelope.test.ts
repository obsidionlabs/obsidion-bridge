import { beforeEach, describe, test, expect, mock, setDefaultTimeout } from "bun:test"
import { hexToBytes, bytesToHex, utf8ToBytes } from "@noble/ciphers/utils"
import { Bridge, BridgeInterface, CreateOptions, JoinOptions } from "../src"
import { deriveDirectionKeys, openEnvelopeV2, sealEnvelopeV2, SessionCipher } from "../src/encryption"
import vectors from "./vectors/envelope-v2.json"
import { mockWebSocket, MockWebSocket, waitForCallback, BRIDGE_URL } from "./helpers"

mock.module("../src/websocket", mockWebSocket)

setDefaultTimeout(10000)

const CREATE_OPTIONS: CreateOptions = { bridgeUrl: BRIDGE_URL, keepalive: false }
const JOIN_OPTIONS: JoinOptions = { bridgeUrl: BRIDGE_URL, keepalive: false, originOnConnect: false }

async function connect(
  connectionString: (creator: BridgeInterface) => string = (creator) => creator.connectionString,
  createOptions: CreateOptions = {}
) {
  const creator = await Bridge.create({ ...CREATE_OPTIONS, ...createOptions })
  const creatorSecure = waitForCallback(creator.onSecureChannelEstablished)
  await waitForCallback(creator.onConnect)
  const joiner = await Bridge.join(connectionString(creator), JOIN_OPTIONS)
  await waitForCallback(joiner.onSecureChannelEstablished)
  await creatorSecure
  return { creator, joiner }
}

function payloadsReceivedBy(bridge: BridgeInterface): Uint8Array[] {
  const payloads: Uint8Array[] = []
  bridge.onRawMessage((raw) => {
    const frame = JSON.parse(raw)
    if (frame.method === "encryptedMessage") payloads.push(Buffer.from(frame.params.payload, "base64"))
  })
  return payloads
}

describe("Envelope", () => {
  beforeEach(() => {
    MockWebSocket.failNextConnections(0)
    MockWebSocket.delayConnections(10)
  })

  test("does not encrypt two messages with the same keystream", async () => {
    const { creator, joiner } = await connect()
    const payloads = payloadsReceivedBy(joiner)
    const received: any[] = []
    const both = new Promise<void>((resolve) =>
      joiner.onSecureMessage((message) => received.push(message) === 2 && resolve())
    )

    await creator.sendMessage("same", { value: 1 })
    await creator.sendMessage("same", { value: 1 })
    await both

    expect(received).toEqual([
      { method: "same", params: { value: 1 } },
      { method: "same", params: { value: 1 } },
    ])
    expect(payloads).toHaveLength(2)
    // Both plaintexts start with the same bytes, so a shared keystream shows as a shared prefix
    expect(Buffer.from(payloads[0].subarray(0, 16)).equals(Buffer.from(payloads[1].subarray(0, 16)))).toBe(false)
    creator.close()
    joiner.close()
  })

  test("uses version 2 when the joiner follows the creator's connection string", async () => {
    const { creator, joiner } = await connect()
    expect(creator.connectionString).toContain("bv=2")
    expect(joiner.getEnvelopeVersion()).toBe(2)
    expect(creator.getEnvelopeVersion()).toBe(2)
    creator.close()
    joiner.close()
  })

  test("still serves a joiner that only knows version 1", async () => {
    const { creator, joiner } = await connect((creator) => creator.connectionString.replace("&bv=2", ""))
    expect(joiner.getEnvelopeVersion()).toBe(1)
    expect(creator.getEnvelopeVersion()).toBe(1)

    const received = waitForCallback(creator.onSecureMessage)
    await joiner.sendMessage("old", { value: 1 })
    expect(await received).toEqual({ method: "old", params: { value: 1 } })
    creator.close()
    joiner.close()
  })

  test("refuses a version 1 joiner when the creator requires version 2", async () => {
    const creator = await Bridge.create({ ...CREATE_OPTIONS, minEnvelopeVersion: 2 })
    await waitForCallback(creator.onConnect)
    const error = waitForCallback<string>(creator.onError)
    const joiner = await Bridge.join(creator.connectionString.replace("&bv=2", ""), JOIN_OPTIONS)

    expect(await error).toContain("Envelope version 1 is not accepted")
    expect(creator.isSecureChannelEstablished()).toBe(false)
    creator.close()
    joiner.close()
  })

  test("refuses an unknown version", async () => {
    const creator = await Bridge.create(CREATE_OPTIONS)
    await waitForCallback(creator.onConnect)
    await expect(Bridge.join(creator.connectionString.replace("bv=2", "bv=3"), JOIN_OPTIONS)).rejects.toThrow(
      "Unsupported envelope version"
    )
    creator.close()
  })

  test("rejects a message moved to another id or sent back to its sender", async () => {
    const creatorKeyPair = await Bridge.generateKeyPair()
    const joinerKeyPair = await Bridge.generateKeyPair()
    const bridgeId = bytesToHex(creatorKeyPair.publicKey)
    const creator = SessionCipher.forSession({
      version: 2,
      role: "creator",
      bridgeId,
      ...creatorKeyPair,
      remotePublicKey: joinerKeyPair.publicKey,
    })
    const joiner = SessionCipher.forSession({
      version: 2,
      role: "joiner",
      bridgeId,
      ...joinerKeyPair,
      remotePublicKey: creatorKeyPair.publicKey,
    })

    const envelope = await joiner.encrypt("secret", "id-1")
    expect(await creator.decrypt(envelope, "id-1")).toBe("secret")
    await expect(creator.decrypt(envelope, "id-2")).rejects.toThrow()
    await expect(joiner.decrypt(envelope, "id-1")).rejects.toThrow()
  })

  test("matches the test vectors", () => {
    const keys = deriveDirectionKeys(
      hexToBytes(vectors.joinerPrivateKey),
      hexToBytes(vectors.creatorPublicKey),
      hexToBytes(vectors.creatorPublicKey),
      hexToBytes(vectors.joinerPublicKey)
    )
    expect(bytesToHex(keys["creator-to-joiner"])).toBe(vectors.keys["creator-to-joiner"])
    expect(bytesToHex(keys["joiner-to-creator"])).toBe(vectors.keys["joiner-to-creator"])

    for (const vector of vectors.envelopes) {
      const direction = vector.direction as "creator-to-joiner" | "joiner-to-creator"
      const sealed = sealEnvelopeV2(
        utf8ToBytes(vector.plaintext),
        keys[direction],
        hexToBytes(vector.nonce),
        direction,
        vector.messageId
      )
      expect(bytesToHex(sealed)).toBe(vector.envelope)
      const opened = openEnvelopeV2(hexToBytes(vector.envelope), keys[direction], direction, vector.messageId)
      expect(new TextDecoder().decode(opened)).toBe(vector.plaintext)
    }
  })
})
