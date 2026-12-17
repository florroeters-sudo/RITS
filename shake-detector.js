// Schuddetectie voor gsm/tablet. Zelfde werking als de zwaaidetectie op desktop:
// één schud = één stukje open, daarna moet je even stilhouden voor de volgende.

const HIGH_FORCE = 2.2;          // m/s²: zo sterk moet een uitslag zijn om mee te tellen (lager = gevoeliger)
const LOW_FORCE = HIGH_FORCE * 0.4; // onder dit niveau is een uitslag "voorbij"
const PEAKS_NEEDED = 2;          // twee uitslagen (heen-terug) tellen als een schud
const SHAKE_AXIS = "y";
const WINDOW_MS = 900;           // die uitslagen moeten binnen deze tijd vallen
const COOLDOWN_MS = 400;         // minimale pauze na een schud
const REARM_STILL_FORCE = 1.5;   // onder dit niveau = "stil"
const REARM_STILL_MS = 220;      // zo lang stil = klaar voor een nieuwe schud
const REARM_MAX_MS = 1200;       // blijf je onafgebroken schudden: toch om de ~1 s een stap
const GRAVITY_FILTER_ALPHA = 0.1;
const AXES = ["x", "y", "z"];

export class ShakeDetector {
  constructor(onShake, options = {}) {
    if (typeof onShake !== "function") {
      throw new TypeError("ShakeDetector requires an onShake callback.");
    }

    this.onShake = onShake;
    this.gravityAverage = {};
    this.started = false;
    this.stopped = true;
    this.generation = 0;
    this.startPromise = undefined;

    this.inPeak = false;
    this.peakTimes = [];
    this.cooldownUntil = 0;
    this.waitingForStillness = false;
    this.stillSince = undefined;
    this.rearmDeadline = 0;

    this.latestForce = 0;
    this.detectedAt = undefined;
    this.debugElement = undefined;
    if (options.debug === true) {
      this.debugElement = document.createElement("div");
      this.debugElement.className = "shake-debug";
      document.body.appendChild(this.debugElement);
      this.updateDebug();
    }
    this.handleMotion = (event) => this.processMotion(event);
  }

  async start() {
    if (this.started) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.stopped = false;
    const generation = ++this.generation;
    const startPromise = this.enable(generation);
    this.startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
    }

  }

  async enable(generation) {
    const MotionEvent = window.DeviceMotionEvent;
    if (!MotionEvent) {
      const error = new Error("Device motion is not available in this browser.");
      error.name = "NotSupportedError";
      throw error;
    }

    // iOS 13+: toestemming moet gevraagd worden vanuit een aanraking (zie script.js).
    if (typeof MotionEvent.requestPermission === "function") {
      const permission = await MotionEvent.requestPermission();
      if (permission !== "granted") {
        const error = new Error("Device motion permission was not granted.");
        error.name = "NotAllowedError";
        throw error;
      }
    }

    if (this.stopped || generation !== this.generation) {
      return;
    }

    window.addEventListener("devicemotion", this.handleMotion);
    this.started = true;
  }

  stop() {
    this.stopped = true;
    this.started = false;
    this.generation += 1;
    this.startPromise = undefined;
    window.removeEventListener("devicemotion", this.handleMotion);
    this.gravityAverage = {};
    this.resetGesture();
    this.cooldownUntil = 0;
    this.waitingForStillness = false;
    this.stillSince = undefined;
    if (this.debugElement) {
      this.debugElement.remove();
      this.debugElement = undefined;
    }
  }

  resetGesture() {
    this.inPeak = false;
    this.peakTimes = [];
  }

  // Versnelling zonder zwaartekracht. iOS en de meeste Android-toestellen geven die direct;
  // anders halen we de zwaartekracht er zelf uit met een lopend gemiddelde.
  getAcceleration(event) {
    const acceleration = event.acceleration;
    if (acceleration && AXES.every((axis) => Number.isFinite(acceleration[axis]))) {
      return acceleration;
    }

    const withGravity = event.accelerationIncludingGravity;
    if (!withGravity || !AXES.every((axis) => Number.isFinite(withGravity[axis]))) {
      return undefined;
    }

    const linear = {};
    for (const axis of AXES) {
      const raw = withGravity[axis];
      if (this.gravityAverage[axis] === undefined) {
        this.gravityAverage[axis] = raw;
        linear[axis] = 0;
        continue;
      }
      this.gravityAverage[axis] += GRAVITY_FILTER_ALPHA * (raw - this.gravityAverage[axis]);
      linear[axis] = raw - this.gravityAverage[axis];
    }
    return linear;
  }

  processMotion(event) {
    const acceleration = this.getAcceleration(event);
    if (!acceleration || this.stopped) {
      return;
    }

    const force = Math.abs(acceleration[SHAKE_AXIS]);
    const now = performance.now();
    this.latestForce = force;
    this.updateRearm(force, now);
    this.trackPeaks(force, now);
    this.updateDebug();
  }

  // Na een schud moet je eerst even stilhouden voordat een nieuwe schud telt.
  updateRearm(force, now) {
    if (!this.waitingForStillness) {
      return;
    }
    if (force < REARM_STILL_FORCE) {
      if (this.stillSince === undefined) {
        this.stillSince = now;
      }
    } else {
      this.stillSince = undefined;
    }
    const stillLongEnough = this.stillSince !== undefined
      && now - this.stillSince >= REARM_STILL_MS;
    if (stillLongEnough || now >= this.rearmDeadline) {
      this.waitingForStillness = false;
      this.stillSince = undefined;
    }
  }

  trackPeaks(force, now) {
    if (now < this.cooldownUntil || this.waitingForStillness) {
      this.resetGesture();
      return;
    }

    if (!this.inPeak) {
      if (force >= HIGH_FORCE) {
        this.inPeak = true;
      }
      return;
    }

    if (force < LOW_FORCE) {
      this.inPeak = false;
      this.peakTimes.push(now);
      this.peakTimes = this.peakTimes.filter((time) => now - time <= WINDOW_MS);
      if (this.peakTimes.length >= PEAKS_NEEDED) {
        this.detectShake(now);
      }
    }
  }

  detectShake(now) {
    this.cooldownUntil = now + COOLDOWN_MS;
    this.waitingForStillness = true;
    this.stillSince = undefined;
    this.rearmDeadline = now + REARM_MAX_MS;
    this.resetGesture();
    this.detectedAt = now;
    this.updateDebug();
    if (typeof navigator.vibrate === "function") {
      navigator.vibrate(30);
    }
    this.onShake();
  }

  updateDebug() {
    if (!this.debugElement) {
      return;
    }
    const showDetected = this.detectedAt !== undefined
      && performance.now() - this.detectedAt < 1000;
    this.debugElement.textContent = [
      `Verticale kracht: ${this.latestForce.toFixed(1)} m/s² (drempel ${HIGH_FORCE})`,
      `uitslagen: ${this.peakTimes.length}/${PEAKS_NEEDED}${this.waitingForStillness ? " (even stilhouden)" : ""}`,
      showDetected ? "schud gedetecteerd" : "",
    ].filter(Boolean).join("\n");
  }
}
