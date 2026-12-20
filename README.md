# UniShare

Pair devices, approve guests, and send files or chat from the browser. The interface follows the supplied Stitch design with dark and light themes, a mobile layout and a GitHub star badge.

- [Web app](apps/web/src) uses React, TypeScript, Vite, Tailwind CSS and Zustand. The browser handles QR generation, WebRTC, file hashing and relay encryption.
- [API](apps/worker/src) uses Hono on Cloudflare Workers with SQLite-backed Durable Objects for pairing, WebSocket signaling, presence and session expiry. D1 holds Drive account records and abuse reports.
- [Shared protocol](packages/shared/src) contains the Zod schemas, transfer constants and crypto helpers. See the [API guide](API.md) for the request and event formats.

## Run locally

Use Node 24 and pnpm 11. From the repository root run

```sh
pnpm install
pnpm db:local
pnpm dev
```

Open [UniShare on localhost](http://localhost:5173) in two browser windows. Click **Load sample PDF** in one window, enter the six digits in the second, then click **Approve** in the first. Download the PDF and send a chat message. Keep both tabs open. The host can rotate the code, remove a guest or end the room from the device list.

The default API is `http://localhost:8787` and the allowed browser origin is `http://localhost:5173`. Match the exact scheme, hostname and port in `apps/worker/wrangler.toml`. Use HTTPS and WSS when pairing real devices. On a phone, localhost refers to the phone.

For a separate frontend deployment, set `VITE_API_URL` in `apps/web/.env.local`. Leaving it empty uses the local Worker during development and the site origin in production. The public Google Picker settings in [the example file](apps/web/.env.example) are optional. Restart Vite or rebuild after changes.

In a second terminal, run

```sh
curl http://localhost:8787/health
pnpm smoke
```

The smoke test creates a temporary host and guest, verifies approval, transfer list sync and signaling, then ends the session. To target a deployed Worker, set `API_URL=https://your-worker.example` before the command.

**Demo without provider accounts.** Pairing, live updates, WebRTC signaling, STUN, encrypted fallback chat and session alarms run without provider secrets. Direct transfer depends on the two browsers establishing a WebRTC connection. For venue Wi-Fi, configure TURN and test both networks before presenting. The health endpoint reports whether provider settings are present. It does not probe them.

## Transfer behavior

- Direct downloads use ordered 16 KiB WebRTC chunks, receiver acknowledgements, a retry from the written offset and a SHA-256 check. Where supported the browser streams to a chosen file or a new folder. Other browsers use a temporary browser file for downloads above 64 MiB. Device space and browser storage limits apply. Enable multiple downloads if the browser prompts.
- The folder button packs up to 2,000 files totaling 64 MiB into a ZIP. For larger folders, select a prebuilt ZIP. A transfer list can contain up to 200 files within the 64 KiB metadata limit.
- Google Drive supports account linking, file selection and downloads when configured. The Dropbox and OneDrive buttons open the device file picker for locally synced files. MEGA account access is outside this build.
- The host forwards text and small attachments between guests. Attachments above 365 KiB use a direct connection. Large guest attachments go to the host only. Camera controls use the device's photo and video picker. Photos taken through the photo control are re-encoded as JPEG. Videos and regular attachments retain their original metadata.
- The invite lasts five minutes. The room can have five guests, enters sleep mode after 20 seconds of inactivity, and expires after 1 minute of inactivity. Refreshing clears local keys and selected files. Only the theme preference persists in local storage.

## Verification

| Command | Coverage |
| --- | --- |
| `pnpm check` | TypeScript for the React app, Worker and shared package |
| `pnpm test` | Node tests for pairing, encryption, D1 schema with SQLite, multipart relay streaming, direct resume, cloud signing, mocked cloud calls and request protections |
| `pnpm test:edge` | Two web session controllers against Cloudflare workerd, two SQLite-backed DO classes, WebSocket upgrades, authorization, reconnect, lockout and short real alarms in a temporary directory |
| `pnpm smoke` | HTTP and WebSocket test against a running instance |

With Vite running, open [the WebRTC check](http://localhost:5173/test/loopback.html) to transfer 3,145,767 deterministic bytes over two browser peers in one tab. The test uses no STUN or TURN service. Repeat the normal pairing flow between two devices over HTTPS before a demo.

The runtime test accelerates the sleep warning and timeout to 500 ms and 1.2 s. Deployment uses 20 seconds (sleep mode) and 1 minute (session expiry). No provider credentials are needed for automated tests.

## Deployment checklist

The Worker serves the built frontend from `apps/web/dist` using [Cloudflare single-page application routing](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/). API paths run through Hono. Invite and OAuth links load the web app.

1. Run `pnpm install` with registry access and keep the generated lockfile. Run the checks above. Set `APP_ORIGIN` to the deployed frontend origin without a trailing slash.
2. From `apps/worker`, run `pnpm exec wrangler login` and `pnpm exec wrangler d1 create unishare-db`. Replace the all-zero D1 database ID in `wrangler.toml` with that database's ID. Run `pnpm exec wrangler d1 migrations apply unishare-db --remote`. Enable Analytics Engine on the account. The SQLite Durable Object migration is included in the Wrangler configuration.
3. For local integration work copy `.dev.vars.example` to `.dev.vars` inside `apps/worker`. For deployed secrets run `pnpm exec wrangler secret put NAME` for each configured name in that directory. Use separate secrets for each purpose. Never add them to the web bundle or source control.
4. From the root run `pnpm run deploy`. Open the deployed HTTPS URL and confirm that it matches `APP_ORIGIN`. If the URL changed, update the origin and deploy again. Run the smoke test and verify downloads on two separate networks. Check Cloudflare and B2 usage, limits and billing alerts before public use.

### Optional services

| Feature | Required setup |
| --- | --- |
| [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/generate-credentials/) | Set `CF_TURN_TOKEN_ID` to the TURN key ID and `CF_TURN_API_TOKEN` to its secret. The Worker returns credentials with a 600-second lifetime. |
| [Google Drive](https://developers.google.com/drive/api/guides/manage-downloads) | Enable Drive API and Google Picker API, configure the origin-restricted public key as `VITE_GOOGLE_PICKER_KEY` and the numeric project number as `VITE_GOOGLE_APP_ID` before the web build, add test users, and create a web OAuth client with redirect URI `APP_ORIGIN/oauth/google`. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `TOKEN_ENCRYPTION_KEY` (32 random bytes in standard base64, e.g. `openssl rand -base64 32`). Keep this key stable or re-link accounts after rotation. |
| [Backblaze B2](https://www.backblaze.com/apidocs/s3-delete-objects) | Configure the private bucket and regional S3 endpoint in Wrangler. Use a bucket-scoped `B2_KEY_ID` and `B2_APP_KEY` with list, read, write and version deletion rights. Allow the web origin to PUT and GET, permit Range and Content-Type, and expose ETag and Content-Range. Configure one-day deletion of old versions and unfinished multipart uploads as backup. Test cleanup with [ListObjectVersions](https://www.backblaze.com/apidocs/s3-list-object-versions). |
| Reports and takedown | Generate separate random `REPORT_SALT` and `ADMIN_TOKEN` values. Authorized operators review the D1 `abuse_reports` table and call the takedown endpoint. Keep the admin token outside the browser. |

By default the B2 host must sign in through Google. An API client in a private demo can supply an operator-controlled `RELAY_HOST_TOKEN` to a trusted host instead. Leave this unset for public hosting. Never ship a shared operator token in frontend code.

## Operational boundaries

- SessionDO stores temporary room state, bounded ciphertext queues and activity. CodeLockDO reserves short aliases and tracks attempt windows. D1 stores host identities, encrypted Drive refresh tokens and reports. Analytics events contain counters and timings. Keep request headers, QR paths, OAuth callbacks and message bodies out of access logs.
- End or removal prevents new authorized requests. Already issued B2 links have a 120-second lifetime. Cleanup starts immediately and retries through alarms. Previously downloaded bytes, in-flight streams and established WebRTC channels require client-side handling. Close channels and cancel streams when access changes.
- Before public launch test actual OAuth callbacks, B2 multipart uploads, hidden-version cleanup, TURN connectivity and failure modes. Load and reliability targets in the PRD need real measurements.
