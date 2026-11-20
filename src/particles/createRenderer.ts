import * as THREE from 'three/webgpu';

/** Create a WebGPU-only renderer at an exact pixel size (pixel ratio 1). Throws if WebGPU is unavailable. */
export async function createRenderer(canvas: HTMLCanvasElement, width: number, height: number): Promise<THREE.WebGPURenderer> {
  if (!('gpu' in navigator)) throw new Error('WebGPU is not available in this browser');
  const renderer = new THREE.WebGPURenderer({ canvas, antialias: false, alpha: false });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  await renderer.init();
  const backend = renderer.backend as { isWebGPUBackend?: boolean };
  if (!backend.isWebGPUBackend) throw new Error('WebGPURenderer fell back to WebGL; WebGPU is required');
  return renderer;
}
