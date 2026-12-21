# Pigeon

Pigeon is a personal email client for macOS, iPhone, iPad and the web. A Cloudflare Worker connects directly to your mail providers. One SQLite database in a Durable Object holds your encrypted accounts, inbox messages and drafts. You can turn off your Mac.

Sign in to [Pigeon](https://pigeon.karstenpalmer.com) with your passkey. Select **Add account** and enter an app password from your mail provider. Use the same synced passkey on each device. On Mac and web, press **⌘K** to find a command or mailbox.

[Setup, encryption, shortcuts and limits](docs/pigeon.md)

![Pigeon command menu with two sample inboxes](docs/pigeon-web.png)

![Pigeon inbox on iPhone with sample mail](docs/pigeon-iphone.png)

## Source

- [Apple](apple/) contains the SwiftUI apps for macOS and iOS.
- [Web](web/) contains the installable TypeScript client.
- [Cloudflare](cloudflare/) contains the Worker, mail adapters and tests.
- [Client](client/) and [libraries](libs/) contain the original Crypt desktop engine. Pigeon runs independently of that engine.

This fork includes code from [Crypt](https://github.com/anomalyco/crypt). The upstream repository has no application license. Check the rights for that code before you distribute it.
