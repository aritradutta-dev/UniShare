# UniShare API and browser protocol

Use `@unishare/shared/protocol` for Zod schemas and TypeScript types, `@unishare/shared/crypto` for browser crypto helpers and `@unishare/shared/constants` for chunk sizes. The source is under `packages/shared/src`. The web app uses these modules in [the session controller](apps/web/src/session.ts).

## Pair two devices

Send JSON to the API root. All timestamps are Unix milliseconds. Keep each device's credential and private key in memory through reconnects. The QR renders only the returned `joinUrl`. Never put the host credential in a URL or in the QR.

```ts
import { ephemeral, sessionKey } from "@unishare/shared/crypto"

const api = "http://localhost:8787"
async function post(path: string, body: unknown, credential?: string) {
  const res = await fetch(api + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(credential ? { Authorization: "Bearer " + credential } : {})
    },
    body: JSON.stringify(body)
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error)
  return data
}

function connect(peer: { sessionId: string, credential: string }) {
  return new WebSocket(
    api.replace(/^http/, "ws") + "/sessions/" + peer.sessionId + "/ws",
    ["unishare", "auth." + peer.credential]
  )
}
```

**Host** calls `POST /sessions` with `{"deviceName":"Laptop"}`. The 201 response includes `sessionId, peerId, credential, code, qrToken, joinUrl, binding, expiresAt`. Open the socket with `connect(host)`. Display the six-digit code as a string including leading zeros. Invitation expiry is distinct from session expiry.

**Guest** extracts the token from the frontend route `/j/:token`, or enters a code. Remove the token from browser history and avoid third-party scripts on the join route. Use exactly one of `code` and `token`.

```ts
const keys = await ephemeral()
const pubKeyJwk = await crypto.subtle.exportKey("jwk", keys.publicKey)
const guest = await post("/join", { deviceName: "Phone", code: "012345", pubKeyJwk })
const socket = connect(guest)
```

The 202 response contains `sessionId, peerId, hostId, binding, credential`. The guest sees `PENDING` until the host approves. A request expires in 90 seconds. The session holds five guest slots including pending requests. Five invalid attempts per IP in five minutes temporarily block lookups. Five host denials or invalid EC keys on a live invite lock both ways of joining and send `CODE_LOCKED` to the host. Rotate the invite to continue.

**Host approval** happens only after showing the user the `JOIN_REQUEST` device name. If denied, send `{type:"HOST_DECISION", peerId, approved:false}`. Otherwise generate a fresh pair for this guest and send

```ts
// request is the parsed JOIN_REQUEST. hostSocket is the host's open socket.
const hostKeys = await ephemeral()
const hostPubKeyJwk = await crypto.subtle.exportKey("jwk", hostKeys.publicKey)
const chatKey = await sessionKey(hostKeys.privateKey, request.pubKeyJwk,
  request.binding, host.sessionId, request.peerId)
hostSocket.send(JSON.stringify({
  type: "HOST_DECISION", peerId: request.peerId, approved: true, hostPubKeyJwk
}))
```

On `HOST_DECISION` the guest derives the same key with `sessionKey(keys.privateKey, event.hostPubKeyJwk, guest.binding, guest.sessionId, guest.peerId)`. The binding is the base64 SHA-256 digest of the QR token at pairing. Existing approved pairs keep their original binding after rotation. Reconnect with the same credential. One open socket per credential is supported. Pair again if the client loses the key.

## Session API

Prefix these routes with `/sessions/:sessionId`. Use `Authorization: Bearer <credential>` for all HTTP requests. The socket uses the two subprotocol entries shown above. Responses with errors contain `{error:string}`. Handle 401 (credential invalid), 403 (permission), 404 (invite/item unavailable), 409 (room or operation conflict), 410 (session ended), 413 (size), 429 (limit), and 503 (missing service configuration).

| Request | Access and result |
| --- | --- |
| GET /state | Approved peers get self ID, peers, items, recent activity, driveConnected and session expiresAt. Polling does not extend the session. |
| POST /code | Host rotates code and QR together. Outstanding requests are denied. Returns new invite fields. |
| POST /leave | A pending guest cancels a join request or an approved guest leaves. The host receives the updated roster or JOIN_CANCELLED. |
| POST /end | Host ends the room and starts cleanup. |
| GET /ice | After approval, returns iceServers for RTCPeerConnection, turn and optional ttl in seconds. |
| POST /reports | Approved peer submits `{reason}` with spam, illegal_content, harassment or other. Returns reportId. |
| POST /admin/sessions/:sessionId/takedown | Absolute path outside the session prefix. Server operator with admin bearer only. Ends the room and schedules deletion. |

## WebSocket events

Send a JSON string per frame. Read the TypeScript union in `packages/shared/src/protocol.ts` for exact types.

| Event | Handling |
| --- | --- |
| JOIN_CANCELLED | Remove the pending prompt for peerId. |
| SESSION_STATE | Server sends self, peers, expiresAt and the last 50 activity events. Update presence and close connections to removed peers. |
| TRANSFER_LIST_SYNC | Host publishes the entire items array, up to 200 entries and 64 KiB per frame. Server broadcasts the authoritative list. Abort removed downloads immediately. |
| WEBRTC_SIGNAL | Send `{type,toPeerId,payload}` with SDP or ICE candidate JSON. Server supplies fromPeerId. The host can offer after approval. Buffer ICE until remote SDP is set. |
| CHAT_FALLBACK | Send `{type,toPeerId,msgId,ivB64,ciphertextB64}`. Server supplies fromPeerId and ts. Encrypt per recipient. Offline peers get up to 50 queued messages/receipts totaling 1.5 MB on reconnect. Deduplicate by sender and msgId. |
| CHAT_RECEIPT, TYPING | Include toPeerId plus msgId and status (delivered/read) for receipts, or typing (boolean) for typing indicators. |
| DOWNLOAD | Send itemId, mode (direct/turn/b2/drive), status (started/completed/failed). Activity is client-reported. |
| ACTIVITY_HEARTBEAT | Include activeTransfers. Send on meaningful actions and every 10 seconds during active transfers. A periodic idle heartbeat would keep the room alive. |
| SESSION_WARNING | Server sends expiresAt after 20 idle seconds (sleep mode). Send EXTEND_SESSION on user action to wake up and handle SESSION_EXTENDED. |
| KICK, END_SESSION | Host sends peerId for KICK. END_SESSION has no payload. |
| SESSION_ENDED, ERROR | Clear keys, stop streams and close channels on termination. Errors include error codes. A replaced socket closes with 4000. Avoid automatic reconnection for 4000/4001. |

Each item includes `id, source, name, size, mimeType, isFolder, addedAt`. Use stable unique IDs of 1–128 letters, digits, underscores or hyphens. For gdrive items use the Google file ID and original Google MIME type. Render labels as text. Only expose intended items.

**Direct transfer.** Open an ordered chat channel and a file channel per transfer. Validate each FILE_REQ against the current approved peer and list, including resumeOffset. Send 16 KiB chunks with backpressure. The browser tracks progress, hashes files and writes to disk. Send large chat attachments via the transfer channel.

**Encrypted fallback.** For each host–guest pair call `seal(chatKey, encodedMessage, [sessionId, fromPeerId, toPeerId, msgId].join(":"))`. Use `open` with identical context. For group fallback the host can decrypt incoming guest messages and re-encrypt for each other guest, preserving the original sender inside the encrypted payload. The server cannot enforce encryption of opaque bytes. Never send plaintext or keys in signaling.

## Optional relay and Drive

All endpoints below use the session prefix.

1. After a direct connection fails, the authenticated host calls `POST /relay/:itemId/start`. A private demo may send the separate X-Relay-Token header on this request. The response contains key (object path), parts and bytes. The 5 GiB cumulative cap includes framing. Up to 20 relays can be open at once.
2. Generate a fresh 256-bit AES-GCM key on the host. Split plaintext into 8 MiB chunks, including a single empty chunk for an empty file. Use `encryptChunk(key, chunk, itemId, index, final)`. The zero-based index is distinct from the one-based multipart number. Each frame has a 12-byte IV and 16-byte tag.
3. Request `POST /relay/:itemId/part` with `{part: index + 1}`. PUT the exact returned encrypted frame to the signed URL within 120 seconds. Do not forward API credentials. Keep the response ETag. POST `/relay/:itemId/complete` with `{etags}` in ascending part order.
4. Send the file key and metadata only through the encrypted peer channel. Guest calls `POST /relay/:itemId/download` and streams the URL, reframing the bytes before calling `decryptChunk`. Call `POST /relay/:itemId/done` after successful download. This removes the shared relay for all recipients. Host may call done to cancel. Re-upload for subsequent guests.
5. For Google, host POSTs `/drive/start`, retains the returned state and opens url. The frontend callback at `/oauth/google` validates state and returns code and state to the originating tab with exact-origin postMessage. That tab POSTs both fields to `/drive/connect` with the host bearer. The Worker consumes the state and exchanges the code with PKCE.
6. Host GETs `/drive/picker` for a temporary accessToken and expiresIn for Google Picker, or `/drive/files?folder=root&page=...` for app-authorized files (omit page initially). Keep access tokens in memory. GET `/drive/download/:itemId` streams only listed files to approved peers. Ordinary files support a single byte range. Docs export as PDF, Sheets as XLSX and Slides as PPTX. DELETE `/drive/disconnect` clears stored refresh credentials and removes Drive items. Ending a room retains encrypted account linkage. Authenticate again in a new room.
