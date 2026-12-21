# Obsidion Bridge

Obsidion Bridge provides a secure websocket connection between two parties using end-to-end encryption.

## Installation

```bash
bun install @obsidion/bridge
```

## Usage

The bridge creates a secure encrypted communication channel via ECDH between two parties:

1. **Creator** - The party that creates the bridge connection and shares the connection string. This will typically be a frontend web app.
2. **Joiner** - The party that joins the bridge using the connection string. This will typically be a mobile app.

### Bridge Creator

```typescript
import { Bridge } from "@obsidion/bridge"

// Create a bridge
const bridge = await Bridge.create()

// The connection string URI to share with the joiner (can be encoded as a QR code)
console.log("Bridge connection string:", bridge.connectionString)

// Set up event handlers
bridge.onConnect((reconnection: boolean) => {
  console.log(`${reconnection ? "Reconnected" : "Connected"} to bridge`)
})

bridge.onFailedToConnect((event: FailedToConnectEvent) => {
  console.error("Failed to connect", event)
})

bridge.onSecureChannelEstablished(() => {
  console.log("Secure channel established with joiner")
  // Now we can send secure messages
  bridge.sendMessage("greeting", { message: "Hello from creator!" })
})

bridge.onSecureMessage((message) => {
  console.log("Received message:", message)
})

bridge.onRawMessage((raw: string) => {
  logMessage(`Raw message received: ${raw}`)
})

bridge.onDisconnect((event: BridgeDisconnectedEvent) => {
  console.log("Disconnected from bridge", event)
})

bridge.onError((error) => {
  console.error("Error:", error)
})

// Cleanup the bridge when done
bridge.cleanup()
```

### Bridge Joiner

```typescript
import { Bridge } from "@obsidion/bridge"

// Join using the connection string shared by the creator
// This is typically obtained from scanning a QR code
const cs = "obsidion:02d3ff5e5db7c48c34880bc11e8b457a4b9a6bf2a2f545cf575eb941b08f04adc4?d=localhost"
const bridge = await Bridge.join(cs)

// Set up event handlers
bridge.onConnect((reconnection: boolean) => {
  console.log(`${reconnection ? "Reconnected" : "Connected"} to bridge`)
})

bridge.onFailedToConnect((event: FailedToConnectEvent) => {
  console.error("Failed to connect", event)
})

bridge.onSecureChannelEstablished(() => {
  console.log("Secure channel established with creator")
  // Now we can send secure messages
  bridge.sendMessage("greeting", { message: "Hello from joiner!" })
})

bridge.onSecureMessage((message) => {
  console.log("Received message:", message)
})

bridge.onRawMessage((raw: string) => {
  logMessage(`Raw message received: ${raw}`)
})

bridge.onDisconnect((event: BridgeDisconnectedEvent) => {
  console.log("Disconnected from bridge", event)
})

bridge.onError((error) => {
  console.error("Error:", error)
})

// Cleanup the bridge when done
bridge.cleanup()
```

### Reconnection

When a connection drops, the bridge reconnects on its own: the first attempt is immediate and the
following ones back off (1s, 2s, 4s, ...) for up to 10 attempts. After reconnecting it asks the server to
replay the messages it missed.

In browsers the bridge also reconnects right away when the page becomes visible again or the browser goes
back online, even during a backoff delay or after the attempts ran out. The same can be triggered
manually:

```typescript
bridge.connection.reconnectIfDisconnected()
```

Once the attempts run out, `onDisconnect` fires a second time with `willReconnect: false`. Nothing more
happens on its own after that, but a wake-up or a manual `reconnectIfDisconnected()` still reconnects.

Pass `reconnect: false` to `Bridge.create()` or `Bridge.join()` to disable automatic reconnection.

### Envelope versions

Each message travels in an encrypted envelope. A session uses one envelope version from start to finish.

- **Version 2**: `0x02 | nonce (12 bytes) | ciphertext | tag (16 bytes)`, AES-256-GCM. Every message and every chunk gets a random nonce. Each direction has its own key, `HKDF-SHA256(x coordinate of the ECDH point, salt = creator public key | joiner public key, info = "obsidion-bridge v2 creator-to-joiner" or "obsidion-bridge v2 joiner-to-creator")`. The additional authenticated data is `0x02 | direction (0x01 creator to joiner, 0x02 joiner to creator) | id of the outer JSON-RPC message`.
- **Version 1**: `ciphertext | tag`, with one key and one nonce for the whole session.

The joiner chooses the version and announces it in its handshake:

- A creator's `connectionString` carries `bv=2`, and `Bridge.join` follows it. A connection string with no `bv` gets version 1.
- A joiner that builds its own connection string passes `envelopeVersion` to `Bridge.join`. Take the version from the channel that delivered the creator's public key, such as a QR code, and not from the bridge.
- A creator accepts both versions. Pass `minEnvelopeVersion: 2` to `Bridge.create` to refuse version 1 joiners.
- A creator that resumes a session passes the session's `envelopeVersion`, which `getEnvelopeVersion()` returned before.

`tests/vectors/envelope-v2.json` holds test vectors for other implementations.
