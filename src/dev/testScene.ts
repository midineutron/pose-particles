import * as THREE from 'three/webgpu';
import { Fn, cos, float, hash, instanceIndex, instancedArray, sin, uniform, uint, vec2, vec3, vec4, If, color } from 'three/tsl';
import type { FramePixels, ParticleSim, RenderContext, SimConfig, SimInput } from '../core';

/**
 * Minimal deterministic ParticleSim used by the app shell and the determinism
 * harness. Stateful (positions integrate every step) so it exercises the same
 * failure modes as the real sim. Replaced by src/particles in T3.
 *
 * `nondeterministicProbe` exists only to prove the harness has teeth: when set,
 * it injects Math.random into the per-frame uniforms.
 */
export class TestScene implements ParticleSim {
  private renderer!: THREE.WebGPURenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10);
  private target!: THREE.RenderTarget;
  private computeInit!: THREE.ComputeNode;
  private computeStep!: THREE.ComputeNode;
  private material!: THREE.SpriteNodeMaterial;
  private sprite!: THREE.Sprite;
  private width = 0;
  private height = 0;
  private initialized = false;

  private readonly uTime = uniform(0);
  private readonly uDt = uniform(0);
  private readonly uSeed = uniform(0, 'uint');
  private readonly uEnergy = uniform(0);

  constructor(private readonly nondeterministicProbe = false) {}

  async init(ctx: RenderContext, config: SimConfig): Promise<void> {
    this.renderer = ctx.renderer;
    this.width = config.width;
    this.height = config.height;
    this.uSeed.value = config.seed >>> 0;
    this.camera.position.z = 1;
    this.target = new THREE.RenderTarget(config.width, config.height, { depthBuffer: false });

    const count = config.count;
    const pos = instancedArray(count, 'vec2');
    const vel = instancedArray(count, 'vec2');
    const seed = this.uSeed;

    this.computeInit = Fn(() => {
      const i = instanceIndex.mul(uint(3)).add(seed.mul(uint(2654435761)));
      pos.element(instanceIndex).assign(vec2(hash(i), hash(i.add(uint(1)))).mul(2).sub(1));
      vel.element(instanceIndex).assign(vec2(0, 0));
    })().compute(count);

    this.computeStep = Fn(() => {
      const p = pos.element(instanceIndex);
      const v = vel.element(instanceIndex);
      const t = this.uTime;
      const force = vec2(sin(p.y.mul(3.1).add(t)), cos(p.x.mul(2.7).sub(t.mul(0.7)))).mul(float(0.6).add(this.uEnergy));
      v.assign(v.mul(0.96).add(force.mul(this.uDt)));
      p.addAssign(v.mul(this.uDt));
      If(p.x.abs().greaterThan(1), () => { p.x.assign(p.x.negate().clamp(-1, 1)); });
      If(p.y.abs().greaterThan(1), () => { p.y.assign(p.y.negate().clamp(-1, 1)); });
    })().compute(count);

    this.material = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    this.material.positionNode = vec3(pos.element(instanceIndex), 0);
    this.material.colorNode = vec4(color(0.35, 0.6, 1.0), 0.6);
    this.material.scaleNode = float(2 * 3 / config.height);
    this.sprite = new THREE.Sprite(this.material);
    this.sprite.count = count;
    this.sprite.frustumCulled = false;
    this.scene.add(this.sprite);
    this.updateCamera();

    await this.renderer.computeAsync(this.computeInit);
    this.initialized = true;
  }

  step(input: SimInput): void {
    if (!this.initialized) throw new Error('TestScene.step before init');
    const { clock, features } = input;
    this.uTime.value = clock.timeSec;
    this.uDt.value = 1 / clock.fps;
    this.uEnergy.value = features.low;
    if (this.nondeterministicProbe) this.uTime.value += Math.random() * 1e-3;
    this.renderer.compute(this.computeStep);
  }

  render(): void {
    this.renderer.setRenderTarget(this.target);
    this.renderer.setClearColor(0x000000, 1);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(null);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.target.setSize(width, height);
    this.material.scaleNode = float(2 * 3 / height);
    this.material.needsUpdate = true;
    this.updateCamera();
  }

  async readPixels(): Promise<FramePixels> {
    const data = await this.renderer.readRenderTargetPixelsAsync(this.target, 0, 0, this.width, this.height);
    return { width: this.width, height: this.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  }

  dispose(): void {
    this.scene.remove(this.sprite);
    this.material.dispose();
    this.target.dispose();
    this.initialized = false;
  }

  private updateCamera(): void {
    const aspect = this.width / this.height;
    this.camera.left = -aspect;
    this.camera.right = aspect;
    this.camera.updateProjectionMatrix();
  }
}
