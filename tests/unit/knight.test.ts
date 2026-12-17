import { expect, test } from "bun:test";
import * as THREE from "three";
import { prepareKnightClips } from "../../apps/client/src/knight";

const HIPS_TRACK = "mixamorigHips.position";

function fixtures(): THREE.AnimationClip[] {
  return [
    new THREE.AnimationClip("idle", 2, [
      new THREE.VectorKeyframeTrack(
        HIPS_TRACK,
        [0, 2],
        [1, 2, -3, 9, 17, -3.3],
      ),
    ]),
    new THREE.AnimationClip("standard run", 2, [
      new THREE.VectorKeyframeTrack(
        HIPS_TRACK,
        [0, 2],
        [10, 20, -4, 15, 25, -4.2],
      ),
      new THREE.QuaternionKeyframeTrack(
        "mixamorigLeftArm.quaternion",
        [0, 2],
        [0, 0, 0, 1, 0, Math.SQRT1_2, 0, Math.SQRT1_2],
      ),
      new THREE.VectorKeyframeTrack(
        "mixamorigLeftArm.scale",
        [0, 2],
        [1, 1, 1, 1, 1.2, 1],
      ),
    ]),
    new THREE.AnimationClip("jump", 2, [
      new THREE.VectorKeyframeTrack(
        HIPS_TRACK,
        [0, 2],
        [10, 20, -4, 15, 25, -8],
      ),
    ]),
  ];
}

function translations(clip: THREE.AnimationClip): Float32Array {
  return clip.tracks.find((track) => track.name === HIPS_TRACK)!.values;
}

test("knight clips remove horizontal root travel without sinking the standing pose", () => {
  const prepared = prepareKnightClips(fixtures(), 0.5);
  for (const clip of [prepared.idle, prepared.run, prepared.jump]) {
    const values = translations(clip);
    expect(values[0]).toBe(1);
    expect(values[1]).toBe(2);
    expect(values[2]).toBe(-3);
    expect(values[3]).toBe(1);
    expect(values[4]).toBe(2);
  }
  expect(prepared.run.name).toBe("standard run");
});

test("idle and run retain vertical gait bob rebased to idle standing height", () => {
  const prepared = prepareKnightClips(fixtures(), 0.5);
  expect(translations(prepared.idle)[5]).toBeCloseTo(-3.3, 5);
  expect(translations(prepared.run)[5]).toBeCloseTo(-3.2, 5);
});

test("jump root lift is removed so physics supplies the whole airborne trajectory", () => {
  const prepared = prepareKnightClips(fixtures(), 0.5);
  expect(Array.from(translations(prepared.jump))).toEqual([1, 2, -3, 1, 2, -3]);
});

test("run stride speed uses source horizontal displacement, scale and duration", () => {
  const source = fixtures();
  source[1]!.tracks[0] = new THREE.VectorKeyframeTrack(
    HIPS_TRACK,
    [0, 2],
    [10, 20, -4, 10, 24, -4.2],
  );
  const prepared = prepareKnightClips(source, 0.5);
  expect(prepared.runSpeed).toBe(1);
  expect(Array.from(translations(source[1]!)).slice(0, 5)).toEqual([
    10, 20, -4, 10, 24,
  ]);
  expect(translations(source[1]!)[5]).toBeCloseTo(-4.2, 5);
  expect(translations(prepared.run)[4]).toBe(2);
  expect(prepareKnightClips(fixtures(), 0.5).runSpeed).toBeCloseTo(
    (Math.hypot(5, 5) * 0.5) / 2,
    8,
  );
});

test("preparation clones only selected clips and preserves playable limb rotation and scale", () => {
  const source = fixtures();
  const unused = new THREE.AnimationClip("walking", 2, [
    new THREE.VectorKeyframeTrack(HIPS_TRACK, [0, 2], [0, 0, -3, 0, 4, -3]),
  ]);
  source.push(unused);
  const original = source.map((clip) =>
    clip.tracks.map((track) => Array.from(track.values)),
  );
  const prepared = prepareKnightClips(source, 0.5);
  expect(prepared.run).not.toBe(source[1]);
  for (let index = 0; index < prepared.run.tracks.length; index++)
    expect(prepared.run.tracks[index]).not.toBe(source[1]!.tracks[index]);
  expect(Array.from(prepared.run.tracks[1]!.values)).toEqual(original[1]![1]!);
  expect(Array.from(prepared.run.tracks[2]!.values)).toEqual(original[1]![2]!);
  expect(
    source.map((clip) => clip.tracks.map((track) => Array.from(track.values))),
  ).toEqual(original);

  const model = new THREE.Group();
  const hips = new THREE.Bone();
  hips.name = "mixamorigHips";
  const arm = new THREE.Bone();
  arm.name = "mixamorigLeftArm";
  hips.add(arm);
  model.add(hips);
  const mixer = new THREE.AnimationMixer(model);
  mixer.clipAction(prepared.run).play();
  mixer.update(1);
  expect(hips.position.x).toBe(1);
  expect(hips.position.y).toBe(2);
  expect(hips.position.z).toBeCloseTo(-3.1, 5);
  const expected = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    Math.PI / 4,
  );
  expect(arm.quaternion.angleTo(expected)).toBeLessThan(0.001);
  expect(arm.scale.y).toBeCloseTo(1.1, 5);
  mixer.stopAllAction();
  mixer.uncacheRoot(model);
});

test("missing required clips fail with the clip name instead of substituting idle", () => {
  for (const name of ["idle", "standard run", "jump"])
    expect(() =>
      prepareKnightClips(
        fixtures().filter((clip) => clip.name !== name),
        0.5,
      ),
    ).toThrow(name);
});

test("each required clip must contain its sanitized hips translation track", () => {
  for (const name of ["idle", "standard run", "jump"]) {
    const source = fixtures();
    const clip = source.find((candidate) => candidate.name === name)!;
    clip.tracks = clip.tracks.filter((track) => track.name !== HIPS_TRACK);
    expect(() => prepareKnightClips(source, 0.5)).toThrow(name);
    expect(() => prepareKnightClips(source, 0.5)).toThrow(HIPS_TRACK);
  }
});

test("zero or nonfinite source stride speed is an actionable asset error", () => {
  const stationary = fixtures();
  stationary[1]!.tracks[0] = new THREE.VectorKeyframeTrack(
    HIPS_TRACK,
    [0, 2],
    [10, 20, -4, 10, 20, -8],
  );
  expect(() => prepareKnightClips(stationary, 0.5)).toThrow("standard run");
  for (const scale of [0, -1, Infinity, NaN])
    expect(() => prepareKnightClips(fixtures(), scale)).toThrow("standard run");
});
