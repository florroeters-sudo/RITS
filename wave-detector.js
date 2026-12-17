const DEFAULT_MIN_AMPLITUDE = 0.08;
const DEFAULT_REVERSALS_NEEDED = 1;
const DEFAULT_WINDOW_MS = 1200;
const DEFAULT_COOLDOWN_MS = 900;
// Na een zwaai telt pas een nieuwe zwaai als de beweging eerst even gestopt is.
const REARM_STILL_RATIO = 0.006;   // onder dit deel van het beeld = "stil"
const REARM_STILL_MS = 400;        // zo lang stil = klaar voor een nieuwe zwaai
const REARM_MAX_MS = 2200;         // blijf je onafgebroken zwaaien: toch om de ~2 s een stap
const MOTION_THRESHOLD = 12;
const MIN_CHANGED_RATIO = 0.002;
const MAX_CHANGED_RATIO = 0.5;

export class WaveDetector {
  constructor(onWave, options = {}) {
    if (typeof onWave !== "function") {
      throw new TypeError("WaveDetector requires an onWave callback.");
    }

    this.onWave = onWave;
    this.onError = options.onError;
    this.debug = options.debug === true;
    this.getDebugState = options.getDebugState;
    this.minAmplitude = options.minAmplitude === undefined
      ? DEFAULT_MIN_AMPLITUDE
      : options.minAmplitude;
    this.reversalsNeeded = options.reversalsNeeded === undefined
      ? DEFAULT_REVERSALS_NEEDED
      : options.reversalsNeeded;
    this.windowMs = options.windowMs === undefined ? DEFAULT_WINDOW_MS : options.windowMs;
    this.cooldownMs = options.cooldownMs === undefined ? DEFAULT_COOLDOWN_MS : options.cooldownMs;
    this.width = 64;
    this.height = 48;
    this.motionThreshold = MOTION_THRESHOLD;
    this.minMotionRatio = MIN_CHANGED_RATIO;
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.canvas.hidden = true;
    this.context = this.canvas.getContext("2d", { willReadFrequently: true });

    this.stream = undefined;
    this.video = undefined;
    this.animationFrame = undefined;
    this.previousGray = undefined;
    this.centroidX = undefined;
    this.extremeX = undefined;
    this.direction = 0;
    this.reversalTimes = [];
    this.movementFrameCount = 0;
    this.lastMotionTime = undefined;
    this.cooldownUntil = 0;
    this.motionRatio = 0;
    this.changedPixels = 0;
    this.lastWaveDetectedAt = undefined;
    this.lastCallbackState = undefined;
    this.startPromise = undefined;
    this.generation = 0;
    this.stopped = true;
    this.running = false;
    this.debugElement = undefined;
    this.cameraStatus = "niet gestart";
    this.activeFrameCount = 0;
    this.activeFrameTimes = [];
    this.waitingForStillness = false;
    this.stillSince = undefined;
    this.rearmDeadline = 0;
    this.rawChangedPixels = 0;
    this.lastFrameChangeAt = undefined;
    this.lastPlayRetryAt = 0;
    if (this.debug) {
      this.debugElement = document.createElement("div");
      this.debugElement.className = "wave-debug";
      document.body.appendChild(this.debugElement);
    }
  }

  async start() {
    if (this.stream && !this.stopped) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (!this.context) {
      throw new Error("Could not create the wave detector canvas.");
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const error = new Error("Camera access is not available in this browser.");
      error.name = "NotSupportedError";
      throw error;
    }

    this.stopped = false;
    const generation = ++this.generation;
    const startPromise = this.openCamera(generation);
    this.startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
    }
  }

  async openCamera(generation) {
    let stream;
    this.cameraStatus = "camera wordt gestart";
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });
    } catch (error) {
      this.cameraStatus = `camera mislukt: ${error?.name || "Error"}`;
      this.reportError(error);
      throw error;
    }

    if (this.stopped || generation !== this.generation) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    this.stream = stream;
    this.video = document.createElement("video");
    this.video.autoplay = true;
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = stream;
    this.video.className = this.debug ? "camera-feed-debug" : "camera-feed-offscreen";
    if (!this.debug) {
      // Binnen het scherm houden (niet op -2px): sommige browsers verversen het beeld
      // van een video die buiten beeld staat niet, waardoor er nooit beweging wordt gezien.
      this.video.style.cssText = "position:fixed;right:0;bottom:0;width:160px;height:120px;"
        + "opacity:0.01;pointer-events:none;z-index:-1;top:auto;left:auto";
    }
    document.body.appendChild(this.video);
    document.body.appendChild(this.canvas);
    try {
      await this.video.play();
    } catch (error) {
      this.cameraStatus = "videobeeld kon niet worden afgespeeld";
      this.reportError(error);
      throw error;
    }

    if (this.stopped || generation !== this.generation) {
      return;
    }
    this.cameraStatus = "camera actief";
    this.running = true;
    this.animationFrame = window.requestAnimationFrame((timestamp) => this.processFrame(timestamp));
  }

  stop() {
    this.stopped = true;
    this.running = false;
    this.generation += 1;
    this.startPromise = undefined;
    if (this.animationFrame !== undefined) {
      window.cancelAnimationFrame(this.animationFrame);
      this.animationFrame = undefined;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = undefined;
    }
    if (this.video) {
      this.video.srcObject = null;
      this.video.remove();
      this.video = undefined;
    }
    this.canvas.remove();
    if (this.debugElement) {
      this.debugElement.remove();
      this.debugElement = undefined;
    }
    this.previousGray = undefined;
    this.centroidX = undefined;
    this.cameraStatus = "niet gestart";
    this.activeFrameCount = 0;
    this.activeFrameTimes = [];
    this.cooldownUntil = 0;
    this.waitingForStillness = false;
    this.stillSince = undefined;
    this.resetGesture();
  }

  resetGesture() {
    this.centroidX = undefined;
    this.extremeX = undefined;
    this.direction = 0;
    this.reversalTimes = [];
    this.lastMotionTime = undefined;
    this.movementFrameCount = 0;
  }

  processFrame(timestamp) {
    this.animationFrame = undefined;
    if (this.stopped) {
      this.running = false;
      return;
    }

    try {
      if (
        this.video
        && this.video.isConnected
        && this.video.readyState >= 2
        && this.video.videoWidth > 0
      ) {
        if (this.cameraStatus !== "camera actief") {
          this.cameraStatus = `camera actief (${this.video.videoWidth}x${this.video.videoHeight})`;
        }
        this.context.drawImage(this.video, 0, 0, this.width, this.height);
        const pixels = this.context.getImageData(0, 0, this.width, this.height).data;
        const gray = new Uint8Array(this.width * this.height);
        let changedXTotal = 0;
        let rawChanged = 0;

        this.changedPixels = 0;
        for (let pixel = 0; pixel < gray.length; pixel += 1) {
          const colorIndex = pixel * 4;
          const value = Math.round(
            pixels[colorIndex] * 0.299
            + pixels[colorIndex + 1] * 0.587
            + pixels[colorIndex + 2] * 0.114,
          );
          gray[pixel] = value;
          if (this.previousGray) {
            const difference = Math.abs(value - this.previousGray[pixel]);
            if (difference >= 1) {
              rawChanged += 1;
            }
            if (difference >= this.motionThreshold) {
              this.changedPixels += 1;
              changedXTotal += pixel % this.width;
            }
          }
        }
        this.rawChangedPixels = rawChanged;
        this.watchForFrozenVideo(timestamp);

        this.motionRatio = this.previousGray
          ? this.changedPixels / gray.length
          : 0;
        this.updateRearm(timestamp);
        if (this.previousGray) {
          if (this.motionRatio < this.minMotionRatio) {
            this.expireGesture(timestamp);
          } else if (this.motionRatio > MAX_CHANGED_RATIO) {
            this.resetGesture();
          } else {
            this.trackCentroid(changedXTotal / this.changedPixels, timestamp);
          }
        }
        this.trackActiveFrame(timestamp);
        this.previousGray = gray;
      } else if (this.video) {
        this.cameraStatus = `wacht op beeld (readyState=${this.video.readyState}, width=${this.video.videoWidth})`;
      }
    } catch (error) {
      this.cameraStatus = "detectie kon geen frame verwerken";
      this.reportError(error);
      this.running = false;
    } finally {
      this.updateDebug();
      if (!this.stopped) {
        this.running = true;
        this.animationFrame = window.requestAnimationFrame((time) => this.processFrame(time));
      } else {
        this.running = false;
      }
    }
  }

  updateRearm(timestamp) {
    if (!this.waitingForStillness) {
      return;
    }
    if (this.motionRatio < REARM_STILL_RATIO) {
      if (this.stillSince === undefined) {
        this.stillSince = timestamp;
      }
    } else {
      this.stillSince = undefined;
    }
    const stillLongEnough = this.stillSince !== undefined
      && timestamp - this.stillSince >= REARM_STILL_MS;
    if (stillLongEnough || timestamp >= this.rearmDeadline) {
      this.waitingForStillness = false;
      this.stillSince = undefined;
    }
  }

  watchForFrozenVideo(timestamp) {
    if (!this.previousGray) {
      return;
    }
    if (this.rawChangedPixels > 0 || this.lastFrameChangeAt === undefined) {
      this.lastFrameChangeAt = timestamp;
      return;
    }
    // Het camerabeeld is al 2,5 s pixel voor pixel identiek: het beeld staat waarschijnlijk stil.
    if (timestamp - this.lastFrameChangeAt > 2500 && timestamp - this.lastPlayRetryAt > 2500) {
      this.lastPlayRetryAt = timestamp;
      this.cameraStatus = "camerabeeld verandert niet (bevroren?)";
      if (this.video) {
        this.video.play().catch(() => {});
      }
    }
  }

  expireGesture(timestamp) {
    this.reversalTimes = this.reversalTimes.filter(
      (reversalTime) => timestamp - reversalTime <= this.windowMs,
    );
    if (this.lastMotionTime !== undefined && timestamp - this.lastMotionTime > this.windowMs) {
      this.resetGesture();
    }
  }

  trackActiveFrame(timestamp) {
    if (this.motionRatio >= this.minMotionRatio && this.motionRatio <= MAX_CHANGED_RATIO) {
      this.activeFrameTimes.push(timestamp);
    }
    this.activeFrameTimes = this.activeFrameTimes.filter(
      (frameTime) => timestamp - frameTime <= this.windowMs,
    );
    this.activeFrameCount = this.activeFrameTimes.length;
  }

  trackCentroid(rawX, timestamp) {
    if (timestamp < this.cooldownUntil || this.waitingForStillness) {
      this.resetGesture();
      return;
    }

    if (this.lastMotionTime !== undefined && timestamp - this.lastMotionTime > this.windowMs) {
      this.resetGesture();
    }
    this.reversalTimes = this.reversalTimes.filter(
      (reversalTime) => timestamp - reversalTime <= this.windowMs,
    );
    this.lastMotionTime = timestamp;
    this.movementFrameCount += 1;
    const x = this.centroidX === undefined
      ? rawX
      : this.centroidX * 0.2 + rawX * 0.8;
    this.centroidX = x;

    if (this.extremeX === undefined) {
      this.extremeX = x;
      return;
    }

    const amplitude = this.minAmplitude * this.width;
    if (this.direction === 0) {
      const delta = x - this.extremeX;
      if (Math.abs(delta) >= amplitude) {
        this.direction = Math.sign(delta);
        this.extremeX = x;
      }
      return;
    }

    const progressInDirection = (x - this.extremeX) * this.direction;
    if (progressInDirection >= amplitude) {
      this.extremeX = x;
    } else if (progressInDirection <= -amplitude) {
      this.direction *= -1;
      this.extremeX = x;
      this.reversalTimes.push(timestamp);
      if (this.reversalTimes.length >= this.reversalsNeeded) {
        this.detectWave(timestamp);
      }
    }
  }

  detectWave(timestamp) {
    this.cooldownUntil = timestamp + this.cooldownMs;
    this.waitingForStillness = true;
    this.stillSince = undefined;
    this.rearmDeadline = timestamp + REARM_MAX_MS;
    this.resetGesture();
    try {
      this.onWave();
    } catch (error) {
      this.reportError(error);
    }
    this.lastWaveDetectedAt = timestamp;
    this.lastCallbackState = this.debug ? this.getDebugState?.() : undefined;
  }

  updateDebug() {
    if (!this.debugElement) {
      return;
    }

    const videoStatus = this.video
      ? `video=${this.video.readyState} ${this.video.videoWidth}x${this.video.videoHeight}`
        + ` DOM=${this.video.isConnected}`
      : "video=not-created";
    const detected = this.lastWaveDetectedAt !== undefined
      && performance.now() - this.lastWaveDetectedAt < 1500;
    const callbackState = this.getDebugState
      ? `\nrits=${JSON.stringify(this.getDebugState())}`
      : "";
    this.debugElement.textContent = [
      `camera=${this.cameraStatus}`,
      `${videoStatus} ${this.running ? "running" : "stopped"}`,
      `motionRatio=${this.motionRatio.toFixed(3)} pixels=${this.changedPixels}`,
      `beeldverandering=${this.rawChangedPixels} (blijft 0 = camerabeeld staat stil)`,
      `actieve frames=${this.activeFrameCount}`,
      `bewegingstraject frames=${this.movementFrameCount}`,
      `cx=${this.centroidX === undefined ? "-" : this.centroidX.toFixed(1)}`
        + ` direction=${this.direction} reversals=${this.reversalTimes.length}`,
      detected ? "zwaai gedetecteerd" : "",
      callbackState,
    ].filter(Boolean).join("\n");
  }

  reportError(error) {
    if (this.onError) {
      this.onError(error);
    }
  }
}
