// All bounds are in the rig's coordinate system. Only the view pan uses CSS pixels.
/**
 * @typedef {{width: number, height: number}} Size
 * @typedef {{left:number,top:number,right:number,bottom:number}} Bounds
 */

/** Measure the deformed mesh, without a GPU readback. Older players may not expose it.
 * @param {any} player
 * @returns {Bounds|null}
 */
export function artBounds(player) {
  if (!player.meshVertices || !player.meshes || !player.rt?.p2l_mesh_opacity) return null;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (let i = 0; i < player.meshes.length; i++) {
    if (player.rt.p2l_mesh_opacity(player.rig, i) <= 0) continue;
    const xy = player.meshVertices(i);
    for (let j = 0; j < xy.length; j += 2) {
      left = Math.min(left, xy[j]);
      right = Math.max(right, xy[j]);
      top = Math.min(top, xy[j + 1]);
      bottom = Math.max(bottom, xy[j + 1]);
    }
  }
  if (!(right > left && bottom > top && Number.isFinite(right - left + bottom - top))) return null;
  return { left, top, right, bottom };
}

/**
 * Project the authored centre and approximate eye line (18% down from
 * the top of the standing figure) into the bottom-aligned window.
 * @param {Size} rig @param {import('./geometry.js').Rect} stage
 * @param {Bounds} rest @param {import('./geometry.js').Rect} [visible]
 */
export function faceOrigin(rig, stage, rest, visible) {
  const view = fitView(rig, stage, rest, rest, visible);
  const scale = view.zoom * Math.min(stage.width / rig.width, stage.height / rig.height);
  const eyeY = rest.top + 0.18 * (rest.bottom - rest.top);
  const y = stage.y + stage.height / 2 + view.y + (eyeY - rig.height / 2) * scale;
  return {
    x: Math.max(0, Math.min(1, 0.5 + view.x / stage.width)),
    y: y / (stage.y + stage.height),
  };
}

/** Leave well-framed rigs in the original 9:16 stage.
 * @param {Size} rig @param {Bounds} rest
 */
export function needsFraming(rig, rest) {
  const fit = Math.min(9 / 16 / rig.width, 1 / rig.height);
  return fit * (rest.bottom - rest.top) < 0.94;
}

/**
 * Target E-chan's standing height in the space below the bubble. Reserve 10% on
 * each side for movement. Lock the camera to the rest pose, shifting only as
 * far as necessary at the edge, shrinking only if the pose exceeds the stage.
 * @param {Size} rig @param {Size} stage @param {Bounds} rest @param {Bounds} pose
 * @param {import('./geometry.js').Rect} [visible] part of the stage inside the work area
 */
export function fitView(rig, stage, rest, pose, visible) {
  const { width, height } = stage;
  const area =
    visible && visible.width > 0 && visible.height > 0 ? visible : { x: 0, y: 0, width, height };
  const pad = Math.min(area.width, area.height) * 0.01;
  const scale = Math.min(
    (height * 0.94) / (rest.bottom - rest.top),
    (width * 0.8) / (rest.right - rest.left),
    (area.width - 2 * pad) / (pose.right - pose.left),
    (area.height - 2 * pad) / (pose.bottom - pose.top)
  );
  /** @param {number} size @param {number} center @param {number} start @param {number} end */
  const shift = (size, center, start, end) =>
    Math.max(pad - start * scale, Math.min(size - pad - end * scale, size / 2 - center * scale));
  return {
    zoom: scale / Math.min(width / rig.width, height / rig.height),
    x:
      area.x +
      shift(area.width, (rest.left + rest.right) / 2, pose.left, pose.right) +
      (rig.width * scale - width) / 2,
    y:
      area.y +
      shift(area.height, (rest.top + rest.bottom) / 2, pose.top, pose.bottom) +
      (rig.height * scale - height) / 2,
  };
}
