# Mount geometry

Where the Frame draws each mount's windows, measured on a 2022 Frame (QE43LS03B) on 2026-12-04. The
numbers live in `lib/mounts.mts`; the widget draws mounts from them, and composing a layout fills them.

## How it is measured

1. `tools/calibrate/picture.py` draws a 3840 × 2160 picture of 120-pixel cells labelled A1 to AF18, a
   yellow line every 480 pixels and a red edge.
2. It goes up as a photo of its own (a layout mount stays on a photo for good), gets the mount in polar,
   and is shown in art mode.
3. A straight-on photo of the whole TV is measured with `tools/calibrate/measure.py` (layouts: each
   window's picture pixels, from the yellow lines inside it), `tools/calibrate/single.py` (single
   mounts: the window's place on the screen, the camera's tilt averaged out) or
   `tools/calibrate/whole.py` (a mount that shows the whole picture: the screen by brightness, which
   moiré on the mount does not upset, and the picture's edges from its lines, checked against its red
   edge). The photos stay out of the repository; they show the room.

## Findings

- **Layout mounts lie over the picture at its own size,** with holes: each window shows the part of the
  picture beneath it. Composing a layout therefore places each photo where its window is.
  - Panoramic: one strip, 3469 × 684, for one photo.
  - Mix: a portrait window 982 × 1406 and a wide one 1960 × 1406, for two photos.
  - Triptych: three 2:3 portrait windows, 856 × 1287, for three photos.
  - Squares: three squares of about 785, for three photos.
- **Single mounts scale the picture to fill one window,** cropping it to the window's shape:
  - Modern thin: 3528 × 1804. Modern: 3211 × 1511. Modern wide: 2941 × 1262.
- **Flexible shows the whole picture,** stretched to a window about 100 pixels in from every edge:
  3631 × 1958, wider than 16:9, so a 16:9 picture is stretched about 4 percent across. Two photos agreed
  to 4 pixels. Only a 16:9 picture has been measured; a photo of another shape may get a window of its
  own shape.
- Shadow box: not measured yet.
- The camera's angle leaves about ±12 picture pixels of uncertainty on the edges; a photo is cropped
  to fill its window, so that much does not show.

## Open

- Measure Shadow box, on the calibration copy `MY_F0053`.
- Then remove from the TV the calibration copies `MY_F0049` to `MY_F0053`, dated 2000-01-01 00:02 and
  00:03, and the ten mock photos `MY_F0037` to `MY_F0046`, dated 2000-01-01 00:00:01 to 00:00:10, and
  set the owner's own photo as the artwork again.
