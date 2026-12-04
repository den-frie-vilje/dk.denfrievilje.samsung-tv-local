# Protocol reference

The wire formats this app speaks, as implemented in `lib/protocol.mts` and `lib/SamsungTv.mts`.
Read from the sources named in [prior-work.md](prior-work.md), chiefly
[NickWaterton/samsung-tv-ws-api](https://github.com/NickWaterton/samsung-tv-ws-api) and its capture
of a wired 2022 Frame.

## Verified on a real set

On a QE43LS03BAUXXC (2022 Frame, wired, art API 6.0.0.0), 2026-12-03, with `tools/tv.mts`:

| Area | Result |
|---|---|
| Discovery | Advertises `_samsungmsf._tcp` with a TXT `id` holding the device's `uuid:` identifier. The REST `wifiMac` equals the MAC address the wired set answers ARP with. |
| Pairing | The remote channel hands out its token after Allow. The art channel then connects with that token and shows no prompt of its own. |
| Keys | `KEY_HOME` and `KEY_RETURN` are accepted. |
| App list | `ed.installedApp.get` is not answered. The quick-settings channel answers instead: `wss://<tv>:8002/api/v2/channels/com.samsung.tv.mobilebff`, which sends `notify.service.status` `ready` after `ms.channel.ready` and ignores requests before it; then `ms.channel.emit` of event `/sec/tv/appdata/mobilebff` with data `{"version":"0.2","id":"get.apptiles","seqId":"1","params":{}}` lists the home screen's tiles as `{appId: "d/webapp@<app id>", title, iconPath}`, inputs as `s/source.layer.hdmi@HDMI1`. Nine apps in 448 ms, 49 ms once the channel is open; `get.extsources` and `get.recent.apptiles` answer `[]`. The REST probe of known app ids remains for TVs that list nothing. |
| Art reads | `api_version`, `get_artmode_status`, `get_current_artwork`, `get_artmode_settings`, `get_content_list`, `get_matte_list`, `get_photo_filter_list`, `get_slideshow_status`, `get_device_info`. |
| Art mode | `set_artmode_status` on and off; the reply carries `status`, not `value`. |
| Art mode quirks | A request for the mode the TV is already in gets no reply and no event. Leaving art mode ended in television once and in standby once; the app checks and turns the TV on. The states as seen on screen are in the table below. |
| Art writes | `set_brightness`, `select_image`, `change_matte`, `set_photo_filter`, `delete_image_list`. Photo filter ids are capitalised: `None`, `Aqua`, `ArtDeco`, `Ink`, `Wash`, `Pastel`, `Feuve`. |
| Upload | `send_image` over the TLS side socket; `image_added` returns the id, in the form `MY_F0028`. |
| Thumbnail | `get_thumbnail_list` over the TLS side socket; the header's numbers arrive as strings and `fileType` is `jpeg`. |
| UPnP volume | With the TV's own speaker: `SetVolume` and `SetMute` take effect and read back at once. With an external speaker selected the TV answers success and changes nothing. |
| Media renderer | `GetProtocolInfo` lists about 30 types, among them `video/mp4`, MPEG-TS (`video/vnd.dlna.mpeg-tts`, `video/mpeg`), `image/jpeg` and `image/png`; no HLS type. Pushed with `SetAVTransportURI` and `Play`, an MP4, a JPEG and a live HLS playlist all played; the TV sends HEAD before each GET, and plays HLS whether it is announced as `application/x-mpegurl` or as MPEG-TS. `Stop` returns the transport to `STOPPED`. |
| Messages | A PNG drawn on the Homey (resvg WebAssembly with Inter; Node 22.23.5 on Homey Pro) and served from the app's own HTTP server at `http://<homey>:<port>/media/<id>.png` played through the renderer and was stopped after its seconds. In art mode the same picture went up as an artwork, and the previous artwork returned. |
| Image date | `send_image` keeps the `image_date` it is given, `2099:01:01 00:00:00` included, and `get_content_list` lists it back as sent. The app marks message pictures with that date and clears leftovers by it. `select_image` with `show: false` sets the artwork while the TV shows television, without bringing up art. |
| Art service | After the Frame was switched off and woken, its art channel stopped answering (no `ms.channel.ready`) while REST, the remote channel and IP Control answered. `powerControl` with `power: reboot` restarted the TV; it was back on its input after about 60 s, and the art channel answered again. It hung once more after a day of wakes; the restart then brought the TV back in standby, about 60 s later, with art working. The app restarts a Frame whose art channel does not answer twice in a row, but only when it was off, in standby or showing art; while it shows television it says so instead. |
| App probe | The REST probe of 191 ids takes about 1.3 s, eight at a time. The TV drops a connection now and then, several at once while the remote channel opens; one retry after 300 ms finds the app. `11091000000` answers 401. |
| Art settings | `set_color_temperature`, `set_motion_sensitivity`, `set_motion_timer` and `set_brightness_sensor_setting` take effect and read back through `get_artmode_settings`. `set_slideshow_status` took 15 (shuffled), 60, 720 and 10080 minutes and `off`, and `get_slideshow_status` reads them back; a TV that has had no slideshow reports an empty `category_id` and `type`. `get_matte_list` gives 10 matte types and 16 colours, `get_photo_filter_list` 7 filters. |
| Mattes | `change_matte` changes what the TV records, and the screen follows once the artwork is selected again. On one photo, `panoramic`, `triptych`, `mix` and `squares` are kept for good: later requests change only their colour, `none` gives the same type in black, and no form of the request (upper case, `portrait_matte_id`, both) releases them. `none`, `modernthin`, `modern`, `modernwide`, `flexible` and `shadowbox` go both ways. Samsung's own app composes the photos of the multi-image mats into one image (Create Mat). |
| Favourites and thumbnails | `change_favorite` on one of the person's own photos is refused (-7), as owners of 2022 Frames report since a firmware update; favourites hold Samsung's art. `get_content_list` gives each item a `category_id` (`MY-C0002` own photos, `MY-C0004` favourites, `MY-C0008` Samsung's art) and returns every category whatever is asked. A thumbnail is the picture alone: it is byte for byte the same with and without a mat. Samsung's own art (`SAM-…`) takes a mat. |
| Homey web API | A request body over about 1 MB is refused with "Payload Too Large" (1000 KB arrived, 1024 KB did not), so the art widget sends a photo in 512 KB parts of base64. A widget's routes are served at `/api/app/<app id>/widget/<widget id>/api/<path>`, and `Homey.getDeviceIds()` gives the id that `Device#getId()` returns. |
| IP Control | `createAccessToken`, `getTVStates`, `inputSourceControl` (read, and set to a connected input), `powerControl` off and on. Selecting an input with nothing connected answers "Server error". After `powerOn` the Frame comes up in what it showed before standby. In art mode on this firmware `getTVStates` still answers: `speakerSelect`, `volume`, `mute` (`muteOff`), `pictureSize`, `pictureMode` (`Ambient` in art mode), `soundMode` and `inputSource` (`HDMI1`), and no channel. |
| App status | `GET /api/v2/applications/<id>` answers `running` and `visible` separately: in art mode YouTube and Netflix were running and not visible. The app lights an app's button on `visible`. `visible: true` was seen for the Browser, Netflix and MUBI while on screen. DRTV (`3201901017732`, the only DR app installed) answered `running: false, visible: false` while its sign-in page showed, and DIAL (`http://<tv>:8080/ws/app/DRTV`) said `stopped`; DIAL also says `stopped` for Netflix while REST says it runs. Neither app-list request (`ed.installedApp.get`, `ed.edenApp.get`) is answered. The TV advertises, by SSDP, DIAL on 7678, the media renderer on 9197, IP Control on 9110 (with an empty service description) and screen sharing on 9119; none lists apps. |

Not exercised on the set: text entry, app launch and close, Wake-on-LAN from powered down, the held power key, and a TV
without token authentication.

## REST, port 8001

- `GET /api/v2/` gives `{ device: { PowerState: "on" | "standby", … } }`. No answer means the TV
  is powered down or off the network.
- `/api/v2/applications/<appId>`: `GET` for status (`running`, `visible`, `name`), `POST` to
  launch, `DELETE` to close. A `POST` gets the body `{}` because some TVs answer an empty one
  with a malformed response.

## Remote channel

`wss://<tv>:8002/api/v2/channels/samsung.remote.control?name=<base64 name>&token=<token>`, with a
self-signed certificate. TVs without token authentication use `ws://<tv>:8001/…` and no token.

- `ms.channel.connect` means connected; `data.token`, sometimes a number, is the token to keep.
  A first connection without a token puts an Allow prompt on the TV.
- `ms.channel.unauthorized`: access was denied on the TV. `ms.channel.timeOut`: nobody answered.
- A key: `{"method":"ms.remote.control","params":{"Cmd":"Click","DataOfCmd":"KEY_HOME","Option":"false","TypeOfRemote":"SendRemoteKey"}}`.
  `Cmd` is `Click`, `Press` or `Release`; a hold is a press, a wait and a release. Keys are paced
  300 ms apart.
- Text: `{"Cmd":"<base64>","DataOfCmd":"base64","TypeOfRemote":"SendInputString"}`.
- Apps: `ms.channel.emit` with event `ed.installedApp.get` lists them, where the firmware still
  answers; `ed.apps.launch` with `{action_type, appId, metaTag}` launches. `app_type` 2 is
  `DEEP_LINK`, anything else `NATIVE_LAUNCH`.

A short press of the power key toggles art mode on a Frame; holding it for 3.5 seconds powers the
set down.

## Art channel

`…/channels/com.samsung.art-app`, with the same token. Nothing may be sent before
`ms.channel.ready`.

Request: `{"method":"ms.channel.emit","params":{"event":"art_app_request","to":"host","data":"<JSON string>"}}`
where the inner JSON carries `request` and the same UUID as both `id` (old API) and `request_id`
(new API). Replies arrive as `{"event":"d2d_service_message","data":"<JSON string>"}`; an inner
`event` of `error` carries `error_code`. Nested lists are JSON strings again, and art API 6.0
sends them empty or HTML-escaped.

| Request | Fields | Notes |
|---|---|---|
| `get_artmode_status` | | `value`, or `status` on API 5 |
| `set_artmode_status` | `value: "on" \| "off"` | A change answers with a reply or only an `art_mode_changed` event; a request for the current mode answers with nothing |
| `get_content_list` | `category` | `MY-C0002` my photos, `MY-C0004` favourites, `MY-C0008` store |
| `get_current_artwork` | | |
| `select_image` | `content_id`, `show` | |
| `send_image` | `file_type`, `file_size`, `matte_id`, `portrait_matte_id`, `image_date`, `conn_info` | Upload, below |
| `get_thumbnail_list` | `content_id_list`, `conn_info` | Download, below |
| `delete_image_list` | `content_id_list` | |
| `change_matte` | `content_id`, `matte_id` | `<type>_<colour>` or `none` |
| `set_photo_filter` | `content_id`, `filter_id` | |
| `change_favorite` | `content_id`, `status` | |
| `get_artmode_settings` | | API 4 and later; older sets have `get_brightness` |
| `set_brightness`, `set_color_temperature`, `set_motion_timer`, `set_motion_sensitivity`, `set_brightness_sensor_setting` | `value` | |
| `set_slideshow_status` | `value` minutes or `off`, `category_id`, `type` | `set_auto_rotation_status` on Frames up to 2021 |

File transfer runs on a side socket the TV names in the reply's `conn_info`
(`ip`, `port`, `key`, `secured`): TLS when `secured`, opened no sooner than a second after the
reply. A file is a 4-byte big-endian header length, a header JSON and the bytes. An upload's
header is `{num, total, fileLength, fileName, fileType, secKey, version}`; the TV then pushes
`image_added` with the new `content_id`, without a request id, so uploads must not overlap.

Events the TV pushes on its own include `art_mode_changed`, `image_selected`, `image_added`,
`slideshow_image_changed` and `favorite_changed`.

## States, as seen on screen

On 2026-12-04 the 2022 Frame was walked through its states twice with `tools/states.mts`, one command
at a time, while its owner said what the screen showed. "Home" is Smart Hub's home screen, which opens
on its Art tab: Samsung's art menus and store.

| From | Command | Screen | What the TV reports |
|---|---|---|---|
| Art | `set_artmode_status` off | Home, on its Art tab, every time; `KEY_HOME` does not leave it | REST `on`, art `off` |
| Art | Short press of `KEY_POWER` | Television, on the input it last showed | REST `on`, art `off` |
| An app | Short press of `KEY_POWER` | The artwork | Art `on` |
| Television | `KEY_HOME` | Home, on its Art tab | Art `off` |
| Home or an app | IP Control `inputSourceControl` | That input | The app no longer `visible` |
| Home, an app, or television | `set_artmode_status` on | The artwork | REST `on`, art `on` |
| Art | `set_artmode_status` on again | No change, and no reply | |
| Anything | IP Control `powerOff` | Dark | REST `standby`; the art status keeps its last value |
| Art | `KEY_POWER` held 3.5 s | Dark: standby, not fully off | REST `standby`; IP Control answers |
| Standby | IP Control `powerOn` | Art if it showed art before standby; otherwise the input it last showed, as home and apps do not survive standby | REST `on` |
| Standby | `set_artmode_status` on | Dark; the TV refuses, yet the next wake into art leaves the screen dark | REST `standby` |
| Standby | `set_artmode_status` off | Dark; the next wake lands in the Art Store instead of art | REST `standby` |
| Dark art | `select_image` with `show: true` | The artwork | Unchanged: dark art and lit art read the same |
| Standby | Wake-on-LAN | Dark; it does not wake | REST `standby` |
| Home | `ed.apps.launch` (deep link) of the Browser | No change | The Browser `running`, not `visible` |
| Art, home, television | `POST /api/v2/applications/<id>` of the Browser | The Browser, leaving art and home too | The Browser `visible: true`, art `off` |
| Television | `POST /api/v2/applications/<id>` of Netflix | Netflix's profile screen, silent | Netflix `visible: true` |
| An app | `set_artmode_status` on | The artwork | The app no longer `visible` |

- The app reads three things: the REST power state, the art status, and an app's `visible`. Nothing
  tells dark art from lit art, or home from an input. Picture modes are the owner's own settings and
  are not read as a sign of the screen.
- `lib/states.mts` holds these states and the next step from each toward each goal; every transition
  the app makes goes through it, one step at a time, reading the TV after each. Walked again through
  the app on the same day, each transition reached what its owner saw: on into art and into television
  from either kind of standby, an app opened from standby, art from an app, and television from art.
  `KEY_SOURCE` opens the sources menu.
- With the owner on the TV's own remote, Homey's device page followed within its 10-second poll: a
  short press into art, Home, an app opened from home (its button lit), and a long press off.
- With the TV showing anything but art, its sound goes to the external speaker
  (`speakerSelect: external`), where UPnP mute changes nothing.

## Power state

| REST | Art status | State |
|---|---|---|
| no answer | | off |
| `standby` | anything | standby; art API 6.0 still reports art mode on |
| `on` | on | art |
| `on` | off | tv |

## UPnP RenderingControl, port 9197

SOAP `POST /upnp/control/RenderingControl1` with
`SOAPAction: "urn:schemas-upnp-org:service:RenderingControl:1#<action>"`: `GetVolume`,
`SetVolume` (`DesiredVolume`), `GetMute`, `SetMute` (`DesiredMute`), each with `InstanceID` 0 and
`Channel` Master.

## IP Control, port 1516

`POST https://<tv>:1516/` with a JSON-RPC 2.0 body and `Accept: application/json`, self-signed
certificate, one connection at a time. It has to be switched on in the TV's settings.

- `createAccessToken` with no parameters puts an Allow prompt on the TV, which must show
  television. The TV keeps one token; pairing again invalidates the previous one.
- Every other call carries `AccessToken`: `powerControl` (`power`: `powerOn`, `powerOff`),
  `inputSourceControl` (`inputSource`: `HDMI1`…), `getTVStates` (`inputSource`, `volume`, `mute`,
  `pictureMode`, …).
- In art mode and in standby the input and volume methods answer `-32601`.
- `artModeControl` exists and is not used here; see the open problems in prior-work.md.

## Wake-on-LAN

A 102-byte magic packet to UDP port 9, sent three times to the limited broadcast address, the
subnet's broadcast address and the TV itself.
