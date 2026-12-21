# Run Pigeon

## First sign-in

If you have a private setup link from the host, open it on your laptop or phone and go to step 2. Otherwise start on the host Mac.

1. Open Pigeon on the host Mac. Select **Create first passkey**. You can also open **Pigeon Passkey.command** in `~/Library/Application Support/Pigeon` from Finder.
2. Select **Create your passkey** within ten minutes. Save it in iCloud Keychain or a password manager that syncs to your other devices. Confirm the system prompt. If you cancel, reopen the launcher for a fresh link.
3. Select **Sign in with passkey** on each device. You can use a nearby phone with your passkey if the browser offers that option. The native apps open the system browser to verify the passkey. Return to Pigeon when prompted.

Only the host Mac can issue the first registration link. Open it on the device where you want to save your passkey. The setup link is private and works once. Registration itself grants no session. Pigeon has no password or recovery code. Keep your synced passkey available. Once you register it, the Mac cannot add a replacement through this launcher.

## Connect a mailbox

1. Select **Add Account** in Pigeon on the host Mac. You can also open **Pigeon Accounts.command** in Finder. The mail service pauses while the Crypt window is open.
2. Sign in to your provider and save the login in the Mac Keychain. If you use IMAP, configure outgoing mail before you close the setup window. SMTP uses implicit TLS on port 465 and verified STARTTLS on 587. Some providers require an app password or a registered OAuth client.
3. Quit Crypt with Command-Q. The mail service starts again. Keep the Mac awake and signed in. After a restart, sign in to macOS and unlock the Keychain.
4. For an installed web app, use **Add to Dock** in Safari or **Install Pigeon** in a browser that supports web apps.

Pigeon serves one person. Each device sees every account in this profile. Signing out of one device leaves the other sessions active. The Worker keeps up to 32 sessions for 30 days each. The web app uses a secure, HTTP-only cookie. The native apps keep their session in the device Keychain. They refresh when you return to the app and once a minute while you read mail. They show plain text and do not load external images.

Your email passwords and provider tokens stay on the host. Use the Pigeon account launcher to keep its Keychain entries separate from those of Crypt. The Worker handles mail in transit over HTTPS. A Durable Object stores the passkey public key, credential details, short-lived challenges and session digests. Your passkey private key stays with your passkey provider. The Worker sends requests through a private Cloudflare Tunnel. The engine listens on the Mac at `127.0.0.1:49789`. Do not create a public route to this port.

## Install on a new Mac

Use an Apple silicon Mac with Xcode, Node.js, Bun 1.5, XcodeGen and cloudflared. Sign in to Cloudflare with Wrangler and cloudflared. Use the same account for both.

1. Build the engine and install the dependencies.

   ```bash
   bash scripts/install-toolchain.sh && ./scripts/build --release && (cd web && bun install --frozen-lockfile && bun run build) && (cd cloudflare && bun install --frozen-lockfile && bun run test)
   ```

2. Create a dedicated tunnel with `cloudflared tunnel create pigeon-mail`. Save its UUID. Set the environment variables `TUNNEL_UUID` and `CLOUDFLARE_ACCOUNT_ID` to your values.
3. Install the service and create a Workers VPC service. The installer generates two separate keys on the first run. It keeps the existing keys and profile on later runs.

   ```bash
   scripts/pigeon-host install "$TUNNEL_UUID" && (cd cloudflare && bunx wrangler vpc service create pigeon-engine --type http --tunnel-id "$TUNNEL_UUID" --ipv4 127.0.0.1 --http-port 49789)
   ```

4. Copy `cloudflare/wrangler.json` to `cloudflare/wrangler.local.json`. Set `vpc_services[0].service_id` to the new VPC service ID. Choose a unique Worker name in your account. For a different domain, update the custom domain and RP_ID together, plus the origin in the Apple sources and the Mac launcher. Use a domain on your Cloudflare account. A passkey is bound to its original domain.
5. Run `scripts/pigeon-deploy`. This builds the web app, sends both keys to Worker secrets and prints the server URL. The native apps use the same fixed HTTPS address.
6. Check `scripts/pigeon-host status`. Both agents must be running. Open the Worker URL and follow the first sign-in steps above.

## Manage access

- The host uses `enrollment.key` only to request the first short-lived registration link. It cannot read mail or issue sessions. The Worker refuses new links after the first registration.
- The service key in `engine.key` is only for the Worker and the mail engine. If it changes, reinstall the host with the same tunnel UUID and deploy again.
- Each key must contain 32 random bytes encoded as 43 base64url characters with no padding. Keep both files private with mode `600` in `~/Library/Application Support/Pigeon`. Never commit keys or tunnel credentials.
- Use `scripts/pigeon-host stop` and `scripts/pigeon-host start` to control both agents. The `uninstall` command removes the agents and binaries. It keeps mail, keys and logs. Remove the Worker, VPC service and tunnel separately if you retire the host.

## Build the native apps

Run `xcodegen generate --spec apple/project.yml` and open `apple/Pigeon.xcodeproj` in Xcode. Use the **Pigeon-macOS** scheme for the desktop client and **Pigeon-iOS** for iPhone and iPad. Choose a signing team and bundle ID for your own builds. For TestFlight, archive the iOS scheme and upload it to the matching App Store Connect record. The iOS app contains the Swift client and its icons. The mail engine runs on the Mac.
