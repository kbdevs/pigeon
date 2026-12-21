# Pigeon

## Sign in and add an account

1. Open [Pigeon](https://pigeon.karstenpalmer.com) or the Apple app. Select **Sign in with passkey**. Use the same synced passkey on all devices.
2. Select **Add account** in the empty inbox. For another account, use Settings on the web or the person with a plus sign in the app.
3. Enter the mailbox address and select Google, iCloud, Yahoo, Fastmail, AOL or Zoho. For Google Workspace, choose Google.
4. Use your provider’s link to create an app password. Enter it in Pigeon and select **Add** or **Add account**. Your provider must permit IMAP and SMTP access. Each address needs its own setup.

One person owns the mailbox. Each signed-in device can read and send mail from all connected accounts. Sign out on a device to end its session. Pigeon allows 32 sessions, each for up to 12 hours.

Your passkey provider and browser must support the WebAuthn PRF extension. This extension produces a secret for this passkey and website. Keep the original passkey in a password manager that syncs it. Pigeon has no password or key reset. A replacement passkey cannot decrypt existing mail. If native sign-in is unavailable on iOS 18 or later, select **Use your passkey in the browser**.

## Keyboard controls

| Action | Mac app | Web |
| --- | --- | --- |
| Find a command or mailbox | ⌘K | ⌘K or Ctrl+K |
| Pick a command | ↑ or ↓, then Return | ↑ or ↓, then Return |
| Close the menu | Esc | Esc |
| Compose | ⌘N | C |
| Add account | ⇧⌘A | ⇧⌘A or Ctrl+Shift+A |
| Inbox, Starred, Drafts | ⌘1, ⌘2, ⌘3 | ⌘K, then the mailbox name |
| Refresh | ⌘R | ⌘K, then Check mail |

On the web, use J and K to move, Return to open, R to reply, A to reply to all, F to forward, S to star, U to change read status and E to archive. Letter shortcuts are off while you type. Press ⌘Enter or Ctrl+Enter to send a draft.

## What syncs

The Worker checks mail when a signed-in client requests the mailbox directory. Open clients refresh about once a minute. Automatic checks cover up to three accounts at a time, starting with the oldest check. **Check mail** requests all accounts. No Mac service or private tunnel is required.

The first sync reads the newest 40 messages in each inbox. Later syncs retain cached messages while the provider still has them in the inbox. A sync can miss messages if more than 40 arrive between checks. Pigeon does not import the full folder history. Search covers the cached sender, subject and preview. Messages over 1 MiB or beyond the 5 MiB download budget for a check show headers only. Open these in the provider’s mail app. Pigeon stores drafts in its own database. Sending uses the provider’s SMTP server.

## Encryption

- The passkey private key stays with your passkey provider. After user verification, the app hashes the PRF result with SHA-256 and sends the derived key over HTTPS with the signed WebAuthn response. The Worker verifies the signature, origin, challenge and user verification.
- The Worker uses AES-256-GCM with a fresh random nonce and the record type and ID as authenticated data. It encrypts provider app passwords, mailbox addresses, message metadata, bodies, attachments and drafts. The database can still show record types, random IDs, sizes, revision counts, public passkey data and session expiry times.
- A device gets a random session token. The database holds its digest and an encrypted copy of the mailbox key. To unwrap that key the Worker needs both the device token and a Worker secret. The web client uses a secure HTTP-only cookie. Apple apps keep the token in the local Keychain. Protect signed-in devices.
- Pigeon uses HTTPS to Cloudflare, TLS for IMAP on port 993 and TLS for SMTP on port 465 or mandatory STARTTLS on port 587. Clients can negotiate hybrid X25519MLKEM768 on the Cloudflare connection. Support depends on the client and provider.
- The Worker decrypts mail and credentials in memory to sync and send. Your provider also processes mail. Pigeon cannot guarantee end-to-end encryption, post-quantum protection on every connection or encryption of copies outside Pigeon.

## Deploy a new instance

1. Install Node.js, npm and Bun. Install dependencies in the web and cloudflare directories from their lockfiles. Sign in to Wrangler and set CLOUDFLARE_ACCOUNT_ID for the account that owns your domain.
2. Choose your own Worker name and domain in [the Worker configuration](../cloudflare/wrangler.json). Keep RP_ID and the custom domain identical. Update the domain in the Apple app and [enrollment helper](../scripts/pigeon-enroll). Update the Apple team and bundle ID in the Worker’s association response and [XcodeGen project](../apple/project.yml).
3. Run [the deploy script](../scripts/pigeon-deploy). It builds the web assets and deploys the Worker. Until you set the secrets, the service rejects sign-in.
4. In Cloudflare, add two encrypted Worker secrets named MAIL_KEY and ENROLLMENT_KEY. Generate a separate random 32-byte value for each. Encode each as 43 base64url characters without padding. Never commit the secrets. Keep MAIL_KEY stable across deployments. Rotating it ends existing sessions.
5. Run [the enrollment helper](../scripts/pigeon-enroll) on a device with a browser. Enter ENROLLMENT_KEY at its hidden prompt. Select **Create your passkey** within ten minutes. The Worker blocks further enrollment after registration. You can remove ENROLLMENT_KEY after setup.
6. Run the test script in [the Worker package](../cloudflare/package.json). Tests use simulated providers and a synthetic passkey. They never send mail.

For Apple builds, generate the project with XcodeGen from [project.yml](../apple/project.yml). Select Pigeon-macOS or Pigeon-iOS. Enable Associated Domains for the iOS App ID. Check that the webcredentials entry on the website matches the signed application identifier. Archive Pigeon-iOS to upload it to the matching App Store Connect app.
