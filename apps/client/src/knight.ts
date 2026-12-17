import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { clone as cloneSkeleton } from "three/addons/utils/SkeletonUtils.js";
import { MOVEMENT, aimQToRadians, type PlayerState } from "@derp/simulation";

export type KnightClips = {
  idle: THREE.AnimationClip;
  run: THREE.AnimationClip;
  jump: THREE.AnimationClip;
  runSpeed: number;
};

export type KnightTemplateMetrics = {
  geometries: number;
  materials: number;
  textures: number;
  skinnedMeshes: number;
  bones: number;
  graphObjects: number;
};

export type KnightAsset = {
  readonly template: THREE.Group;
  readonly clips: KnightClips;
  readonly scale: number;
  readonly offset: THREE.Vector3;
  readonly textures: ReadonlySet<THREE.Texture>;
  readonly skeletons: ReadonlySet<THREE.Skeleton>;
  readonly metrics: KnightTemplateMetrics;
  dispose(): void;
};

export type KnightCharacterMetrics = {
  mixers: number;
  skinnedMeshes: number;
  bones: number;
  materials: number;
  graphObjects: number;
};

export type KnightCharacterState = "dead" | "idle" | "run" | "airborne";
type LiveState = Exclude<KnightCharacterState, "dead">;
type Direction = -1 | 1;
type XYZ = { x: number; y: number; z: number };

export type KnightCharacterDiagnostic = {
  id: string;
  lifeId: number;
  roomGeneration: number;
  state: KnightCharacterState;
  clip: string;
  actionTime: number;
  playbackDirection: Direction;
  facing: Direction;
  rootPosition: XYZ;
  hipsOffset: XYZ;
  headForward: XYZ;
};

const HIPS = "mixamorigHips";
const CHEST = "mixamorigSpine2";
const HEAD = "mixamorigHead";
const HIPS_TRACK = `${HIPS}.position`;
const FADE_SECONDS = 0.12;
const RISE_START = 23 / 30;
const APEX = 32 / 30;
const FALL_END = 40 / 30;
const LOCAL_X = new THREE.Vector3(1, 0, 0);
const PROTECTION_COLOR = new THREE.Color("#6fe9ff");

function hipsTrack(clip: THREE.AnimationClip): THREE.KeyframeTrack {
  const track = clip.tracks.find((candidate) => candidate.name === HIPS_TRACK);
  if (!track || track.times.length === 0 || track.getValueSize() !== 3)
    throw new Error(
      `Knight clip "${clip.name}" is missing a usable ${HIPS_TRACK} track`,
    );
  return track;
}

export function prepareKnightClips(
  source: readonly THREE.AnimationClip[],
  scale: number,
): KnightClips {
  function requiredClip(name: string): THREE.AnimationClip {
    const clip = source.find((candidate) => candidate.name === name);
    if (!clip)
      throw new Error(`Knight model is missing required clip "${name}"`);
    return clip;
  }

  const idleSource = requiredClip("idle");
  const runSource = requiredClip("standard run");
  const jumpSource = requiredClip("jump");
  const standing = hipsTrack(idleSource).values;
  const runValues = hipsTrack(runSource).values;
  const last = runValues.length - 3;
  const runSpeed =
    (Math.hypot(
      runValues[last]! - runValues[0]!,
      runValues[last + 1]! - runValues[1]!,
    ) *
      scale) /
    runSource.duration;
  if (!Number.isFinite(runSpeed) || runSpeed <= 0)
    throw new Error(
      'Knight clip "standard run" has no positive finite root-motion speed',
    );

  function inPlace(sourceClip: THREE.AnimationClip, jump: boolean) {
    const clip = sourceClip.clone();
    const values = hipsTrack(clip).values;
    const startZ = values[2]!;
    for (let index = 0; index < values.length; index += 3) {
      values[index] = standing[0]!;
      values[index + 1] = standing[1]!;
      values[index + 2] = jump
        ? standing[2]!
        : standing[2]! + values[index + 2]! - startZ;
    }
    return clip;
  }

  return {
    idle: inPlace(idleSource, false),
    run: inPlace(runSource, false),
    jump: inPlace(jumpSource, true),
    runSpeed,
  };
}

type Resources = {
  geometries: Set<THREE.BufferGeometry>;
  materials: Set<THREE.Material>;
  textures: Set<THREE.Texture>;
  meshes: THREE.SkinnedMesh[];
  skeletons: Set<THREE.Skeleton>;
  bones: Set<THREE.Bone>;
  graphObjects: number;
};

function collectResources(root: THREE.Object3D): Resources {
  const resources: Resources = {
    geometries: new Set(),
    materials: new Set(),
    textures: new Set(),
    meshes: [],
    skeletons: new Set(),
    bones: new Set(),
    graphObjects: 0,
  };
  root.traverse((object) => {
    resources.graphObjects++;
    if (object instanceof THREE.Bone) resources.bones.add(object);
    if (!(object instanceof THREE.Mesh)) return;
    resources.geometries.add(object.geometry);
    for (const material of Array.isArray(object.material)
      ? object.material
      : [object.material]) {
      resources.materials.add(material);
      for (const value of Object.values(material))
        if (value instanceof THREE.Texture) resources.textures.add(value);
    }
    if (object instanceof THREE.SkinnedMesh) {
      resources.meshes.push(object);
      resources.skeletons.add(object.skeleton);
    }
  });
  return resources;
}

function disposeResources(resources: Resources): void {
  for (const skeleton of resources.skeletons) skeleton.dispose();
  for (const geometry of resources.geometries) geometry.dispose();
  for (const material of resources.materials) material.dispose();
  const images = new Set<ImageBitmap>();
  for (const texture of resources.textures) {
    const image = texture.source.data;
    if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap)
      images.add(image);
    texture.dispose();
  }
  for (const image of images) image.close();
}

function requiredBone(root: THREE.Object3D, name: string): THREE.Bone {
  const bone = root.getObjectByName(name);
  if (!(bone instanceof THREE.Bone))
    throw new Error(`Knight model is missing required bone "${name}"`);
  return bone;
}

export async function loadKnight(): Promise<KnightAsset> {
  const gltf = await new GLTFLoader().loadAsync("/knight.glb");
  const template = gltf.scene;
  const resources = collectResources(template);
  try {
    requiredBone(template, HIPS);
    requiredBone(template, CHEST);
    requiredBone(template, HEAD);
    if (resources.meshes.length !== 19 || resources.bones.size !== 49)
      throw new Error(
        `Knight model requires 19 skinned primitives and 49 bones; found ${resources.meshes.length} and ${resources.bones.size}`,
      );
    for (const mesh of resources.meshes) {
      const position = mesh.geometry.getAttribute("position");
      if (
        !position ||
        position.count === 0 ||
        (mesh.geometry.index?.count ?? position.count) < 3 ||
        !mesh.geometry.getAttribute("skinIndex") ||
        !mesh.geometry.getAttribute("skinWeight") ||
        mesh.skeleton.bones.length === 0
      )
        throw new Error(
          `Knight skinned primitive "${mesh.name}" has no renderable skinned geometry`,
        );
      mesh.frustumCulled = false;
    }
    template.updateWorldMatrix(true, true);
    for (const skeleton of resources.skeletons) skeleton.update();
    const bounds = new THREE.Box3().setFromObject(template, true);
    const height = bounds.max.y - bounds.min.y;
    if (!Number.isFinite(height) || height <= 0)
      throw new Error("Knight model has no positive finite skinned height");
    const center = bounds.getCenter(new THREE.Vector3());
    const scale = MOVEMENT.height / height;
    const offset = new THREE.Vector3(
      -scale * center.x,
      -MOVEMENT.height / 2 - scale * bounds.min.y,
      -scale * center.z,
    );
    const clips = prepareKnightClips(gltf.animations, scale);
    let disposed = false;
    return {
      template,
      clips,
      scale,
      offset,
      textures: resources.textures,
      skeletons: resources.skeletons,
      metrics: {
        geometries: resources.geometries.size,
        materials: resources.materials.size,
        textures: resources.textures.size,
        skinnedMeshes: resources.meshes.length,
        bones: resources.bones.size,
        graphObjects: resources.graphObjects,
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        template.removeFromParent();
        disposeResources(resources);
      },
    };
  } catch (error) {
    disposeResources(resources);
    throw error;
  }
}

type ColorMaterial = THREE.Material & {
  color?: THREE.Color;
  emissive?: THREE.Color;
  emissiveIntensity?: number;
};
type MaterialAppearance = {
  material: ColorMaterial;
  color: THREE.Color | undefined;
  emissive: THREE.Color | undefined;
  emissiveIntensity: number | undefined;
};

export class KnightCharacter {
  readonly root = new THREE.Group();
  readonly metrics: KnightCharacterMetrics;
  private readonly facingRoot = new THREE.Group();
  private readonly model: THREE.Object3D;
  private readonly mixer: THREE.AnimationMixer;
  private readonly actions: Record<LiveState, THREE.AnimationAction>;
  private readonly actionList: THREE.AnimationAction[];
  private readonly materials: MaterialAppearance[] = [];
  private readonly skeletons: Set<THREE.Skeleton>;
  private readonly hips: THREE.Bone;
  private readonly chest: THREE.Bone;
  private readonly head: THREE.Bone;
  private readonly chestAnimation = new THREE.Quaternion();
  private readonly headAnimation = new THREE.Quaternion();
  private readonly chestRotation = new THREE.Quaternion();
  private readonly headParentWorld = new THREE.Quaternion();
  private readonly targetWorld = new THREE.Quaternion();
  private readonly targetEuler = new THREE.Euler(0, 0, 0, "YXZ");
  private readonly fadeFrom = new Float64Array(3);
  private fadeElapsed = FADE_SECONDS;
  private activeState: LiveState = "idle";
  private state: KnightCharacterState = "idle";
  private facing: Direction = 1;
  private playbackDirection: Direction = 1;
  private id = "";
  private lifeId = 0;
  private roomGeneration = 0;
  private initialized = false;
  private appearance: "alive" | "dead" | "protected" | undefined;
  private disposed = false;

  constructor(private readonly asset: KnightAsset) {
    this.root.name = "KnightCharacter";
    this.facingRoot.name = "KnightFacing";
    this.model = cloneSkeleton(asset.template);
    this.model.position.multiplyScalar(asset.scale).add(asset.offset);
    this.model.scale.multiplyScalar(asset.scale);
    this.facingRoot.add(this.model);
    this.root.add(this.facingRoot);
    const resources = collectResources(this.model);
    this.skeletons = resources.skeletons;
    const copies = new Map<THREE.Material, THREE.Material>();
    for (const source of resources.materials) {
      const material: ColorMaterial = source.clone();
      copies.set(source, material);
      this.materials.push({
        material,
        color: material.color?.clone(),
        emissive: material.emissive?.clone(),
        emissiveIntensity: material.emissiveIntensity,
      });
    }
    for (const mesh of resources.meshes) {
      mesh.frustumCulled = false;
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map((material) => copies.get(material)!)
        : copies.get(mesh.material)!;
    }
    this.hips = requiredBone(this.model, HIPS);
    this.chest = requiredBone(this.model, CHEST);
    this.head = requiredBone(this.model, HEAD);
    this.chestAnimation.copy(this.chest.quaternion);
    this.headAnimation.copy(this.head.quaternion);
    this.mixer = new THREE.AnimationMixer(this.model);
    this.actions = {
      idle: this.mixer.clipAction(asset.clips.idle),
      run: this.mixer.clipAction(asset.clips.run),
      airborne: this.mixer.clipAction(asset.clips.jump),
    };
    this.actionList = [
      this.actions.idle,
      this.actions.run,
      this.actions.airborne,
    ];
    this.actions.idle.setLoop(THREE.LoopRepeat, Infinity);
    this.actions.run.setLoop(THREE.LoopRepeat, Infinity);
    this.actions.airborne.setLoop(THREE.LoopOnce, 1);
    this.actions.airborne.clampWhenFinished = true;
    this.metrics = {
      mixers: 1,
      skinnedMeshes: resources.meshes.length,
      bones: resources.bones.size,
      materials: copies.size,
      graphObjects: resources.graphObjects + 2,
    };
  }

  update(
    player: PlayerState,
    deltaSeconds: number,
    playerTick: number,
    roomGeneration: number,
  ): void {
    if (this.disposed) return;
    this.root.position.set(player.x, player.y, 0.4);
    const newLife =
      !this.initialized ||
      this.lifeId !== player.lifeId ||
      this.roomGeneration !== roomGeneration;
    const angle = aimQToRadians(player.aimQ);
    if (newLife) this.reset(player, roomGeneration, angle);
    this.updateAppearance(player, playerTick);
    if (player.health === 0) {
      if (newLife) {
        this.mixer.update(0);
        this.applyAim(angle);
      }
      this.state = "dead";
      return;
    }

    this.chest.quaternion.copy(this.chestAnimation);
    this.head.quaternion.copy(this.headAnimation);
    const horizontal = Math.cos(angle);
    if (Math.abs(horizontal) >= 1e-6) this.facing = horizontal > 0 ? 1 : -1;
    this.facingRoot.rotation.y = (this.facing * Math.PI) / 2;
    const next = this.liveState(player);
    if (next !== this.activeState) this.transition(next);
    this.state = next;
    if (next === "idle") this.actions.idle.setEffectiveTimeScale(1);
    else if (next === "run") {
      this.playbackDirection = Math.sign(player.vx) === this.facing ? 1 : -1;
      this.actions.run.setEffectiveTimeScale(
        (this.playbackDirection * Math.abs(player.vx)) /
          this.asset.clips.runSpeed,
      );
    } else {
      this.actions.airborne.time =
        player.vy > 0
          ? RISE_START +
            (APEX - RISE_START) *
              (1 - THREE.MathUtils.clamp(player.vy / MOVEMENT.jump, 0, 1))
          : APEX +
            (FALL_END - APEX) *
              THREE.MathUtils.clamp(-player.vy / MOVEMENT.fall, 0, 1);
      this.actions.airborne.setEffectiveTimeScale(0);
    }
    if (next !== "run") this.playbackDirection = 1;
    const delta = THREE.MathUtils.clamp(deltaSeconds, 0, 0.1);
    this.advanceFade(delta);
    this.mixer.update(delta);
    this.applyAim(angle);
  }

  private liveState(player: PlayerState): LiveState {
    if (!player.grounded || player.jetActive) return "airborne";
    return Math.abs(player.vx) > 0.1 ? "run" : "idle";
  }

  private reset(
    player: PlayerState,
    roomGeneration: number,
    angle: number,
  ): void {
    this.chest.quaternion.copy(this.chestAnimation);
    this.head.quaternion.copy(this.headAnimation);
    this.mixer.stopAllAction();
    this.mixer.time = 0;
    this.id = player.id;
    this.lifeId = player.lifeId;
    this.roomGeneration = roomGeneration;
    this.initialized = true;
    this.facing = Math.cos(angle) < -1e-6 ? -1 : 1;
    this.facingRoot.rotation.y = (this.facing * Math.PI) / 2;
    this.playbackDirection = 1;
    this.activeState = player.health === 0 ? "idle" : this.liveState(player);
    this.fadeElapsed = FADE_SECONDS;
    this.fadeFrom.fill(0);
    for (const action of this.actionList)
      action.reset().setEffectiveWeight(0).setEffectiveTimeScale(0).play();
    this.actions[this.activeState].setEffectiveWeight(1);
    this.chestAnimation.copy(this.chest.quaternion);
    this.headAnimation.copy(this.head.quaternion);
  }

  private transition(next: LiveState): void {
    const incoming = this.actions[next];
    if (incoming.getEffectiveWeight() === 0) incoming.reset();
    // Own the three blend weights so interrupted fades start at their current
    // weights, rather than restarting a zero-to-one fade over a third action.
    for (let index = 0; index < this.actionList.length; index++) {
      const action = this.actionList[index]!;
      this.fadeFrom[index] = action.getEffectiveWeight();
      action.stopFading().stopWarping();
    }
    this.activeState = next;
    this.fadeElapsed = 0;
  }

  private advanceFade(delta: number): void {
    if (this.fadeElapsed >= FADE_SECONDS) return;
    this.fadeElapsed = Math.min(FADE_SECONDS, this.fadeElapsed + delta);
    const alpha = this.fadeElapsed / FADE_SECONDS;
    const incoming = this.actions[this.activeState];
    for (let index = 0; index < this.actionList.length; index++) {
      const action = this.actionList[index]!;
      const target = action === incoming ? 1 : 0;
      const weight = THREE.MathUtils.lerp(this.fadeFrom[index]!, target, alpha);
      action.setEffectiveWeight(weight);
      if (weight === 0) action.setEffectiveTimeScale(0);
    }
  }

  private applyAim(angle: number): void {
    this.chestAnimation.copy(this.chest.quaternion);
    this.headAnimation.copy(this.head.quaternion);
    const elevation = Math.atan2(Math.sin(angle), Math.abs(Math.cos(angle)));
    this.chestRotation.setFromAxisAngle(
      LOCAL_X,
      -THREE.MathUtils.clamp(0.35 * elevation, -Math.PI / 6, Math.PI / 6),
    );
    this.chest.quaternion.multiply(this.chestRotation);
    this.head.parent!.updateWorldMatrix(true, false);
    this.head.parent!.getWorldQuaternion(this.headParentWorld).invert();
    this.targetEuler.set(-elevation, (this.facing * Math.PI) / 2, 0, "YXZ");
    this.targetWorld.setFromEuler(this.targetEuler);
    this.head.quaternion.copy(this.headParentWorld).multiply(this.targetWorld);
  }

  private updateAppearance(player: PlayerState, playerTick: number): void {
    const appearance =
      player.health === 0
        ? "dead"
        : player.spawnProtectedUntilTick > playerTick
          ? "protected"
          : "alive";
    if (appearance === this.appearance) return;
    this.appearance = appearance;
    for (const base of this.materials) {
      const material = base.material;
      if (material.color && base.color) {
        material.color.copy(base.color);
        if (appearance === "dead") material.color.multiplyScalar(0.35);
      }
      if (material.emissive && base.emissive) {
        material.emissive.copy(base.emissive);
        if (base.emissiveIntensity !== undefined)
          material.emissiveIntensity = base.emissiveIntensity;
        if (appearance === "dead") material.emissive.set(0);
        else if (appearance === "protected") {
          material.emissive.copy(PROTECTION_COLOR);
          material.emissiveIntensity = 0.35;
        }
      }
    }
  }

  diagnostics(): KnightCharacterDiagnostic {
    const rootPosition = this.root.getWorldPosition(new THREE.Vector3());
    const hipsOffset = this.hips
      .getWorldPosition(new THREE.Vector3())
      .sub(rootPosition);
    const headForward = new THREE.Vector3(0, 0, 1).applyQuaternion(
      this.head.getWorldQuaternion(new THREE.Quaternion()),
    );
    const action = this.actions[this.activeState];
    return {
      id: this.id,
      lifeId: this.lifeId,
      roomGeneration: this.roomGeneration,
      state: this.state,
      clip: action.getClip().name,
      actionTime: action.time,
      playbackDirection: this.playbackDirection,
      facing: this.facing,
      rootPosition: { x: rootPosition.x, y: rootPosition.y, z: rootPosition.z },
      hipsOffset: { x: hipsOffset.x, y: hipsOffset.y, z: hipsOffset.z },
      headForward: { x: headForward.x, y: headForward.y, z: headForward.z },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.removeFromParent();
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.model);
    for (const skeleton of this.skeletons) skeleton.dispose();
    for (const { material } of this.materials) material.dispose();
  }
}
