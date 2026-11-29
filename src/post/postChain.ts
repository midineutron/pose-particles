import * as THREE from 'three/webgpu';
import { dot, exp, float, max, mix, select, texture, uniform, uv, vec2, vec3, vec4 } from 'three/tsl';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import type { FramePixels, ResolvedParams, VideoImage } from '../core';
import { readPostParam, trailDecay } from './params';

/**
 * Bloom mip 0 height in pixels, independent of output resolution. BloomNode
 * blurs with fixed-size kernels per mip, so pinning mip 0 to a fixed height
 * keeps the glow the same fraction of the frame at 720p, 1080p and 4K.
 */
export const BLOOM_BASE_HEIGHT = 540;

/**
 * Where the video image sits in the output, as the fraction of output width /
 * height it spans, centred (the sim's image -> world placement: contain /
 * cover letterboxing). Outside it the background is black.
 */
export interface VideoPlacement {
  readonly scaleX: number;
  readonly scaleY: number;
}

/**
 * Post chain: particles (HDR, cleared each frame) -> feedback trails
 * (ping-pong half-float targets) -> bloom -> exposure / soft-clip ->
 * video background composite -> sRGB RGBA8 output target -> blit to canvas.
 *
 * Video layer: composited under the finished (tone-mapped) particle image,
 * never fed into the trail feedback or bloom, so the video does not smear or
 * glow and keeps its own colours (exposure does not touch it). Blend
 * (post.videoBlend): normal = particles over the video with their brightest
 * channel as coverage; screen; add. All are `particles + video * weight`, so
 * opacity 0 leaves the particle image bit-identical to having no layer.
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
  private videoTex: THREE.VideoFrameTexture | null = null;
  /** Set by setVideo(), consumed (uploaded) by the next render(); undefined = keep the current background. */
  private pendingVideo: VideoImage | null | undefined = undefined;
  private videoW = 0;
  private videoH = 0;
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
  private readonly uBgBlend = uniform(0);
  private readonly uBgSaturation = uniform(1);
  private readonly uBgScale = uniform(new THREE.Vector2(1, 1));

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
    // Same colour space as the video textures that replace it (the decode is fixed when the shader is built).
    this.blackTex.colorSpace = THREE.SRGBColorSpace;
    this.blackTex.needsUpdate = true;
    const hdrColor = this.trailTex.rgb.add(this.bloomNode.rgb);
    // Soft clip: linear near black, asymptotic to 1. Deterministic and monotonic.
    const ldr = vec3(1).sub(exp(hdrColor.mul(this.uExposure).negate()));
    // Output uv (y up here) -> image uv (top-left origin; the image spans uBgScale of the output, centred).
    const buv = uv().sub(0.5).div(this.uBgScale).mul(vec2(1, -1)).add(0.5);
    this.bgTex = texture(this.blackTex, buv);
    const inImage = buv.x.greaterThanEqual(0).and(buv.x.lessThanEqual(1)).and(buv.y.greaterThanEqual(0)).and(buv.y.lessThanEqual(1));
    const rgb = this.bgTex.rgb;
    const sat = mix(vec3(dot(rgb, vec3(0.2126, 0.7152, 0.0722))), rgb, this.uBgSaturation);
    const video = sat.mul(this.uBgOpacity).mul(inImage.select(float(1), float(0)));
    const coverage = max(ldr.r, max(ldr.g, ldr.b));
    const weight = select(this.uBgBlend.lessThan(0.5), vec3(float(1).sub(coverage)), select(this.uBgBlend.lessThan(1.5), vec3(1).sub(ldr), vec3(1)));
    this.compositeMat.colorNode = vec4(ldr.add(video.mul(weight)), 1);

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
    this.uBgOpacity.value = Math.min(1, Math.max(0, readPostParam(params, 'post.videoOpacity')));
    this.uBgBlend.value = Math.round(readPostParam(params, 'post.videoBlend'));
    this.uBgSaturation.value = readPostParam(params, 'post.videoSaturation');
  }

  /**
   * Video background image for the next render(), or null for black. Uploaded
   * in render() (so a VideoFrame must stay open until then); skipped at opacity 0.
   */
  setVideo(image: VideoImage | null, placement: VideoPlacement): void {
    this.pendingVideo = image;
    this.uBgScale.value.set(placement.scaleX, placement.scaleY);
  }

  /** Run trails, bloom and composite; then show the result on the canvas. */
  render(): void {
    const r = this.renderer;
    this.syncVideo();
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
    this.videoTex?.dispose();
    this.videoTex = null;
    this.pendingVideo = undefined;
  }

  /**
   * Upload the pending video image (one copy per setVideo), or fall back to black.
   * The image is dropped right after: a VideoFrame may be closed once render() returns.
   */
  private syncVideo(): void {
    const pending = this.pendingVideo;
    this.pendingVideo = undefined;
    if (this.uBgOpacity.value <= 0) {
      this.bgTex.value = this.blackTex;
      return;
    }
    if (pending === undefined) return;
    const [w, h] = pending ? videoImageSize(pending) : [0, 0];
    if (!pending || w === 0 || h === 0) {
      this.bgTex.value = this.blackTex;
      return;
    }
    let t = this.videoTex;
    if (!t || this.videoW !== w || this.videoH !== h) {
      // A new size needs a new GPU texture; three allocates one per Texture object.
      t?.dispose();
      t = new THREE.VideoFrameTexture();
      t.colorSpace = THREE.SRGBColorSpace;
      this.videoTex = t;
      this.videoW = w;
      this.videoH = h;
    }
    t.setFrame(pending);
    this.bgTex.value = t;
  }

  private syncBloomScale(): void {
    // BloomNode sizes its mips from the drawing buffer, so normalize against that.
    const db = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    const h = db.y > 0 ? db.y : this.height;
    this.bloomNode.setResolutionScale(Math.min(1, BLOOM_BASE_HEIGHT / h));
  }
}

/** Display size of a video image; [0, 0] while a <video> has no current frame. */
export function videoImageSize(img: VideoImage): [number, number] {
  if ('videoWidth' in img) return img.readyState >= 2 ? [img.videoWidth, img.videoHeight] : [0, 0];
  return [img.displayWidth, img.displayHeight];
}
