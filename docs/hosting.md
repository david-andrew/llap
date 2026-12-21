# Keep a small group in touch

One volunteer can look after delivery for a whole group. Friends use their browsers. When someone sends a message, the volunteer's computer holds an encrypted copy so everyone else can pick it up later. The computer can be an older Linux laptop. It must be awake, connected and reachable at a stable HTTPS address when friends send or catch up. You can stop it and come back later.

Ask a volunteer something like this.

> Would you keep a small group chat available on a computer you can leave on? We’ll try it with three people first. You’d keep a private backup and let us know before moving or turning it off. We’ll keep our current chat for outages. [Here’s what’s involved.](https://302.social/host.html)

**Before deciding**, agree on who will run it and who to contact if it stops working. The volunteer and anyone admitted can see public profiles, posts, links, blocks, reports, participants in conversations, timing and approximate sizes. The volunteer may also see device addresses and holds any push subscription details. Chat text, letters and files are encrypted for participants' devices. Copies can survive removal. Only include people who understand the tradeoff. This is experimental software. Keep sensitive conversations elsewhere.

Start with a **new group**. Each installation has its own members and history. A volunteer can take over an existing installation by arrangement, using its original address. Starting a second service won't split traffic or copy a group. Joining a service never creates a personal link. App users can also exchange files or share live while online together without a group server.

## Try it on one computer

1. Install a maintained [Node.js](https://nodejs.org/en/download) version 24.12 or newer. A current LTS release is a good choice. Check `node --version`. No npm, packages or build step.
2. Download and extract [LLAP](https://github.com/david-andrew/llap/archive/refs/heads/main.zip) and [302.social](https://github.com/david-andrew/302.social/archive/refs/heads/main.zip). Open a terminal inside each folder as your regular user.
3. In the 302.social folder run `node server.mjs`. In the LLAP folder run `node examples/host.mjs start --local`. Keep both running.
4. Open the link in the indicated `start.txt` file using a fresh browser profile **on that computer**. Create a practice profile. Use **Invite a friend** and open the next invitation in a second browser profile. Use made-up names. Keep real identities, recovery files and practice profiles separate.
5. Stop both programs with Ctrl+C. To resume, repeat step 3. Add `--local` to other host commands for this practice data. For example, use `node examples/host.mjs check --local` while it runs.

The site uses `http://127.0.0.1:3020`. The invitation service uses `http://127.0.0.1:3021`. Keep both on loopback. Those addresses refer to the computer holding the browser. They won't work on a friend's phone. Use the steps below for real devices.

## Pick a stable address

Only the volunteer needs this step. Choose an address **separate** from the website. The website for the examples is [302.social](https://302.social/). You need LLAP and Node on the host. The website can stay on static hosting. Run only one writable copy for an address.

### At home without router changes

If the volunteer can use [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel), friends only need a browser. Check current availability and limits. This makes an internet-facing service, including for people outside Tailscale. The computer and network names appear in a [public certificate record](https://tailscale.com/docs/how-to/set-up-https-certificates). Enabling Funnel can also change who is allowed to publish services in the network. Get approval from its owner. Pick a different option if those names are private, the device will change soon or you need to move the address freely.

On a dedicated machine with Tailscale set up, check for existing services first.

```sh
tailscale serve status
tailscale funnel status
```

If anything is using the HTTPS port, stop here. A private service on the same port could become public. Check that port 3021 on the machine is free too. Use a dedicated port and keep it reserved for this group. Once ready, run the [foreground command](https://tailscale.com/docs/reference/tailscale-cli/funnel).

```sh
tailscale funnel 3021
```

Review the permission request, keep that window open and copy the HTTPS address printed by Funnel. Start LLAP in another terminal as below. To stop, press Ctrl+C in the Funnel terminal **before** stopping the group. Check `tailscale funnel status` again. Never expose a directory of files. Funnel has bandwidth limits. If it fails, keep the group offline while you investigate.

A [named Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) with a hostname you control is another option. Use a dedicated public hostname and route it to `http://127.0.0.1:3021`. A provider that handles HTTPS can see requests and credentials. Consider that before choosing one. [Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) have temporary addresses and lack the server-sent events used here.

### With a domain and a reachable machine

If you control a server or can route incoming web traffic at home, assign a dedicated name such as `group.example.org`. Point DNS at the server. Keep the name if you change machines. A home connection may require dynamic DNS. Some internet providers don't offer reachable addresses. Ask the machine or network owner before changing any settings.

For [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https), the server should be reachable on TCP ports 80 and 443. Replace the example name below. Review the current configuration with whoever runs the server and add this [reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) without disturbing other sites.

```caddyfile
group.example.org {
    reverse_proxy 127.0.0.1:3021
}
```

Keep 3021 private. Never route to an unrelated program on the same port. Forward the original request, authorization and response headers. Allow OPTIONS, GET and POST. Avoid response buffering on `/v1/updates`. Disable intermediary caching and logging of credentials, bodies and personal data. Apply request limits per client at the entry point. Test access from a phone off Wi-Fi before relying on the setup.

## Start the group

From the LLAP folder, as your regular user, substitute your chosen address. Use only the HTTPS address, with no path or invitation. Keep the terminal open.

```sh
node examples/host.mjs start https://group.example.org
```

1. Wait for **Invitation and browser checks passed**. The starter checks the running service, anonymous access, browser permissions and a public login challenge. This tests reachability from this machine. It cannot vouch for a provider or confirm that a friend can connect remotely.
2. Open `start.txt` privately at the exact location printed. **The first person to use this link becomes the organizer.** If someone else will organize, give that person the link through a trusted private channel. Avoid group chats, logs, screenshots and link shorteners. Use a browser they can return to.
3. The organizer checks the address, completes signup and backs up their personal profile. Each friend gets a separate link through **Settings → Invite a friend**. Links are single use and expire after 24 hours. Check each other in person before messaging. Follow the [first conversation guide](https://302.social/guide.html#group).
4. Agree on someone to contact for help. The organizer can volunteer through **Settings → Service status → Be the service contact**. Everyone admitted can then see their name and public profile key. If the host and organizer are different people, arrange how they’ll reach one another privately.

Use these in a second terminal in the LLAP folder.

```sh
node examples/host.mjs check
node examples/host.mjs backup "$HOME/group-copy-01"
node examples/host.mjs verify "$HOME/group-copy-01"
```

Stop the program with Ctrl+C. To start it again, run `node examples/host.mjs start` as the same user. The computer needs to stay awake for delivery. Try a regular restart and confirm that the site receives a fresh reply. If you turn this into a managed service, use an unprivileged account, a fixed data directory and the same Node version. Send SIGTERM and allow time for shutdown before restarting. Keep runtime logs private.

### If something goes wrong

| What you notice | Next step |
| --- | --- |
| No first link | Check the address, system clock and HTTPS routing. A failed check retries every minute. Before any first link is issued you can stop and run the start command with the corrected address. After issuance, use the original address. |
| Someone else is using the port | If this installation is already running, use `check`. Don't publish or stop an unfamiliar service. Choose a different unused local port for a new group and change the routing to match. |
| First link is missing, exposed or expired | While running, use `node examples/host.mjs renew`. This replaces unclaimed organizer links. If someone has already claimed one, it refuses. Investigate an unexpected claim before admitting anyone else. The private file usually disappears within ten seconds of signup. |
| A friend can't join | Check the exact service address and ask them to reopen the link in their original browser. Ask the organizer to issue a fresh link if needed. Check for a paused service first. |
| Older messages load slowly | Open **Service status**. Let downloads finish. Check the host terminal for memory, traffic or disk pressure. A normal reading needs to persist before the service speeds up. |
| Photos pause or a new invitation won't open | Check available drive space and the file allowance. Temporary files expire. For a persistent slowdown, reduce other work on the host or plan a move. |
| Acknowledged but still slow | An acknowledgment only means a person has seen the issue. It lasts up to two hours and clears if the problem worsens or changes. Keep another way to reach the group. A sleeping or disconnected service cannot report its own outage. |
| Signed history is almost full | Make and verify a fresh backup. Check whether the limits were set below the supported maximum. Faster hardware won't raise the app's history ceiling. Never delete old records to make room. |
| A person must lose access | Stop delivery, confirm the full public profile key and follow the [service access removal instructions](../README.md#run-an-invitation-only-relay) using this group's private `history.sqlite` and exact address. Keep prior backups private. A new block and a service removal do different jobs. |

## Protect a backup and move the group

Make a new backup regularly, after important access changes and before an upgrade. Use a different destination each time. The backup command includes committed changes while the service is running. The verify command checks the database, checksums and signed history in an isolated copy. It cannot establish who made the backup, whether it is up to date or whether every temporary file still exists.

**Backups are unencrypted.** Keep at least one recent verified copy on a different encrypted drive, accessible only to the operator. They include public history, encrypted messages, the temporary files present at the time and sensitive service state. Keep the folder private throughout any transfer. These copies cannot restore anyone's personal signing keys or passphrase. Each person should also back up their profile.

1. Agree to pause changes. Let everyone's devices catch up. Stop the old service. Make and verify a final backup from the stopped installation if possible. Never run two writable copies for the same group.
2. On the replacement host, get the same software or a compatible version. Transfer the complete backup folder privately. Use a new empty data folder. Set `LLAP_HOME` in this terminal and keep using this value every time you run this replacement.
3. Run the following with your own private paths.

```sh
export LLAP_HOME="$HOME/.local/share/llap/recovered"
node examples/host.mjs verify "$HOME/group-copy-final"
node examples/host.mjs restore "$HOME/group-copy-final"
node examples/host.mjs resume
```

4. Keep this copy offline during review. Compare **Settings → Service status → Compare saved history** on a current device with the same service address, change count and eight words. Read down the left column, then down the right. The grouped letters and numbers work too. For other languages set, for instance, `LLAP_LANGUAGE=spanish` before `resume`. Nobody should give you a passphrase or a profile backup.
5. Matching words mean those copies agree on the signed history. Both could be old. Check separately for newer changes, lost devices and removals. **Stop if uncertain or if the history differs.** Never ask someone to erase newer data. Confirm each returning person's **Profile code** with someone you trust. At least one existing organizer must return when there are active members. Review the resulting count before confirming. An interrupted review leaves delivery off.
6. Route the **original** service address to the new machine. Start with `node examples/host.mjs start` in the same terminal. Check one chat first. Reissue outstanding invitations and let people choose their chat alerts and contact role again. Those choices are cleared to avoid restoring stale access. If the old computer was lost or compromised, get help before reconnecting. A backup can contain still-sensitive access information.

Keeping an address across moves is easier with a domain you control. A name tied to a particular machine or provider can prevent a move. Decide who controls it before inviting people.

## Size and settings

Test your own machine with the [reproducible workload](../examples/profile-relay.mjs). These runs used Linux on a Dell Latitude 7490 (redfox, i5-8350U), Node 26.8.1, `COMPACT=1` and no real member data.

| Group | Signed changes | History | Database on disk | Peak relay memory |
| --- | ---: | ---: | ---: | ---: |
| Three people, one week | 308 | 0.3 MiB | 2.9 MiB | 81.8 MiB |
| Eight people, 180 days | 7,762 | 14.3 MiB | 48.5 MiB | 107.8 MiB |

Each simulated day has 30 small messages, ten links and three 120 KiB files for the group. Files use separate storage with 90 days of retention. The relay reopens a populated database, serves all members at once, reads a file and accepts a new message. The larger run took about five seconds to start and just over one second to serve all eight full histories on loopback. These are single runs. Allow extra memory and disk for the OS, backups, a web proxy, other activity and different workloads. A browser can use considerably more memory than the relay. Local checks exclude home internet, TLS and real push delivery.

```sh
COMPACT=1 node examples/profile-relay.mjs 7 3
COMPACT=1 node examples/profile-relay.mjs 180 8
```

The compact test passes `--max-old-space-size=80 --max-semi-space-size=4` to the relay process. You can put those options after `node` when running the starter on comparable loads. These are JavaScript heap tuning options. Process memory can be higher. A heap limit that is too small can terminate the process. Start with the normal command, watch actual memory and try limits on a practice copy first.

The starter saves these settings on **first** start. Later starts read `settings.json`. Stop the service, back it up and validate a change on a private copy first. The private folder defaults to `$XDG_DATA_HOME/llap/group` or `~/.local/share/llap/group`. Practice uses `practice` in place of `group`. Set `LLAP_HOME` to a dedicated absolute path to override either one. Use distinct locations. On Linux use mode 700 for private directories and 600 for their files. Keep them outside the download, any website and source control.

| First start variable | Saved field | Default |
| --- | --- | --- |
| `PORT` | `port` | 3021, bound only to 127.0.0.1 |
| `APP_ORIGIN` | `site` | https://302.social for live groups |
| `MAX_RECORDS` | `maxRecords` | 25,000 signed changes |
| `MAX_HISTORY_BYTES` | `maxHistoryBytes` | 20 MiB (20,971,520 bytes) |
| `MAX_MEDIA_BYTES` | `maxMediaBytes` | 64 MiB (67,108,864 bytes) |
| `MEDIA_DAYS` | `mediaDays` | 90 days |
| `MEMORY_MIB` | `memoryMiB` | Optional soft process target in MiB |
| `PUSH_CONTACT` | `pushContact` | Off. See [opt-in chat alerts](../README.md#offer-optional-chat-alerts) before giving the push providers a contact address. |

The starter enforces the reference browser's maximum history size. The first limit reached applies. It reserves 5% of each limit for safety changes such as revoking a device. A completely full disk can still prevent a save. See [what slows down first](../README.md#how-a-busy-host-protects-chat). Watch the terminal for changes. Only the host gets raw machine readings. Signed history space and a brief service report are visible to members.

If a group is nearing the history ceiling, keep larger files in temporary storage and plan together before the limit is reached. More volunteers can host **new** groups to share the work. Moving to a better computer can help with memory and traffic. There’s no automatic migration, merging of private services or supported way to compact a full signed history yet.
