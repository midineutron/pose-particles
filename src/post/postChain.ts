import * as THREE from 'three/webgpu';
import { exp, float, texture, uniform, uv, vec2, vec3, vec4 } from 'three/tsl';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import type { FramePixels, ResolvedParams } from '../core';
import { readPostParam, trailDecay } from './params';

/**
 * Bloom mip 0 height in pixels, independent of output resolution. BloomNode
 * blurs with fixed-size kernels per mip, so pinning mip 0 to a fixed height
 * keeps the glow the same fraction of the frame at 720p, 1080p and 4K.
 */
export const BLOOM_BASE_HEIGHT = 540;

/**
 * Hook for the Should-priority video layer (later task). The compositor draws
 * `texture` under the particles at `opacity`; nothing implements it yet.
 */
export interface BackgroundLayer {
  readonly texture: THREE.Texture;
  readonly opacity: number;
}

/**
 * Post chain: particles (HDR, cleared each frame) -> feedback trails
 * (ping-pong half-float targets) -> bloom -> exposure / soft-clip ->
 * sRGB RGBA8 output target -> blit to canvas.
 *
 * Every pass is a fixed full-screen draw with uniforms derived from params
 * and the fixed step, so the chain is deterministic. All spatial quantities
 * are in uv / height units, so it is resolution independent.
 */
export class PostChain {
  /** Render particles here (cleared by the caller each frame). */
  readonly sceneTarget: THREE.RenderTarget;
  private readonly trails: [THREE.RenderTarget, THREE.RenderTarget];
  private readonly output: THREE.RenderTarget;
  private readonly quad = new THREE.QuadMesh(new THREE.NodeMaterial());
  private readonly trailMats: [THREE.NodeMaterial, THREE.NodeMaterial];
  private readonly compositeMat = new THREE.NodeMaterial();
  private readonly blitMat = new THREE.NodeMaterial();
  private readonly trailTex: THREE.TextureNode;
  private readonly bloomNode: ReturnType<typeof bloom>;
  private readonly bgTex: THREE.TextureNode;
  private readonly blackTex: THREE.DataTexture;
  private flip = 0;
  private bloomReady = false;
  private width: number;
  private height: number;

  private readonly uDecay = uniform(0);
  private readonly uZoom = uniform(1);
  private readonly uExposure = uniform(1);
  private readonly uBloomStrength = uniform(0.8);
  private readonly uBloomRadius = uniform(0.4);
  private readonly uBloomThreshold = uniform(0.25);
  private readonly uBgOpacity = uniform(0);

  constructor(private readonly renderer: THREE.WebGPURenderer, width: number, height: number) {
    this.width = width;
    this.height = height;
    const hdr = { depthBuffer: false, type: THREE.HalfFloatType } as const;
    this.sceneTarget = new THREE.RenderTarget(width, height, hdr);
    this.trails = [new THREE.RenderTarget(width, height, hdr), new THREE.RenderTarget(width, height, hdr)];
    this.output = new THREE.RenderTarget(width, height, { depthBuffer: false });
    this.output.texture.colorSpace = THREE.SRGBColorSpace;

    const scene = texture(this.sceneTarget.texture);
    const makeTrail = (hist: THREE.RenderTarget) => {
      const m = new THREE.NodeMaterial();
      const huv = uv().sub(0.5).mul(this.uZoom).add(0.5);
      const h = texture(hist.texture, huv);
      // Outside the history (zoom out) contributes nothing.
      const inside = huv.x.greaterThanEqual(0).and(huv.x.lessThanEqual(1)).and(huv.y.greaterThanEqual(0)).and(huv.y.lessThanEqual(1));
      // Exponential moving average: trails smear energy over time without changing its steady-state total.
      m.colorNode = vec4(scene.rgb.mul(float(1).sub(this.uDecay)).add(h.rgb.mul(this.uDecay).mul(inside.select(float(1), float(0)))), 1);
      return m;
    };
    // trailMats[k] writes trails[k] and reads trails[1 - k].
    this.trailMats = [makeTrail(this.trails[1]), makeTrail(this.trails[0])];

    this.trailTex = texture(this.trails[0].texture);
    this.bloomNode = bloom(this.trailTex, this.uBloomStrength, this.uBloomRadius, this.uBloomThreshold);
    // BloomNode is a FRAME-update node: three would rerun it whenever its own rAF loop advances the
    // frame id (wall clock). render() drives it explicitly, exactly once per call.
    this.bloomNode.updateBeforeType = THREE.NodeUpdateType.NONE;
    this.blackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.blackTex.needsUpdate = true;
    this.bgTex = texture(this.blackTex);
    const hdrColor = this.bgTex.rgb.mul(this.uBgOpacity).add(this.trailTex.rgb).add(this.bloomNode.rgb);
    // Soft clip: linear near black, asymptotic to 1. Deterministic and monotonic.
    this.compositeMat.colorNode = vec4(vec3(1).sub(exp(hdrColor.mul(this.uExposure).negate())), 1);

    this.blitMat.colorNode = texture(this.output.texture, vec2(uv().x, uv().y));
    this.syncBloomScale();
  }

  /** Set per-frame uniforms from resolved params at the fixed step 1 / fps. */
  update(params: ResolvedParams, fps: number): void {
    const dt = 1 / fps;
    this.uDecay.value = trailDecay(readPostParam(params, 'post.trailHalfLife'), dt);
    // Zoom > 0 expands the history outward (sample closer to center).
    this.uZoom.value = 1 - readPostParam(params, 'post.trailZoom') * dt;
    this.uExposure.value = readPostParam(params, 'post.exposure');
    this.uBloomStrength.value = readPostParam(params, 'post.bloomStrength');
    this.uBloomRadius.value = readPostParam(params, 'post.bloomRadius');
    this.uBloomThreshold.value = readPostParam(params, 'post.bloomThreshold');
  }

  /** Hook for the video layer (not implemented in v1 core; see BackgroundLayer). */
  setBackground(layer: BackgroundLayer | null): void {
    this.bgTex.value = layer ? layer.texture : this.blackTex;
    this.uBgOpacity.value = layer ? layer.opacity : 0;
  }

  /** Run trails, bloom and composite; then show the result on the canvas. */
  render(): void {
    const r = this.renderer;
    const k = this.flip as 0 | 1;
    this.flip ^= 1;
    this.syncBloomScale();
    r.setRenderTarget(this.trails[k]);
    this.quad.material = this.trailMats[k];
    this.quad.render(r);

    this.trailTex.value = this.trails[k].texture;
    r.setRenderTarget(this.output);
    this.quad.material = this.compositeMat;
    // BloomNode creates its internal materials when the composite is first built.
    if (!this.bloomReady) {
      this.quad.render(r);
      this.bloomReady = true;
    }
    this.bloomNode.updateBefore({ renderer: r } as unknown as THREE.NodeFrame);
    r.setRenderTarget(this.output);
    this.quad.render(r);

    r.setRenderTarget(null);
    this.quad.material = this.blitMat;
    this.quad.render(r);
  }

  async readPixels(): Promise<FramePixels> {
    const data = await this.renderer.readRenderTargetPixelsAsync(this.output, 0, 0, this.width, this.height);
    return { width: this.width, height: this.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  }

  /** The finished frame (sRGB RGBA8), for consumers that want a texture rather than the canvas. */
  get outputTexture(): THREE.Texture {
    return this.output.texture;
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    for (const t of [this.sceneTarget, ...this.trails, this.output]) t.setSize(width, height);
    this.syncBloomScale();
  }

  dispose(): void {
    for (const t of [this.sceneTarget, ...this.trails, this.output]) t.dispose();
    for (const m of [...this.trailMats, this.compositeMat, this.blitMat]) m.dispose();
    this.bloomNode.dispose();
    this.blackTex.dispose();
  }

  private syncBloomScale(): void {
    // BloomNode sizes its mips from the drawing buffer, so normalize against that.
    const db = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    const h = db.y > 0 ? db.y : this.height;
    this.bloomNode.setResolutionScale(Math.min(1, BLOOM_BASE_HEIGHT / h));
  }
}
