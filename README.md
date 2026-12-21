# Pigeon

Pigeon is a personal email client for macOS, iPhone, iPad and the web. It uses the [Crypt](https://github.com/anomalyco/crypt) mail engine on one Mac. A Cloudflare Worker connects all your devices to the same inboxes and drafts.

Add each email account once on the Mac. Use your passkey to sign in to [Pigeon](https://pigeon.karstenpalmer.com) on each device. The passkey grants access to **all** connected accounts. Keep the Mac awake, online and signed in.

[Set up the host, deploy the Worker and build the apps](docs/pigeon.md)

![Pigeon showing sample messages from two accounts](docs/pigeon-web.png)

## Source

- `apple/` contains the SwiftUI apps for macOS and iOS.
- `web/` contains the TypeScript web app. You can also install it from your browser.
- `cloudflare/` contains the Worker, its configuration and the integration test.
- `scripts/pigeon-host` manages the Mac services and account setup.
- `client/` and `libs/` contain the Crypt engine, native account manager and mail protocols.

This fork includes upstream Crypt source. The upstream repository has no application license. Check the rights for that code before you distribute it.
