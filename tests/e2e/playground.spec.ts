import { jetTraces } from "../fixtures/jets";
import { jumpTraces } from "../fixtures/jumps";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { parseTrace, BUILD_ID, PROTOCOL_VERSION } from "@derp/protocol";
import { test, expect, type Page } from "@playwright/test";
import { cameraBounds } from "../../apps/client/src/camera";
import {
  aimQToRadians,
  initializePhysics,
  fixtureTrace,
  replay,
  type Trace,
  type PlayerState,
} from "@derp/simulation";
type XYZ = { x: number; y: number; z: number };
type CharacterDiagnostic = {
  id: string;
  lifeId: number;
  roomGeneration: number;
  state: "dead" | "idle" | "run" | "airborne";
  clip: string;
  actionTime: number;
  playbackDirection: -1 | 1;
  facing: -1 | 1;
  rootPosition: XYZ;
  hipsOffset: XYZ;
  headForward: XYZ;
};
type Diagnostic = {
  rules: { jetsEnabled: boolean };
  status: string;
  active: boolean;
  characters: {
    asset: {
      state: "loading" | "ready" | "error";
      url: string;
      error?: string;
    };
    template: {
      geometries: number;
      materials: number;
      textures: number;
      skinnedMeshes: number;
      bones: number;
      graphObjects: number;
    };
    mixers: number;
    skinnedMeshes: number;
    bones: number;
    materials: number;
    graphObjects: number;
    players: CharacterDiagnostic[];
  };
  playerId: string;
  inputEpoch: number;
  serverTick: number;
  pendingInputs: number;
  predictedTick: number;
  finalizedTick: number;
  predicted?: PlayerState;
  authoritative?: PlayerState;
  players: { id: string }[];
  resyncs: number;
  recentEvents: { event: string }[];
  lead: number;
  schedulingJitterMs: number;
  queues: { incoming: number; outgoing: number };
  renderer: {
    players: number;
    directionLines: number;
    reticles: number;
    sceneObjects: number;
    projectileSlots: number;
    effectSlots: number;
    geometries: number;
    trackedGeometries: number;
    textures: number;
    materials: number;
    graphObjects: number;
    programs: number;
  };
  server: { shots: number; playerImpacts: number; capacityDrops: number };
  combat: {
    trigger: boolean;
    predictedCooldown: number;
    activeProjectiles: number;
    attempts: number;
    predictedShots: number;
    confirmations: number;
    terrainImpacts: number;
    playerImpacts: number;
    eventGaps: number;
    duplicateEvents: number;
    provisionals: number;
    localDeaths: number;
    localRespawns: number;
    requiresFireRelease: boolean;
  };
  life: {
    health: number;
    lifeId: number;
    respawnAtTick: number | null;
    protectedUntilTick: number;
  };
  corrections: { p95: number };
  camera: { left: number; right: number; bottom: number; top: number };
  renderedPosition?: { x: number; y: number };
  aim: {
    pointerValid: boolean;
    reticleVisible: boolean;
    target?: { x: number; y: number };
    predictedQ?: number;
    authoritativeQ?: number;
    correctionSteps: number;
    corrections: { p95: number; max: number };
  };
};
declare global {
  interface Window {
    __derp: {
      diagnostics(): Diagnostic;
      timingRecords(): Record<string, string | number>[];
      fixture(trace?: Trace): ReturnType<typeof replay>;
      perturb(): void;
      stall(): void;
      trace(): unknown;
    };
  }
}
const diagnostics = (page: Page) =>
  page.evaluate(() => window.__derp.diagnostics());
async function waitForCharacters(page: Page) {
  await page.waitForFunction(() => !!window.__derp);
  await page.waitForFunction(
    () => window.__derp.diagnostics().characters.asset.state !== "loading",
    undefined,
    { timeout: 120_000 },
  );
  const asset = (await diagnostics(page)).characters.asset;
  expect(asset.state, asset.error ?? "Knight model must be ready").toBe(
    "ready",
  );
}
async function join(page: Page) {
  await page.goto("/?test=1");
  await waitForCharacters(page);
  await page
    .getByRole("button", { name: "Connect", exact: false })
    .first()
    .click();
  await expect
    .poll(async () => !!(await diagnostics(page)).predicted)
    .toBe(true);
}
async function focus(page: Page) {
  await page.bringToFront();
  await page.locator("#viewport").click({ position: { x: 20, y: 20 } });
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect
      .poll(async () => (await diagnostics(page)).status)
      .toContain("movement active");
    const epoch = (await diagnostics(page)).inputEpoch;
    await page.waitForTimeout(50);
    const settled = await diagnostics(page);
    if (
      settled.status.includes("movement active") &&
      settled.inputEpoch === epoch
    )
      return;
  }
  throw new Error("Playground focus did not settle on a stable input epoch");
}
function localCharacter(data: Diagnostic): CharacterDiagnostic {
  const character = data.characters.players.find(
    (player) => player.id === data.playerId,
  );
  if (!character) throw new Error(`Missing local knight for ${data.playerId}`);
  return character;
}
function expectCharacterOwnership(data: Diagnostic, count: number) {
  expect(data.characters.asset).toMatchObject({
    state: "ready",
    url: "/knight.glb",
  });
  expect(data.characters.template).toMatchObject({
    geometries: 19,
    materials: 19,
    textures: 3,
    skinnedMeshes: 19,
    bones: 49,
  });
  expect(data.characters).toMatchObject({
    mixers: count,
    skinnedMeshes: 19 * count,
    bones: 49 * count,
    materials: 19 * count,
    graphObjects: count * (data.characters.template.graphObjects + 2),
  });
  expect(data.characters.players).toHaveLength(count);
  expect(data.renderer.players).toBe(count);
  expect(data.renderer.directionLines).toBe(count);
  expect(data.renderer.textures).toBeLessThanOrEqual(3 + count * 19 + 2);
}
function headAimDot(data: Diagnostic, character = localCharacter(data)) {
  const angle = aimQToRadians(data.aim.predictedQ ?? data.predicted!.aimQ);
  return (
    character.headForward.x * Math.cos(angle) +
    character.headForward.y * Math.sin(angle)
  );
}
function expectColliderAlignment(data: Diagnostic) {
  const character = localCharacter(data);
  // Reconciliation and its visual smoothing can advance between RAF callbacks.
  // Compare measured bones/root with the last presented collider center.
  expect(data.renderedPosition).toBeDefined();
  expect(
    Math.abs(character.rootPosition.x - data.renderedPosition!.x),
  ).toBeLessThan(0.05);
  expect(
    Math.abs(character.rootPosition.y - data.renderedPosition!.y),
  ).toBeLessThan(0.05);
  expect(character.rootPosition.z).toBeCloseTo(0.4, 5);
}
async function resetPlayground(page: Page) {
  await focus(page);
  await expect(page.locator("#reset")).toBeEnabled();
  // Keep the canvas focused so focus recovery cannot race reset with a new epoch.
  await page.evaluate(() =>
    (document.getElementById("reset") as HTMLButtonElement).click(),
  );
}
async function setJets(page: Page, enabled: boolean) {
  await focus(page);
  if ((await diagnostics(page)).rules.jetsEnabled !== enabled) {
    await page.locator("#jets").click();
    await expect
      .poll(async () => (await diagnostics(page)).rules.jetsEnabled)
      .toBe(enabled);
    await focus(page);
  }
}
async function expectLabelInsideArena(page: Page, slot: number) {
  const arena = (await page.locator("#viewport").boundingBox())!;
  const label = (await page.locator(`.player-label.p${slot}`).boundingBox())!;
  expect(label.x).toBeGreaterThanOrEqual(arena.x);
  expect(label.x + label.width).toBeLessThanOrEqual(arena.x + arena.width);
}

async function aimAtWorld(page: Page, x: number, y: number) {
  const canvas = (await page.locator("#viewport canvas").boundingBox())!;
  const camera = (await diagnostics(page)).camera;
  const u = Math.min(
    0.99,
    Math.max(0.01, (x - camera.left) / (camera.right - camera.left)),
  );
  const v = Math.min(
    0.99,
    Math.max(0.01, (camera.top - y) / (camera.top - camera.bottom)),
  );
  await page.mouse.move(
    canvas.x + u * canvas.width,
    canvas.y + v * canvas.height,
  );
}

async function runIntoWall(page: Page, direction: "KeyA" | "KeyD") {
  await focus(page);
  await page.keyboard.down(direction);
  const goal = direction === "KeyA" ? -35.58 : 35.58;
  const deadline = Date.now() + 12_000;
  let x = (await diagnostics(page)).predicted!.x;
  while (
    (direction === "KeyA" ? x > goal : x < goal) &&
    Date.now() < deadline
  ) {
    await page.keyboard.down("Space");
    await page.keyboard.up("Space");
    await page.waitForTimeout(250);
    x = (await diagnostics(page)).predicted!.x;
  }
  await page.keyboard.up(direction);
  await page.keyboard.up("Space");
  if (direction === "KeyA") expect(x).toBeLessThan(goal);
  else expect(x).toBeGreaterThan(goal);
}

async function positionForDuel(page: Page, interruptAfterFirstBurst = false) {
  // A fresh baseline clears held keys. Reapply movement in short bursts so a
  // resync during setup cannot silently leave the shooter at its spawn.
  for (let attempt = 0; attempt < 24; attempt++) {
    const state = (await diagnostics(page)).predicted;
    if (state && state.x > -1 && state.x < 1) {
      if (state.grounded) return;
      await page.waitForTimeout(100);
      continue;
    }
    await expect
      .poll(async () => (await diagnostics(page)).status)
      .toContain("movement active");
    const direction = state && state.x >= 1 ? "KeyA" : "KeyD";
    await page.keyboard.down(direction);
    await page.keyboard.down("Space");
    await page.keyboard.down("ShiftLeft");
    await page.waitForTimeout(150);
    if (interruptAfterFirstBurst && attempt === 0) {
      const epoch = (await diagnostics(page)).inputEpoch;
      await page.evaluate(() => window.__derp.stall());
      await expect
        .poll(async () => (await diagnostics(page)).inputEpoch)
        .toBeGreaterThan(epoch);
    }
    await page.keyboard.up(direction);
    await page.keyboard.up("Space");
    await page.keyboard.up("ShiftLeft");
  }
  const state = await diagnostics(page);
  throw new Error(
    `Could not position duel shooter: ${JSON.stringify({
      x: state.predicted?.x,
      y: state.predicted?.y,
      status: state.status,
      inputEpoch: state.inputEpoch,
      resyncs: state.resyncs,
      recentEvents: state.recentEvents,
    })}`,
  );
}

test("Rapier Bun/browser parity and usable fixed-aspect scene", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__derp);
  await initializePhysics();
  const expected = replay(fixtureTrace());
  const actual = await page.evaluate(() => window.__derp.fixture());
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(
      Math.hypot(actual[i]!.x - expected[i]!.x, actual[i]!.y - expected[i]!.y),
    ).toBeLessThan(0.0001);
    expect(Math.abs(actual[i]!.vx - expected[i]!.vx)).toBeLessThan(0.0001);
    expect(Math.abs(actual[i]!.vy - expected[i]!.vy)).toBeLessThan(0.0001);
    expect(actual[i]!.grounded).toBe(expected[i]!.grounded);
    expect(actual[i]!.jetFuelTicksRemaining).toBe(
      expected[i]!.jetFuelTicksRemaining,
    );
    expect(actual[i]!.jetActive).toBe(expected[i]!.jetActive);
    expect(actual[i]!.coyoteTicksRemaining).toBe(
      expected[i]!.coyoteTicksRemaining,
    );
    expect(actual[i]!.jumpBufferTicksRemaining).toBe(
      expected[i]!.jumpBufferTicksRemaining,
    );
    expect(actual[i]!.aimQ).toBe(expected[i]!.aimQ);
  }
  await join(page);
  await page.getByLabel("Show collision / server ghost").check();
  await page.screenshot({
    path: `artifacts/playground-${testInfo.project.name}.png`,
    fullPage: true,
  });
  for (const width of [700, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    const box = await page.locator("#viewport").boundingBox();
    expect(box!.width / box!.height).toBeCloseTo(16 / 9, 1);
  }
  expect(errors).toEqual([]);
});

test("mouse aim predicts before authority, survives resize and clears on leave", async ({
  page,
  browser,
}) => {
  await join(page);
  await focus(page);
  let state = (await diagnostics(page)).predicted!;
  await aimAtWorld(page, 11, state.y);
  await expect
    .poll(async () =>
      Math.abs((await diagnostics(page)).aim.predictedQ ?? 99_999),
    )
    .toBeLessThan(100);
  expect((await diagnostics(page)).aim).toMatchObject({
    pointerValid: true,
    reticleVisible: true,
  });
  await expect
    .poll(async () =>
      Math.abs((await diagnostics(page)).aim.authoritativeQ ?? 99_999),
    )
    .toBeLessThan(100);

  await page.locator("#latency").selectOption("routine");
  await focus(page);
  // focus() clicks the upper-left canvas and therefore changes aim. Retire that
  // delayed input before comparing the next mouse move with its prior authority.
  state = (await diagnostics(page)).predicted!;
  const settleAfterTick = (await diagnostics(page)).predictedTick;
  await aimAtWorld(page, state.x + 5, state.y);
  await expect
    .poll(async () => {
      const data = await diagnostics(page);
      return (
        data.finalizedTick > settleAfterTick &&
        Math.abs(data.aim.authoritativeQ ?? 99_999) < 100
      );
    })
    .toBe(true);
  const beforeAuthority = (await diagnostics(page)).aim.authoritativeQ!;
  state = (await diagnostics(page)).predicted!;
  await aimAtWorld(page, state.x, 12);
  const immediateHandle = await page.waitForFunction(() => {
    const diagnostic = window.__derp.diagnostics();
    return Math.abs((diagnostic.aim.predictedQ ?? 0) - 16_384) < 100
      ? diagnostic
      : false;
  });
  const immediate = (await immediateHandle.jsonValue()) as Diagnostic;
  expect(immediate.aim.authoritativeQ).toBe(beforeAuthority);

  const otherContext = await browser.newContext({ deviceScaleFactor: 2 });
  const other = await otherContext.newPage();
  try {
    await join(other);
    await expect
      .poll(async () => (await diagnostics(other)).players.length)
      .toBe(2);
    await expect
      .poll(async () => (await diagnostics(other)).renderer.players)
      .toBe(2);
    expect((await diagnostics(other)).renderer).toMatchObject({
      players: 2,
      directionLines: 2,
      reticles: 1,
    });
    await page.setViewportSize({ width: 700, height: 900 });
    state = (await diagnostics(page)).predicted!;
    await aimAtWorld(page, -11, state.y);
    await expect
      .poll(async () => Math.abs((await diagnostics(page)).aim.predictedQ ?? 0))
      .toBeGreaterThan(32_600);
    await expect
      .poll(async () => headAimDot(await diagnostics(page)))
      .toBeGreaterThan(0.99);
    const beforeLeave = localCharacter(await diagnostics(page));
    const canvas = (await page.locator("#viewport canvas").boundingBox())!;
    await page.mouse.move(canvas.x - 4, canvas.y - 4);
    await expect
      .poll(async () => (await diagnostics(page)).aim.pointerValid)
      .toBe(false);
    expect((await diagnostics(page)).aim.reticleVisible).toBe(false);
    expect(localCharacter(await diagnostics(page)).facing).toBe(
      beforeLeave.facing,
    );
    await expect
      .poll(async () => headAimDot(await diagnostics(page)))
      .toBeGreaterThan(0.99);
  } finally {
    await otherContext.close();
  }
});

test("automatic carbine predicts immediately and confirms authoritative impacts", async ({
  page,
  context,
}) => {
  await join(page);
  const observer = await context.newPage();
  await join(observer);
  await page.bringToFront();
  await page.locator("#debug").focus();
  const beforeActivation = (await diagnostics(page)).combat.attempts;
  await page.locator("#viewport").click({ position: { x: 20, y: 20 } });
  await page.waitForTimeout(50);
  const initial = await diagnostics(page);
  expect(initial.combat.attempts).toBe(beforeActivation);
  expect(initial.renderer).toMatchObject({
    projectileSlots: 12,
    effectSlots: 32,
  });
  await page.locator("#latency").selectOption("routine");
  await focus(page);
  const before = await diagnostics(page);
  let shotCount = before.combat.predictedShots;
  let resyncCount = before.resyncs;
  let confirmed = false;
  for (let attempt = 0; attempt < 3 && !confirmed; attempt++) {
    await expect
      .poll(async () => (await diagnostics(page)).status)
      .toContain("movement active");
    const target = (await diagnostics(observer)).predicted!;
    await aimAtWorld(page, target.x, target.y);
    await page.mouse.down({ button: "left" });
    const predictedHandle = await page.waitForFunction((shots) => {
      const data = window.__derp.diagnostics();
      return data.combat.predictedShots > shots ? data : false;
    }, shotCount);
    const predicted = (await predictedHandle.jsonValue()) as Diagnostic;
    shotCount = predicted.combat.predictedShots;
    if (attempt === 0) {
      expect(predicted.combat.confirmations).toBe(before.combat.confirmations);
      expect(predicted.server.shots).toBe(before.server.shots);
    }
    const outcome = await page.waitForFunction(
      ({ confirmations, resyncs }) => {
        const data = window.__derp.diagnostics();
        if (data.combat.confirmations > confirmations) return "confirmed";
        if (data.resyncs > resyncs) return "resynchronized";
        return false;
      },
      { confirmations: before.combat.confirmations, resyncs: resyncCount },
    );
    confirmed = (await outcome.jsonValue()) === "confirmed";
    if (!confirmed) {
      resyncCount = (await diagnostics(page)).resyncs;
      await page.mouse.up({ button: "left" });
    }
  }
  expect(confirmed).toBe(true);
  await page.mouse.up({ button: "left" });
  await expect
    .poll(async () => (await diagnostics(page)).combat.trigger)
    .toBe(false);
  await expect
    .poll(async () => (await diagnostics(observer)).combat.playerImpacts)
    .toBeGreaterThan(0);
  const canvas = (await page.locator("#viewport canvas").boundingBox())!;
  await page.mouse.move(canvas.x - 5, canvas.y - 5);
  expect((await diagnostics(page)).combat.trigger).toBe(false);
  expect((await diagnostics(page)).combat.eventGaps).toBe(0);
  expect((await diagnostics(page)).server.capacityDrops).toBe(0);
  await observer.close();
});

test("local shield label follows confirmed protection and shot cancellation", async ({
  page,
}) => {
  await join(page);
  await focus(page);
  const epoch = (await diagnostics(page)).inputEpoch;
  await resetPlayground(page);
  await expect
    .poll(async () => (await diagnostics(page)).inputEpoch)
    .toBeGreaterThan(epoch);
  const local = page.locator(".player-label").filter({ hasText: "LOCAL" });
  const initial = await diagnostics(page);
  expect(initial.life.protectedUntilTick).toBeGreaterThan(initial.serverTick);
  await expect(local).toContainText("SHIELDED");
  await aimAtWorld(page, 0, 6);
  await page.mouse.down({ button: "left" });
  await expect
    .poll(async () => (await diagnostics(page)).server.shots)
    .toBeGreaterThan(initial.server.shots);
  await expect
    .poll(async () => (await diagnostics(page)).life.protectedUntilTick)
    .toBe(0);
  await expect(local).not.toContainText("SHIELDED");
  await page.mouse.up({ button: "left" });
});

for (const preset of ["local", "routine", "degraded"] as const)
  test(`confirmed elimination respawns and held fire needs a new press at ${preset} latency`, async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    await join(page);
    const victim = await context.newPage();
    await join(victim);
    await page.locator("#latency").selectOption(preset);
    await victim.locator("#latency").selectOption(preset);
    await focus(page);
    await positionForDuel(page, preset === "degraded");
    const shooter = (await diagnostics(page)).predicted!;
    expect(shooter.x).toBeGreaterThan(-2);
    expect(shooter.x).toBeLessThan(2);
    let killed = false;
    for (let attempt = 0; attempt < 5 && !killed; attempt++) {
      await expect
        .poll(async () => (await diagnostics(page)).status)
        .toContain("movement active");
      const target = (await diagnostics(victim)).predicted!;
      await aimAtWorld(page, target.x, target.y);
      await page.mouse.down({ button: "left" });
      try {
        await expect
          .poll(async () => (await diagnostics(victim)).combat.localDeaths, {
            timeout: 4_000,
          })
          .toBe(1);
        killed = true;
      } catch {
        // A fresh baseline retires the held trigger. Release it before retrying.
        await page.mouse.up({ button: "left" });
      }
    }
    if (!killed) {
      const fired = await diagnostics(page);
      const hit = await diagnostics(victim);
      throw new Error(
        `Duel stalled: ${JSON.stringify({
          shooter: {
            active: fired.active,
            status: fired.status,
            resyncs: fired.resyncs,
            recentEvents: fired.recentEvents,
            inputEpoch: fired.inputEpoch,
            predictedTick: fired.predictedTick,
            finalizedTick: fired.finalizedTick,
            predicted: fired.predicted,
            combat: fired.combat,
            server: fired.server,
          },
          victim: {
            predicted: hit.predicted,
            combat: hit.combat,
          },
        })}`,
      );
    }
    const dead = await diagnostics(victim);
    expect(dead.life.health).toBe(0);
    expect(dead.life.lifeId).toBe(1);
    expect(dead.life.respawnAtTick).not.toBeNull();
    expect(dead.combat.localRespawns).toBe(0);
    await page.mouse.up({ button: "left" });
    await expect
      .poll(async () => localCharacter(await diagnostics(victim)).state)
      .toBe("dead");
    const frozen = localCharacter(await diagnostics(victim));
    await victim.waitForTimeout(100);
    const stillDead = localCharacter(await diagnostics(victim));
    expect(stillDead.actionTime).toBe(frozen.actionTime);
    expect(stillDead.headForward).toEqual(frozen.headForward);
    expect(stillDead.facing).toBe(frozen.facing);
    await test.info().attach(`dead-knight-${preset}`, {
      body: await victim.locator("#viewport").screenshot(),
      contentType: "image/png",
    });

    await victim.bringToFront();
    await victim.locator("#viewport").click({ position: { x: 20, y: 20 } });
    expect((await diagnostics(victim)).combat.localRespawns).toBe(0);
    await victim.mouse.down({ button: "left" });
    const before = (await diagnostics(victim)).combat.predictedShots;
    await expect
      .poll(async () => (await diagnostics(victim)).combat.localRespawns, {
        timeout: 5_000,
      })
      .toBe(1);
    await expect
      .poll(async () => (await diagnostics(victim)).status)
      .toContain("movement active");
    const revived = await diagnostics(victim);
    expect(revived.life).toMatchObject({ health: 100, lifeId: 2 });
    expect(localCharacter(revived).lifeId).toBe(2);
    expect(localCharacter(revived).state).not.toBe("dead");
    expectCharacterOwnership(revived, 2);
    await test.info().attach(`protected-knight-${preset}`, {
      body: await victim.locator("#viewport").screenshot(),
      contentType: "image/png",
    });
    expect(revived.camera.bottom).toBeCloseTo(0, 2);
    expect((revived.camera.left + revived.camera.right) / 2).toBeCloseTo(
      revived.predicted!.x,
      1,
    );
    expect(revived.combat.requiresFireRelease).toBe(true);
    await victim.waitForTimeout(350);
    expect((await diagnostics(victim)).combat.predictedShots).toBe(before);
    await victim.mouse.up({ button: "left" });
    await victim.mouse.down({ button: "left" });
    await expect
      .poll(async () => (await diagnostics(victim)).combat.predictedShots)
      .toBeGreaterThan(before);
    await victim.mouse.up({ button: "left" });
    await victim.close();
  });
test("two identities, movement, third rejection, reset and released seat", async ({
  page,
  context,
}) => {
  await join(page);
  const second = await context.newPage();
  await join(second);
  await expect
    .poll(async () => (await diagnostics(second)).players.length)
    .toBe(2);
  const firstId = (await diagnostics(page)).playerId;
  expect((await diagnostics(second)).playerId).not.toBe(firstId);
  const third = await context.newPage();
  await third.goto("/?test=1");
  await waitForCharacters(third);
  await third.locator("#connect").click();
  await expect(third.locator("#status")).toContainText("Room full");
  await focus(page);
  const before = (await diagnostics(page)).predicted!.x;
  await page.keyboard.down("KeyD");
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.x)
    .toBeGreaterThan(before + 0.3);
  await page.keyboard.up("KeyD");
  await runIntoWall(page, "KeyA");
  await expectLabelInsideArena(page, 1);
  await runIntoWall(second, "KeyD");
  await expectLabelInsideArena(second, 2);
  await focus(page);
  const oldEpoch = (await diagnostics(page)).inputEpoch;
  await resetPlayground(page);
  await expect
    .poll(async () => (await diagnostics(page)).inputEpoch)
    .toBeGreaterThan(oldEpoch);
  await second.close();
  await expect
    .poll(async () => (await diagnostics(page)).players.length)
    .toBe(1);
  await waitForCharacters(third);
  await third.locator("#reconnect").click();
  await expect
    .poll(async () => (await diagnostics(third)).players.length)
    .toBe(2);
  await third.close();
});
test("prediction precedes acknowledgement; latency, correction, blur and stall recover", async ({
  page,
  context,
}) => {
  await join(page);
  const observer = await context.newPage();
  await join(observer);
  for (const preset of ["routine", "degraded", "local"]) {
    await page.locator("#latency").selectOption(preset);
    await focus(page);
    const before = await diagnostics(page);
    expect(before.players).toHaveLength(2);
    await page.keyboard.down("KeyD");
    // Capture the first observed movement atomically; a second automation round trip
    // can observe a later acknowledgement or resync instead of that movement.
    const observation = await page.waitForFunction((x) => {
      const data = window.__derp.diagnostics();
      return data.predicted && data.predicted.x > x + 0.05 ? data : false;
    }, before.predicted!.x);
    const after = (await observation.jsonValue()) as Diagnostic;
    if (preset !== "local") {
      expect(after.finalizedTick).toBeLessThan(after.predictedTick);
      expect(after.authoritative!.x).toBeCloseTo(before.authoritative!.x, 4);
    }
    await page.keyboard.up("KeyD");
    await page.evaluate(() => window.__derp.perturb());
    await expect
      .poll(async () => {
        const d = await diagnostics(page);
        return Math.abs(d.predicted!.x - d.authoritative!.x);
      })
      .toBeLessThan(0.0001);
    expect((await diagnostics(page)).pendingInputs).toBeLessThanOrEqual(120);
    await resetPlayground(page);
    await focus(page);
  }
  await page.keyboard.down("KeyD");
  await page.locator("#debug").focus();
  await expect(page.locator("#status")).toContainText("paused");
  await page.waitForTimeout(350);
  const paused = await diagnostics(page);
  expect(paused.pendingInputs).toBe(0);
  expect(paused.predictedTick).toBe(paused.finalizedTick);
  expect(paused.predicted!.jumpBufferTicksRemaining).toBe(0);
  const pausedX = paused.authoritative!.x;
  await page.waitForTimeout(300);
  expect((await diagnostics(page)).authoritative!.x).toBeCloseTo(pausedX, 4);
  await page.keyboard.up("KeyD");
  await focus(page);
  const epoch = (await diagnostics(page)).inputEpoch;
  await page.evaluate(() => window.__derp.stall());
  await expect
    .poll(async () => (await diagnostics(page)).inputEpoch)
    .toBeGreaterThan(epoch);
  await expect(page.locator("#status")).toContainText("movement active");
  await page.keyboard.down("KeyD");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#status")).toContainText("paused");
  await page.waitForTimeout(350);
  const hidden = await diagnostics(page);
  expect(hidden.pendingInputs).toBe(0);
  expect(hidden.predictedTick).toBe(hidden.finalizedTick);
  expect(hidden.predicted!.jumpBufferTicksRemaining).toBe(0);
  await page.waitForTimeout(300);
  expect((await diagnostics(page)).authoritative!.x).toBeCloseTo(
    hidden.authoritative!.x,
    4,
  );
  await page.keyboard.up("KeyD");
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect
    .poll(async () => (await diagnostics(page)).inputEpoch)
    .toBeGreaterThan(hidden.inputEpoch);
  await expect(page.locator("#status")).toContainText("movement active");
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#export").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/derp-diagnostics/);
  const path = (await download.path())!;
  const exported = JSON.parse(readFileSync(path, "utf8"));
  expect(exported.version).toBe(1);
  expect(exported.diagnostics.build).toBe(BUILD_ID);
  expect(exported.diagnostics.protocol).toBe(PROTOCOL_VERSION);
  const trace = parseTrace(exported.trace);
  const output = JSON.parse(
    execFileSync("bun", ["run", "replay", path], { encoding: "utf8" }),
  );
  await initializePhysics();
  expect(output.final).toEqual(replay(trace).at(-1) ?? trace.initial);
  await observer.close();
});
test("WebGL2 failure explains requirements", async ({ page }) => {
  const models: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/knight.glb")
      models.push(request.url());
  });
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = (() => null) as never;
  });
  await page.goto("/?test=1");
  await expect(page.locator("#app")).toContainText(
    "WebGL2 and WebAssembly are required",
  );
  expect(models).toEqual([]);
});
test("reload creates a fresh identity and preserves a usable connection", async ({
  page,
}) => {
  await join(page);
  await focus(page);
  const old = (await diagnostics(page)).playerId;
  await page.reload();
  await waitForCharacters(page);
  await page.locator("#connect").click();
  await focus(page);
  expect((await diagnostics(page)).playerId).not.toBe(old);
  expect((await diagnostics(page)).players.length).toBe(1);
});

test("latency changes during initial handshake recover repeatedly", async ({
  page,
}) => {
  for (let attempt = 0; attempt < 8; attempt++) {
    await join(page);
    await page.locator("#latency").selectOption("routine");
    await page.locator("#latency").selectOption("degraded");
    await page.locator("#latency").selectOption("routine");
    await focus(page);
    expect((await diagnostics(page)).playerId).not.toBe("");
    await page.locator("#disconnect").click();
  }
});

test("changing latency before the first hello preserves admission", async ({
  page,
}) => {
  await page.goto("/?test=1");
  await waitForCharacters(page);
  await page.locator("#latency").selectOption("degraded");
  await page.locator("#connect").click();
  await page.waitForFunction(
    () => window.__derp.diagnostics().queues.outgoing > 0,
  );
  await page.evaluate(() => {
    const latency = document.getElementById("latency") as HTMLSelectElement;
    latency.value = "routine";
    latency.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await focus(page);
  expect((await diagnostics(page)).players).toHaveLength(1);
});

test("jump forgiveness fixtures match Bun at every tick including boundary counters", async ({
  page,
}) => {
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__derp);
  await initializePhysics();
  for (const [name, trace] of Object.entries(jumpTraces())) {
    const expected = replay(trace);
    const actual = await page.evaluate(
      (trace) => window.__derp.fixture(trace),
      trace,
    );
    expect(actual.length, name).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      for (const key of ["x", "y", "vx", "vy"] as const)
        expect(
          Math.abs(actual[i]![key] - expected[i]![key]),
          `${name}/${i}/${key}`,
        ).toBeLessThan(0.0001);
      for (const key of [
        "grounded",
        "coyoteTicksRemaining",
        "jumpBufferTicksRemaining",
        "aimQ",
      ] as const)
        expect(actual[i]![key], `${name}/${i}/${key}`).toBe(expected[i]![key]);
    }
  }
});
test("unsolicited room baseline clears held keys and Space cannot cause repeated jumping", async ({
  page,
  browser,
}) => {
  await join(page);
  await focus(page);
  // Separate context prevents bringing the controller page forward from blurring the player.
  const otherContext = await browser.newContext();
  const second = await otherContext.newPage();
  try {
    await join(second);
    await focus(page);
    await page.keyboard.down("KeyD");
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.vx)
      .toBeGreaterThan(0);
    // The second page may still be calibrating after its first baseline.
    await expect(second.locator("#reset")).toBeEnabled();
    const epoch = (await diagnostics(page)).inputEpoch;
    await second.evaluate(() =>
      (document.getElementById("reset") as HTMLButtonElement).click(),
    );
    await expect
      .poll(async () => (await diagnostics(page)).inputEpoch)
      .toBeGreaterThan(epoch);
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.vx)
      .toBe(0);
    await page.waitForTimeout(300);
    expect((await diagnostics(page)).predicted!.x).toBeCloseTo(-8, 4);
    await page.keyboard.up("KeyD");
    await focus(page);
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.grounded)
      .toBe(true);
    await page.keyboard.down("Space");
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.y)
      .toBeGreaterThan(1.1);
    for (let i = 0; i < 4; i++) await page.keyboard.down("Space");
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.grounded)
      .toBe(true);
    await page.waitForTimeout(350);
    expect((await diagnostics(page)).predicted!.grounded).toBe(true);
    expect((await diagnostics(page)).predicted!.jumpBufferTicksRemaining).toBe(
      0,
    );
    await page.keyboard.up("Space");
  } finally {
    await otherContext.close();
  }
});

test("a delayed reset baseline uses server timestamps instead of biasing the input clock", async ({
  page,
}) => {
  let armed = false;
  let due = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  await page.routeWebSocket("**/ws", (socket) => {
    const server = socket.connectToServer();
    server.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      const delay = armed && message.type === "baseline" ? 150 : 0;
      if (delay) armed = false;
      due = Math.max(due, Date.now() + delay);
      const timer = setTimeout(
        () => {
          timers.delete(timer);
          socket.send(raw);
        },
        Math.max(0, due - Date.now()),
      );
      timers.add(timer);
    });
  });
  try {
    await join(page);
    await page.locator("#latency").selectOption("routine");
    await focus(page);
    const epoch = (await diagnostics(page)).inputEpoch;
    armed = true;
    await page.evaluate(() =>
      (document.getElementById("reset") as HTMLButtonElement).click(),
    );
    await expect
      .poll(async () => (await diagnostics(page)).inputEpoch)
      .toBeGreaterThan(epoch);
    const baselines = await page.evaluate(() =>
      window.__derp.timingRecords().filter((r) => r.stage === "baseline"),
    );
    const baseline = baselines.at(-1)!;
    expect(
      Number(baseline.estimatedTick) - Number(baseline.tick),
    ).toBeGreaterThan(9);
    for (let n = 0; n < 12; n++) {
      const key = n % 2 ? "KeyA" : "KeyD";
      await page.keyboard.down(key);
      await page.waitForTimeout(500);
      await page.keyboard.up(key);
    }
    expect((await diagnostics(page)).corrections.p95).toBeLessThan(0.08);
    expect((await diagnostics(page)).status).toContain("movement active");
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
});

test("short browser timer stalls add a bounded measured scheduling allowance", async ({
  page,
}) => {
  await join(page);
  await page.locator("#latency").selectOption("routine");
  await focus(page);
  const before = await diagnostics(page);
  await page.keyboard.down("KeyD");
  await page.evaluate(async () => {
    for (let n = 0; n < 8; n++) {
      await new Promise((resolve) => setTimeout(resolve, 230));
      const end = performance.now() + 70;
      while (performance.now() < end) {
        /* deliberate short main-thread stall */
      }
    }
  });
  await page.waitForTimeout(30);
  await page.keyboard.up("KeyD");
  const after = await diagnostics(page);
  expect(after.schedulingJitterMs).toBeGreaterThan(20);
  expect(after.lead).toBeGreaterThanOrEqual(before.lead);
  expect(after.lead).toBeLessThanOrEqual(12);
  expect(after.pendingInputs).toBeLessThanOrEqual(120);
  expect(after.status).toContain("movement active");
});

test("jet traces match Bun including every fuel tick and collision; roof labels remain inside", async ({
  page,
}) => {
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__derp);
  await initializePhysics();
  for (const [name, trace] of Object.entries(jetTraces())) {
    const expected = replay(trace),
      actual = await page.evaluate(
        (trace) => window.__derp.fixture(trace),
        trace,
      );
    expect(actual.length).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      for (const key of ["x", "y", "vx", "vy"] as const)
        expect(
          Math.abs(actual[i]![key] - expected[i]![key]),
          `${name}/${i}/${key}`,
        ).toBeLessThan(0.0001);
      for (const key of [
        "grounded",
        "coyoteTicksRemaining",
        "jumpBufferTicksRemaining",
        "jetFuelTicksRemaining",
        "jetActive",
        "aimQ",
      ] as const)
        expect(actual[i]![key], `${name}/${i}/${key}`).toBe(expected[i]![key]);
    }
  }
  await join(page);
  await focus(page);
  await setJets(page, true);
  // Leave the spawn column before the combined launch.
  await page.keyboard.down("KeyA");
  await page.waitForTimeout(600);
  await page.keyboard.up("KeyA");
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.grounded)
    .toBe(true);
  await page.keyboard.down("Space");
  await page.keyboard.down("ShiftLeft");
  const sampled = await page.evaluate(
    () =>
      new Promise<{ peak: number; clipped: boolean }>((resolve) => {
        const end = performance.now() + 1500;
        let peak = 0,
          clipped = false;
        function sample() {
          peak = Math.max(peak, window.__derp.diagnostics().predicted!.y);
          const arena = document
            .getElementById("viewport")!
            .getBoundingClientRect();
          const label = document
            .querySelector(".player-label.p1")!
            .getBoundingClientRect();
          clipped ||=
            label.top < arena.top ||
            label.bottom > arena.bottom ||
            label.left < arena.left ||
            label.right > arena.right;
          if (performance.now() < end) requestAnimationFrame(sample);
          else resolve({ peak, clipped });
        }
        requestAnimationFrame(sample);
      }),
  );
  await page.keyboard.up("Space");
  await page.keyboard.up("ShiftLeft");
  expect(sampled.peak).toBeGreaterThan(12.08);
  expect(sampled.clipped).toBe(false);
  await setJets(page, false);
});

test("two players confirm jet mode; predicted fuel responds under latency and suspend clears Shift", async ({
  page,
  browser,
}) => {
  await join(page);
  await focus(page);
  const otherContext = await browser.newContext();
  const other = await otherContext.newPage();
  try {
    await join(other);
    await focus(other);
    await setJets(page, false);
    expect((await diagnostics(page)).rules.jetsEnabled).toBe(false);
    const otherEpoch = (await diagnostics(other)).inputEpoch;
    await page.locator("#jets").click();
    await expect
      .poll(async () => (await diagnostics(page)).rules.jetsEnabled)
      .toBe(true);
    await expect
      .poll(async () => (await diagnostics(other)).rules.jetsEnabled)
      .toBe(true);
    expect((await diagnostics(other)).inputEpoch).toBeGreaterThan(otherEpoch);
    for (const preset of ["routine", "degraded", "local"]) {
      await page.locator("#latency").selectOption(preset);
      await focus(page);
      await expect
        .poll(
          async () =>
            (await diagnostics(page)).predicted!.jetFuelTicksRemaining,
        )
        .toBe(45);
      const before = await diagnostics(page);
      await page.keyboard.down("ShiftLeft");
      const observation = await page.waitForFunction(() => {
        const d = window.__derp.diagnostics();
        return d.predicted?.jetActive ? d : false;
      });
      const after = (await observation.jsonValue()) as Diagnostic;
      expect(after.predicted!.jetFuelTicksRemaining).toBeLessThan(45);
      if (preset !== "local")
        expect(after.authoritative!.jetFuelTicksRemaining).toBe(
          before.authoritative!.jetFuelTicksRemaining,
        );
      await expect(other.locator(".player-label.p1")).toContainText("JET");
      await page.keyboard.down("ShiftRight");
      await page.keyboard.up("ShiftLeft");
      await expect
        .poll(
          async () =>
            (await diagnostics(page)).predicted!.jetFuelTicksRemaining,
        )
        .toBe(0);
      await expect
        .poll(async () => (await diagnostics(page)).predicted!.grounded)
        .toBe(true);
      await page.waitForTimeout(200);
      expect((await diagnostics(page)).predicted!.jetFuelTicksRemaining).toBe(
        0,
      );
      await page.keyboard.up("ShiftRight");
      await expect
        .poll(
          async () =>
            (await diagnostics(page)).predicted!.jetFuelTicksRemaining,
        )
        .toBe(45);
    }
    await page.keyboard.down("ShiftLeft");
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.jetActive)
      .toBe(true);
    await page.locator("#debug").focus();
    await expect
      .poll(async () => (await diagnostics(page)).authoritative!.jetActive)
      .toBe(false);
    expect((await diagnostics(page)).pendingInputs).toBe(0);
    await page.keyboard.up("ShiftLeft");
    await focus(page);
    const epoch = (await diagnostics(page)).inputEpoch;
    await page.keyboard.down("ShiftRight");
    await page.evaluate(() => window.__derp.stall());
    await expect
      .poll(async () => (await diagnostics(page)).inputEpoch)
      .toBeGreaterThan(epoch);
    expect((await diagnostics(page)).predicted!.jetActive).toBe(false);
    await page.keyboard.up("ShiftRight");
    await resetPlayground(page);
    await focus(page);
    expect((await diagnostics(page)).rules.jetsEnabled).toBe(true);
    await expect
      .poll(
        async () => (await diagnostics(page)).predicted!.jetFuelTicksRemaining,
      )
      .toBe(45);
    const trace = await page.evaluate(() => window.__derp.trace());
    expect(parseTrace(trace).rules.jetsEnabled).toBe(true);
    expect(
      parseTrace(trace).inputs.every((i) => typeof i.jetHeld === "boolean"),
    ).toBe(true);
    const previousId = (await diagnostics(page)).playerId;
    await page.reload();
    await waitForCharacters(page);
    await page.locator("#connect").click();
    await focus(page);
    expect((await diagnostics(page)).playerId).not.toBe(previousId);
    expect((await diagnostics(page)).rules.jetsEnabled).toBe(true);
    expect((await diagnostics(page)).predicted!.jetFuelTicksRemaining).toBe(45);
    await expect(page.locator("#jets")).toBeEnabled();
    await page.locator("#jets").focus();
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await diagnostics(other)).rules.jetsEnabled)
      .toBe(false);
    await expect(page.locator("#fuel-label")).toHaveText("Jets off");
    await expect(page.locator("#jets")).toBeEnabled();
    await page.locator("#latency").focus();
    await page.keyboard.press("Shift+Tab");
    // WebKit's native tab order can skip buttons and return to the explicit
    // arena tab stop. Either way Shift must not swallow backward navigation.
    expect(["jets", "viewport"]).toContain(
      await page.evaluate(() => document.activeElement?.id),
    );
  } finally {
    await otherContext.close();
  }
});

test("camera follows each local player, keeps zoom, and realigns a stationary pointer", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  await join(page);
  const other = await context.newPage();
  await join(other);
  const first = await diagnostics(page);
  const second = await diagnostics(other);
  for (const data of [first, second]) {
    expect(data.camera.right - data.camera.left).toBeCloseTo(24, 5);
    expect(data.camera.top - data.camera.bottom).toBeCloseTo(13.5, 5);
  }
  expect((first.camera.left + first.camera.right) / 2).toBeCloseTo(
    first.predicted!.x,
    2,
  );
  expect((second.camera.left + second.camera.right) / 2).toBeCloseTo(
    second.predicted!.x,
    2,
  );
  expect(first.camera.left).not.toBeCloseTo(second.camera.left, 0);

  await focus(page);
  const canvas = (await page.locator("#viewport canvas").boundingBox())!;
  await page.mouse.move(
    canvas.x + canvas.width * 0.8,
    canvas.y + canvas.height * 0.3,
  );
  await expect
    .poll(async () => (await diagnostics(page)).aim.pointerValid)
    .toBe(true);
  await page.keyboard.down("KeyD");
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.x)
    .toBeGreaterThan(first.predicted!.x + 1);
  const moving = await diagnostics(page);
  const spanX = moving.camera.right - moving.camera.left;
  const spanY = moving.camera.top - moving.camera.bottom;
  expect((moving.aim.target!.x - moving.camera.left) / spanX).toBeCloseTo(
    0.8,
    1,
  );
  expect((moving.camera.top - moving.aim.target!.y) / spanY).toBeCloseTo(
    0.3,
    1,
  );
  expect(spanX).toBeCloseTo(24, 5);
  expect(spanY).toBeCloseTo(13.5, 5);
  await page.keyboard.up("KeyD");
  await expect
    .poll(async () => headAimDot(await diagnostics(page)))
    .toBeGreaterThan(0.99);

  await runIntoWall(page, "KeyA");
  await expect(page.locator(".player-label.p2")).toBeHidden();
  await expectLabelInsideArena(page, 1);
  await expect(other.locator(".player-label.p1")).toBeHidden();

  const beforeReset = (await diagnostics(page)).predicted!.x;
  await expect(page.locator("#reset")).toBeEnabled();
  const snapped = await page.evaluate((before) => {
    (document.getElementById("reset") as HTMLButtonElement).click();
    return new Promise<{ x: number; left: number; right: number }>(
      (resolve) => {
        const watch = () => {
          const data = window.__derp.diagnostics();
          const x = data.predicted?.x;
          if (x !== undefined && Math.abs(x - before) > 4)
            resolve({
              x,
              left: data.camera.left,
              right: data.camera.right,
            });
          else requestAnimationFrame(watch);
        };
        requestAnimationFrame(watch);
      },
    );
  }, beforeReset);
  expect((snapped.left + snapped.right) / 2).toBeCloseTo(snapped.x, 1);

  await setJets(page, true);
  await page.keyboard.down("KeyA");
  // Launch from a measured open column, clear of the platform over spawn.
  await page.waitForFunction(
    () => window.__derp.diagnostics().predicted!.x < -10.5,
  );
  await page.keyboard.up("KeyA");
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.grounded)
    .toBe(true);
  await page.keyboard.down("Space");
  await page.keyboard.down("ShiftLeft");
  let rising: Awaited<ReturnType<typeof diagnostics>> | undefined;
  await expect
    .poll(
      async () => {
        const data = await diagnostics(page);
        if ((data.predicted?.y ?? 0) > 8) rising = data;
        return data.predicted?.y ?? 0;
      },
      { timeout: 4_000 },
    )
    .toBeGreaterThan(8);
  const centerY = (rising!.camera.bottom + rising!.camera.top) / 2;
  expect(centerY).toBeGreaterThan(6.75);
  expect(rising!.camera.top - rising!.camera.bottom).toBeCloseTo(13.5, 5);
  expect(
    Math.abs(centerY - Math.min(20.25, rising!.predicted!.y)),
  ).toBeLessThan(0.4);
  await page.keyboard.up("Space");
  await page.keyboard.up("ShiftLeft");

  await page.locator("#disconnect").click();
  await expect
    .poll(async () => (await diagnostics(page)).camera)
    .toEqual(cameraBounds());
  await other.close();
});

test("knight loading blocks admission and a failed real asset is actionable", async ({
  page,
}) => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route("**/knight.glb", async (route) => {
    await held;
    await route.abort("failed");
  });
  try {
    await page.goto("/?test=1");
    await page.waitForFunction(() => !!window.__derp);
    expect((await diagnostics(page)).characters.asset.state).toBe("loading");
    await expect(page.locator("#status")).toContainText("Loading knight model");
    await expect(page.locator("#connect")).toBeDisabled();
    await expect(page.locator("#reconnect")).toBeDisabled();
    expect((await diagnostics(page)).characters.players).toEqual([]);
    expect((await diagnostics(page)).renderer.players).toBe(0);
    release();
    await expect
      .poll(async () => (await diagnostics(page)).characters.asset.state)
      .toBe("error");
    await expect(page.locator("#status")).toContainText(
      "Cannot load knight model (/knight.glb)",
    );
    await expect(page.locator("#status")).toContainText("Reload to try again.");
    await expect(page.locator("#connect")).toBeDisabled();
    await expect(page.locator("#reconnect")).toBeDisabled();
    expect((await diagnostics(page)).renderer.players).toBe(0);
  } finally {
    release();
  }
});

test("compatibility navigation never downloads a knight", async ({ page }) => {
  const models: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/knight.glb")
      models.push(request.url());
  });
  await page.goto("/?compat");
  await expect(page.locator("#app")).toContainText('"gate":"browser-rapier"');
  expect(models).toEqual([]);
});

test("real knights share art but own bones, face cursor, backpedal and survive reconnect", async ({
  page,
  context,
}, testInfo) => {
  let requests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/knight.glb") requests++;
  });
  await join(page);
  const other = await context.newPage();
  try {
    await join(other);
    await expect
      .poll(async () => (await diagnostics(page)).characters.mixers)
      .toBe(2);
    expectCharacterOwnership(await diagnostics(page), 2);
    expectCharacterOwnership(await diagnostics(other), 2);
    await focus(other);
    let p = (await diagnostics(other)).predicted!;
    await aimAtWorld(other, p.x + 5, p.y);
    await expect
      .poll(async () => localCharacter(await diagnostics(other)).facing)
      .toBe(1);
    await focus(page);
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.grounded)
      .toBe(true);
    // Cross the low platforms with the existing traversal helper, then use the
    // long open floor from the left wall for several uninterrupted run cycles.
    await runIntoWall(page, "KeyA");
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.grounded)
      .toBe(true);
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.vx)
      .toBe(0);
    p = (await diagnostics(page)).predicted!;
    for (const [dx, dy, facing] of [
      [5, 0, 1],
      [4, 4, 1],
      [4, -4, 1],
      [-5, 0, -1],
    ] as const) {
      await aimAtWorld(page, p.x + dx, p.y + dy);
      await expect
        .poll(async () => localCharacter(await diagnostics(page)).facing)
        .toBe(facing);
      await expect
        .poll(async () => headAimDot(await diagnostics(page)))
        .toBeGreaterThan(0.99);
    }
    // Vertical quantization must retain the previous left yaw.
    await aimAtWorld(page, p.x, p.y + 5);
    await expect
      .poll(async () => headAimDot(await diagnostics(page)))
      .toBeGreaterThan(0.99);
    expect(localCharacter(await diagnostics(page)).facing).toBe(-1);
    await aimAtWorld(page, p.x - 5, p.y);
    const independentData = await diagnostics(page);
    const independent = independentData.characters.players.find(
      (character) => character.id !== independentData.playerId,
    )!;
    await page.keyboard.down("KeyD");
    try {
      await expect
        .poll(async () => localCharacter(await diagnostics(page)).state)
        .toBe("run");
      await expect
        .poll(
          async () => localCharacter(await diagnostics(page)).playbackDirection,
        )
        .toBe(-1);
      const moving = await diagnostics(page);
      expect(moving.predicted!.vx).toBeGreaterThan(0);
      expectColliderAlignment(moving);
      const offset = localCharacter(moving).hipsOffset;
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(150);
        const sample = await diagnostics(page);
        expectColliderAlignment(sample);
        expect(
          Math.abs(localCharacter(sample).hipsOffset.x - offset.x),
        ).toBeLessThan(0.05);
        expect(
          Math.abs(localCharacter(sample).hipsOffset.z - offset.z),
        ).toBeLessThan(0.05);
        const unchanged = sample.characters.players.find(
          (character) => character.id === independent.id,
        )!;
        expect(unchanged.facing).toBe(independent.facing);
        expect(unchanged.headForward.x).toBeCloseTo(
          independent.headForward.x,
          4,
        );
        expect(unchanged.headForward.y).toBeCloseTo(
          independent.headForward.y,
          4,
        );
        expect(unchanged.headForward.z).toBeCloseTo(
          independent.headForward.z,
          4,
        );
      }
      await testInfo.attach("textured-backpedal", {
        body: await page.locator("#viewport").screenshot(),
        contentType: "image/png",
      });
      const position = (await diagnostics(page)).predicted!;
      await aimAtWorld(page, position.x + 5, position.y);
      await expect
        .poll(
          async () => localCharacter(await diagnostics(page)).playbackDirection,
        )
        .toBe(1);
      expect((await diagnostics(page)).predicted!.vx).toBeGreaterThan(0);
    } finally {
      await page.keyboard.up("KeyD");
    }
    const idlePosition = (await diagnostics(page)).predicted!;
    const beforeDeadZone = localCharacter(await diagnostics(page));
    await aimAtWorld(page, idlePosition.x, idlePosition.y);
    await page.waitForTimeout(100);
    expect(localCharacter(await diagnostics(page)).facing).toBe(
      beforeDeadZone.facing,
    );
    await expect
      .poll(async () => headAimDot(await diagnostics(page)))
      .toBeGreaterThan(0.99);
    await expect
      .poll(async () => localCharacter(await diagnostics(page)).state)
      .toBe("idle");
    await testInfo.attach("textured-idle-knights", {
      body: await page.locator("#viewport").screenshot(),
      contentType: "image/png",
    });
    // Remote aiming follows the sender, rather than the viewing page's pointer.
    const sender = await diagnostics(page);
    await expect
      .poll(async () => {
        const remote = (await diagnostics(other)).characters.players.find(
          (character) => character.id === sender.playerId,
        );
        return remote
          ? remote.headForward.x * localCharacter(sender).headForward.x +
              remote.headForward.y * localCharacter(sender).headForward.y +
              remote.headForward.z * localCharacter(sender).headForward.z
          : -1;
      })
      .toBeGreaterThan(0.99);
    await page.mouse.move(0, 0);
    const retained = localCharacter(await diagnostics(page)).facing;
    await page.locator("#debug").focus();
    await page.waitForTimeout(100);
    expect(localCharacter(await diagnostics(page)).facing).toBe(retained);
    const resourcesBefore = (await diagnostics(page)).renderer;
    for (let cycle = 0; cycle < 3; cycle++) {
      await resetPlayground(page);
      const before = localCharacter(await diagnostics(page));
      await resetPlayground(page);
      await expect
        .poll(
          async () => localCharacter(await diagnostics(page)).roomGeneration,
        )
        .toBeGreaterThan(before.roomGeneration);
      await page.locator("#disconnect").click();
      await expect
        .poll(async () => (await diagnostics(page)).characters.mixers)
        .toBe(0);
      await waitForCharacters(page);
      await page.locator("#connect").click();
      await expect
        .poll(async () => (await diagnostics(page)).characters.mixers)
        .toBe(2);
      expectCharacterOwnership(await diagnostics(page), 2);
      const resourcesAfter = (await diagnostics(page)).renderer;
      expect(resourcesAfter.trackedGeometries).toBe(
        resourcesBefore.trackedGeometries,
      );
      expect(resourcesAfter.geometries).toBe(resourcesBefore.geometries);
      expect(resourcesAfter.materials).toBe(resourcesBefore.materials);
      expect(resourcesAfter.graphObjects).toBe(resourcesBefore.graphObjects);
      expect(resourcesAfter.textures).toBeLessThanOrEqual(
        resourcesBefore.textures,
      );
    }
    expect(requests).toBe(1);
  } finally {
    await other.close();
  }
});

test("physical jump and jet flight sample real bones without a second root jump", async ({
  page,
}, testInfo) => {
  await join(page);
  await focus(page);
  await setJets(page, true);
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.grounded)
    .toBe(true);
  const standing = localCharacter(await diagnostics(page)).hipsOffset;
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  const risingHandle = await page.waitForFunction(() => {
    const data = window.__derp.diagnostics();
    const knight = data.characters.players.find(
      (character) => character.id === data.playerId,
    );
    return data.predicted &&
      data.predicted.vy > 1 &&
      knight?.state === "airborne"
      ? data
      : false;
  });
  const rising = (await risingHandle.jsonValue()) as Diagnostic;
  expectColliderAlignment(rising);
  expect(localCharacter(rising).clip).toBe("jump");
  expect(localCharacter(rising).actionTime).toBeGreaterThanOrEqual(23 / 30);
  expect(localCharacter(rising).actionTime).toBeLessThan(32 / 30);
  const fallingHandle = await page.waitForFunction(() => {
    const data = window.__derp.diagnostics();
    return data.predicted && !data.predicted.grounded && data.predicted.vy < -1
      ? data
      : false;
  });
  const falling = (await fallingHandle.jsonValue()) as Diagnostic;
  expectColliderAlignment(falling);
  expect(localCharacter(falling).state).toBe("airborne");
  expect(localCharacter(falling).actionTime).toBeGreaterThan(32 / 30);
  expect(
    Math.abs(
      localCharacter(falling).hipsOffset.y -
        localCharacter(rising).hipsOffset.y,
    ),
  ).toBeLessThan(0.05);
  expect(
    Math.abs(localCharacter(falling).hipsOffset.y - standing.y),
  ).toBeLessThan(0.25);
  await testInfo.attach("textured-falling-knight", {
    body: await page.locator("#viewport").screenshot(),
    contentType: "image/png",
  });
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.grounded)
    .toBe(true);
  await expect
    .poll(async () => localCharacter(await diagnostics(page)).state)
    .toBe("idle");
  await page.keyboard.down("ShiftLeft");
  try {
    const thrustHandle = await page.waitForFunction(() => {
      const data = window.__derp.diagnostics();
      return data.predicted?.jetActive && data.predicted.vy > 0 ? data : false;
    });
    const thrust = (await thrustHandle.jsonValue()) as Diagnostic;
    expect(localCharacter(thrust).state).toBe("airborne");
    expect(localCharacter(thrust).actionTime).toBeLessThanOrEqual(32 / 30);
    expectColliderAlignment(thrust);
  } finally {
    await page.keyboard.up("ShiftLeft");
  }
});

test("walking off real terrain enters falling pose and wall contact selects idle", async ({
  page,
}) => {
  await join(page);
  await setJets(page, true);
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.grounded)
    .toBe(true);
  // Land on the first low obstacle instead of trying to run through it to
  // the distant climbing route. Jump plus jets clears its near edge.
  await page.keyboard.down("KeyD");
  try {
    await page.waitForFunction(
      () => window.__derp.diagnostics().predicted!.x > -6.5,
    );
    await page.keyboard.down("Space");
    await page.keyboard.down("ShiftLeft");
    await page.waitForFunction(
      () => window.__derp.diagnostics().predicted!.x > -4.5,
    );
  } finally {
    await page.keyboard.up("KeyD");
    await page.keyboard.up("Space");
    await page.keyboard.up("ShiftLeft");
  }
  await expect
    .poll(async () => {
      const player = (await diagnostics(page)).predicted!;
      return player.grounded && player.y > 2;
    })
    .toBe(true);
  await page.keyboard.down("KeyD");
  try {
    const observation = await page.waitForFunction(() => {
      const data = window.__derp.diagnostics();
      return data.predicted &&
        !data.predicted.grounded &&
        data.predicted.vy < -0.5
        ? data
        : false;
    });
    const walkoff = (await observation.jsonValue()) as Diagnostic;
    expect(localCharacter(walkoff).state).toBe("airborne");
    expect(localCharacter(walkoff).actionTime).toBeGreaterThanOrEqual(32 / 30);
    expectColliderAlignment(walkoff);
  } finally {
    await page.keyboard.up("KeyD");
  }
  await runIntoWall(page, "KeyD");
  await expect
    .poll(async () => (await diagnostics(page)).predicted!.grounded)
    .toBe(true);
  await focus(page);
  await page.keyboard.down("KeyD");
  try {
    await expect
      .poll(async () => (await diagnostics(page)).predicted!.vx)
      .toBe(0);
    await expect
      .poll(async () => localCharacter(await diagnostics(page)).state)
      .toBe("idle");
  } finally {
    await page.keyboard.up("KeyD");
  }
});
