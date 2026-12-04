/**
 * Where each mount's windows sit, in fractions of the screen (x0, y0, x1, y1), measured on a 2022 Frame
 * (QE43LS03B) from straight-on photos of tools/calibrate/picture.py under each mount (docs/mount-geometry.md).
 *
 * - `cover`: one window, and the picture is scaled to fill it, cropped to its shape.
 * - `fill`: one window, and the whole picture is stretched to it.
 * - `under`: the picture lies at its own size under a mount with holes, so each window shows the part of
 *   the picture beneath it. A composed layout puts one photo in each window.
 *
 */

/** One mount: how the picture fills it, and where its windows sit. */
export interface Mount {
  readonly picture: 'cover' | 'fill' | 'under';
  readonly windows: readonly (readonly [number, number, number, number])[];
}

const W = 3840;
const H = 2160;
const fraction = (x0: number, y0: number, x1: number, y1: number) =>
  [x0 / W, y0 / H, x1 / W, y1 / H] as const;

/** Each mount's geometry, by the TV's matte type. */
export const MOUNTS: Readonly<Record<string, Mount>> = {
  modernthin: { picture: 'cover', windows: [fraction(156, 178, 3684, 1982)] },
  modern: { picture: 'cover', windows: [fraction(315, 324, 3525, 1836)] },
  modernwide: { picture: 'cover', windows: [fraction(450, 449, 3390, 1711)] },
  // shortcut: Flexible and Shadow box were measured with a 16:9 picture only; a photo of another shape may get a window of its own shape
  flexible: { picture: 'fill', windows: [fraction(105, 101, 3736, 2059)] },
  shadowbox: { picture: 'fill', windows: [fraction(106, 112, 3734, 2048)] },
  panoramic: { picture: 'under', windows: [fraction(182, 731, 3651, 1415)] },
  mix: {
    picture: 'under',
    windows: [fraction(370, 377, 1352, 1783), fraction(1510, 377, 3470, 1783)],
  },
  triptych: {
    picture: 'under',
    windows: [
      fraction(403, 429, 1259, 1716),
      fraction(1489, 430, 2341, 1717),
      fraction(2579, 430, 3433, 1716),
    ],
  },
  squares: {
    picture: 'under',
    windows: [
      fraction(437, 681, 1211, 1468),
      fraction(1531, 680, 2310, 1470),
      fraction(2623, 681, 3421, 1470),
    ],
  },
};
