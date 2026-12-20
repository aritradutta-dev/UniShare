# UniShare backend

Cloudflare Worker API for the UniShare v0.3 engineering PRD. The [integration guide](API.md) is the handoff for the frontend team. This workspace contains backend code and the shared TypeScript protocol. The teammate's web app owns QR rendering, the WebRTC data channels, file access, camera capture, Mega login and the Google Picker UI.

## Run locally

Use Node 24 and pnpm 11. From the repository root run

```sh
pnpm install
pnpm db:local
pnpm dev
```

The default API is `http://localhost:8787` and the allowed browser origin is `http://localhost:5173`. Match the exact scheme, hostname and port in `apps/worker/wrangler.toml`. Use HTTPS and WSS when pairing real devices. On a phone, localhost refers to the phone.

In a second terminal, run

```sh
curl http://localhost:8787/health
pnpm smoke
```

The smoke test creates a temporary host and guest, verifies approval, transfer list sync and signaling, then ends the session. To target a deployed Worker, set `API_URL=https://your-worker.example` before the command.

**Demo without provider accounts.** Pairing, live updates, WebRTC signaling, STUN, encrypted fallback chat and session alarms run without provider secrets. Direct transfer depends on the two browsers establishing a WebRTC connection. For venue Wi-Fi, configure TURN and test both networks before presenting. The health endpoint reports whether provider settings are present. It does not probe them.

## Verification

| Command | Coverage |
| --- | --- |
| `pnpm check` | TypeScript for Worker and shared package |
| `pnpm test` | Node tests for pairing, encryption, D1 schema with SQLite, mocked cloud calls and request protections |
| `pnpm test:edge` | Cloudflare workerd, two SQLite-backed DO classes, WebSocket upgrades, authorization, reconnect, lockout and short real alarms in a temporary directory |
| `pnpm smoke` | HTTP and WebSocket test against a running instance |

The runtime test accelerates the warning and timeout to 500 ms and 1.2 s. Deployment uses 25 and 30 minutes. No provider credentials are needed for automated tests.

## Deployment checklist

1. Run `pnpm install` with registry access and keep the generated lockfile. Run the checks above. Set `APP_ORIGIN` to the deployed frontend origin without a trailing slash.
2. From `apps/worker`, run `pnpm exec wrangler login` and `pnpm exec wrangler d1 create unishare-db`. Replace the all-zero D1 database ID in `wrangler.toml` with that database's ID. Run `pnpm exec wrangler d1 migrations apply unishare-db --remote`. Enable Analytics Engine on the account. The SQLite Durable Object migration is included in the Wrangler configuration.
3. For local integration work copy `.dev.vars.example` to `.dev.vars` inside `apps/worker`. For deployed secrets run `pnpm exec wrangler secret put NAME` for each configured name in that directory. Use separate secrets for each purpose. Never add them to the web bundle or source control.
4. From the root run `pnpm run deploy`. Point the web app at the resulting HTTPS URL. Run the smoke test and verify downloads on two separate networks. Check Cloudflare and B2 usage, limits and billing alerts before public use.

### Optional services

| Feature | Required setup |
| --- | --- |
| [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/generate-credentials/) | Set `CF_TURN_TOKEN_ID` to the TURN key ID and `CF_TURN_API_TOKEN` to its secret. The Worker returns credentials with a 600-second lifetime. |
| [Google Drive](https://developers.google.com/drive/api/guides/manage-downloads) | Enable Drive API and Google Picker API, add test users, and create a web OAuth client with redirect URI `APP_ORIGIN/oauth/google`. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `TOKEN_ENCRYPTION_KEY` (32 random bytes in standard base64, e.g. `openssl rand -base64 32`). Keep this key stable or re-link accounts after rotation. |
| [Backblaze B2](https://www.backblaze.com/apidocs/s3-delete-objects) | Configure the private bucket and regional S3 endpoint in Wrangler. Use a bucket-scoped `B2_KEY_ID` and `B2_APP_KEY` with list, read, write and version deletion rights. Allow the web origin to PUT and GET, permit Range and Content-Type, and expose ETag and Content-Range. Configure one-day deletion of old versions and unfinished multipart uploads as backup. Test cleanup with [ListObjectVersions](https://www.backblaze.com/apidocs/s3-list-object-versions). |
| Reports and takedown | Generate separate random `REPORT_SALT` and `ADMIN_TOKEN` values. Authorized operators review the D1 `abuse_reports` table and call the takedown endpoint. Keep the admin token outside the browser. |

By default the B2 host must sign in through Google. A private demo can supply an operator-controlled `RELAY_HOST_TOKEN` to a trusted host instead. Leave this unset for public hosting. Never ship a shared operator token in frontend code.

## Operational boundaries

- SessionDO stores temporary room state, bounded ciphertext queues and activity. CodeLockDO reserves short aliases and tracks attempt windows. D1 stores host identities, encrypted Drive refresh tokens and reports. Analytics events contain counters and timings. Keep request headers, QR paths, OAuth callbacks and message bodies out of access logs.
- End or removal prevents new authorized requests. Already issued B2 links have a 120-second lifetime. Cleanup starts immediately and retries through alarms. Previously downloaded bytes, in-flight streams and established WebRTC channels require client-side handling. Close channels and cancel streams when access changes.
- Before public launch test actual OAuth callbacks, B2 multipart uploads, hidden-version cleanup, TURN connectivity and failure modes. Load and reliability targets in the PRD need real measurements.
