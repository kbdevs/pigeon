# Pigeon

## Sign in and add an account

1. Open [Pigeon](https://pigeon.karstenpalmer.com) or the Apple app. Select **Sign in with passkey**. Use the same synced passkey on all devices.
2. Select **Add account** in the empty inbox. For another account, choose **Settings → Add account**. On iPhone or Mac, open Settings from the three-dot menu.
3. Enter the mailbox address and select Google, iCloud, Yahoo, Fastmail, AOL or Zoho. For Google Workspace, choose Google.
4. Use your provider’s link to create an app password. Enter it in Pigeon and select **Add** or **Add account**. Your provider must permit IMAP and SMTP access. For an iCloud custom address that shares an inbox, enter the address as an alias on the iCloud account.

Sign in once per app or browser profile. Pigeon keeps you signed in across restarts. The iPhone and Mac apps save your session in Keychain. On the web, Pigeon renews a 400-day cookie when you open Pigeon or refresh your inbox. If your browser removes the cookie, sign in again.

Each signed-in device can read and send mail from all connected accounts. Use **Sign out** before you leave a shared device. Pigeon keeps the 32 most recent sign-ins. Signing out on one device leaves the others signed in.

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

On iPhone, select the inbox name to switch mailboxes. **Personal**, **Work** and **School** each open as one combined inbox. To move an account to another group, open **Settings → Accounts** on iPhone or **Settings → Groups and Inbox** on Mac. Each device saves its own groups. Select an address to open that inbox or select **Inbox** to see mail from all accounts. Scroll down to load older mail.

To keep an account out of **Inbox**, turn it off in the same place, or under **Settings → Connected accounts** on the web. On iPhone, you can also hold the address in the mailbox list and select **Show in Inbox**. All your devices follow this choice. The account keeps its own inbox, and its mail still appears in its group, Starred and search.

For a new message, select **From** to change the sending account. Pigeon keeps the same draft when you switch. Replies and forwarded messages use the original account. On Mac and web, discarding a draft removes it from all devices immediately. On iPhone, you can undo sending, discarding, archiving and moving to Trash for 5 seconds. If you leave the app during that time, Pigeon finishes the action.

The Worker checks mail when a signed-in client requests the mailbox directory. The web client and the iPhone app keep a connection that tells them when mail changes. A browser tab closes it after a minute in the background and reconnects when you return. Other clients refresh about once a minute. Each check covers every account that was last checked more than 90 seconds ago, three at a time, and shows new mail as soon as its account answers. **Check mail** checks all accounts right away. No Mac service or private tunnel is required.

A refresh changes only what is different. The list, search results, an open email and anything you’re typing stay in place while new mail comes in.

If an account can’t sync, the mailbox list says why, such as an app password that stopped working or IMAP that is turned off. One message that Pigeon can’t read never stops the others. It shows what it can and tries the rest again.

The first IMAP sync reads the newest 40 messages in each inbox. Later checks keep cached messages while they remain in the inbox. If more than 40 messages arrive, Pigeon reads them in batches on successive checks. Search covers the cached sender, subject and preview. Pigeon can save only the headers when an attachment is large or a sync reaches its download limit. When you open the message, Pigeon requests the missing text and HTML from the provider. Large attachments can still require the provider’s app. Pigeon stores drafts in its own database and sends through the provider.

## Draft with AI

On iPhone, swipe right on the message while you write, or select the sparkles above the keyboard. Say in a few words what the email should say, such as “thank them for replying”, and press Return. Pigeon writes the whole email, and a subject if a new message has none. Read it, change what you like and send it.

Swipe again to change the text, for example “shorter”. The arrow beside the sparkles brings back what was there before. Your words stay in the bar if something goes wrong.

Claude Sonnet 5.6 writes the draft through OpenRouter. The Worker sends your words, the draft, the subject, the names on the message and up to 24,000 characters of the message you answer. It removes links and email addresses. Only providers with zero data retention get the request. Nothing is sent until you ask for a draft. Your name comes from the mail people send you, so Pigeon can sign for you. This uses the same `OPENROUTER_API_KEY` as sorting.

## Inbox categories

The combined inbox and each individual inbox open on **Primary**. A refresh keeps the current selection.

| Filter | What appears here |
| --- | --- |
| **Primary** | Mail a person wrote to you, school or work mail about you, meeting invitations, requests for a reply and sign-in codes |
| **Transactions** | Receipts, orders, deliveries, pickups, invoices, bookings, payments and refunds |
| **Updates** | Security alerts, account changes, posted grades, news about an application you sent, build results, social activity, group announcements and informational newsletters |
| **Promotions** | Sales, discounts, rewards, new products, abandoned carts and anything asking you to buy, apply, visit or come back. College recruiting belongs here, even when a counselor signs it |
| **All Mail** | Every synced message in the selected inbox, including unsorted mail |

Pigeon asks the model to choose one category based on who sent the message and why. Mass mail can’t land in Primary. Pigeon recognizes it by the [unsubscribe header or link](../cloudflare/bulk.mjs) and doesn’t offer the model that choice. Replies, forwards and group discussions can contain one too, so for those the model decides. A receipt that includes a coupon still belongs in Transactions.

Sign-in codes skip the model. Pigeon finds them with [plain rules](../cloudflare/codes.mjs) and files the message in Primary, even when it carries an unsubscribe header. The code stays in the encrypted mail list.

Mail saved before December 21, 2026 was sorted without that check. For whatever is still in Primary, Pigeon asks the mail provider for the headers and then files the mass mail again. It reads headers only and doesn’t mark anything as read.

Apple’s Hide My Email shows every sender with an iCloud address. Pigeon reads the real sender from it, so a company behind it is sorted like any other company and shows its logo.

After an update to the sorter, Pigeon looks again at the labels that the update affects. It starts with the newest and keeps the old label until there is a new decision. The latest update looks once at everything in Primary that didn’t come from a personal address.

### Teach the sorter

On iPhone, hold a message, choose **Change category** and pick where it belongs. An open message has the same choice under **More**. The message moves at once on every device, and the sorter never touches it again. You can undo the move for 5 seconds.

After that, Claude Sonnet 5.6 rewrites the sorting prompt so that similar mail goes there too. It gets the current prompt, your choice, the sender’s name and domain, the subject and the first 1,500 characters, without links, addresses and long numbers. Pigeon tries every rewrite before it keeps it: the message you moved, your last eight lessons and [nine plain examples](../cloudflare/lessons.mjs) all have to land in the right filter. A rewrite that fails gets one more attempt. If that fails too, the old prompt stays and only your message moves. This takes about 10 seconds, and a note says what Pigeon learned. It then looks again at up to 120 messages in the filter you corrected, first from the same sender.

**Settings → Sorting rules** shows the whole prompt and what it learned from you. **Undo last change** takes back the last lesson. **Start over** returns to the original prompt, and you can undo that too. Your messages stay where you put them. The prompt and the lessons are encrypted like your mail.

Sign-in codes teach nothing, because a plain rule files them. Mass mail reaches **Primary** only from a sender you moved there yourself.

Each filter shows the unread count for the current inbox. On iPhone, the header shows the count for the open filter. Select it to show only unread mail. That choice applies to every inbox and stays on after you close the app, until you select it again. **Starred** always opens in full. A dot on a filter means mail arrived since you last opened it. On the web, use the arrow keys on the tabs or press ⌘K and type a category name.

To enable automatic sorting, set the Worker secret `OPENROUTER_API_KEY`. This authorizes paid [OpenRouter Decisions](https://openrouter.ai/docs/guides/features/decisions) requests for new mail across all accounts. Pigeon skips the initial import. Earlier mail remains in **All Mail** until you sort it.

New messages appear in **All Mail** as soon as they sync. Pigeon adds each message to a category when the model returns a decision. If sorting fails, the account shows **Sorting delayed**. Pigeon retries during sync after 1 minute, then 2 minutes, then 4 minutes. The delay doubles up to 24 hours. **Check mail** can retry a batch immediately.

For each decision, the Worker sends the sender’s base domain, up to 150 characters of the subject and up to 170 characters of the preview. When many messages wait, up to 12 share a request. It filters links, email addresses and common codes. The remaining text can still contain sensitive information. Pigeon uses `liquid/d1.3-ultra`, requires zero data retention, and disables data collection and fallback providers. It encrypts the result with the mail record.

### Copy a sign-in code

For an hour after a code arrives, iPhone and the web show it on a button in the list. Select the button to copy the code. Pigeon also marks the message as read. The open message shows the code above the text. On iPhone, you can hold a message and select **Copy code**, also when the code is older.

### Sort earlier mail

1. On iPhone or Mac, open the account menu and select **Settings**. On the web, open **Settings**.
2. Under **Sort earlier mail**, choose the first day to include. The range ends today. IMAP uses the provider’s received day. Microsoft Graph uses UTC.
3. Select **Estimate cost**, or **Count messages** on iPhone. Pigeon requests message IDs in each connected inbox, including messages outside the initial 40. It skips messages that already have a category or are waiting for automatic sorting. An estimate sends no message content to OpenRouter. Check for a warning about any inbox that Pigeon could not reach.
4. Select **Sort** with the displayed message count to start. Leave a signed-in client open to keep processing. You can close Settings and return to check progress. **Stop sorting** keeps completed batches. Requests already in progress can still incur charges.

Earlier versions saved some failed decisions as **Primary**. To review those labels on the web, open **Settings → Sort earlier mail** and choose **Recheck Primary**. Set the date and select **Estimate cost**. The estimate includes older Primary messages that may already be correct. Select **Recheck** to start. A confirmed result syncs to every device and stays out of future reviews.

The estimate uses 360 input tokens per message at $0.042 per million tokens, or about $0.015 for 1,000 messages. Actual usage and provider rates can change. The Worker saves an encrypted list of the selected IDs. If the connection drops, an active client can resume the work. Run a new estimate to retry unsorted messages.

For an owner-approved full pass, the operator can set the Worker variable `PIGEON_REPROCESS` to a new unique request ID. Each new ID authorizes one paid pass through every connected inbox, including mail that an older sorter filed. While an ID is set, Pigeon sorts mail that is already in the list first, newest first. Reusing an ID cannot restart a completed or cancelled pass. The next signed-in sync starts the work. Keep Pigeon open while it runs. The full pass replaces any older sorting job once all inboxes respond. It skips folders outside Inbox. Older messages load their bodies when opened.

The Worker keeps the request state, aggregate progress counts, update time and a short error code in private Cloudflare tables. These records contain no message text, account names or provider IDs.

## Test recordings on iPhone

The Debug and internal TestFlight builds include [Debuggah](https://github.com/kbdevs/debuggah). After sign-in, open **More → Settings → Open Debuggah**, shake the phone or hold two fingers on the app for about a second. Select **Start recording** and approve the iOS prompts. Tap the timer to stop. Open Debuggah again to replay, share or delete a recording.

Use sample mail. A recording can contain everything visible on screen and nearby voices. The app keeps these videos on the phone, separate from the encrypted mail database. **Live review on Mac** is off by default. Enabling it lets a paired Mac copy clips for that take. Sign-in and account credential entry disable the recorder.

## Images and open tracking

Pigeon blocks scripts. On iPhone and Mac, the reader loads remote images over HTTPS by default. A sender may learn that you opened a message. Turn off **Settings → Load images** on iPhone or **Load remote images** on Mac to load pictures only when you choose **Load images**. The web reader asks before loading remote pictures. To switch to the text version, choose **More → Show plain text** on iPhone or **Message options → Show plain text** on Mac. On iPhone, the earlier messages under a reply stay folded until you select the three dots.

Embedded PNG, JPEG, GIF and WebP pictures up to 256 KiB each can appear without a network request to the sender. Messages synced before Pigeon saved the picture IDs can still show those pictures as attachments.

Pigeon serves [Apple, TestFlight and Google icons](pigeon-icons.md) locally. For other eligible domains, the Worker requests an icon from Google’s favicon service using the base domain. It accepts PNG and JPEG files. Personal addresses at common shared mail providers show initials on iPhone and a neutral icon elsewhere. A logo does not verify the sender’s identity.

**Track opens** is off by default. When enabled on a draft, it adds a small remote image to the HTML copy. Pigeon adds no notice to the message. Some places require consent before you track opens, so check the rules for your recipients. **Tracked mail** shows the first image load, which can come from a mail proxy. A reader can also block images. This signal cannot confirm that a person read the message. Pigeon stores up to 200 records and does not save the viewer’s IP address or user agent in them. Stop tracking a message to delete its record and ignore later loads.

## Encryption

- The passkey private key stays with your passkey provider. After user verification, the app hashes the PRF result with SHA-256 and sends the derived key over HTTPS with the signed WebAuthn response. The Worker verifies the signature, origin, challenge and user verification.
- The Worker uses AES-256-GCM with a fresh random nonce and the record type and ID as authenticated data. It encrypts provider app passwords, mailbox addresses, message metadata, bodies, attachments and drafts. The mail list is compressed and encrypted in pages of 2,048 messages. Waking the Worker reads about one row per page, which keeps a large mailbox within Cloudflare’s daily row limits. Rows from the older layout stay in the database as a backup. The database can still show record types, random IDs, sizes, revision counts, public passkey data and the order of sign-ins.
- A device gets a random session token. The database holds its digest and an encrypted copy of the mailbox key. To unwrap that key the Worker needs both the device token and a Worker secret. The web client uses a secure HTTP-only cookie. Apple apps keep the token in the local Keychain. Protect signed-in devices.
- Pigeon uses HTTPS to Cloudflare, TLS for IMAP on port 993 and TLS for SMTP on port 465 or mandatory STARTTLS on port 587. Clients can negotiate hybrid X25519MLKEM768 on the Cloudflare connection. Support depends on the client and provider.
- The Worker decrypts mail and credentials in memory to sync and send. Your provider also processes mail. Pigeon cannot guarantee end-to-end encryption, post-quantum protection on every connection or encryption of copies outside Pigeon.

## Deploy a new instance

1. Install Node.js, npm and Bun. Install dependencies in the web and cloudflare directories from their lockfiles. Sign in to Wrangler and set CLOUDFLARE_ACCOUNT_ID for the account that owns your domain.
2. Choose your own Worker name and domain in [the Worker configuration](../cloudflare/wrangler.json). Keep RP_ID and the custom domain identical. Update the domain in the Apple app and [enrollment helper](../scripts/pigeon-enroll). Update the Apple team and bundle ID in the Worker’s association response and [XcodeGen project](../apple/project.yml).
3. Run [the deploy script](../scripts/pigeon-deploy). It tests and builds the web client, then deploys the Worker. Until you set the secrets, the service rejects sign-in.
4. In Cloudflare, add two encrypted Worker secrets named MAIL_KEY and ENROLLMENT_KEY. Generate a separate random 32-byte value for each. Encode each as 43 base64url characters without padding. Never commit the secrets. Keep MAIL_KEY stable across deployments. Rotating it ends existing sessions.
5. Run [the enrollment helper](../scripts/pigeon-enroll) on a device with a browser. Enter ENROLLMENT_KEY at its hidden prompt. Select **Create your passkey** within ten minutes. The Worker blocks further enrollment after registration. You can remove ENROLLMENT_KEY after setup.
6. Run the test scripts in [the Worker package](../cloudflare/package.json) and [the web package](../web/package.json). Tests use simulated providers, a synthetic passkey and invented mail. They never send mail.

For Apple builds, generate the project with XcodeGen from [project.yml](../apple/project.yml). The iPhone and iPad app requires iOS 26. Its screens are in `Sources/iOS`, the Mac screens are in `Sources/Mac`, and both share `Sources/Pigeon`. Select Pigeon-macOS or Pigeon-iOS. Enable Associated Domains for the iOS App ID. Check that the webcredentials entry on the website matches the signed application identifier. Archive Pigeon-iOS to upload it to the matching App Store Connect app.

For an internal TestFlight archive, pass `-xcconfig TestFlight.xcconfig` to Xcode from the Apple project directory. The [internal configuration](../apple/TestFlight.xcconfig) enables the recorder in the pinned Debuggah package and sets the microphone and motion usage descriptions. Export with `testFlightInternalTestingOnly` enabled. Standard Release archives omit the recorder and its permission prompts.

For Outlook on the web, [register a Microsoft Entra application](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) that accepts personal Microsoft accounts. Use the HTTPS root of your Pigeon domain, including the trailing slash, for the web redirect URI. Request delegated access for `offline_access`, `User.Read`, `Mail.ReadWrite` and `Mail.Send`. Set the Worker secrets `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`. The Outlook option appears when both secrets are present.
