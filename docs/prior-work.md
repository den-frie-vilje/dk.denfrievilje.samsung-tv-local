# Prior work on LAN-only control of Samsung Tizen TVs

Surveyed on 2026-12-03 from the projects' own repositories and documentation. Nothing here was
tested against a TV as part of the survey; what this app has verified on a real set is in
[protocol.md](protocol.md). Rows marked _(snippet)_ rest on a search-result summary only.

## Why now

Samsung announced a paid SmartThings API on 23 June 2026. Plans were released on 4 November 2026
and personal access tokens expire on 15 December 2026. Integrations that used the cloud for input
selection, picture mode and a full power-off of The Frame lose those unless they find a local path.
Sources: [the announcement](https://community.smartthings.com/t/a-new-enhanced-smartthings-api-experience/309947),
[Home Assistant's notice](https://community.smartthings.com/t/changes-to-the-smartthings-integration-for-home-assistant-what-s-happening-and-what-you-need-to-do/311942),
[homebridge-samsung-tizen issue 788](https://github.com/tavicu/homebridge-samsung-tizen/issues/788).

## Local control surfaces

| Surface                                                         | What it does                                                                     | On a 2022 Frame                                                       | Source                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Websocket remote, `samsung.remote.control`, ports 8001 and 8002 | Keys, text entry, app list and launch; token after an Allow prompt               | Works                                                                 | [samsung-tv-ws-api](https://github.com/NickWaterton/samsung-tv-ws-api)                                                                                                                                                                                                    |
| Websocket art channel, `com.samsung.art-app`                    | Art mode, artworks, upload, thumbnails, matte, slideshow, brightness, sensors    | Works; API 4.3.4.0, moving to 6.0.0.0 with the November 2026 firmware | same                                                                                                                                                                                                                                                                      |
| REST, port 8001                                                 | Device description, power state, app status, launch and close                    | Works                                                                 | same                                                                                                                                                                                                                                                                      |
| UPnP RenderingControl, port 9197                                | Absolute volume and mute                                                         | Works                                                                 | [homebridge-samsung-tizen](https://github.com/tavicu/homebridge-samsung-tizen)                                                                                                                                                                                            |
| IP Control, JSON-RPC over HTTPS, port 1516 (1515 up to 2019)    | Power on and off, input source, volume, picture mode, art mode; one token per TV | Works: answers `powerOn` in standby where Wake-on-LAN is ignored      | [xchwarze PR 236](https://github.com/xchwarze/samsung-tv-ws-api/pull/236), [openHAB PR 22079](https://github.com/openhab/openhab-addons/pull/22079), [Samsung's worksheet](https://image-us.samsung.com/SamsungUS/samsungbusiness/tv-ci-resources/Samsung-IP-Control.pdf) |
| Wake-on-LAN                                                     | Power on from powered down                                                       | Only shortly after power-off on wired sets                            | [openHAB binding](https://www.openhab.org/addons/bindings/samsungtv)                                                                                                                                                                                                      |
| Smart View SDK / MSF custom channels                            | Messages to an installed TV app                                                  | Launching web apps by URL ended after 2019                            | [Samsung developer docs](https://developer.samsung.com/smarttv/develop/extension-libraries/smart-view-sdk/receiver-apps.html)                                                                                                                                             |
| "MobileBFF" quick-settings channel                              | Picture and sound mode, inputs, without pairing                                  | Reported for 2024 and later only                                      | [TheFab21/ha-samsungtv-smart](https://github.com/TheFab21/ha-samsungtv-smart)                                                                                                                                                                                             |
| SmartThings local over OCF, port 5684                           | The TV connects to a local hub instead of the cloud                              | Tested on 2023 and 2024 sets only                                     | [Samstream](https://github.com/Mrslimon/samstream), [SmartThings-Local](https://github.com/QuiteYellow/SmartThings-Local)                                                                                                                                                 |
| Developer mode with a sideloaded app                            | Anything the Tizen web API allows, such as input switching                       | Untested on 2022; certificate lasts a year                            | [Samstream](https://github.com/Mrslimon/samstream)                                                                                                                                                                                                                        |
| DIAL, port 8080                                                 | Launch Netflix and YouTube by name _(snippet)_                                   | Unknown                                                               | [Samsung forum](https://forum.developer.samsung.com/t/does-samsung-tv-actually-support-dial/7478)                                                                                                                                                                         |
| AirPlay 2, HomeKit, Matter                                      | Casting from Apple devices; the TV is a Matter controller, not a device          | No control path found                                                 | [pyatv](https://postlund.github.io/pyatv/documentation/supported_features)                                                                                                                                                                                                |
| MDC (port 1515), legacy port 55000, PIN pairing on 8000/8080    | Signage sets and pre-2016 TVs                                                    | Not applicable                                                        | [python-samsung-mdc](https://pypi.org/project/python-samsung-mdc)                                                                                                                                                                                                         |

Unknown: what ports 9110, 9999 and 15500 on the set are for, and which model years still have
UPnP `MainTVAgent2`.

## Projects

| Project                                                                                                             | Language           | Protocols                          | Covers                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [NickWaterton/samsung-tv-ws-api](https://github.com/NickWaterton/samsung-tv-ws-api) 4.2.0                           | Python             | Websocket, REST, IP Control        | The full art API, with a capture from a 2022 Frame; the main reference for this app                            |
| [xchwarze/samsung-tv-ws-api](https://github.com/xchwarze/samsung-tv-ws-api) 3.0.7                                   | Python             | Websocket, REST                    | Upstream of the above                                                                                          |
| Home Assistant core `samsungtv`                                                                                     | Python             | Websocket, REST, UPnP              | Keys, apps, volume; no art mode                                                                                |
| [TheFab21/ha-samsungtv-smart](https://github.com/TheFab21/ha-samsungtv-smart) 9.7.2                                 | Python             | Websocket, IP Control, MobileBFF   | Sources, picture mode, art switch, matte, slideshow; tested on a 2022 Frame; local-only by default since 9.7.0 |
| [ollo69/ha-samsungtv-smart](https://github.com/ollo69/ha-samsungtv-smart)                                           | Python             | Websocket, UPnP, SmartThings       | Input and picture mode through the cloud only                                                                  |
| [tavicu/homebridge-samsung-tizen](https://github.com/tavicu/homebridge-samsung-tizen) 6.2.0                         | TypeScript         | Websocket, REST, UPnP, Wake-on-LAN | Keys, apps, volume, art mode on and off; no upload                                                             |
| [openHAB samsungtv binding](https://www.openhab.org/addons/bindings/samsungtv)                                      | Java               | Websocket, UPnP, IP Control        | IP Control merged on 26 October 2026                                                                           |
| [Samstream](https://github.com/Mrslimon/samstream) 0.4.3                                                            | Python, TypeScript | Local OCF, sideloaded app          | Input, picture mode, art, notifications                                                                        |
| [py-samsungtv](https://github.com/iloveicedgreentea/py-samsungtv)                                                   | Python             | IP Control                         | Picture and sound mode, input, volume                                                                          |
| [home-assistant-samsung-tv-ip-control](https://github.com/anjulahettige/home-assistant-samsung-tv-ip-control) 1.1.1 | Python             | IP Control                         | A list of 52 commands; tested on a 2025 set                                                                    |
| [framesmith](https://github.com/jeffmo/framesmith) 0.1.0                                                            | Rust               | Websocket                          | Art upload, matte, slideshow, brightness                                                                       |
| [frame-tv-art-manager](https://github.com/MikeO7/frame-tv-art-manager)                                              | Go                 | Websocket, Wake-on-LAN             | Art upload and rotation; needs Tizen 8                                                                         |
| [samsung-frame-connect](https://www.npmjs.com/package/samsung-frame-connect) 0.9.1                                  | JavaScript         | Websocket                          | The only Node library with art upload on the new API; no thumbnails, slideshow or events                       |
| [samsung-tv-remote](https://www.npmjs.com/package/samsung-tv-remote) 3.0.13                                         | JavaScript         | Websocket, Wake-on-LAN             | Keys only                                                                                                      |
| [hubitrep/SamsungTvRemote](https://github.com/hubitrep/SamsungTvRemote) 2.4.11                                      | Groovy             | Websocket, REST, SmartThings       | Hubitat driver                                                                                                 |
| [smartthings-samsung-tv-local](https://github.com/Stoeckie/smartthings-samsung-tv-local)                            | Lua                | Websocket, UPnP, REST              | States that sets from 2021 ignore `KEY_HDMIn`                                                                  |
| [qsys-samsung-plugin](https://github.com/bayside-church/qsys-samsung-plugin)                                        | Lua                | IP Control, Websocket              | Power, input, volume, art on and off                                                                           |

On Homey, [balmli/com.samsung.smart](https://github.com/balmli/com.samsung.smart) 2.2.2 is the
maintained LAN app: keys, apps, relative volume and Wake-on-LAN. It has no art mode, and its input
card needs a SmartThings token. No Homey app with Frame art control was found.

## Which path serves which feature on a 2022 Frame

| Feature                       | LAN path                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------- |
| Power on                      | IP Control `powerOn`; a power key over the websocket while in standby; Wake-on-LAN |
| Power off                     | IP Control `powerOff`; a held power key                                            |
| Television, art or standby    | REST power state plus the art channel's status                                     |
| Absolute volume and mute      | UPnP                                                                               |
| Keys, text, apps              | Websocket remote and REST                                                          |
| Input source, select and read | IP Control, and only while the TV shows television                                 |
| Picture mode                  | IP Control `pictureModeControl`, unverified on this model                          |
| Everything in art mode        | The art channel                                                                    |
| Casting a media URL           | UPnP AVTransport in principle; reported unreliable on newer firmware               |
| No LAN path known             | Energy reports, ambient light readings                                             |

## Open problems

- The art API changes with firmware. It was removed in 2022 and restored in firmware 1622; 2025
  Frames report standby while in art mode and ignore a held power key.
- IP Control has no public wire specification; every method list is reverse-engineered.
- Writing art mode through IP Control broke art mode on a 2024 Frame, sometimes needing a factory
  reset. This app switches art mode on the art channel only.
- TVs can forget a token after a long power-off, and IP Control keeps a single token per TV.
- One report has a 2024 set refusing the websocket ports altogether while port 1516 stays open.
- The tuned channel is not shown. IP Control's `getTVStates` has no channel field while the TV shows
  an HDMI input or art; whether it carries one while the TV shows its own tuner has not been
  checked (`node tools/tv.mts <address> ip` prints the reply).

## Hospitality features and on-screen text

Researched on 2026-12-03 for a 2022 consumer Frame (Tizen 6.5). No documented route puts text over the
picture on a consumer set.

- **Samsung's hotel platform** (Hotel Option menu on HTV models, LYNK Cloud, LYNK REACH with its ticker
  and welcome channel) runs only on hospitality hardware or through Samsung's cloud and on-site servers;
  no third-party LAN API is published. Sources: the 2022 HBU8000 installation guide, pp. 25-32
  (https://inquirecontent2.ingrammicro.com/User-Manual/1079377920.pdf), the LYNK Cloud brochure
  (https://images.samsung.com/is/content/samsung/assets/ch/business/samsung_lynk_cloud_solution_web.pdf)
  and the HTV sell sheet
  (https://images.samsung.com/is/content/samsung/p5/ca/business/hospitality-solutions/HTV_SellSheet.pdf).
- **The hidden hotel mode on consumer sets** is reached through the service menu. Samsung's own
  moderators warn it can void the warranty, owners report sets stuck in it with settings greyed out, and
  it offers nothing reachable over the LAN. Not pursued.
- **IP Control** has hospitality methods (`showHTVNotification` and others) that answer only on hotel
  TVs; a 2025 consumer Frame returned -32601 (TheFab21/ha-samsungtv-smart,
  `notes/QN55LS03FAFXZA/IPCONTROL_DECOMPILED.md`). Samsung's IP Command List 2023 names no on-screen
  text command; it does name picture, sound and source settings.
- **Samsung's native pop-up** can be raised only by an app on the TV: Samstream sideloads a notifier
  that calls the platform's notification manager (Mrslimon/samstream). It needs Developer Mode, a
  Samsung certificate and a reopen after each restart, and is tested on 2023 and 2024 sets only.
- **What this app does instead**, verified on the 2022 Frame: a message drawn as a picture, shown through
  the TV's media renderer, or as an artwork in art mode.
