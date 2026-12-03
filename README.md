# Samsung TV LAN

A Homey app for Samsung Tizen TVs, The Frame included, that talks to the TV on the local network
only. It needs no Samsung account and no SmartThings token.

## What a TV gets

At pairing the app asks each TV what it supports and gives its device those capabilities and Flow
cards, nothing more.

| The TV has | The device gets |
|---|---|
| Any Tizen TV with the remote websocket (2016 and later) | On and off, volume and channel keys, remote key cards, text entry, apps, a web page in the browser |
| UPnP volume | A volume slider and mute, with their state |
| The Frame's art mode | Art mode, art brightness, the artwork on show as the device's image, and the art cards: show, add, delete, matte, photo filter, favourite, slideshow, sensors |
| IP Control switched on | Input selection with its state, and a reliable power on and off |

Where Homey has a system capability the app uses it (`onoff`, `volume_set`, `volume_mute`,
`media_input` and the key capabilities), so Homey's own Flow cards apply. Only art mode and art
brightness are custom.

## Setting up

1. Turn the TV on. For input selection, switch on IP Control on the TV first: Settings, General,
   Network, Expert Settings, IP Remote.
2. In Homey, add a device from Samsung TV LAN and pick the TV.
3. Choose Allow on the TV when it asks.
4. For input selection, open the device's maintenance actions and use Pair IP Control while the TV
   shows television, then choose Allow again.

On The Frame, off means art mode, as on its own remote; the device's settings can make it mean
standby.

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
`lib/TvController.mts` and `lib/flows.mts` what the Homey device and its Flow cards do. The classes
under `drivers/tv` connect those to Homey and hold no logic of their own.

[docs/protocol.md](docs/protocol.md) is the protocol reference and says what has been verified on
a real set. [docs/prior-work.md](docs/prior-work.md) surveys other projects that control these TVs
locally.
