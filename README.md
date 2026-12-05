# Samsung TV Local

A Homey app for Samsung Tizen TVs, The Frame included, that talks to the TV on the local network
only. It needs no Samsung account and no SmartThings token.

## What a TV gets

At pairing the app asks each TV what it supports and gives its device those capabilities and Flow
cards, nothing more.

| The TV has                                              | The device gets                                                                                                                                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any Tizen TV with the remote websocket (2016 and later) | On and off, volume and channel keys, remote key cards, text entry, apps, a web page in the browser                                                                                                       |
| A UPnP media renderer                                   | Cards to play a media address (video, live HLS stream or picture) and to stop it, and to show a message for some seconds: drawn as a picture on the Homey, or shown as an artwork on a Frame in art mode |
| UPnP volume                                             | A volume slider and mute, with their state                                                                                                                                                               |
| The Frame's art mode                                    | Art mode, art brightness, the artwork on show as the device's image, and the art cards: show, add, delete, mount, photo filter, favourite, slideshow, sensors                                            |
| IP Control turned on                                    | Input selection with its state, and a reliable power on and off                                                                                                                                          |

Where Homey has a system capability the app uses it (`onoff`, `volume_set`, `volume_mute`,
`media_input` and the key capabilities), so Homey's own Flow cards apply. Only art mode, art
brightness, the Screen picker and the app buttons are custom.

## Widgets

- **Remote** A compact remote after the Apple TV's: the screen's step across the top (Off, Art, On
  on a Frame; Off, On on other TVs), the app on screen when the TV can name it, a direction pad,
  Back, Home and Source, channel and volume, mute, and a row with the apps chosen for the TV. It
  follows the TV, also when someone uses the TV's own remote.
- **Message** A text and a duration, shown on the TV: as an artwork on a Frame in art mode,
  otherwise as a picture. With its switch on, a TV that is off turns on for the message, a Frame
  into art, and goes back to standby after it. Remove takes the message down before its time.
- **Art** A Frame's artworks: the piece on show with its mount, the others to pick from, mounts,
  photo filters, favourites, the slideshow and the art settings, and photos to add or delete.

## The screen

A Frame's states form a ladder: off, standby, art and on (television). The device page's Screen
picker and the remote widget's top row choose a step: Off is standby, Art is art mode, and On is
television, with whatever it shows, an input, Home or an app. A TV without art mode has Off and On.
Turning a TV on that went to standby from art brings it up in art, as the TV itself does.

Every change of state goes through one state machine (`lib/states.mts`): it reads the TV, takes
the next step, waits for the step to show, and reads again. Presses that come quicker than the TV
answers are not queued: the newest one takes over after the step under way, so the TV ends where
the last press asked.

## Setting up

1. Turn the TV on. For input selection, turn on IP Control on the TV first: Settings, General,
   Network, Expert Settings, IP Remote.
2. In Homey, add a device from this app and pick the TV.
3. On the permission screen, ask the TV and choose Allow on it with its remote. Where the TV offers
   IP Control, ask for that too, while the TV shows television, and choose Allow again.
4. Choose the apps that get a button of their own on the device's button page. The app's Configure
   page in Homey changes them later, for each TV.

A TV that later forgets the permission shows as unavailable and says so. The same permission
screen opens from the device's settings under Repair, which also picks up IP Control once it has
been turned on.

The app's Configure page also adds an app the TV does not list, by the address of its page in
Samsung's app catalogue.

## What the TV does not tell

- The TV answers for one app at a time, so only the known apps and the apps added on the Configure
  page are named and lit. Some apps, DRTV among them, say they are not running while on screen.
- The channel a tuner shows is not read: the TV's local interfaces do not report it.
- A Frame woken onto an input with no signal stays dark for 20 seconds or more before it lights.
- A 2022 Frame does not wake on Wake-on-LAN: the app wakes it over IP Control, or with the power key
  from standby.
- Sound on a soundbar or receiver ignores the volume slider; the volume keys still work.
- A Frame's art service can stop answering after a wake. The app restarts the TV over IP Control
  only when nobody is watching it; otherwise it says so.

## Development

```
npm install
npm run check       # typecheck, lint, formatting and tests, as before a commit
npm test            # node:test, against a fake TV
npm run lint:fix    # ESLint, with its fixes
npm run prettier    # Prettier, over everything it formats
npx homey app validate --level publish
npx homey app run   # on the Homey selected with `npx homey select`
```

Formatting is Prettier's and linting ESLint's, set up as Athom's own Homey CLI is. typescript-eslint
parses with TypeScript 6 until it supports TypeScript 7, which builds the app; the Homey CLI sets a
TypeScript app up the same way. Everything a module exports carries a doc comment in full
sentences: what it is for, from the reader's side, with types left to TypeScript. The Python tools
are formatted and checked with Ruff (`ruff format tools`, `ruff check tools`).

`node tools/tv.mts <address> <command>` drives a real TV with the same client, for example
`features`, `pair`, `key KEY_HOME`, `art get_artmode_status`, `artworks`, `volume`.

The code is in three layers. `lib/protocol.mts` holds the wire formats as pure functions,
`lib/SamsungTv.mts` the client for one TV with its network edges injected, and
`lib/TvController.mts` and `lib/flows.mts` what the Homey device and its Flow cards do.
`lib/states.mts` is the TV's state machine, built on XState: the next step from each state toward
each goal, as a 2022 Frame showed them with its owner watching (`docs/protocol.md`, States as seen
on screen), and the states between the steps. Its tests check every state it rests in and drive it
against a simulated Frame with random bursts of presses. `node tools/states.mts <address> <command>`
walks a real TV through it one step at a time. The classes under `drivers/tv` connect those to Homey
and hold no logic of their own.

`tools/icons.py` draws both icons from `art/sources`: Samsung's wordmark as samsung.com serves it,
Lucide's cloud-off icon (ISC, its notice travels inside the app icon), and the front-face perspective
of Homey's own TV icon. The store image was generated with Figma's image model and defocused; its
source is `art/sources/generated`.

`tools/app_icons.py` gives each app in `lib/knownApps.mts` a remote button of its own. Its icon is the
app's logo from Simple Icons (CC0) where that set has one. Samsung's own Internet and Gallery take a
Material Symbol. Every other app gets a short word from its name, set in Inter and drawn as outlines.
The apps' names and logos belong to their owners and only identify the apps.

[docs/protocol.md](docs/protocol.md) is the protocol reference and says what has been verified on
a real set. [docs/prior-work.md](docs/prior-work.md) surveys other projects that control these TVs
locally.

## Licence

Released under the GNU General Public License v3.0 or later; see [LICENSE](LICENSE).

Samsung, The Frame and related names are trademarks of Samsung Electronics. This is an independent
app, neither made nor endorsed by Samsung, and it reaches the TV over the local network only.
