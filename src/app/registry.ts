/** The app's param registry: every param the real modules read, registered once. */
import { ParamRegistry } from '../core';
import { registerVisualParams } from '../particles';
import { POSE_SMOOTHING_PARAMS } from '../pose';

export function createAppRegistry(): ParamRegistry {
  const r = new ParamRegistry();
  registerVisualParams(r);
  r.register(...POSE_SMOOTHING_PARAMS);
  return r;
}
