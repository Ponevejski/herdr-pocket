![Herdr Pocket — your agents, in your pocket](docs/cover.png)

# Herdr Pocket

A pocket remote for [herdr](https://herdr.dev) agents on your iPhone: a list of agents with live status, a
messenger-style chat with each one, buttons for answering questions and permission prompts, photos and screenshots
for the agent, starting new agents, and push notifications when an agent finishes or needs you. Works at home over
Wi-Fi or from anywhere through a Cloudflare Tunnel.

It is a remote control, not another agent: the server on your Mac reads what herdr already shows and types into
terminals only what you send from the phone. One Node.js file with no dependencies plus a web app you add to the
Home Screen.

The interface follows the phone's language — English or Russian — and can be switched in Settings → Language.

## Requirements

- A Mac running your agents in [herdr](https://herdr.dev).
- Node.js 20 or newer: `brew install node`.
- An iPhone or iPad with iOS 16.4 or newer (web app push notifications arrived in 16.4).
- The chat view works with Claude Code agents. Other agents (Codex and others) get the terminal screen and keys.

## Install

```sh
git clone https://github.com/Ponevejski/herdr-pocket.git
cd herdr-pocket
node server.js install
```

The server is registered with launchd: it starts when you log in and restarts itself if it crashes.
Open http://localhost:8737 on the Mac — you'll see your agents, and a QR code and a **Pair a phone** button at the bottom.

Then pick how the phone connects.

### Option 1. From anywhere, via Cloudflare Tunnel (easiest)

You need a free [Cloudflare](https://dash.cloudflare.com) account and your own domain in it (you can buy one
right there under Domain Registration, about $10 a year). Then one command:

```sh
brew install cloudflared
node server.js tunnel herdr.your-domain.com
```

A browser opens: pick your domain and click Authorize. The command creates the tunnel and the DNS record and
restarts the server. The Mac keeps an outbound connection to Cloudflare and the phone uses a fixed address with a
real certificate, so neither your router nor a VPN on the Mac gets in the way.

Pair the iPhone: open http://localhost:8737 on the Mac → point the iPhone camera at the QR code → in Safari tap
Share → Add to Home Screen → open Herdr from the icon → press **Pair a phone** on the Mac and enter the code it
shows → enable notifications.

Cloudflare terminates TLS on its side (like any CDN), so the app encrypts everything once more between the phone
and the Mac — see [Security](#security) for what Cloudflare can and cannot see.
To turn the tunnel off: `node server.js tunnel off`.

### Option 2. Home only, over Wi-Fi

Everything stays on your home network. Once, at home: phone and Mac on the same Wi-Fi, VPN on the phone turned off.

1. Open http://localhost:8737 on the Mac — the QR code and the **Pair a phone** button are at the bottom.
2. Point the iPhone camera at the QR code. A setup page opens with three steps:
   download the certificate → install the profile (Settings → Profile Downloaded) →
   enable full trust (Settings → General → About → Certificate Trust Settings → "Herdr Pocket").
3. Once the page sees the certificate working, an "Open Herdr" button appears.
4. Share → Add to Home Screen. Open Herdr from the icon, press **Pair a phone** on the Mac and enter the code it shows.
5. Enable notifications on the card in the app.

If the `.local` address doesn't open, the Mac page also shows a numeric address (`http://192.168.…:8737`), but an app
added by IP address breaks when the router gives the Mac a different one.

## Update and uninstall

```sh
git pull && node server.js install   # update: settings, paired phones and the tunnel are kept (*)
node server.js uninstall             # stop the server and remove it from launchd
```

(*) Phones paired before end-to-end encryption was added have no key: after that update, pair them once more.

Data lives in `~/Library/Application Support/Herdr Pocket` — delete that folder to wipe everything
(plus `cloudflared tunnel delete herdr-pocket` if you set up the tunnel).

`install` copies the app into that folder (macOS doesn't let background processes read `~/Documents`).
The log is `~/Library/Logs/herdr-pocket.log`; errors that happen on the phone are reported there too.
While the server runs, a Mac on power doesn't go to sleep (`caffeinate -s`); on battery or with the lid closed it
sleeps as usual.

## Using it

- **List.** "Waiting for you" at the top — agents that asked something or finished — then agents grouped by project.
  The ring around the icon is the status; under the name — what the agent is doing right now or how it finished;
  on the right — how long it has been working. Agents that wait for you show two lines of their question or answer
  and a mark on the icon: `?` — asked, `✓` — finished. The dock at the bottom holds the filters (all, waiting, working)
  and "+". The line under the title shows whether the Mac is online and its battery. The list opens at once with what it
  showed last time and refreshes a moment later; when an agent changes state, its row glides to the new place.
  **Long-press a row** (right-click on the Mac) for the agent's actions without opening it — opening marks it as read.
- **Chat.** Agent messages, your messages, collapsed tool calls (tap "+12 more" to expand) and file edits as diffs
  (tap "app.js +3 −1"). "Load earlier" goes deeper into history; the ↓ button jumps to new messages.
  A finished agent opens at the start of its answer when the answer is longer than the screen. The time appears above
  a message after a pause; code blocks have a copy button. Text you typed but didn't send is kept for each agent.
  When other agents wait for you, the next one is shown right under the conversation — one tap and you're there.
  The chat comes from Claude Code's transcript files, so only Claude agents have it; others open the terminal screen.
- **The agent asks a question or wants permission.** A card with the options as buttons appears — a tap answers
  right away, like pressing the number in the terminal. "Your own answer…" sends free text. Typing into the regular
  message field instead dismisses the question (like Esc) and sends your message.
- **Quick replies** above the input are sent with one tap. Edit the list in settings.
- **Photos and screenshots.** The camera button offers the photo library (screenshots included) and the camera, or
  pasting from the clipboard; long-press paste into the field works too. The photo is downscaled, stripped of metadata
  such as location, and saved on the Mac (`uploads/` in the data folder, kept for two weeks); the agent gets the path
  and reads the image itself. The file is outside the project, so an agent in manual permission mode asks once.
- **Tap the chat title** to mute the agent, notify even while you're at the Mac, rename it (the name is shown only in
  the app) or close the agent.
- **Notifications** come when an agent finishes or asks something — unless it's on the phone's screen at that moment.
  The number on the app icon is how many of them you haven't opened. iOS has no silent push, so the icon and the lock
  screen catch up when the next notification arrives or when you open the app: notifications about agents you've
  read, or answered on the Mac, are removed then.
- **New agent** — "+" in the dock: a recent project or any folder, Claude Code or Codex, a task (photos allowed),
  "plan first". The agent starts in a new herdr tab in that project's workspace.
- **Screen.** The button in the top right shows the agent's terminal as is, in color, with keys `1 2 3 ⏎ esc ↑ ↓ …`.
- **Stop** is the same as Esc in the terminal.
- **Back** — the button or a swipe from the left edge, in a chat and in settings. In a chat the button shows how
  many other agents are waiting for you. On iPad the list and the chat sit side by side.
- **Away from home.** With the tunnel it works the same as at home. Without it the app says the Mac isn't
  responding; notifications arrive anywhere.

Settings (the gear): notifications (what to send, quiet hours, muted agents), language, theme, accent color, text size,
compact list, quick replies, Face ID and the lock timeout, paired devices, Mac and tunnel status.

## Notifications

Sent when an agent finishes (with the start of its reply) or asks something (with the question, or the command that
needs permission). By default only when nobody has touched the Mac for over a minute; change that, quiet hours and
muted agents in settings. The text is encrypted with the phone's key: Apple delivers the notification but can't read it.

## Configuration

Almost everything is in the app itself (the gear). A few rare things are environment variables: set them once before
`node server.js install` (e.g. `AWAY_SEC=120 node server.js install`) and they are remembered. Reset with
`AWAY_SEC= node server.js install`.

| Variable | Default | What it does |
| --- | --- | --- |
| `AWAY_SEC` | `60` | How many seconds the Mac must be idle before a notification is sent. `0` — always send. |
| `PORT` | `8737` | Port of the setup page; the app itself uses the next one (`8738`). |
| `VAPID_SUBJECT` | `mailto:herdr-pocket@example.com` | Contact for the push service. Set your own `mailto:` if enabling notifications fails with `403 BadJwtToken`. |

## Security

The app can type into your terminals, so:

- the app works over HTTPS only; over plain HTTP the network gets just the setup page and the certificate;
- pairing is closed by default: a code exists only after you press **Pair a phone** on the Mac's own page, and only
  for 10 minutes, 5 attempts or one phone, whichever comes first. The rest of the time there is nothing to guess
  from the internet;
- end-to-end encryption: at pairing the phone and the Mac agree on a key (ECDH; the code travels sealed, never in
  the open), and from then on every request and answer is sealed with it (AES-256-GCM). Through the tunnel
  Cloudflare sees only that the phone talks to the Mac — when, how much, from which address — not the agents, the
  chat, the screen, the photos or what you send;
- that key is also the proof of who is asking: the cookie alone opens nothing, a captured request can't be sent
  again, and a changed one is refused;
- what encryption can't cover: the app's own code is still delivered through Cloudflare, so a Cloudflare that
  tampers with it on purpose could take the key. No web app can rule that out; if that's your threat model, use
  the home Wi-Fi option;
- requests from the tunnel arrive at the Mac from localhost but never get the Mac's own privileges;
- Face ID unlock (Settings → Security): the passkey lives on the phone and the server verifies its signature;
  if the app hasn't been used for longer than the chosen time, the server returns nothing until you confirm with Face ID;
- remove a device you no longer use in Settings → Paired devices;
- the certificate is issued by a local certificate authority restricted to `.local` names and private network
  addresses: even with its key nobody can forge a certificate for a real website (verified with Apple's trust checks);
- websites open in a browser on the Mac can't talk to the server (`Host` and `Origin` checks).

Install the certificate at home: the setup page is served over HTTP and could be tampered with on someone else's network.

All state is in `~/Library/Application Support/Herdr Pocket`: `state.json` (paired devices, push subscriptions,
the push key, notification settings, custom agent names), `certs/` and `uploads/` (photos from the phone).
Delete `state.json` and run `node server.js install` to unpair all devices.

## Limitations

- Without the tunnel it only works on the same Wi-Fi as the Mac; notifications work anywhere.
- The Mac must be on and awake: on power the server keeps it awake; on battery or with the lid closed it sleeps.
- "Load earlier" pages back through the last 1000 transcript entries; read older history on the Mac.
- Claude Code's transcript format is internal. If it changes, the chat disappears and the screen keeps working.
- Question cards are built from Claude Code's terminal screen. If its dialogs change, you get the terminal screen
  with keys instead of a card — you can still answer.
- There is no plan progress ("3 of 7"): agents rarely keep a task list, so there's nothing to show.

## Development

```sh
node server.js   # run in the terminal, without launchd
node test.js     # logic checks: transcript and dialog parsing, access, push encryption, Face ID
```

## License

MIT — see [LICENSE](LICENSE).
