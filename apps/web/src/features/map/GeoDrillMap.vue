<script setup lang="ts">
// The map component: the one Mapbox instance GeoNav drives. A thin shell —
// props and emits, the map's creation, the wiring of the composables under
// features/map/composables and of the two GL layers, the lifecycle and the
// watchers in today's order. Everything that is a responsibility of its own
// lives in a composable, each taking `getMap` and explicit getters or
// callbacks, never this component; the hot per-frame state (the map, the GL
// layer, typed arrays, frame buffers) is plain `let`s owned by one module and
// never wrapped in ref/reactive.
import { markRaw, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import mapboxgl from "mapbox-gl";
// Mapbox's own stylesheet, with the map's code rather than in the stylesheet
// every page waits for (main.ts): Vite loads it before this chunk runs.
import "mapbox-gl/dist/mapbox-gl.css";
import { FRANCE_CENTER } from "@ac/shared";
import { perfNote, perfOn } from "@/shared/perf/perf";
import MapCurtain, { MAP_LOADING_TEXT } from "@/shared/ui/MapCurtain.vue";
import CurtainPoster from "@/shared/ui/CurtainPoster.vue";
import { boundsOfFeatures, toLngLat } from "./lib/polygon";
import { stillMap } from "./lib/stillMap";
import { resetPlateauStood } from "./lib/plateauStood";
import { PlateauWallLayer } from "./gl/PlateauWallLayer";
import type { MeshClient } from "./gl/meshClientCore";
import { tilesMoved, type ViewInSight } from "./plateau/lidMapSwitch";
import { riseStartFor } from "./plateau/riseSwitch";
import { labelGlyphOptions, labelTileGate } from "./labelFont";
import { withSiteReferrer } from "./siteReferrer";
import { useMapView, type MapView } from "./composables/useMapView";
import { useScopeMask } from "./composables/useScopeMask";
import { usePlateauFrames } from "./composables/usePlateauFrames";
import { useSlabOcclusion } from "./composables/useSlabOcclusion";
import { usePlateauLid } from "./composables/usePlateauLid";
import { useMapCamera } from "./composables/useMapCamera";
import { useMapPins } from "./composables/useMapPins";
import { usePlateau, type PlateauSettle } from "./composables/usePlateau";
import { usePlateauSlabs } from "./composables/usePlateauSlabs";
import { useFlightMeasure } from "./composables/useFlightMeasure";
import { useContextRestore } from "./composables/useContextRestore";
import { installProbes } from "./dev/probes";
import { installPmtilesProbe } from "./dev/pmtiles";
import { deviceTier, noteRenderer } from "@/shared/device/deviceTier";
import { motionMs, motionNow, prefersReducedMotion } from "@/shared/device/motion";
import { onReconnect } from "@/shared/net/reconnect";
import { antialiasNow, capMapsNow } from "./graphicsSwitch";
import { cacheBudgetAtCreation, tileCacheOption } from "./cacheBudget";
import { demTransformRequest, loadReliefClient } from "./relief/demHook";
import { rendererOf } from "./relief/groundSwitch";
import {
  MARK_FADE_MS,
  MARK_LINE_FULL_MS,
  MARK_LINE_SHOW_MS,
  MARK_SHORT_FRAME_MS,
  MARK_STEP_MS,
  MARK_UNFILL_MS,
  type MarkGeometry,
} from "./gl/pendingMark";
import type { MarkMotion } from "./gl/PendingMarkPass";
import { TAP_LINE_RGB, type TapMark } from "./plateau/tapAnswerSwitch";
import { createTapProgress, type TapStep } from "./plateau/tapProgress";
import { liftOf } from "./plateau/lift";
import type { CameraCmd, MapGestureSource, MapUnit, OutlineFC, SlabSpec } from "./types";
import { MAP_MOVED_EVENT } from "./events";
import { MAP_FALLBACK_TEXT } from "./fallback";
import {
  createStyleRecovery,
  finalStatus,
  isStyleRequestError,
  type StyleRecovery,
} from "./lib/styleRecovery";

// The picture of France under the fallback sentence: the loading curtain's
// France (shared/ui/MapCurtain.vue, `bare`), as large as the curtain drew it
// just before; on the page, in the middle of the box (no panel beside it).
// It comes with the map's code (GeoNav imports CurtainPoster).
const curtainPoster = markRaw(CurtainPoster);

const props = defineProps<{
  units: MapUnit[];
  camera: CameraCmd | null;
  outline?: OutlineFC | null;
  padding?: { top: number; bottom: number; left: number; right: number } | number;
  /**
   * The rectangle actually clear of the panel RIGHT NOW, when that is not the
   * one `padding` describes — the panel opened wide over the map. It moves the
   * LOGICAL view (what the scope is read from, which pins are in sight) and
   * where commands aim (see aimOffset): it never moves the camera by itself,
   * so the panel widening, folding or unfolding leaves the globe where it is.
   */
  viewPadding?: { top: number; bottom: number; left: number; right: number };
  /** The scope's boundary geometry is still loading (cold cache) — hold the
   *  current plateau instead of tearing it down for a transient blank. */
  scopePending?: boolean;
  /** Unit hovered OUTSIDE the map (a panel row) — drives the same highlight the
   *  map's own pointer does. Null/absent leaves the map's hover to the pointer. */
  hoveredId?: string | null;
  /** The lieu whose testimonies the panel is showing — its pin carries a pulsing
   *  halo so the reader can tell which dot the text belongs to. */
  activeId?: string | null;
  /** The analyses' slabs on the raised unit (see SlabSpec); null: none. */
  slabs?: SlabSpec | null;
  /** The outline's geometry objects change only with their shape (the outline
   *  files): of two outlines holding a point, the smaller box is hit (pins'
   *  `smallerWins`). */
  stableOutline?: boolean;
  /** Credits for the app's own data (the boundaries' sources), shown before
   *  Mapbox's in the map's attribution. Mapbox HTML: http(s) anchors only. */
  attribution?: readonly string[];
  /** The map corner the credits' « i » sits in (default bottom right, where
   *  mapbox's own goes). */
  creditCorner?: "top-left" | "bottom-right";
  /** The home page's card (the fallback's France is framed as the card's). */
  preview?: boolean;
}>();

const emit = defineEmits<{
  /** A unit chosen on the map: its pin, or a tap or click inside its
   *  boundary. `byKeys`: its pin, focused, pressed with Enter or Space. */
  unitClick: [id: string, byKeys: boolean];
  /** The view, measured (composables/useMapView): what the scope is read from. */
  viewChange: [view: MapView];
  /**
   * The basemap is painted and the intro is about to play — i.e. the map is
   * presentable. Fires once. Also fires when the map is declared unavailable, so
   * a boot overlay is never left waiting on a map that will never arrive.
   */
  ready: [];
  /**
   * The USER has just started moving the map — a drag, the wheel, a pinch, a
   * double-click, the keyboard, the zoom buttons. Never a camera command, the
   * padding ease, a resize, a hover or a click on a pin. Fires again for each
   * gesture (and for each wheel notch): the listener must be idempotent.
   * Said with who started the gesture (`source`) and its number (`seq`): the
   * same number for each repeat of one gesture, a new one for each wheel
   * notch and box zoom.
   */
  userGesture: [source: MapGestureSource, seq: number];
  /** A tap or click on the map off every unit (no pin, no boundary under it). */
  emptyTap: [];
  /**
   * The camera has come to rest (mapbox's `moveend`, the one a camera command
   * swallows aside), after the view of that moment: a gesture, if one was
   * going on, is over.
   */
  cameraRest: [];
  /**
   * A frame of the USER's gesture moved the map (every `move` of it, glide
   * included, between the throttled views): for a cheap check that cannot
   * wait for the next view. The listener runs once per frame: keep it to a
   * few reads; `reportView()` has the view told at once.
   */
  gestureMove: [];
  /**
   * A run of the plateau pipeline has come to its verdict for unit `scopeId`
   * ("" when the map was cleared): see PlateauSettle. Fires inside the block
   * that applies the plateau, before its first rise frame: what a pending
   * mark (`markPending`) waits for.
   */
  plateauSettled: [scopeId: string, how: PlateauSettle];
  /**
   * The box shows the fallback (« La carte n'a pas pu s'afficher. »): the map
   * could not start, its style was refused, or its style never came (with a
   * « Réessayer »); false once a retry has brought the map in and painted
   * it, and the frame's fade has started. Told at once (immediate) and in
   * the same tick as the flag changes (sync), before `ready`: the page never
   * renders its panel over the fallback for a frame.
   */
  fallback: [shown: boolean];
}>();

/** `ready` fires at most once. */
let readyEmitted = false;
function emitReady() {
  if (readyEmitted) return;
  readyEmitted = true;
  emit("ready");
}

const TOKEN = import.meta.env.VITE_MAPBOX_TOKEN ?? "";
const STYLE = import.meta.env.VITE_MAPBOX_STYLE || "mapbox://styles/mapbox/dark-v11";

const el = ref<HTMLElement | null>(null);
// No map: no token in the build; later, the style refused or the engine
// failing. What the box then shows: fallback.ts.
const unavailable = ref(!TOKEN);
// The style's request failed and the attempts made by themselves did too
// (lib/styleRecovery.ts): the box says so over the map,
// which stays, with a « Réessayer ». "asking": pressed, the style on its way.
const styleDown = ref<false | "down" | "asking">(false);
/** The style's document is in (mapbox's first `styledata`). */
let styleIn = false;
let styleRecovery: StyleRecovery | null = null;
let stopStyleReconnect: () => void = () => {};
/** The fallback's « Réessayer ». */
function retryStyle() {
  styleRecovery?.retry();
}
// The fallback's frame told to leave (a « Réessayer » that brought the map)
// but not fading yet: a heavy first map frame can hold it opaque a moment
// (as the page's loading curtain). It still counts as shown until its fade
// starts (`transitionrun`), its leave ends, or DOWN_FADE_BELT_MS pass: the
// page's panel comes in as it fades, not over it.
const DOWN_FADE_BELT_MS = 2000;
const downLeaving = ref(false);
let downFadeBelt = 0;
function endDownLeave() {
  window.clearTimeout(downFadeBelt);
  downFadeBelt = 0;
  downLeaving.value = false;
}
/** The leaving frame (its Transition's `leave`): the wait ends as its own
 *  opacity transition runs. One parameter: Vue still runs the CSS leave. */
function onDownLeave(el: Element) {
  el.addEventListener("transitionrun", (e) => {
    const t = e as TransitionEvent;
    if (t.target === el && t.propertyName === "opacity") endDownLeave();
  });
}
watch(
  () => unavailable.value || styleDown.value !== false || downLeaving.value,
  (shown) => emit("fallback", shown),
  { immediate: true, flush: "sync" },
);
/** The fallback's « Réessayer » button, while it shows. */
const retryBtn = ref<HTMLButtonElement | null>(null);
/** The fallback's sentence (its live region): « Chargement de la carte… »
 *  while a « Réessayer » is on its way. */
const downSay = ref<HTMLElement | null>(null);
// The button goes while the style is asked for (the loading words in its
// place): a focus it held moves to the words, which stay, and comes back to
// it should the attempt fail. Read before the render that removes the button
// (sync), moved once it has rendered (post).
let focusTo: "say" | "button" | null = null;
watch(
  styleDown,
  (now, was) => {
    const at = document.activeElement;
    if (was === "down" && now === "asking" && at && at === retryBtn.value) focusTo = "say";
    else if (now === "down" && was === "asking" && at && at === downSay.value) focusTo = "button";
  },
  { flush: "sync" },
);
watch(
  styleDown,
  () => {
    const to = focusTo;
    focusTo = null;
    if (to) (to === "say" ? downSay.value : retryBtn.value)?.focus({ preventScroll: true });
  },
  { flush: "post" },
);
// A « Réessayer » that brought the style: the box keeps the fallback (the
// button still unavailable) until the new style's map is painted and its
// plateau stands — its `load`, its first `idle` (where the intro starts:
// the tilt, the plateau's rise), then the plateau at full height, or a
// verdict that none will rise (`plateauSettled` "cleared" or "failed") —,
// rather than showing a bare basemap, then its plateau rising; then it
// fades out as the loading curtain does, onto the same picture a boot's
// curtain lifts onto. At most DOWN_PAINT_CAP_MS from the style's coming to
// that first `idle` (the intro's own cap), then DOWN_RISE_CAP_MS for the
// plateau: a map whose tiles or plateau never come shows as it is.
const DOWN_PAINT_CAP_MS = 4000;
const DOWN_RISE_CAP_MS = 2000;
let downPaintTimer = 0;
let downPaintOff: () => void = () => {};
/** The plateau pipeline's verdict, told to the hold while it runs. */
let downVerdict: (how: PlateauSettle) => void = () => {};
function endDownHold() {
  window.clearTimeout(downPaintTimer);
  downPaintTimer = 0;
  downPaintOff();
  downPaintOff = () => {};
  downVerdict = () => {};
}
function holdDownUntilPainted(loaded: boolean) {
  endDownHold();
  const m = map;
  const lift = (why: "standing" | "flat" | "cap" | "nomap") => {
    endDownHold();
    if (perfOn) perfNote("style.downLift", 0, { why });
    // Shown until the frame's fade starts (above): set first, in the same
    // tick, so the fallback is never told gone before.
    downLeaving.value = true;
    window.clearTimeout(downFadeBelt);
    downFadeBelt = window.setTimeout(endDownLeave, DOWN_FADE_BELT_MS);
    styleDown.value = false;
  };
  if (!m) return lift("nomap");
  /** No plateau will stand (the map is flat, or its transition failed). */
  let flat = false;
  let painted = false;
  const standing = () => plateauWall.scopeId !== "" && plateauWall.rise >= 0.999;
  // Every frame drawn while the plateau rises: a read of two fields.
  const onRender = () => {
    if (standing()) lift("standing");
  };
  const onIdle = () => {
    painted = true;
    if (flat || standing()) return lift(flat ? "flat" : "standing");
    m.on("render", onRender);
    window.clearTimeout(downPaintTimer);
    downPaintTimer = window.setTimeout(() => lift("cap"), DOWN_RISE_CAP_MS);
  };
  const onLoad = () => m.once("idle", onIdle);
  if (loaded) m.once("idle", onIdle);
  else m.once("load", onLoad);
  downVerdict = (how) => {
    if (how !== "cleared" && how !== "failed") return;
    flat = true;
    if (painted) lift("flat");
  };
  downPaintOff = () => {
    m.off("load", onLoad);
    m.off("idle", onIdle);
    m.off("render", onRender);
  };
  downPaintTimer = window.setTimeout(() => lift("cap"), DOWN_PAINT_CAP_MS);
}

// The map, a plain variable: the composables read it through `getMap`, never
// hold it. Null before mount and after unmount.
let map: mapboxgl.Map | null = null;
const getMap = () => map;
// The attribution control, ours (the map's own is off): mapbox reads
// customAttribution once, at the control's creation, and has no setter, so a
// change of `attribution` replaces it (the last watcher).
let attrib: mapboxgl.AttributionControl | null = null;
// Compact (mapbox's « i », opened on demand) at every width: with the
// boundaries' credits the line is far longer than the room the zoom buttons
// and the logo leave it. Closed until the visitor opens it (mapbox's own
// click), and it closes on that click again or when the last watcher
// replaces it.
const newAttribution = () =>
  new mapboxgl.AttributionControl({
    compact: true,
    customAttribution: [...(props.attribution ?? [])],
  });
const creditCorner = () => props.creditCorner ?? "bottom-right";
// True once the style's load event fired. The plateau pipeline MUST NOT mutate
// the style (addSource/addLayer/setTerrain) before then: pre-load mutations sit
// in the style's change-set and permanently wedge style.loaded() → the load
// event never fires → the wall/outline layers are never added. Reachable since
// the country became a plateau scope (its pipeline starts ~1 s into a fresh
// page, racing the style load); the load handler runs ensurePlateau itself.
let mapReady = false;
let resizeObserver: ResizeObserver | null = null;

// The plateau's violet wall (and the analyses' slabs' pieces): our custom
// WebGL layer, created here, added to the style by the mask once it loads.
const plateauWall = new PlateauWallLayer();
// A pending mark's fill built off the frame has landed: a mouse's draped
// hover fill on that unit gives way to it.
plateauWall.onPendingFill = (id) => pins.yieldDrapedHover(id);
// This map's own mesh worker, made with the map and disposed with it. Null
// before then.
let meshClient: MeshClient | null = null;

// ---- The composables, in dependency order ----------------------------------------
// None registers a Vue watcher (the watchers below are the shell's, in today's
// order), so the order only says who reads whom. An input that points at a
// composable created LATER is a thunk (`() => plateau.active()`), called at
// runtime only — never during setup: view → mask → frames → occlusion → lid →
// camera → pins → plateau → slabs. The flags read across responsibilities
// stay plain lets of their owner, exposed as getters: `plateauActive` and
// `plateauSeq` (usePlateau), `introPending` and `userHolding` (useMapCamera),
// `isGlobeStyle` (useScopeMask), `fitCam` (useMapCamera: the slabs only read
// it), `lidExtra` (usePlateauSlabs), `mapReady` (here).
const view = useMapView({
  getMap,
  padding: () => props.padding,
  viewPadding: () => props.viewPadding,
  userHolding: () => camera.userHolding(),
  onView: (v) => emit("viewChange", v),
});
const mask = useScopeMask({
  getMap,
  wall: plateauWall,
  outline: () => props.outline,
  scopePending: () => props.scopePending,
  plateauActive: () => plateau.active(),
});
const frames = usePlateauFrames({ getMap, wall: plateauWall });
const occlusion = useSlabOcclusion({ getMap, wall: plateauWall, frames });
const lid = usePlateauLid({
  getMap,
  wall: plateauWall,
  style: STYLE,
  plateauSeq: () => plateau.seq(),
  plateauActive: () => plateau.active(),
  lidExtra: () => slabs.lidExtra(),
});
const camera = useMapCamera({
  getMap,
  padding: () => props.padding,
  viewPadding: () => props.viewPadding,
  globe: mask.isGlobeStyle,
  emitView: view.emitView,
  onSettled: onCameraSettled,
  // A real animated flight (or the intro's own tilt) releases the intro: the
  // outline-driven pipeline runs — the rise plays in the flight's tail.
  onIntroReleased: () => void plateau.ensurePlateau(),
  mapReady: () => mapReady,
  // The same fit run again (a resize, a new padding) lands on another camera:
  // its unit's slabs are sized for it now.
  afterFit: () => slabs.syncSlabs(),
  onReady: emitReady,
  flatWanted: () => plateau.flatWanted(),
});
const pins = useMapPins({
  getMap,
  units: () => props.units,
  hoveredId: () => props.hoveredId,
  activeId: () => props.activeId,
  wall: plateauWall,
  plateauActive: () => plateau.active(),
  screenBoundsInset: view.screenBoundsInset,
  occlusion,
  onUnitClick: (id, byKeys) => emit("unitClick", id, byKeys === true),
  smallerWins: () => !!props.stableOutline,
  lift: () => plateau.lift(),
});
const plateau = usePlateau({
  getMap,
  wall: plateauWall,
  mapReady: () => mapReady,
  introPending: camera.introPending,
  outline: () => props.outline,
  scopePending: () => props.scopePending,
  lid,
  flatCamera: camera.flatCamera,
  applyMask: mask.applyMask,
  prepareMask: mask.prepareMask,
  syncSlabs: (atSwap) => slabs.syncSlabs(atSwap),
  clearSlabs: () => slabs.clearSlabs(),
  forgetLidExtra: () => slabs.forgetLidExtra(),
  meshClient: () => meshClient,
  onSettled: (scopeId, how) => {
    // The run's verdict is the last step of a tapped unit's progress.
    if (how === "rise" || how === "same" || how === "quiet") pendingStep(scopeId, { t: "settled" });
    downVerdict(how);
    emit("plateauSettled", scopeId, how);
  },
  onLift: pins.syncLift,
  onProgress: (scopeId, step) => pendingStep(scopeId, step),
  // The tapped unit's violet leaves it before it rises:
  // down to its floor, whose share goes with the rise's first frame.
  riseGate: (scopeId, cleared) => plateauWall.pendingGateMs(scopeId, cleared),
  flightEndAt: camera.flightEndAt,
  onRise: (scopeId, how) => {
    if (plateauWall.pendingId !== scopeId) return;
    // Its plateau starts to rise (or stands already): what is left of the
    // mark goes (under "together" it rides the lid and fades). No rise will
    // come: the mark goes.
    if (how === "dropped") plateauWall.clearPending();
    else plateauWall.releasePending(scopeId, markMotion());
  },
});
// The mark's fill leaves against the rise's real start, which the plateau
// knows (the layer exists before the plateau does).
plateauWall.pendingRiseEta = (id) => plateau.riseEta(id);
const slabs = usePlateauSlabs({
  getMap,
  wall: plateauWall,
  slabs: () => props.slabs,
  fitCam: camera.fitCam.get,
  liveSlabCam: camera.liveSlabCam,
  plateau,
  lid,
  hidePinsUnderSlabs: pins.hidePinsUnderSlabs,
});

// ---- A tapped unit's PENDING mark (the parent decides when the pending
// state begins and ends: GeoNav's model/tapPendingCore) — a flat fill and a
// loading line drawn by the plateau's layer in buffers of its own
// (gl/PendingMarkPass) ----
// How far the data of the tapped unit's plateau has come (plateau/
// tapProgress.ts): fed by the pipeline's run for it and by the parent (its
// outline's file); the mark's line shows it.
const tapProgress = createTapProgress();
/** The mark last set, kept while its pending state lasts: a unit marked
 *  again once it is the scope (« Réessayer ») is no longer among `units`. */
let lastMark: {
  id: string;
  g: MarkGeometry;
  spanDeg: number;
  raised: boolean;
  lidM: number;
} | null = null;

/** How the mark moves now (shared/device/motion): the line runs at a
 *  constant speed between steps, under short motion too (a frame asked
 *  every MARK_SHORT_FRAME_MS only). The fill's fade is shorter
 *  under short motion — except where the rise waits for the camera's
 *  landing (plateau/riseSwitch.ts riseStartFor, "after": the weaker tiers):
 *  there the fade runs ahead of the flight's known end and delays nothing
 *  (with no flight in the air it delays the rise by what it delays it on a
 *  full device), so it keeps its whole length and a slow frame rate still
 *  shows it as a fade. Reduced motion runs and fades nothing — the end is
 *  two plain steps (the pass holds each one a few frames). */
function markMotion(): MarkMotion {
  const reduced = prefersReducedMotion();
  const motion = motionNow();
  const afterLanding = riseStartFor(deviceTier()) === "after";
  const base = {
    animate: !reduced,
    unfillMs: reduced ? 0 : afterLanding ? MARK_UNFILL_MS : motionMs(MARK_UNFILL_MS, motion),
    outMs: MARK_FADE_MS,
  };
  return {
    ...base,
    stepMs: reduced ? 0 : MARK_STEP_MS,
    lineFullMs: reduced ? 0 : MARK_LINE_FULL_MS,
    frameGapMs: !reduced && motion !== "full" ? MARK_SHORT_FRAME_MS : 0,
  };
}

// The outline file's steps come many a second (one per chunk): the line is
// told at most once per OUTLINE_STEP_GAP_MS (an ease's length, so one ease
// runs into the next), the last value never lost. The file stored, and every
// step of the pipeline's, are told at once.
const OUTLINE_STEP_GAP_MS = 100;
let outlineStepAt = -Infinity;
let outlineStepTimer = 0;
function showOutlineStep() {
  window.clearTimeout(outlineStepTimer);
  outlineStepTimer = 0;
  outlineStepAt = performance.now();
  if (plateauWall.pendingId && plateauWall.pendingId === tapProgress.id()) {
    plateauWall.setPendingProgress(tapProgress.value(), markMotion());
  }
}

/** A unit pending with no mark on the map: its outline was not in memory at
 *  the tap (a panel row's unit), so there was nothing to fill. It is marked
 *  when its outline comes (`markLate`). */
let unmarked: { id: string; mark: TapMark } | null = null;

/** The geometry the pipeline raises for unit `id` now (the outline's scope
 *  feature), if it is that unit's. */
function raisedGeometryOf(
  id: string,
): { g: MarkGeometry; spanDeg: number; lng: number; lat: number } | null {
  for (const f of props.outline?.features ?? []) {
    if (f.properties?.kind !== "scope" || String(f.properties?.id ?? "") !== id) continue;
    const g = f.geometry as MarkGeometry | undefined;
    const b = g ? boundsOfFeatures([f]) : null;
    if (!g || !b) return null;
    return {
      g,
      spanDeg: Math.max(b.maxLng - b.minLng, b.maxLat - b.minLat),
      lng: (b.minLng + b.maxLng) / 2,
      lat: (b.minLat + b.maxLat) / 2,
    };
  }
  return null;
}

/** The pipeline's run for a unit pending with no mark has started: its
 *  outline is in memory now — the mark it could not have at the tap, its
 *  line where its data has come. */
function markLate(id: string) {
  const want = unmarked;
  if (!want || want.id !== id || plateauWall.pendingId === id) return;
  unmarked = null;
  const found = raisedGeometryOf(id);
  if (!found || !(want.mark.line || want.mark.fill)) return;
  // On the lid of the plateau still standing when the unit lies on it (it
  // rides that plateau's sink), else on the ground.
  const onLid =
    plateau.active() &&
    plateauWall.scopeId !== id &&
    liftOf(plateau.raised(), 1).holds(found.lng, found.lat);
  showMark(id, found.g, found.spanDeg, want.mark, onLid ? { raised: true } : undefined);
}

/** The mark of unit `id` drawn from outline `g`, its line at the unit's
 *  progress. Answers whether its fill is drawn by the next frame. */
function showMark(
  id: string,
  g: MarkGeometry,
  spanDeg: number,
  mark: TapMark,
  where?: { raised: boolean; lidM?: number },
) {
  const motion = markMotion();
  const at = plateauWall.setPending(
    id,
    g,
    {
      line: mark.line,
      fill: mark.fill,
      spanDeg,
      rgb: TAP_LINE_RGB,
      // No line for a wait too short to be read.
      showAfterMs: MARK_LINE_SHOW_MS,
    },
    tapProgress.value(),
    where,
    motion,
  );
  lastMark = { id, g, spanDeg, raised: at.raised, lidM: at.lidM };
  // A mouse's draped hover fill on the unit gives way to the mark's.
  if (at.fillAtOnce) pins.yieldDrapedHover(id);
  // Marked with its data all in (the verdict is what it waits for).
  if (tapProgress.value() >= 1) plateauWall.finishPending(motion);
}

/** A real step toward the plateau of unit `id` (the parent: its outline's
 *  file; the pipeline: its run). Another unit's is ignored. The line follows;
 *  the data all in, the fill starts to leave. A run that starts without the
 *  unit's file ends the mark instead, its line where it stood. */
function pendingStep(id: string, step: TapStep) {
  const r = tapProgress.note(id, step);
  if (step.t === "run" && tapProgress.id() === id) {
    if (tapProgress.waived()) {
      // The run starts on a coarser outline, the unit's file given up on
      //: the line has measured a file that has not come,
      // so it is not run to the end — it fades where it stands. The fill
      // stays, and leaves as for any tap once the run comes to its verdict
      // (below). A unit with no mark yet gets none.
      unmarked = null;
      if (plateauWall.pendingId === id) plateauWall.dropPendingLine(markMotion());
      return;
    }
    markLate(id);
  }
  // A waived tap's verdict: nothing counts any more (`note` answers null),
  // the fill leaves all the same, against the rise.
  if (step.t === "settled" && plateauWall.pendingId === id && tapProgress.id() === id) {
    if (tapProgress.waived()) {
      plateauWall.finishPending(markMotion());
      return;
    }
  }
  if (!r || plateauWall.pendingId !== id) return;
  if (r.done) {
    plateauWall.finishPending(markMotion());
    return;
  }
  if (step.t !== "outline" || step.frac >= 1) {
    showOutlineStep();
    return;
  }
  const wait = outlineStepAt + OUTLINE_STEP_GAP_MS - performance.now();
  if (wait <= 0) showOutlineStep();
  else if (!outlineStepTimer) outlineStepTimer = window.setTimeout(showOutlineStep, wait);
}

/** The pending state of unit `id` has ended, however it did (the parent's
 *  model/tapPendingCore): what was kept for it goes. */
function pendingEnded(id: string) {
  if (tapProgress.id() === id) tapProgress.end();
  if (lastMark?.id === id) lastMark = null;
  if (unmarked?.id === id) unmarked = null;
  // The mark's meshes too, unless a newer tap's mark has taken its place.
  if (!plateauWall.pendingId || plateauWall.pendingId === id) plateauWall.forgetPending();
}

/**
 * Mark unit `id` as tapped, the data of its plateau on its way: `mark.fill`
 * and `mark.line` on its territory, from its outline as it is in `units` NOW
 * (so before the selection replaces them). One repaint; then the line
 * moves with `pendingStep`, and nothing else moves until the data is in.
 * No name on the map: the unit's own pin goes with the selection, as any
 * scope's does. A newer mark replaces this one. `again`: the unit was
 * pending already (« Réessayer », the same unit tapped once more) — its
 * line starts where its data had come, and a unit that is the scope by now
 * is marked from what the mark before kept. A unit with no outline in
 * memory is marked when the pipeline starts its run (`markLate`). Answers
 * "shown", "none" (nothing could be shown yet: no outline in memory), or
 * that no verdict will follow (`plateauSettled`): "standing" (the unit's
 * plateau stands already) and "unavailable" (no map, or its style not
 * loaded yet).
 */
function markPending(
  id: string,
  mark: TapMark,
  again = false,
): "shown" | "none" | "standing" | "unavailable" {
  if (!map || !mapReady) return "unavailable";
  if (plateau.active() && plateauWall.scopeId === id) {
    endPending("off");
    return "standing";
  }
  // The unit's progress starts over, unless it was pending already.
  tapProgress.begin(id, { key: !plateau.flatWanted(), mesh: !!meshClient }, again);
  const unit = props.units.find((u) => u.id === id);
  let g = unit && !unit.isLeaf ? (unit.geometry as MarkGeometry | undefined) : undefined;
  const b = unit?.bounds;
  let spanDeg = b ? Math.max(b.maxLng - b.minLng, b.maxLat - b.minLat) : 360;
  let where: { raised: boolean; lidM: number } | undefined;
  if (!g && again && lastMark?.id === id) {
    g = lastMark.g;
    spanDeg = lastMark.spanDeg;
    where = { raised: lastMark.raised, lidM: lastMark.lidM };
  }
  const drawn = !!g && (mark.line || mark.fill);
  unmarked = null;
  if (drawn && g) showMark(id, g, spanDeg, mark, where);
  else {
    plateauWall.clearPending();
    lastMark = null;
    // No outline of the unit in memory: marked when its own comes.
    if (mark.line || mark.fill) unmarked = { id, mark };
  }
  return drawn ? "shown" : "none";
}
/**
 * The pending state's verdict for the mark. "rise": the unit's plateau has
 * committed (call it from `plateauSettled`): the mark's own end is the
 * pipeline's — its fill and its line leave against the rise's start, and
 * what is left of them goes when it starts (`onRise`). "off": at
 * once (the selection went elsewhere, or no plateau will come). "drain": no
 * plateau has come for a long while (the parent's long wait turned late):
 * the mark fades where it stands — or goes at once under reduced motion;
 * what it kept stays for a retry.
 */
function endPending(how: "rise" | "off" | "drain") {
  if (how === "rise") return;
  unmarked = null;
  pins.restoreDrapedHover();
  if (how === "off") {
    plateauWall.clearPending();
    tapProgress.end();
    lastMark = null;
  } else plateauWall.drainPending(markMotion());
}

/** The plateau of unit `id` asked once more, from the outline in memory (the
 *  panel's « Réessayer »): see usePlateau's `retry`. */
function retryPlateau(id: string) {
  return plateau.retry(id);
}

// The frames of the first flight to a territory, timed for the device's tier.
const flight = useFlightMeasure({ getMap });
// The map's WebGL context, lost and given back: the custom layers set up again.
const glContext = useContextRestore({ getMap, wall: plateauWall, mask, lid, plateau });

/** What the map does once the camera has come to rest (gesture or flight). */
function onCameraSettled() {
  // Run the exact pass the mid-move throttle skipped.
  pins.scheduleSticky(true);
  // …and bring the plateau's lid texture up to the camera's resolution.
  lid.scheduleRefresh();
  mask.syncDrapedMask(); // a gesture can end on a zoom no `move` reported
  view.emitView();
}

/**
 * Runs `job` once the map is at rest: no lid shot running (the hidden map
 * asks for tiles too), the camera not moving, no plateau rising or sinking,
 * no pointer down on the map (lib/stillMap.ts), and the map's own tiles in.
 * Each of these is waited for through its own event: no polling, no frame
 * asked for. A map that never comes to rest never runs it. Returns the
 * cancellation.
 */
function whenAtRest(job: () => void): () => void {
  let cancel: () => void = () => {};
  let off = false;
  const attempt = () => {
    if (off) return;
    cancel = stillMap.whenStill(() => {
      const m = map;
      if (off || !m) return;
      if (lid.busy()) {
        cancel = lid.whenIdle(attempt);
      } else if (!m.loaded()) {
        m.once("idle", attempt);
        cancel = () => void m.off("idle", attempt);
      } else job();
    });
  };
  attempt();
  return () => {
    off = true;
    cancel();
  };
}

let uninstallProbes: () => void = () => {};

/** The relief worker and the mesh worker, started once per mount, with the
 *  map object, before the first selection needs them. */
let workersStarted = false;
function startWorkers() {
  if (workersStarted) return;
  workersStarted = true;
  // The relief worker: not where the ground stays flat (a weak device,
  // relief/groundSwitch.ts), no plateau there asks anything of it.
  if (!plateau.flatWanted()) {
    void loadReliefClient().then(
      (c) => c.warmRelief(),
      () => {},
    );
  }
  // The mesh worker started now (a fresh worker's first build is its
  // slowest). Lost (it fails, or says nothing for 3 s), the session builds on
  // the page (gl/meshClient.ts).
  void import("./gl/meshClient").then(
    ({ warmMeshWorker, globeProviderOf, tintCutterOf, markProviderOf }) => {
      if (!map) return; // unmounted meanwhile (or the map was declared unavailable)
      meshClient = warmMeshWorker();
      plateauWall.setGlobeProvider(globeProviderOf(meshClient));
      plateauWall.setMarkProvider(markProviderOf(meshClient)); // a large tapped unit's mark
      mask.setTintCutter(tintCutterOf(meshClient));
    },
    () => {},
  );
}

onMounted(() => {
  if (!TOKEN && import.meta.env.DEV) {
    console.warn("No map: set VITE_MAPBOX_TOKEN in apps/web/.env");
  }
  if (!el.value || unavailable.value) {
    emitReady(); // no map will ever load — release the boot overlay
    return;
  }
  mountMap();
});

function mountMap() {
  if (!el.value) return;
  try {
    mapboxgl.accessToken = TOKEN;
    resetPlateauStood(); // a new map: its first plateau is still to come
    capMapsNow(); // ac:dpr (testing tools): the maps' pixel ratio, before the first is created
    map = new mapboxgl.Map({
      container: el.value,
      style: STYLE,
      center: toLngLat(FRANCE_CENTER),
      zoom: 4.5,
      // MSAA for the custom layers: mapbox's own layers anti-alias analytically
      // in-shader, but the plateau wall/lid/lines are raw geometry and alias
      // hard without it. Off where the graphics are slow (graphicsSwitch.ts).
      antialias: antialiasNow(),
      // A weak device keeps fewer of the tiles that left the view (cacheBudget.ts).
      ...tileCacheOption(cacheBudgetAtCreation().mapTiles),
      // Its own resize watching off: ours (below) resizes, re-frames AND draws
      // at once. With both, mapbox's could clear the canvas after ours drew it.
      trackResize: false,
      // Ours instead, with the boundaries' credits (`attribution`, below).
      attributionControl: false,
      // Its « i », compact at every width (below): a French label.
      locale: { "AttributionControl.ToggleAttribution": "Afficher les crédits" },
      // No performance metrics sent to Mapbox: not needed for the map to work
      // (the privacy page lists what Mapbox still receives).
      performanceMetricsCollection: false,
      // The style's "globe" projection applies as-is: the plateau layer is
      // globe-native (dual mercator/ECEF programs morphed onto the sphere below
      // z6 via the experimental custom-layer API), so no projection juggling.
      // The plateau's `ac-dem://` DEM tiles answered in the page (relief/demHook.ts),
      // every other URL left alone, with the site's origin as the referrer of
      // those that are Mapbox's (siteReferrer.ts) — and, where the labels are
      // drawn with the site's font, a tile asked for before that font is in
      // waits for it (labelFont.ts): the map itself never does. Typed as sync by
      // mapbox's .d.ts, but awaited at runtime (`params || {url}`): one cast.
      transformRequest: labelTileGate(
        withSiteReferrer(demTransformRequest),
      ) as unknown as mapboxgl.MapOptions["transformRequest"],
      // The labels' letters: the style's files, or drawn on the device with
      // the site's font (labelFont.ts). The lid's map gets the same.
      ...labelGlyphOptions(),
    });
    // The device's tier (shared/device/deviceTier) is told the graphics chip's
    // name from the map's own context: a software renderer is a weak device.
    // Before the workers start: the ground a weak device stands its plateaus
    // on needs no relief worker.
    noteRenderer(rendererOf(map.getCanvas().getContext("webgl2")));
    // The two workers start with the map object, while Mapbox still fetches
    // its style, tiles and letters: neither touches the style, so neither
    // waits for its load, and their scripts arrive long before the first
    // plateau asks for them.
    startWorkers();
    map.addControl(new mapboxgl.NavigationControl({ showCompass: false }), "bottom-left");
    attrib = newAttribution();
    map.addControl(attrib, creditCorner());
    // The still-map scheduler (lib/stillMap.ts) watches this map: its moves and
    // the pointers down on it. No job is scheduled by anything yet.
    stillMap.attach(map);
    flight.attach(map);
    uninstallProbes = installProbes({
      getMap,
      frames,
      plateau,
      lid,
      slabs,
      meshDigest: __TEST_TOOLS__ ? (o) => plateauWall.meshDigest(o) : null,
      pendingMark: () => plateauWall.pendingState(),
      tapProgress: () => tapProgress.state(),
      tintDigest: __TEST_TOOLS__ ? mask.tintDigest : null,
      context: glContext,
    });

    // The slabs' opaque lids take the site's card colour, and follow the theme.
    slabs.observeTheme();

    // The style's first `load` has fired (a « Réessayer » that brings the
    // style waits for it before the map is painted).
    let initialLoadDone = false;
    // The style's request failing: asked again by itself
    // a few times, then the box says so, with a button (lib/styleRecovery.ts).
    // The map stays as it is meanwhile: a new style on the same map, not a
    // new map. Everything below waits for `load` as ever, whichever attempt
    // brings it.
    styleRecovery = createStyleRecovery({
      ask: () => {
        styleIn = false;
        try {
          // No diff against the style that never came. The label fonts
          // left out are the map's own (mapbox fills them in; its .d.ts
          // wants them spelt): one cast.
          getMap()?.setStyle(STYLE, { diff: false } as Parameters<mapboxgl.Map["setStyle"]>[1]);
        } catch {
          styleRecovery?.failed();
        }
      },
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
      onState: (state) => {
        if (state === "in" && styleDown.value !== false && !props.preview) {
          // Brought by a « Réessayer » on the page: the fallback stays until
          // the map is painted and its plateau stands. The home page's card
          // drops it at once, as ever (no fade either: its Transition's `css`).
          styleDown.value = "asking";
          holdDownUntilPainted(initialLoadDone);
        } else {
          endDownHold();
          endDownLeave();
          styleDown.value = state === "down" || state === "asking" ? state : false;
        }
        // The message is up: nothing more comes by itself — never strand a boot overlay.
        if (state === "down") emitReady();
        if (perfOn) perfNote("style.state", 0, { state });
      },
    });
    map.on("styledata", () => {
      if (styleIn) return;
      styleIn = true;
      styleRecovery?.arrived();
    });
    // The browser back online, the page shown again: an attempt now.
    stopStyleReconnect = onReconnect(retryStyle);

    map.once("load", () => {
      initialLoadDone = true;
      mapReady = true;
      // The layers, in their order, only now that the style has loaded.
      mask.setupLayers();
      mask.applyOutline();
      mask.applyMask();
      pins.buildMarkers();
      // The ground the plateaus will stand on (usePlateau): where it stays
      // flat (a weak device, relief/groundSwitch.ts), the flat terrain from
      // here on; elsewhere the relief worker, started with the map object.
      plateau.prepareGround();
      // Testing tools: a PMTiles archive named in the address, laid over the map.
      if (__TEST_TOOLS__) {
        const m = getMap();
        if (m) installPmtilesProbe(m);
      }
      // What this map shows on each side of the load's camera command:
      // `load` comes once the tiles of the first view are in, and a command
      // that moves the map onto others asks for them only at the next frame
      // (`areTilesLoaded()` still answers for the old view here).
      const inSight = (): ViewInSight | null => {
        const m = getMap();
        const b = m?.getBounds();
        if (!m || !b) return null;
        return {
          zoom: m.getZoom(),
          minLat: b.getSouth(),
          maxLat: b.getNorth(),
          minLng: b.getWest(),
          maxLng: b.getEast(),
        };
      };
      const atLoad = inSight();
      if (props.camera) camera.runCamera({ ...props.camera, animate: false });
      view.emitView();
      // The lid's hidden map (plateau/lidMapSwitch.ts), on the first place a
      // plateau will stand on — the scope's
      // outline when it is in, else what the camera command frames — so the
      // tiles it loads are the first lid's: now when the command above left
      // this map on the tiles it had (they are in), else at this map's first
      // `idle`, rather than beside the tiles the command just made this map
      // ask for. With no place known, at the first shot.
      lid.warmup(
        boundsOfFeatures(
          (props.outline?.features ?? []).filter((f) => f.properties?.kind === "scope"),
        ),
        props.camera?.type === "fit" ? (props.camera.bounds ?? null) : null,
        tilesMoved(atLoad, inSight()),
      );
      // INTRO: wait for the first idle (basemap fully painted, capped at 4 s),
      // then tilt + raise in one gesture (useMapCamera.beginIntro). A user
      // interaction or an animated flight before that releases the intro on
      // its own.
      map?.once("idle", camera.beginIntro);
      window.setTimeout(camera.beginIntro, 4000);
    });
    map.on("error", (e) => {
      const status = (e.error as { status?: number } | undefined)?.status;
      if ((status === 401 || status === 403) && map && !initialLoadDone) {
        console.error(
          import.meta.env.DEV
            ? "Mapbox style request unauthorized — check VITE_MAPBOX_TOKEN"
            : "Mapbox style request unauthorized",
        );
        unavailable.value = true;
        emitReady(); // nothing more is coming — never strand a boot overlay
        styleRecovery?.stop();
        endDownHold();
        endDownLeave();
        styleDown.value = false;
        pins.clear();
        stillMap.detach(map);
        map.remove();
        map = null;
      } else if (
        styleRecovery &&
        isStyleRequestError(e as { sourceId?: unknown; tile?: unknown; source?: unknown }, styleIn)
      ) {
        // The style's own request failed (the network, or the server): see above.
        styleRecovery.failed(finalStatus(status));
      }
    });

    map.on("moveend", () => {
      // A flight cut short by the command replacing it has not landed anywhere:
      // the replacement settles when IT lands — or at once, in flyCamera, if it
      // was instant or did not move at all.
      if (camera.isIssuing()) return;
      // ORDER: what settles runs FIRST, while `userHolding` still says whose
      // move this was (the view emitted says `byUser`); the camera clears it
      // after, and pays a padding owed.
      onCameraSettled();
      emit("cameraRest");
      camera.onMoveEnd();
    });
    // Pointers down on the map: a finger at rest is a gesture to come.
    camera.attachPointerTracking(map.getCanvasContainer());
    // Which pointer is on the map: only a mouse's mousemove hovers a unit.
    pins.attachPointerTracking(map.getCanvasContainer());
    // A restored WebGL context comes back empty, and mapbox does not run onAdd
    // again for custom layers: the tint sheet and the plateau's layer are set
    // up again, the lid shot again (useContextRestore).
    glContext.attach(map);
    // …and a lost one takes the lid's textures with it, the kept ones too.
    map.on("webglcontextlost", () => lid.contextLost());
    // Hover (a mouse's) inside a unit's boundary reveals its (possibly
    // room-hidden) macro pin and shows a pointer; clicking inside the boundary
    // SELECTS the unit — the whole territory is the click target, the pin is
    // just its label.
    map.on("mousemove", (e) => pins.onHover(e.lngLat, e.point));
    map.on("mouseout", pins.onMouseOut);
    map.on("click", (e) => {
      if (!pins.onClick(e)) emit("emptyTap");
    });
    // During FREE navigation, emit the view (throttled) while the gesture is still
    // going, so the scope — and the plateau transition — react mid-zoom instead of
    // waiting for moveend. Suppressed during programmatic flights (a drill must
    // not churn through the levels it flies over).
    let lastMoveEmit = 0;
    map.on("move", () => {
      pins.scheduleSticky(); // re-centre pins on their visible part (≤1×/frame)
      // Outside the programmaticCam guard on purpose — a flight crosses into the
      // globe just as readily as a drag, and the grey must change hands with it.
      mask.syncDrapedMask();
      if (camera.programmatic()) {
        pins.sampleTrail(); // where a tap stopping the flight finds a lieu's dot
        return;
      }
      const now = performance.now();
      if (now - lastMoveEmit > 250) {
        lastMoveEmit = now;
        // Said again as the gesture goes on: the parent may have had a reason
        // to ignore its first moments.
        if (camera.userHolding()) emit("userGesture", camera.gestureSource(), camera.gestureSeq());
        view.emitView();
      } else if (camera.userHolding()) emit("gestureMove");
    });
    // The frame bus (usePlateauFrames): fired at the end of every frame drawn.
    map.on("render", frames.emitFrame);

    // The container can be laid out late (grid/flex settling, fonts) — keep the
    // canvas synced and re-apply the last framing until the user takes the camera.
    map.on("dragstart", camera.markInteracted);
    map.on("zoomstart", camera.markInteracted);
    map.on("rotatestart", camera.markInteracted);
    map.on("pitchstart", camera.markInteracted);

    // "The user has started moving the map" (see the `userGesture` emit).
    map.on("movestart", (e) => {
      if (camera.onMoveStart(e)) emit("userGesture", camera.gestureSource(), camera.gestureSeq());
    });
    // Two starts that carry no DOM event: the box zoom (shift-drag), whose
    // flight has none, and the wheel zoom when mapbox starts it from its own
    // 40 ms timer. They only signal — neither is guaranteed a `moveend`.
    map.on("boxzoomstart", () => emit("userGesture", "hand", camera.nextGestureSeq()));
    map.on("wheel", (e) => {
      if (e.originalEvent.deltaY !== 0) emit("userGesture", "hand", camera.nextGestureSeq());
    });

    resizeObserver = new ResizeObserver((entries) => {
      if (!map) return;
      const box = entries[entries.length - 1]?.contentRect;
      if (box) frames.setContainerSize(box.width, box.height);
      map.resize();
      pins.onResize(); // the pills' sizes, measured anew
      camera.onResize(); // the last framing again, until the user takes the camera
      drawNow();
    });
    resizeObserver.observe(el.value);

    setTimeout(() => map?.resize(), 0);
    setTimeout(() => map?.resize(), 300);

    // A camera command given before this map existed (the page framed its
    // first unit while the map's code was on its way) is the map's first
    // view: run now, in one step, before the style is in — so the first
    // tiles asked for are that view's. The view above is only that of a map
    // nobody has framed yet. The style's projection is not known here: this
    // fit is computed for a flat map, and the load handler's run of the same
    // command fits it again, for the globe when the style has one.
    if (props.camera) camera.runCamera({ ...props.camera, animate: false });
  } catch (e) {
    console.error("Mapbox init failed:", e);
    unavailable.value = true;
    emitReady(); // nothing more is coming — never strand a boot overlay
    pins.clear();
    try {
      map?.remove();
    } catch {
      /* already broken */
    }
    map = null;
  }
}

/**
 * Draw now rather than at the next frame. A resized canvas is blank until it
 * is drawn again — and while it is resized every frame (the home page's card
 * growing into the page) each frame's resize cleared the last frame's drawing
 * before it was ever shown: the whole growth showed an empty box. Moving the
 * map to another place in the page (MapStage) can blank it the same way.
 * mapbox-gl has no public synchronous redraw: `_render` is what its own frame
 * loop calls.
 */
function drawNow() {
  if (!map || !mapReady) return;
  try {
    (map as unknown as { _render?: (now: number) => void })._render?.(performance.now());
  } catch {
    // Drawn at the next frame, as usual.
  }
}
const onMapMoved = () => drawNow();
window.addEventListener(MAP_MOVED_EVENT, onMapMoved);

// Teardown, in today's order: the window listener; the pins' pending frames;
// the camera's padding timer and pointer listeners; the plateau's and the
// slabs' animations and the theme observer; the flight being timed, dropped;
// the plateau pipeline aborted; the
// lid's hidden map; the resize observer; the markers; the still-map scheduler
// let go of the map; the map itself; the flags; the frame bus; the probes.
onBeforeUnmount(() => {
  window.removeEventListener(MAP_MOVED_EVENT, onMapMoved);
  pins.dispose();
  camera.dispose();
  plateau.cancelAnimation();
  slabs.dispose();
  flight.dispose();
  plateau.abort(); // abort any in-flight ensurePlateau
  // The pending mark first: nothing of it is built once the worker is gone.
  window.clearTimeout(outlineStepTimer);
  outlineStepTimer = 0;
  unmarked = null;
  plateauWall.clearPending();
  // Its worker terminated, its pending meshes resolved null (and dropped).
  meshClient?.dispose();
  meshClient = null;
  plateauWall.setGlobeProvider(null);
  plateauWall.setMarkProvider(null);
  mask.setTintCutter(null);
  lid.destroy();
  styleRecovery?.stop();
  endDownHold();
  window.clearTimeout(downFadeBelt);
  stopStyleReconnect();
  resizeObserver?.disconnect();
  resizeObserver = null;
  pins.clear();
  plateauWall.clearPending();
  if (map) stillMap.detach(map);
  map?.remove();
  map = null;
  mapReady = false;
  camera.resetIntro();
  frames.dispose();
  uninstallProbes();
});

// ---- The watchers, in today's order (watchers run in the order they are made) ----
watch(
  () => props.units,
  () => pins.unitsChanged(), // Now, or after the next frame
  { deep: false },
);
watch(
  // scopePending is a source too: the outline can keep the SAME identity (e.g. the
  // shared EMPTY_FC in the micropin zone) across a pending→resolved transition, and
  // ensurePlateau's hold/teardown decision must re-run when that happens.
  () => [props.outline, props.scopePending] as const,
  () => {
    if (perfOn) {
      perfNote("outline.change", 0, {
        features: props.outline?.features.length ?? 0,
        pending: props.scopePending,
      });
    }
    mask.applyOutline();
    mask.applyMask(); // the hole is cut from props.outline — follow it immediately
    // The outline is judged against what stands — a run of the pipeline for
    // a new unit or shape, one reshape in place for lines that changed around
    // the standing plateau, nothing for an outline that changes nothing
    // (usePlateau.outlineChanged).
    plateau.outlineChanged();
  },
);
watch(
  () => props.camera?.key,
  () => {
    if (!props.camera) return;
    camera.runCamera(props.camera);
    flight.begin(); // timed, if it is the first flight since the map came to rest
  },
);
// After the camera's watcher (watchers run in the order they are made): a
// command and the spec it frames for come in the same tick, and the slabs are
// sized for the fit that command has just started.
watch(
  () => JSON.stringify(props.slabs ?? null),
  () => slabs.syncSlabs(),
);

// Panel-driven hover. Goes through the SAME setHover the pointer uses, so a
// panel row lights the zone, lifts the pill and sweeps the plateau identically.
// The two never fight: moving the pointer off the canvas onto the panel fires
// the canvas `mouseout` (clearing the map's hover) BEFORE the row's mouseenter,
// and leaving the row clears before the next canvas mousemove takes over.
watch(
  () => props.hoveredId,
  (id) => pins.setHover(id ?? ""),
);
watch(() => props.activeId, pins.applyActivePin);

defineExpose({
  /** The focus to the fallback's « Réessayer », where it shows (the page's
   *  panel, where the focus was, is going out of sight): whether it went. */
  focusFallback: (): boolean => {
    const b = retryBtn.value;
    if (!b) return false;
    b.focus();
    return true;
  },
  /** The focus is in the fallback over the map (its button or its words,
   *  the frame fading out included). */
  fallbackHasFocus: (): boolean => {
    const at = document.activeElement;
    // Through the box, not the refs: a leaving frame's are already unset.
    return !!at?.closest(".map-down") && !!el.value?.parentElement?.contains(at);
  },
  /** A finger or the mouse is on the map, or it is still gliding from one: a
   *  camera command now would cut that gesture short. */
  inUserHands: camera.inUserHands,
  /** Where the camera is right now (its padded centre, zoom, bearing and
   *  pitch), mid-flight included; null without a map. */
  cameraNow: () => {
    if (!map) return null;
    const c = map.getCenter();
    return {
      lng: c.lng,
      lat: c.lat,
      zoom: map.getZoom(),
      bearing: map.getBearing(),
      pitch: map.getPitch(),
    };
  },
  /** Tell the parent what is in sight now, between the throttled views of a
   *  gesture (see `gestureMove`). Never mid-flight. */
  reportView: () => {
    if (map && !camera.programmatic()) view.emitView();
  },
  /** How far, in screen pixels, the ground point at (lng, lat) stands from
   *  the view's padded centre now; null without a map. */
  screenShift: (lng: number, lat: number) => {
    if (!map) return null;
    const at = map.project([lng, lat]);
    const centre = map.project(map.getCenter());
    return Math.hypot(at.x - centre.x, at.y - centre.y);
  },
  /** Where the raised plateau stands on screen, once per frame drawn (see
   *  PlateauFrame); returns the unsubscribe. */
  onFrame: frames.onFrame,
  /** Where the plateau stood on screen at the last frame drawn (its unit,
   *  its rise, its box), read when asked; null when no box. */
  plateauNow: frames.plateauNow,
  /** The analyses' ring: the part picked and the one hovered on the unit
   *  `scopeId`'s — the raised parts and the bar follow. */
  setRing: slabs.setRing,
  /** A tapped unit's pending mark, set and ended (see the functions). */
  markPending,
  endPending,
  /** A real step of the tapped unit's data, and the end of its pending state. */
  pendingStep,
  pendingEnded,
  /** The plateau asked once more. */
  retryPlateau,
  /** Work that waits for a map at rest (see the function). */
  whenAtRest,
  /** A wheel turned over something laid on the map (the analyses' plates):
   *  mapbox listens on its canvas container only, so it is handed
   *  over there as the map's own — deltas, mode, position and modifier keys,
   *  all its scroll zoom reads. The page must not scroll instead. */
  forwardWheel: (e: WheelEvent) => {
    const el = map?.getCanvasContainer();
    if (!el) return;
    e.preventDefault();
    el.dispatchEvent(new WheelEvent("wheel", e));
  },
});

// The panel's width changes when an audition opens, which changes `padding`:
// the camera eases to it, or re-issues the command in flight (useMapCamera.
// onPaddingChange). `immediate`: the first run only seeds the key — the
// initial padding rides along with whatever camera command frames the map on
// load.
watch(
  () => props.padding,
  (pad) => camera.onPaddingChange(pad),
  { immediate: true },
);

// The logical view changed without the camera moving (the panel folded or
// unfolded): tell the parent what is in sight now. Never mid-flight — a flight
// reports where it lands.
watch(
  () => JSON.stringify(props.viewPadding ?? null),
  () => {
    void nextTick(() => {
      if (map && !camera.programmatic()) view.emitView();
    });
  },
);

// The credits or their corner changed (the outline files' session came in,
// or fell back, say; the window crossed the desktop line): a new control with
// the new text, in the new corner — mapbox has no setter and no "move".
// On the joined text, so a fresh array with the same strings does nothing.
// An expanded « i » closes again: a few times a session (the files' boot under
// the curtain, « Pays » once a country file is in, a fallback, a resize).
watch([() => props.attribution?.join("\n") ?? "", creditCorner], () => {
  const m = getMap();
  if (!m || !attrib) return;
  m.removeControl(attrib);
  attrib = newAttribution();
  m.addControl(attrib, creditCorner());
});
</script>

<template>
  <div v-if="unavailable" class="map-root map-fallback map-fallback--poster">
    <MapCurtain bare :centred="!preview" :poster="curtainPoster" :preview="preview" />
    <p class="map-fallback-text">{{ MAP_FALLBACK_TEXT }}</p>
  </div>
  <div v-else class="map-root">
    <!-- The map's own box: mapbox wants its container empty. -->
    <div ref="el" class="map-box"></div>
    <!-- The style could not be had (lib/styleRecovery.ts): the fallback over
         the map, which stays under it, and a button that asks for the style
         again. Shown at once. Pressed, the loading curtain's spinner and
         words take the sentence's and the button's place; on the page, once
         that brought the map and it is painted, its plateau standing, it
         fades out as the loading curtain does, the page's panel coming in as
         it fades (`downLeaving`). The home page's card drops it at once. -->
    <Transition name="map-down" :css="!preview" @leave="onDownLeave" @after-leave="endDownLeave">
      <div v-if="styleDown" class="map-fallback map-down map-fallback--poster">
        <MapCurtain bare :centred="!preview" :poster="curtainPoster" :preview="preview" />
        <div class="map-down-say" :class="{ 'map-down-asking': styleDown !== 'down' }">
          <span v-if="styleDown !== 'down'" class="spinner spinner-lg" aria-hidden="true"></span>
          <p
            ref="downSay"
            :class="styleDown === 'down' ? 'map-fallback-text' : 'map-down-wait'"
            role="status"
            tabindex="-1"
          >
            {{ styleDown === "down" ? MAP_FALLBACK_TEXT : MAP_LOADING_TEXT }}
          </p>
          <button
            v-if="styleDown === 'down'"
            ref="retryBtn"
            type="button"
            class="ac-btn ac-btn--outline ac-btn--sm map-down-retry"
            @click="retryStyle"
          >
            Réessayer
          </button>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.map-root {
  width: 100%;
  height: 100%;
  position: relative;
  z-index: 0;
}

.map-box {
  position: absolute;
  inset: 0;
}

.map-fallback {
  display: grid;
  place-items: center;
  text-align: center;
  color: hsl(var(--muted-foreground));
  padding: 1.5rem;
}

/* France, muted, behind one sentence: it reads as a stand-in, not as the map. */
.map-fallback--poster {
  overflow: hidden;
  background: var(--gradient-surface);
}

/* Over the map that could not get its style, its controls included. */
.map-down {
  position: absolute;
  inset: 0;
  z-index: 3;
  background-color: hsl(var(--background));
}

/* Leaving (a « Réessayer » that brought the map): the loading curtain's own
   fade (GeoNav's .boot-leave-active), while the page's panel comes in. */
.map-down-leave-active {
  transition: opacity 0.45s ease;
  pointer-events: none;
}

.map-down-leave-to {
  opacity: 0;
}

.map-down-say {
  position: relative;
  display: grid;
  justify-items: center;
  gap: 0.75rem;
}

.map-down-say p {
  margin: 0;
}

/* Focused only by the page, when the button it replaces had the focus. */
.map-down-say p:focus {
  outline: none;
}

/* A « Réessayer » on its way: the loading curtain's spinner and words
   (shared/ui/MapCurtain.vue). */
.map-down-asking {
  gap: 0.9rem;
}

.map-down-wait {
  color: hsl(var(--muted-foreground));
  font-size: var(--text-body);
}

.map-down-retry {
  background: hsl(var(--background) / 0.9);
}

.map-fallback-text {
  position: relative;
  max-width: 22rem;
  padding: 0.6rem 1rem;
  border-radius: 999px;
  background: hsl(var(--background) / 0.9);
  color: hsl(var(--foreground));
  font-size: var(--text-body);
  box-shadow: var(--shadow-lg);
}
</style>
