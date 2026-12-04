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
| IP Control switched on                                  | Input selection with its state, and a reliable power on and off                                                                                                                                          |

Where Homey has a system capability the app uses it (`onoff`, `volume_set`, `volume_mute`,
`media_input` and the key capabilities), so Homey's own Flow cards apply. Only art mode and art
brightness are custom.

## Setting up

1. Turn the TV on. For input selection, switch on IP Control on the TV first: Settings, General,
   Network, Expert Settings, IP Remote.
2. In Homey, add a device from this app and pick the TV.
3. On the permission screen, ask the TV and choose Allow on it with its remote. Where the TV offers
   IP Control, ask for that too, while the TV shows television, and choose Allow again.
4. Choose the apps that get a button of their own on the device's button page. The app's Configure
   page in Homey changes them later, for each TV.

A TV that later forgets the permission shows as unavailable and says so. The same permission
screen opens from the device's settings under Repair, which also picks up IP Control once it has
been switched on.

On and off, and the Power button on the button page, switch the TV on and off. On The Frame, the
Art button switches art mode on and off. A TV that is already off stays off.

## Development

```
npm install
npm test            # node:test, against a fake TV
npm run typecheck   # strict TypeScript, tests included
npx homey app validate --level publish
npx homey app run   # on the Homey selected with `npx homey select`
```

`node tools/tv.mts <address> <command>` drives a real TV with the same client, for example
`features`, `pair`, `key KEY_HOME`, `art get_artmode_status`, `artworks`, `volume`.

The code is in three layers. `lib/protocol.mts` holds the wire formats as pure functions,
`lib/SamsungTv.mts` the client for one TV with its network edges injected, and
`lib/TvController.mts` and `lib/flows.mts` what the Homey device and its Flow cards do.
`lib/states.mts` is the TV's state machine: its states, and the next step from each toward each goal,
as a 2022 Frame showed them with its owner watching (`docs/protocol.md`, States as seen on screen).
Every transition goes through it, and `node tools/states.mts <address> <command>` walks a TV through
them one step at a time. The classes
under `drivers/tv` connect those to Homey and hold no logic of their own.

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
