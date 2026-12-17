import { WaveDetector } from "./wave-detector.js?v=37";
import { ShakeDetector } from "./shake-detector.js?v=10";

const status = document.querySelector("#interaction-status");
const cameraNotice = document.querySelector("#camera-notice");
const motionPermissionButton = document.querySelector("#motion-permission");
const DEBUG_WAVE = new URLSearchParams(window.location.search).get("debug") === "1";

const fillDistance = 1600;
const horizontalSwipesPerOpeningStep = [2, 4, 4, 6];
const pageShape = document.querySelector(".page-shape");
const shapeWidth = 1000;
const shapeHeight = 600;
const shapeSamples = 100;
const JAM_COUNT_MIN = 2;
const JAM_COUNT_MAX = 4;
const JAM_MIN_GAP = 0.15;
const JAM_POSITION_MIN = 0.1;
const JAM_POSITION_MAX = 0.62;
const JAM_OPEN_STEP = 0.05;
const JAM_COOLDOWN_MS = 300;
const JAM_RELEASE_DELTA = 20;
const JAM_RELEASE_GESTURE_WINDOW_MS = 500;
// Na een zwaai negeren we de "naloop" van het touchpad, anders sluit de rits zichzelf weer
// of raakt de zwaai-modus kwijt (en blokkeert elke volgende zwaai).
const WAVE_WHEEL_GUARD_MS = 1000;
const WAVE_WHEEL_MIN_DELTA = 8;
// Eén zwaai = één stukje open. Zwaaien tijdens/vlak na een stap worden genegeerd (niet in de wachtrij gezet).
const WAVE_STEP_COOLDOWN_MS = 900;

let fillProgress = 0;
let targetFillProgress = 0;
let touchStartX;
let touchStartY;
let touchAxis;
let inputFrame;
let previousInputTime = 0;
let queuedScrollDelta = 0;
let horizontalSwipeTimer;
let horizontalSwipeCount = 0;
let horizontalOpeningStep = 0;
let opening = false;
let openingFrame;
let previousOpeningTime = 0;
let audioContext;
let zipperBuffer;
let zipperSource;
let zipperGain;
let zipperActive = false;
let zipperFadeTimer;
let waveDetector;
let cameraStartAttempted = false;
let detectorError;
let shakeDetector;
let shakeStartAttempted = false;
let shakePermissionGestureListener;
let shakePermissionAttempted = false;
let zipperClosed = false;
let waveOpeningActive = false;
let lastWaveStepAt = -Infinity;
let lastWaveBlockReason = "nog geen zwaai gedetecteerd";
let queuedWaveOpening = false;
let isJammed = false;
let pendingJamPosition;
let jammedPosition;
let jammedAt;
let jamReleasePending = false;
let jamReleaseScrollDelta = 0;
let lastJamReleaseInputAt = 0;
let zipperFullyOpen = true;
let nextJamPositions = generateJamPositions();

const ritsOpeningStep = 0.12;
const zipperClosedProgress = 0.655;
const visualClosedTolerance = 0.001;
const firstWaveOpeningProgress = zipperClosedProgress - ritsOpeningStep;
const waveOpeningStep = ritsOpeningStep;

async function startZipperSound() {
  if (!window.AudioContext) {
    return;
  }

  zipperActive = true;

  if (!audioContext) {
    audioContext = new window.AudioContext();
  }

  if (audioContext.state === "suspended") {
    await audioContext.resume();
  }

  if (!zipperActive) {
    return;
  }

  if (zipperSource) {
    zipperGain.gain.cancelScheduledValues(audioContext.currentTime);
    zipperGain.gain.setTargetAtTime(0.035, audioContext.currentTime, 0.02);
    return;
  }

  if (!zipperBuffer) {
    const duration = 0.24;
    const sampleRate = audioContext.sampleRate;
    zipperBuffer = audioContext.createBuffer(1, Math.ceil(sampleRate * duration), sampleRate);
    const samples = zipperBuffer.getChannelData(0);
    const toothPeriod = Math.round(sampleRate * 0.04);
    let softenedNoise = 0;

    for (let index = 0; index < samples.length; index += 1) {
      const toothProgress = (index % toothPeriod) / toothPeriod;
      const tooth = 0.2 + 0.8 * Math.sin(Math.PI * toothProgress) ** 2;
      softenedNoise += ((Math.random() * 2 - 1) - softenedNoise) * 0.08;
      samples[index] = softenedNoise * tooth;
    }
  }

  const source = audioContext.createBufferSource();
  const filter = audioContext.createBiquadFilter();
  const volume = audioContext.createGain();
  const startTime = audioContext.currentTime;

  source.buffer = zipperBuffer;
  source.loop = true;
  filter.type = "bandpass";
  filter.Q.value = 1.2;
  filter.frequency.value = 1500;
  volume.gain.setValueAtTime(0.0001, startTime);
  volume.gain.exponentialRampToValueAtTime(0.035, startTime + 0.04);
  source.connect(filter);
  filter.connect(volume);
  volume.connect(audioContext.destination);
  source.onended = () => {
    if (zipperSource === source) {
      zipperSource = undefined;
      zipperGain = undefined;
    }
  };
  zipperSource = source;
  zipperGain = volume;
  source.start(startTime);
}

function stopZipperSound() {
  zipperActive = false;

  if (!zipperSource || !zipperGain) {
    return;
  }

  const source = zipperSource;
  const now = audioContext.currentTime;
  window.clearTimeout(zipperFadeTimer);
  zipperGain.gain.cancelScheduledValues(now);
  zipperGain.gain.setTargetAtTime(0.0001, now, 0.015);
  zipperFadeTimer = window.setTimeout(() => {
    if (!zipperActive && zipperSource === source) {
      source.stop();
    }
  }, 80);
}

function smoothStep(start, end, value) {
  const amount = Math.max(0, Math.min(1, (value - start) / (end - start)));
  return amount * amount * (3 - 2 * amount);
}

function isMobileDevice() {
  const hasCoarsePointer = typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
  const hasTouchPoints = navigator.maxTouchPoints > 0;
  const userAgent = navigator.userAgent;
  const isAppleTablet = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  const isPhoneOrTablet = /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)
    || isAppleTablet;

  return isPhoneOrTablet && hasCoarsePointer && hasTouchPoints;
}

function configureDetectionForCurrentDevice() {
  if (isMobileDevice()) {
    stopWaveDetection();
    startMobileShakeDetection();
  } else {
    stopShakeDetection();
    void startWaveDetection();
  }
}

function generateJamPositions() {
  const count = JAM_COUNT_MIN + Math.floor(Math.random() * (JAM_COUNT_MAX - JAM_COUNT_MIN + 1));
  const slack = JAM_POSITION_MAX - JAM_POSITION_MIN - (count - 1) * JAM_MIN_GAP;
  const cuts = [];

  for (let index = 0; index < count; index += 1) {
    cuts.push(Math.random());
  }
  cuts.sort((left, right) => left - right);

  const gaps = [];
  let previousCut = 0;
  for (const cut of cuts) {
    gaps.push(cut - previousCut);
    previousCut = cut;
  }
  gaps.push(1 - previousCut);

  const positions = [];
  let position = JAM_POSITION_MIN + gaps[0] * slack;
  for (let index = 0; index < count; index += 1) {
    positions.push(position);
    position += JAM_MIN_GAP + gaps[index + 1] * slack;
  }
  return positions;
}

function openRitsForWave() {
  if (performance.now() - lastWaveStepAt < WAVE_STEP_COOLDOWN_MS) {
    lastWaveBlockReason = "wacht na vorige stap (1 zwaai = 1 stukje)";
    return;
  }
  const visuallyClosed = isVisuallyClosed();
  if (visuallyClosed) {
    if (opening || openingFrame !== undefined) {
      stopOpening();
    }
    if (inputFrame !== undefined) {
      window.cancelAnimationFrame(inputFrame);
      inputFrame = undefined;
    }
    queuedScrollDelta = 0;
    queuedWaveOpening = false;
    previousInputTime = 0;
    for (const jamPosition of [jammedPosition, pendingJamPosition]) {
      const jamIndex = nextJamPositions.indexOf(jamPosition);
      if (jamIndex !== -1) {
        nextJamPositions.splice(jamIndex, 1);
      }
    }
    zipperClosed = true;
    isJammed = false;
    pendingJamPosition = undefined;
    jammedPosition = undefined;
    jammedAt = undefined;
    jamReleasePending = false;
    jamReleaseScrollDelta = 0;
    lastJamReleaseInputAt = 0;
    pageShape.classList.remove("is-jammed");
  } else {
    zipperClosed = isZipperClosed();
  }
  const canOpenFromWave = visuallyClosed
    || zipperClosed
    || (waveOpeningActive && fillProgress > 0 && targetFillProgress > 0);
  lastWaveBlockReason = !visuallyClosed && isJammed
    ? "rits is vastgelopen"
    : !visuallyClosed && pendingJamPosition !== undefined
      ? "rits zit midden in een hapering"
      : !canOpenFromWave
        ? "rits is niet volledig dicht"
        : opening || openingFrame !== undefined
          ? "rits is al aan het openen"
          : inputFrame !== undefined
            ? "zwaai in wachtrij"
            : "opening gestart";
  if (
    !canOpenFromWave
    || (!visuallyClosed && isJammed)
    || (!visuallyClosed && pendingJamPosition !== undefined)
    || opening
    || openingFrame !== undefined
  ) {
    return;
  }

  if (inputFrame !== undefined) {
    queuedWaveOpening = true;
    return;
  }

  const openingFromClosed = visuallyClosed && !waveOpeningActive;
  zipperClosed = false;
  waveOpeningActive = true;
  queuedScrollDelta = 0;
  if (openingFromClosed) {
    fillProgress = zipperClosedProgress;
    targetFillProgress = firstWaveOpeningProgress;
  } else {
    targetFillProgress = Math.max(0, targetFillProgress - waveOpeningStep);
  }
  previousInputTime = 0;
  lastWaveStepAt = performance.now();
  startZipperSound();
  inputFrame = window.requestAnimationFrame(animateFillProgress);
}

function getWaveDebugState() {
  return {
    zipperClosed,
    waveOpeningActive,
    isAnimating: inputFrame !== undefined || opening || openingFrame !== undefined,
    opening,
    openingFrame: openingFrame !== undefined,
    inputFrame: inputFrame !== undefined,
    isJammed,
    pendingJam: pendingJamPosition !== undefined,
    jamReleasePending,
    fillProgress: Number(fillProgress.toFixed(5)),
    targetFillProgress: Number(targetFillProgress.toFixed(5)),
    visuallyClosedAt: Number((zipperClosedProgress - visualClosedTolerance).toFixed(3)),
    queuedWaveOpening,
    queuedScrollDelta,
    visuallyClosed: isVisuallyClosed(),
    lastWaveBlockReason,
    detectorError: detectorError ? {
      name: detectorError.name,
      message: detectorError.message,
    } : null,
    motionThreshold: waveDetector?.motionThreshold,
    minMotionRatio: waveDetector?.minMotionRatio ?? 0.002,
    minAmplitude: waveDetector?.minAmplitude,
    reversalsNeeded: waveDetector?.reversalsNeeded,
    cooldownMs: waveDetector
      ? Math.max(0, Math.round(waveDetector.cooldownUntil - performance.now()))
      : 0,
  };
}

function isZipperClosed() {
  const closedThreshold = zipperClosedProgress - visualClosedTolerance;
  return fillProgress >= closedThreshold
    && targetFillProgress >= closedThreshold
    && !opening
    && !isJammed
    && pendingJamPosition === undefined
    && inputFrame === undefined
    && openingFrame === undefined;
}

function isVisuallyClosed() {
  const visualClosedThreshold = zipperClosedProgress - visualClosedTolerance;
  return fillProgress >= visualClosedThreshold;
}

function isZipperFullyOpen() {
  return fillProgress <= 0
    && targetFillProgress <= 0
    && !opening
    && inputFrame === undefined
    && openingFrame === undefined;
}

function stopWaveDetection() {
  if (waveDetector) {
    waveDetector.stop();
    waveDetector = undefined;
  }
  cameraStartAttempted = false;
}

async function startWaveDetection() {
  if (cameraStartAttempted || waveDetector) {
    return;
  }
  cameraStartAttempted = true;
  cameraNotice.hidden = true;
  motionPermissionButton.hidden = true;
  const detector = new WaveDetector(openRitsForWave, {
    debug: DEBUG_WAVE,
    getDebugState: getWaveDebugState,
    onError: (error) => {
      detectorError = error;
      console.error("WaveDetector fout:", error);
      if (DEBUG_WAVE && waveDetector?.debugElement) {
        waveDetector.updateDebug();
      }
    },
  });
  waveDetector = detector;
  try {
    await detector.start();
    cameraNotice.hidden = true;
    motionPermissionButton.hidden = true;
  } catch (error) {
    if (waveDetector !== detector) {
      return;
    }
    waveDetector = undefined;
    cameraStartAttempted = true;
    detectorError = error;
    console.error("Camera kon niet worden gestart:", error);
  }
}

function stopShakeDetection() {
  if (shakeDetector) {
    shakeDetector.stop();
    shakeDetector = undefined;
  }
  if (shakePermissionGestureListener) {
    window.removeEventListener("touchend", shakePermissionGestureListener);
    window.removeEventListener("click", shakePermissionGestureListener);
    shakePermissionGestureListener = undefined;
  }
  shakeStartAttempted = false;
}

async function startShakeDetection() {
  if (shakeStartAttempted || shakeDetector) {
    return;
  }

  shakeStartAttempted = true;
  const detector = new ShakeDetector(openRitsForWave, { debug: DEBUG_WAVE });
  shakeDetector = detector;
  try {
    await detector.start();
  } catch {
    if (shakeDetector !== detector) {
      return;
    }
    shakeDetector = undefined;
    detector.stop();
    shakeStartAttempted = false;
  }
}

function startMobileShakeDetection() {
  const MotionEvent = window.DeviceMotionEvent;
  if (!MotionEvent) {
    return;
  }

  if (MotionEvent && typeof MotionEvent.requestPermission === "function") {
    if (!shakePermissionGestureListener) {
      shakePermissionGestureListener = () => {
        if (!shakePermissionAttempted) {
          shakePermissionAttempted = true;
          window.removeEventListener("touchend", shakePermissionGestureListener);
          window.removeEventListener("click", shakePermissionGestureListener);
          shakePermissionGestureListener = undefined;
          if (isMobileDevice()) {
            void startShakeDetection();
          }
        }
      };
      window.addEventListener("touchend", shakePermissionGestureListener);
      window.addEventListener("click", shakePermissionGestureListener);
    }
    return;
  }

  void startShakeDetection();
}

function updateZipperClosed() {
  const wasClosed = zipperClosed;
  zipperClosed = isZipperClosed();
  if (!wasClosed && zipperClosed) {
    if (waveDetector) {
      waveDetector.resetGesture();
    }
    if (shakeDetector) {
      shakeDetector.resetGesture();
    }
  }
  const fullyOpen = isZipperFullyOpen();
  if (fullyOpen && !zipperFullyOpen) {
    isJammed = false;
    pendingJamPosition = undefined;
    jammedPosition = undefined;
    jammedAt = undefined;
    jamReleasePending = false;
    jamReleaseScrollDelta = 0;
    lastJamReleaseInputAt = 0;
    queuedWaveOpening = false;
    pageShape.classList.remove("is-jammed");
    nextJamPositions = generateJamPositions();
  }
  zipperFullyOpen = fullyOpen;
  if (waveOpeningActive && fillProgress <= 0 && targetFillProgress <= 0) {
    waveOpeningActive = false;
    queuedWaveOpening = false;
  }
}

function getPageEdge(progress, position) {
  const distanceFromCenter = Math.abs(position * 2 - 1);
  const centerPosition = 1 - distanceFromCenter;
  const sideHeight = shapeHeight * 0.92
    * (1 - smoothStep(0, 0.2, progress));
  const centerHeight = shapeHeight * 0.94
    * (1 - smoothStep(0.35, 0.75, progress));
  if (centerHeight === 0 && sideHeight === 0) {
    return 0;
  }

  const openingStart = smoothStep(0.2, 0.35, progress) * 0.55
    + smoothStep(0.35, 0.7, progress) * 0.3
    + smoothStep(0.7, 1, progress) * 0.15;
  const centerAmount = Math.max(
    0,
    Math.min(1, (centerPosition - openingStart) / (1 - openingStart)),
  );
  const centerCurve = Math.pow(centerAmount, 3);
  const edge = sideHeight + (centerHeight - sideHeight) * centerCurve;
  const middleLift = shapeHeight * 0.25
    * smoothStep(0.25, 1, progress)
    * Math.pow(centerPosition, 6);

  return Math.max(0, edge - middleLift);
}

function renderPageShape(progress) {
  const points = [];
  for (let index = 0; index <= shapeSamples; index += 1) {
    const position = index / shapeSamples;
    const x = position * shapeWidth;
    const y = getPageEdge(progress, position);
    points.push(`${index === 0 ? "M" : "L"}${x} ${y}`);
  }

  points.push(`L${shapeWidth} ${shapeHeight}`, `L0 ${shapeHeight}`, "Z");
  pageShape.setAttribute("d", points.join(" "));
}

function renderFillProgress() {
  renderPageShape(fillProgress);
  updateZipperClosed();
  const isFilled = isVisuallyClosed();
  const isOpening = fillProgress > 0 && fillProgress < 1 && (opening || waveOpeningActive);

  let statusText = "De animatie staat in de beginstand.";
  if (isFilled) {
    statusText = "De animatie is gesloten.";
  } else if (isOpening) {
    statusText = "De animatie gaat open.";
  } else if (fillProgress > 0) {
    statusText = "De animatie beweegt mee met scrollen.";
  }

  if (status.textContent !== statusText) {
    status.textContent = statusText;
  }
}

function setFillProgress(deltaY) {
  waveOpeningActive = false;
  queuedWaveOpening = false;
  queuedScrollDelta += deltaY;

  if (inputFrame) {
    return;
  }

  previousInputTime = 0;
  inputFrame = window.requestAnimationFrame(animateFillProgress);
}

function showJamEffect() {
  pageShape.classList.remove("is-jammed");
  window.requestAnimationFrame(() => {
    if (isJammed) {
      pageShape.classList.add("is-jammed");
    }
  });
}

function releaseJam() {
  const jamIndex = nextJamPositions.indexOf(jammedPosition);
  if (jamIndex !== -1) {
    nextJamPositions.splice(jamIndex, 1);
  }
  isJammed = false;
  jammedAt = undefined;
  jammedPosition = undefined;
  jamReleaseScrollDelta = 0;
  lastJamReleaseInputAt = 0;
  jamReleasePending = true;
  pageShape.classList.remove("is-jammed");
  setFillProgress(-JAM_OPEN_STEP * fillDistance);
}

function handleWheelDelta(deltaY, deltaMode, fromTouch = false) {
  if (pendingJamPosition !== undefined || jamReleasePending) {
    return;
  }

  // Touchpad-naloop vlak na een zwaai, of kleine ruis-events tijdens het zwaai-openen: negeren.
  // (Alleen voor touchpad/muis. Een vinger op het scherm heeft geen naloop en kleine stapjes per event.)
  if (!fromTouch && performance.now() - lastWaveStepAt < WAVE_WHEEL_GUARD_MS) {
    return;
  }
  if (!fromTouch && waveOpeningActive && Math.abs(deltaY) < WAVE_WHEEL_MIN_DELTA) {
    return;
  }

  if (isJammed) {
    // Negative deltaY is the existing open/down scroll direction.
    const now = performance.now();
    if (now - jammedAt < JAM_COOLDOWN_MS) {
      jamReleaseScrollDelta = 0;
      lastJamReleaseInputAt = 0;
      return;
    }

    if (deltaY >= 0) {
      jamReleaseScrollDelta = 0;
      lastJamReleaseInputAt = 0;
      return;
    }

    if (now - lastJamReleaseInputAt > JAM_RELEASE_GESTURE_WINDOW_MS) {
      jamReleaseScrollDelta = 0;
    }
    const deltaScale = deltaMode === 1
      ? 16
      : deltaMode === 2
        ? window.innerHeight
        : 1;
    jamReleaseScrollDelta += Math.abs(deltaY * deltaScale);
    lastJamReleaseInputAt = now;
    if (jamReleaseScrollDelta > JAM_RELEASE_DELTA) {
      releaseJam();
    }
    return;
  }

  if (deltaY <= 0) {
    setFillProgress(deltaY);
    return;
  }

  const currentProgress = Math.max(
    0,
    Math.min(zipperClosedProgress, targetFillProgress + queuedScrollDelta / fillDistance),
  );
  const jamPosition = nextJamPositions.find(
    (position) => position > currentProgress + 0.000001,
  );
  const progressAfterScroll = Math.min(zipperClosedProgress, currentProgress + deltaY / fillDistance);
  if (jamPosition !== undefined && progressAfterScroll >= jamPosition) {
    pendingJamPosition = jamPosition;
    setFillProgress((jamPosition - currentProgress) * fillDistance);
    return;
  }

  setFillProgress(deltaY);
}

function animateFillProgress(timestamp) {
  inputFrame = undefined;
  const appliedDelta = queuedScrollDelta;
  queuedScrollDelta = 0;
  const elapsed = previousInputTime === 0
    ? 1 / 60
    : Math.min((timestamp - previousInputTime) / 1000, 0.05);
  previousInputTime = timestamp;

  if (appliedDelta > 0) {
    opening = false;
    targetFillProgress = Math.min(zipperClosedProgress, targetFillProgress + appliedDelta / fillDistance);
    startZipperSound();
  } else if (appliedDelta < 0) {
    opening = false;
    targetFillProgress = Math.max(0, targetFillProgress + appliedDelta / fillDistance);
    stopZipperSound();
  }

  const difference = targetFillProgress - fillProgress;
  const smoothing = 1 - Math.exp(-elapsed * 12);
  fillProgress = Math.abs(difference) < 0.001
    ? targetFillProgress
    : fillProgress + difference * smoothing;
  if (
    pendingJamPosition !== undefined
    && Math.abs(fillProgress - pendingJamPosition) < 0.001
  ) {
    fillProgress = pendingJamPosition;
    targetFillProgress = pendingJamPosition;
    queuedScrollDelta = 0;
    jammedPosition = pendingJamPosition;
    pendingJamPosition = undefined;
    isJammed = true;
    jammedAt = performance.now();
    jamReleaseScrollDelta = 0;
    lastJamReleaseInputAt = 0;
    showJamEffect();
  }
  renderFillProgress();

  if (fillProgress !== targetFillProgress) {
    inputFrame = window.requestAnimationFrame(animateFillProgress);
  } else {
    previousInputTime = 0;
    jamReleasePending = false;
    if (!opening) {
      stopZipperSound();
    }
    if (queuedWaveOpening) {
      queuedWaveOpening = false;
      openRitsForWave();
    }
  }
}

function startOpening() {
  if (fillProgress <= 0) {
    return;
  }

  waveOpeningActive = false;
  queuedWaveOpening = false;
  jamReleasePending = false;
  if (inputFrame) {
    window.cancelAnimationFrame(inputFrame);
    inputFrame = undefined;
  }
  queuedScrollDelta = 0;
  previousInputTime = 0;
  targetFillProgress = fillProgress;
  opening = true;
  previousOpeningTime = 0;
  startZipperSound();
  if (!openingFrame) {
    openingFrame = window.requestAnimationFrame(openGrid);
  }
}

function openGrid(timestamp) {
  if (!opening) {
    openingFrame = undefined;
    previousOpeningTime = 0;
    return;
  }

  const elapsed = previousOpeningTime === 0
    ? 0
    : Math.min((timestamp - previousOpeningTime) / 1000, 0.05);
  previousOpeningTime = timestamp;
  fillProgress = Math.max(0, fillProgress - elapsed * 0.4);
  targetFillProgress = fillProgress;
  renderFillProgress();

  if (fillProgress <= 0) {
    opening = false;
    stopZipperSound();
    openingFrame = undefined;
    updateZipperClosed();
    return;
  }

  openingFrame = window.requestAnimationFrame(openGrid);
}

function stopOpening() {
  opening = false;
  if (openingFrame) {
    window.cancelAnimationFrame(openingFrame);
    openingFrame = undefined;
  }
  previousOpeningTime = 0;
  targetFillProgress = fillProgress;
  stopZipperSound();
  renderFillProgress();
}

renderFillProgress();
configureDetectionForCurrentDevice();
window.addEventListener("resize", configureDetectionForCurrentDevice);

motionPermissionButton.addEventListener("click", () => {
  if (!isMobileDevice()) {
    void startWaveDetection();
  }
});

function retryWaveDetectionAfterInteraction() {
  if (!isMobileDevice() && !waveDetector && !cameraStartAttempted) {
    void startWaveDetection();
  }
}

window.addEventListener("pointerdown", retryWaveDetectionAfterInteraction, { once: true });
window.addEventListener("keydown", retryWaveDetectionAfterInteraction, { once: true });

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    retryWaveDetectionAfterInteraction();
  }
});

window.addEventListener("wheel", (event) => {
  event.preventDefault();

  if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
    window.clearTimeout(horizontalSwipeTimer);
    horizontalSwipeTimer = window.setTimeout(() => {
      horizontalSwipeCount += 1;
      if (horizontalSwipeCount < horizontalSwipesPerOpeningStep[horizontalOpeningStep]) {
        return;
      }

      horizontalSwipeCount = 0;
      horizontalOpeningStep += 1;
      stopOpening();
      setFillProgress(-fillDistance * (horizontalOpeningStep === horizontalSwipesPerOpeningStep.length
        ? 1
        : 0.25));

      if (horizontalOpeningStep === horizontalSwipesPerOpeningStep.length) {
        horizontalOpeningStep = 0;
      }
    }, 120);
    return;
  }

  handleWheelDelta(event.deltaY, event.deltaMode);
}, { passive: false });

window.addEventListener("keydown", (event) => {
  if (event.shiftKey && event.key === "Tab") {
    event.preventDefault();
    if (fillProgress >= 1) {
      waveOpeningActive = false;
      opening = false;
      queuedScrollDelta = 0;
      targetFillProgress = 0.85;
      if (!inputFrame) {
        previousInputTime = 0;
        inputFrame = window.requestAnimationFrame(animateFillProgress);
      }
    } else if (fillProgress > 0) {
      waveOpeningActive = false;
      opening = false;
      targetFillProgress = Math.max(0, targetFillProgress - 0.12);
      if (!inputFrame) {
        previousInputTime = 0;
        inputFrame = window.requestAnimationFrame(animateFillProgress);
      }
    }
  } else if (event.key === "ArrowRight") {
    event.preventDefault();
    startOpening();
  } else if (event.key === "ArrowUp" || event.key === "PageUp") {
    event.preventDefault();
    setFillProgress(120);
  } else if (event.key === "ArrowDown" || event.key === "PageDown") {
    event.preventDefault();
    setFillProgress(-120);
  }
});

window.addEventListener("keyup", (event) => {
  if (event.key === "ArrowRight") {
    stopOpening();
  }
});

window.addEventListener("blur", stopOpening);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopOpening();
  }
});

window.addEventListener("pagehide", () => {
  stopWaveDetection();
  stopShakeDetection();
}, { once: true });

window.addEventListener("touchstart", (event) => {
  touchStartX = event.changedTouches[0].clientX;
  touchStartY = event.changedTouches[0].clientY;
  touchAxis = undefined;
}, { passive: true });

window.addEventListener("touchmove", (event) => {
  if (touchStartX !== undefined && touchStartY !== undefined) {
    const touch = event.changedTouches[0];
    const deltaX = touch.clientX - touchStartX;
    const deltaY = touch.clientY - touchStartY;

    if (!touchAxis && Math.max(Math.abs(deltaX), Math.abs(deltaY)) >= 6) {
      touchAxis = Math.abs(deltaX) > Math.abs(deltaY) ? "horizontal" : "vertical";
    }

    if (touchAxis) {
      event.preventDefault();
      if (touchAxis === "horizontal") {
        setFillProgress(-deltaX);
      } else {
        handleWheelDelta(-deltaY, 0, true);
      }
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
    }
  }
}, { passive: false });

function endTouch() {
  touchStartX = undefined;
  touchStartY = undefined;
  touchAxis = undefined;
}

window.addEventListener("touchend", endTouch, { passive: true });
window.addEventListener("touchcancel", endTouch, { passive: true });

if (DEBUG_WAVE) {
  // Alleen met ?debug=1: toets W doet alsof er gezwaaid is (test of de rits reageert).
  window.addEventListener("keydown", (event) => {
    if (event.key === "w" || event.key === "W") {
      openRitsForWave();
    }
  });
}
