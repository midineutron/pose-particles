import * as THREE from 'three/webgpu';
import { texture } from 'three/tsl';
import { Rng, deriveSeed, type FramePixels, type ParticleSim, type RenderContext, type ResolvedParams, type SimConfig, type SimInput, type VideoImage } from '../core';
import { PostChain, videoImageSize } from '../post';
import { densityScales } from './density';
import { buildCandidates, MAX_CANDIDATES } from './homes';
import { buildKernels, createBoneUniforms, createUniforms, type Kernels } from './kernels';
import { readParam } from './params';
import { BONE_COUNT, SkeletonTracker, imageToWorldScale } from './skeleton';

const STREAM_GPU = 1;
const STREAM_NOISE = 2;

/**
 * GPU particle body: homes sampled from the segmentation mask, bound to the
 * nearest bone in bone-local coordinates, driven by spring, curl noise, audio
 * displacement and joint-velocity ejection; then trails + bloom (src/post).
 *
 * Body presence: before any person is seen (e.g. before video start) every
 * particle is homeless and invisible, so frames are black. When a person
 * appears, each particle's first home is assigned and it appears in place,
 * fading in over `particles.fadeIn`. When the person disappears, springs
 * release and alpha fades over `particles.fadeOut` while curl noise disperses
 * the cloud; bindings are kept, so a returning body re-forms by springing back.
 *
 * Mask updates: on each new source frame (PoseFrame.sourceTimestampUs
 * change) a rebind pass re-samples particles whose home left the mask, plus a
 * seeded `particles.resample` fraction for gradual turnover. Between updates
 * homes follow the skeleton through their bone-local coordinates.
 *
 * Deterministic: reads only SimInput; one fixed step of 1 / fps per step().
 */
export class PoseParticleSim implements ParticleSim {
  private renderer!: THREE.WebGPURenderer;
  private post!: PostChain;
  private kernels!: Kernels;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10);
  private sprite!: THREE.Sprite;
  private readonly u = createUniforms();
  private readonly b = createBoneUniforms();
  private readonly tracker = new SkeletonTracker();
  private maskTexture: THREE.DataTexture | null = null;
  private count = 0;
  private width = 0;
  private height = 0;
  private presence = 0;
  private noisePhase = 0;
  private srcAspect = 0;
  private lastFrame = -1;
  private fps = 60;
  private params: ResolvedParams = {};
  private initialized = false;

  async init(ctx: RenderContext, config: SimConfig): Promise<void> {
    this.renderer = ctx.renderer;
    this.count = config.count;
    this.width = config.width;
    this.height = config.height;
    this.u.seedSalt.value = deriveSeed(config.seed, STREAM_GPU);
    const rng = new Rng(deriveSeed(config.seed, STREAM_NOISE));
    this.u.noiseOffset.value.set(rng.range(0, 100), rng.range(0, 100), 0);
    this.camera.position.z = 1;
    this.updateCamera();

    this.post = new PostChain(this.renderer, config.width, config.height);
    this.maskTexture = this.makeMaskTexture(1, 1, new Uint8Array(1));
    this.kernels = buildKernels(this.count, this.u, this.b, this.maskTexture, (t) => texture(t) as unknown as THREE.TextureNode);
    this.sprite = new THREE.Sprite(this.kernels.material);
    this.sprite.count = this.count;
    this.sprite.frustumCulled = false;
    this.scene.add(this.sprite);
    await this.renderer.computeAsync(this.kernels.init);
    this.initialized = true;
  }

  step(input: SimInput): void {
    if (!this.initialized) throw new Error('PoseParticleSim.step before init');
    const { clock, pose, features, params } = input;
    if (clock.frameIndex <= this.lastFrame) throw new Error(`frames must increase: ${clock.frameIndex} after ${this.lastFrame}`);
    this.lastFrame = clock.frameIndex;
    this.fps = clock.fps;
    this.params = params;
    const p = (id: string) => readParam(params, id);
    const dt = 1 / clock.fps;
    const u = this.u;

    // Placement: source frame aspect, held while unknown (no video yet); the mask aspect is a fallback for poses without source size.
    if (pose.sourceWidth > 0 && pose.sourceHeight > 0) this.srcAspect = pose.sourceWidth / pose.sourceHeight;
    else if (pose.mask) this.srcAspect = pose.mask.width / pose.mask.height;
    const outAspect = this.width / this.height;
    const { sx, sy } = imageToWorldScale(this.srcAspect || outAspect, outAspect, p('particles.fit'));
    u.imgScale.value.set(sx, sy);
    this.setVideo(input.video ?? null, outAspect, p('particles.fit'));
    const isNew = this.tracker.update(pose, sx, sy);
    // Placed image height / output height. Spatial params are authored for an image spanning the output
    // height (k = 1, e.g. 16:9 in 16:9); a letterboxed image (16:9 contained in 9:16, k = 0.32) scales them
    // so the body looks the same, only smaller, instead of 10x denser and 3x more scattered.
    const k = sy / 2;
    this.uploadBones();

    const fadeIn = p('particles.fadeIn'), fadeOut = p('particles.fadeOut');
    this.presence = this.tracker.present
      ? (fadeIn > 0 ? Math.min(1, this.presence + dt / fadeIn) : 1)
      : (fadeOut > 0 ? Math.max(0, this.presence - dt / fadeOut) : 0);

    this.noisePhase += p('particles.noiseSpeed') * dt;
    u.frame.value = clock.frameIndex >>> 0;
    u.dt.value = dt;
    u.aspect.value = outAspect;
    u.presence.value = this.presence;
    u.spring.value = p('particles.spring');
    const drag = p('particles.drag');
    u.dampHome.value = Math.exp(-drag * dt);
    u.dampFree.value = Math.exp(-drag * 0.25 * dt);
    u.noiseAmp.value = p('particles.noiseAmp') * k;
    u.noiseScale.value = p('particles.noiseScale') / k;
    u.noiseOffset.value.z = this.noisePhase;
    u.midBoost.value = 1 + p('particles.audioMid') * features.mid;
    u.lowPush.value = p('particles.audioLow') * features.low;
    u.highJitter.value = p('particles.audioHigh') * features.high * k;
    u.onsetKick.value = p('particles.audioOnset') * features.onset * k;
    u.bodyScale.value = k;
    u.present.value = this.tracker.present ? 1 : 0;
    u.emission.value = p('particles.emission');
    u.emitSpeed.value = p('particles.emitSpeed') * k;
    u.emitLife.value = p('particles.emitLife');
    u.emitCore.value = p('particles.emitCore') * k;
    u.emitReach.value = p('particles.emitReach');
    u.emitJoints.value = p('particles.emitJoints');
    u.ejectThreshold.value = p('particles.ejectThreshold');
    u.ejectRate.value = p('particles.ejectRate');
    u.ejectGain.value = p('particles.ejectGain');
    u.ejectSpread.value = p('particles.ejectSpread');
    u.ejectLife.value = p('particles.ejectLife');

    const d = densityScales(this.count, this.height, p('particles.size'), k);
    u.sizeWorld.value = d.sizeWorld;
    u.sizeVariation.value = p('particles.sizeVariation');
    u.alpha.value = p('particles.alpha') * d.alphaScale;
    u.hue.value = p('particles.hue');
    u.hueSpread.value = p('particles.hueSpread');
    u.saturation.value = p('particles.saturation');
    u.brightness.value = p('particles.brightness') * (1 + p('particles.audioLoudGlow') * features.loudness);
    u.speedHue.value = p('particles.speedHue');

    if (isNew && this.tracker.present) {
      this.uploadMask(pose.mask);
      u.resample.value = p('particles.resample');
      u.capsuleRadius.value = p('particles.capsuleRadius') * k;
      u.capsuleBlend.value = p('particles.capsuleBlend');
      this.renderer.compute(this.kernels.rebind);
    }
    this.renderer.compute(this.kernels.step);
  }

  render(): void {
    const r = this.renderer;
    r.setRenderTarget(this.post.sceneTarget);
    r.setClearColor(0x000000, 1);
    r.clear();
    r.render(this.scene, this.camera);
    this.post.update(this.params, this.fps);
    this.post.render();
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.post.resize(width, height);
    this.updateCamera();
  }

  readPixels(): Promise<FramePixels> {
    return this.post.readPixels();
  }

  /** The post chain (trails, bloom, video background). */
  get postChain(): PostChain {
    return this.post;
  }

  dispose(): void {
    if (!this.initialized) return;
    this.scene.remove(this.sprite);
    this.kernels.material.dispose();
    for (const buf of this.kernels.buffers) (buf.value as THREE.BufferAttribute & { dispose?: () => void }).dispose?.();
    this.maskTexture?.dispose();
    this.post.dispose();
    this.initialized = false;
  }

  /**
   * Video background, placed with the same image -> world mapping as the pose
   * (imageToWorldScale with the video's own aspect, which is the pose source's),
   * so a pixel of the source frame sits exactly under the particles for it. No
   * mirroring: pose and video are both in source image orientation.
   */
  private setVideo(video: VideoImage | null, outAspect: number, fit: number): void {
    const [w, h] = video ? videoImageSize(video) : [0, 0];
    const { sx, sy } = imageToWorldScale(w > 0 && h > 0 ? w / h : outAspect, outAspect, fit);
    this.post.setVideo(video, { scaleX: sx / (2 * outAspect), scaleY: sy / 2 });
  }

  private uploadBones(): void {
    const t = this.tracker;
    const bones = this.b.bones.array as THREE.Vector4[];
    const vel = this.b.boneVel.array as THREE.Vector4[];
    const vis = this.b.boneVis.array as number[];
    for (let i = 0; i < BONE_COUNT; i++) {
      bones[i]!.fromArray(t.bones, i * 4);
      vel[i]!.fromArray(t.boneVel, i * 4);
      vis[i] = t.boneVis[i]!;
    }
  }

  private uploadMask(mask: SimInput['pose']['mask']): void {
    const u = this.u;
    if (!mask) {
      u.hasMask.value = 0;
      u.candCount.value = 0;
      return;
    }
    const attr = this.kernels.candidates.value as THREE.StorageInstancedBufferAttribute;
    const c = buildCandidates(mask, 128, MAX_CANDIDATES, attr.array as Uint32Array);
    attr.needsUpdate = true;
    u.candCount.value = c.count;
    u.cellUv.value.set(c.cellU, c.cellV);
    u.grid.value.set(c.gridW, c.gridH);
    u.hasMask.value = 1;
    const cur = this.maskTexture!;
    if (cur.image.width === c.gridW && cur.image.height === c.gridH) {
      (cur.image.data as Uint8Array).set(c.grid);
      cur.needsUpdate = true;
    } else {
      const next = this.makeMaskTexture(c.gridW, c.gridH, c.grid);
      this.kernels.maskNode.value = next;
      cur.dispose();
      this.maskTexture = next;
    }
  }

  private makeMaskTexture(w: number, h: number, data: Uint8Array): THREE.DataTexture {
    const t = new THREE.DataTexture(new Uint8Array(data), w, h, THREE.RedFormat, THREE.UnsignedByteType);
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.needsUpdate = true;
    return t;
  }

  private updateCamera(): void {
    const aspect = this.width / this.height;
    this.camera.left = -aspect;
    this.camera.right = aspect;
    this.camera.updateProjectionMatrix();
  }
}
