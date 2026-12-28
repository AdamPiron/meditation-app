(() => {
  'use strict';

  const IMAGES_PER_SOUND = 3;
  const PHOTO_INTERVAL_MS = 60 * 1000;
  const AMBIENT_VOLUME = 0.6;
  const BREATHING_VOLUME = 0.4;
  // The pacer file holds 5 breath cycles of 12s each and must play at its native
  // rate: with playbackRate != 1 the browser time-stretches in real time, which
  // sounds choppy on iPhone. To change the pace, re-render the file instead.
  // Bump the version when the file changes so no stale cached copy is used.
  const BREATHING_SRC = 'assets/sounds/breathing-pacer.mp3?v=12s';
  // The ambient/video background fades out first, then -- once it's silent --
  // the breathing pacer fades out on its own tail so the two never fade in
  // lockstep. AMBIENT_FADE_LEAD_SECONDS is when the ambient fade begins
  // (counting down to session end); it fades over AMBIENT_FADE_DURATION_SECONDS
  // and must finish by the time the pacer's own fade starts, i.e. the lead is
  // BREATHING_FADE_DURATION_SECONDS + AMBIENT_FADE_DURATION_SECONDS.
  const BREATHING_FADE_DURATION_SECONDS = 12;
  const AMBIENT_FADE_DURATION_SECONDS = 8;
  const AMBIENT_FADE_LEAD_SECONDS = BREATHING_FADE_DURATION_SECONDS + AMBIENT_FADE_DURATION_SECONDS;
  const AMBIENT_FADE_STEP_MS = 100;
  const VIDEO_VOLUME = 50; // 0-100, mixed under the cardiac coherence pacer
  // In-session volume sliders (0-100). The defaults reproduce the original
  // mix; 100 means the element's full volume. The video background follows
  // the "Background" slider, scaled so its default lands on VIDEO_VOLUME.
  const VOLUME_STORAGE_KEY = 'meditation-volumes';
  const DEFAULT_BACKGROUND_LEVEL = Math.round(AMBIENT_VOLUME * 100);
  const DEFAULT_BREATHING_LEVEL = Math.round(BREATHING_VOLUME * 100);

  // Sounds with a YouTube video background instead of photo backgrounds.
  const SOUND_VIDEO_IDS = { sea: 'vLSTcAdy1Bk', fireplace: '36Z9CtcNCvw', 'tropical-beach': 'nJ1hNvRDVeE', 'canadian-forest': 'iqMTypPc62w', 'british-library': 'wmsanwB-z-0', forest: 'ZkEO4RpZM40' };
  // Per-video start offset (seconds) for "Video" mode, when the video shouldn't start at 0:00.
  const SOUND_VIDEO_START_SECONDS = { fireplace: 5, 'canadian-forest': 20, 'british-library': 90, forest: 5 };
  // Videos whose own audio track is muted -- the local ambient loop plays instead.
  const SOUND_VIDEO_MUTED = { forest: true };

  const state = {
    screen: 'landing',
    durationMinutes: 10,
    selectedDurationOption: '10',
    customHours: 0,
    customMinutes: 10,
    selectedSound: 'forest',
    videoMode: 'off',
    countdownVal: 3,
    elapsedSeconds: 0,
    bgIndex: 0,
    showStopConfirm: false,
    isPaused: false,
    videoUnavailable: false,
    backgroundLevel: DEFAULT_BACKGROUND_LEVEL,
    breathingLevel: DEFAULT_BREATHING_LEVEL,
    showVolumePanel: false,
  };

  const els = {
    screens: {
      landing: document.getElementById('screen-landing'),
      countdown: document.getElementById('screen-countdown'),
      session: document.getElementById('screen-session'),
    },
    durationChips: document.getElementById('duration-chips'),
    customStepper: document.getElementById('custom-stepper'),
    hoursValue: document.getElementById('hours-value'),
    minutesValue: document.getElementById('minutes-value'),
    hoursInc: document.getElementById('hours-inc'),
    hoursDec: document.getElementById('hours-dec'),
    minutesInc: document.getElementById('minutes-inc'),
    minutesDec: document.getElementById('minutes-dec'),
    soundCards: document.getElementById('sound-cards'),
    videoToggle: document.getElementById('video-toggle'),
    videoLabelOff: document.getElementById('video-label-off'),
    videoLabelOn: document.getElementById('video-label-on'),
    videoHint: document.getElementById('video-hint'),
    startBtn: document.getElementById('start-btn'),
    countdownNum: document.getElementById('countdown-num'),
    bgPhotos: Array.from(document.querySelectorAll('.bg-photo')),
    bgVideo: document.getElementById('bg-video'),
    videoTapBtn: document.getElementById('video-tap-btn'),
    videoTapLabel: document.getElementById('video-tap-label'),
    pauseBtn: document.getElementById('pause-btn'),
    stopBtn: document.getElementById('stop-btn'),
    progressFill: document.getElementById('progress-fill'),
    stopScrim: document.getElementById('stop-scrim'),
    continueBtn: document.getElementById('continue-btn'),
    endBtn: document.getElementById('end-btn'),
    audioAmbient: document.getElementById('audio-ambient'),
    audioBreathing: document.getElementById('audio-breathing'),
    volumeBtn: document.getElementById('volume-btn'),
    volumePanel: document.getElementById('volume-panel'),
    volumeBackground: document.getElementById('volume-background'),
    volumeBreathing: document.getElementById('volume-breathing'),
    volumeBackgroundValue: document.getElementById('volume-background-value'),
    volumeBreathingValue: document.getElementById('volume-breathing-value'),
  };

  let countdownTimer = null;
  let sessionTickTimer = null;
  // Wall-clock anchors for the session length (see sessionTick).
  let sessionStartMs = 0;
  let pausedTotalMs = 0;
  let pauseStartedMs = 0;
  let photoTimer = null;
  let ambientFadeTimer = null;
  let ambientFadeStarted = false;
  let ambientFadeComplete = false;
  let breathingFadeTimer = null;
  let breathingFadeStarted = false;
  let breathingFadeComplete = false;
  // End-of-session fade multipliers (1 = no fade, 0 = silent). The actual
  // element volume is always slider level x fade gain, so moving a slider
  // mid-fade keeps the fade going from the new level.
  let ambientGain = 1;
  let breathingGain = 1;

  // ===================== Volume =====================

  function ambientVolume() {
    return (state.backgroundLevel / 100) * ambientGain;
  }

  function videoVolume() {
    if (isBgVideoMuted()) return 0;
    const level = state.backgroundLevel * (VIDEO_VOLUME / DEFAULT_BACKGROUND_LEVEL);
    return Math.min(100, Math.round(level * ambientGain));
  }

  function breathingVolume() {
    return (state.breathingLevel / 100) * breathingGain;
  }

  // ===================== Web Audio routing (iPhone / iPad) =====================
  //
  // iOS Safari ignores writes to <audio>.volume -- it's fixed at 1 and only the
  // hardware buttons change it -- so the sliders and end-of-session fades
  // would do nothing there. On such browsers each <audio> element is routed
  // through a Web Audio GainNode instead, whose gain *can* be changed. Other
  // browsers keep plain element volume, which also keeps audio working when
  // the page is opened from a file:// URL (Web Audio silences those).
  let audioCtx = null;
  const gainNodes = new Map();

  function elementVolumeIsLocked() {
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isIOS) return true;
    const probe = document.createElement('audio');
    probe.volume = 0.5;
    return probe.volume !== 0.5;
  }

  // Must run inside a user gesture (the Start tap) so the context may start.
  function setupWebAudio() {
    if (audioCtx) { resumeAudioContext(); return; }
    if (location.protocol === 'file:' || !elementVolumeIsLocked()) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      // Play like a media app: keep sounding with the ring/silent switch on.
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
      audioCtx = new Ctx();
      [els.audioAmbient, els.audioBreathing].forEach((el) => {
        const gain = audioCtx.createGain();
        audioCtx.createMediaElementSource(el).connect(gain).connect(audioCtx.destination);
        gainNodes.set(el, gain);
      });
    } catch (e) {
      // Fall back to element volume (no-op on iOS, but audio still plays).
      audioCtx = null;
      gainNodes.clear();
      return;
    }
    resumeAudioContext();
  }

  function resumeAudioContext() {
    if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  }

  // iOS suspends ("interrupts") the context on calls, Siri, or when the tab
  // is backgrounded -- pick it back up as soon as we're visible again.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.screen === 'session') resumeAudioContext();
  });

  function setElementVolume(el, volume) {
    const gain = gainNodes.get(el);
    if (gain) {
      gain.gain.value = volume;
    } else {
      el.volume = volume;
    }
  }

  function applyAmbientVolume() {
    setElementVolume(els.audioAmbient, ambientVolume());
    if (hasBgVideo() && ytPlayer && typeof ytPlayer.setVolume === 'function') {
      ytPlayer.setVolume(videoVolume());
    }
  }

  function applyBreathingVolume() {
    setElementVolume(els.audioBreathing, breathingVolume());
  }

  function loadVolumeLevels() {
    try {
      const saved = JSON.parse(localStorage.getItem(VOLUME_STORAGE_KEY) || '{}');
      if (Number.isFinite(saved.background)) state.backgroundLevel = clampLevel(saved.background);
      if (Number.isFinite(saved.breathing)) state.breathingLevel = clampLevel(saved.breathing);
    } catch (e) { /* storage unavailable -- keep defaults */ }
  }

  function saveVolumeLevels() {
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, JSON.stringify({
        background: state.backgroundLevel,
        breathing: state.breathingLevel,
      }));
    } catch (e) { /* storage unavailable -- levels just won't persist */ }
  }

  function clampLevel(v) {
    return Math.max(0, Math.min(100, Math.round(v)));
  }

  function renderVolumeControls() {
    els.volumeBackground.value = state.backgroundLevel;
    els.volumeBreathing.value = state.breathingLevel;
    els.volumeBackgroundValue.textContent = `${state.backgroundLevel}%`;
    els.volumeBreathingValue.textContent = `${state.breathingLevel}%`;
    els.volumeBackground.style.setProperty('--fill', `${state.backgroundLevel}%`);
    els.volumeBreathing.style.setProperty('--fill', `${state.breathingLevel}%`);
  }

  function setVolumePanelOpen(open) {
    state.showVolumePanel = open;
    els.volumePanel.hidden = !open;
    els.volumeBtn.setAttribute('aria-expanded', String(open));
    els.screens.session.classList.toggle('volume-open', open);
    if (open) resetIdleHideTimer();
  }

  els.volumeBtn.addEventListener('click', () => {
    setVolumePanelOpen(!state.showVolumePanel);
  });

  els.volumeBackground.addEventListener('input', () => {
    state.backgroundLevel = clampLevel(Number(els.volumeBackground.value));
    renderVolumeControls();
    applyAmbientVolume();
    saveVolumeLevels();
    resetIdleHideTimer();
  });

  els.volumeBreathing.addEventListener('input', () => {
    state.breathingLevel = clampLevel(Number(els.volumeBreathing.value));
    renderVolumeControls();
    applyBreathingVolume();
    saveVolumeLevels();
    resetIdleHideTimer();
  });

  const IDLE_HIDE_DELAY_MS = 3000;
  let idleHideTimer = null;

  function resetIdleHideTimer() {
    els.screens.session.classList.remove('is-idle');
    clearTimeout(idleHideTimer);
    idleHideTimer = setTimeout(() => {
      if (state.showVolumePanel) return;
      els.screens.session.classList.add('is-idle');
    }, IDLE_HIDE_DELAY_MS);
  }

  function startIdleWatcher() {
    document.addEventListener('mousemove', resetIdleHideTimer);
    resetIdleHideTimer();
  }

  function stopIdleWatcher() {
    document.removeEventListener('mousemove', resetIdleHideTimer);
    clearTimeout(idleHideTimer);
    idleHideTimer = null;
    els.screens.session.classList.remove('is-idle');
  }

  // On mobile browsers, starting the YouTube background video's own audio
  // can silently steal the shared audio session and pause the other <audio>
  // elements (this doesn't happen on desktop). `pauseEl` marks pauses we
  // triggered ourselves so the watchdog below only resumes playback that was
  // cut off by the OS/browser, not audio we intentionally stopped.
  const intentionalPauses = new WeakSet();
  function pauseEl(el) {
    intentionalPauses.add(el);
    el.pause();
  }
  function watchForInterruption(el) {
    el.addEventListener('pause', () => {
      if (intentionalPauses.delete(el)) return;
      if (state.screen === 'session' && !state.isPaused) el.play().catch(() => {});
    });
  }
  watchForInterruption(els.audioAmbient);
  watchForInterruption(els.audioBreathing);

  // When the background video starts playing from a fresh user gesture --
  // e.g. autoplay was blocked and the visitor tapped the video's own YouTube
  // play button -- some mobile browsers hand that gesture's audio session to
  // the video and go on muting our <audio> elements without ever firing a
  // 'pause' event on them (so the watchdog above can't catch it). Re-assert
  // our own playback right as the video starts so it reclaims focus.
  function reclaimAudioFocus() {
    if (state.screen !== 'session' || state.isPaused) return;
    resumeAudioContext();
    els.audioBreathing.play().catch(() => {});
    if (!hasBgVideo() || isBgVideoMuted()) {
      els.audioAmbient.play().catch(() => {});
    }
  }

  // ===================== YouTube video background =====================

  const VIDEO_START_TIMEOUT_MS = 20000;
  const VIDEO_START_POLL_MS = 500;

  let ytPlayer = null;
  let ytApiRequested = false;
  let ytCurrentVideoId = null;
  let ytVideoStarted = false;
  let ytStartTimeoutTimer = null;
  let ytStartPollTimer = null;
  const ytReadyQueue = [];

  function loadYouTubeApi(callback) {
    if (window.YT && window.YT.Player) {
      callback();
      return;
    }
    ytReadyQueue.push(callback);
    if (ytApiRequested) return;
    ytApiRequested = true;
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevReady === 'function') prevReady();
      ytReadyQueue.splice(0).forEach((cb) => cb());
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(tag);
  }

  function hasBgVideo() {
    return state.videoMode === 'on' && Boolean(SOUND_VIDEO_IDS[state.selectedSound]) && !state.videoUnavailable;
  }

  function isBgVideoMuted() {
    return Boolean(SOUND_VIDEO_MUTED[state.selectedSound]);
  }

  // If the video can't play (e.g. the page was opened as a file:// URL, the
  // video's embedding gets disabled, or it's region/age-restricted), YouTube
  // often serves a static error page inside the iframe that never loads its
  // own postMessage bridge -- so onError doesn't reliably fire. Instead we
  // fall back to the photo background if playback hasn't actually started
  // within VIDEO_START_TIMEOUT_MS of requesting it.
  function handleBgVideoError() {
    if (state.videoUnavailable) return;
    state.videoUnavailable = true;
    if (ytStartTimeoutTimer) { clearTimeout(ytStartTimeoutTimer); ytStartTimeoutTimer = null; }
    if (ytStartPollTimer) { clearInterval(ytStartPollTimer); ytStartPollTimer = null; }
    if (state.screen !== 'session') return;
    renderBackgrounds();
    // A muted video already has the local loop playing underneath it -- leave it alone.
    if (!state.isPaused && !isBgVideoMuted()) {
      els.audioAmbient.src = `assets/sounds/${state.selectedSound}.mp3`;
      setElementVolume(els.audioAmbient, ambientVolume());
      els.audioAmbient.currentTime = 0;
      els.audioAmbient.play().catch(() => {});
    }
  }

  function ensureYtPlayer(videoId, startSeconds, volume, onReady) {
    if (ytPlayer) {
      if (ytCurrentVideoId !== videoId) {
        ytCurrentVideoId = videoId;
        ytPlayer.loadVideoById({ videoId, startSeconds });
      }
      onReady(ytPlayer);
      return;
    }
    ytCurrentVideoId = videoId;
    loadYouTubeApi(() => {
      ytPlayer = new YT.Player('yt-player-target', {
        videoId,
        playerVars: {
          autoplay: 1,
          controls: 0,
          disablekb: 1,
          modestbranding: 1,
          playsinline: 1,
          loop: 1,
          playlist: videoId,
          start: startSeconds,
        },
        events: {
          onReady: (e) => {
            e.target.setVolume(volume);
            onReady(ytPlayer);
          },
          onError: handleBgVideoError,
          onStateChange: (e) => {
            if (e.data === YT.PlayerState.PLAYING) {
              markVideoStarted();
              reclaimAudioFocus();
            }
          },
        },
      });
    });
  }

  function markVideoStarted() {
    if (ytVideoStarted) return;
    ytVideoStarted = true;
    if (ytStartTimeoutTimer) { clearTimeout(ytStartTimeoutTimer); ytStartTimeoutTimer = null; }
    if (ytStartPollTimer) { clearInterval(ytStartPollTimer); ytStartPollTimer = null; }
  }

  function playBgVideoIfNeeded(sound) {
    if (state.videoMode !== 'on') return;
    if (state.videoUnavailable) return;
    const videoId = SOUND_VIDEO_IDS[sound];
    if (!videoId) return;
    const startSeconds = SOUND_VIDEO_START_SECONDS[sound] || 0;
    const volume = videoVolume();
    ensureYtPlayer(videoId, startSeconds, volume, (player) => {
      player.setVolume(volume);
      player.playVideo();
    });
    if (ytVideoStarted) return;
    // Rely on polling getPlayerState() as the source of truth, since the
    // onStateChange "playing" event can arrive late or not at all depending
    // on the browser/embedding context -- trusting it alone risks a false
    // fallback to photos while the video is actually already playing fine.
    if (!ytStartPollTimer) {
      ytStartPollTimer = setInterval(() => {
        if (ytPlayer && typeof ytPlayer.getPlayerState === 'function' &&
            ytPlayer.getPlayerState() === YT.PlayerState.PLAYING) {
          markVideoStarted();
        }
      }, VIDEO_START_POLL_MS);
    }
    if (!ytStartTimeoutTimer) {
      ytStartTimeoutTimer = setTimeout(() => {
        ytStartTimeoutTimer = null;
        if (!ytVideoStarted) handleBgVideoError();
      }, VIDEO_START_TIMEOUT_MS);
    }
  }

  function pauseBgVideo() {
    if (ytPlayer && typeof ytPlayer.pauseVideo === 'function') ytPlayer.pauseVideo();
  }

  function stopBgVideo() {
    if (ytPlayer && typeof ytPlayer.stopVideo === 'function') ytPlayer.stopVideo();
  }

  // ===================== Screen switching =====================

  function showScreen(name) {
    state.screen = name;
    for (const key in els.screens) {
      const el = els.screens[key];
      const active = key === name;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-hidden', active ? 'false' : 'true');
    }
  }

  // ===================== Landing: duration =====================

  function setDurationOption(option) {
    state.selectedDurationOption = option;
    if (option === 'custom') {
      state.durationMinutes = state.customHours * 60 + state.customMinutes;
      els.customStepper.hidden = false;
    } else {
      state.durationMinutes = parseInt(option, 10);
      els.customStepper.hidden = true;
    }
    renderDurationChips();
  }

  function renderDurationChips() {
    els.durationChips.querySelectorAll('.chip').forEach((chip) => {
      chip.classList.toggle('is-selected', chip.dataset.duration === state.selectedDurationOption);
    });
  }

  function renderStepper() {
    els.hoursValue.textContent = state.customHours;
    els.minutesValue.textContent = state.customMinutes;
  }

  function updateCustomDuration() {
    state.durationMinutes = state.customHours * 60 + state.customMinutes;
  }

  els.durationChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    setDurationOption(chip.dataset.duration);
  });

  els.hoursInc.addEventListener('click', () => {
    state.customHours = Math.min(3, state.customHours + 1);
    renderStepper();
    updateCustomDuration();
  });
  els.hoursDec.addEventListener('click', () => {
    state.customHours = Math.max(0, state.customHours - 1);
    renderStepper();
    updateCustomDuration();
  });
  els.minutesInc.addEventListener('click', () => {
    state.customMinutes = state.customMinutes >= 55 ? 0 : state.customMinutes + 5;
    renderStepper();
    updateCustomDuration();
  });
  els.minutesDec.addEventListener('click', () => {
    state.customMinutes = state.customMinutes <= 0 ? 55 : state.customMinutes - 5;
    renderStepper();
    updateCustomDuration();
  });

  // ===================== Landing: sound =====================

  function setSelectedSound(sound) {
    state.selectedSound = sound;
    els.soundCards.querySelectorAll('.sound-card').forEach((card) => {
      card.classList.toggle('is-selected', card.dataset.sound === sound);
    });
  }

  els.soundCards.addEventListener('click', (e) => {
    const card = e.target.closest('.sound-card');
    if (!card) return;
    setSelectedSound(card.dataset.sound);
  });

  // ===================== Landing: video toggle =====================

  const VIDEO_HINTS = {
    on: "Ideal if you're new to this. Anchors your focus in the scene.",
    off: 'Allows full relaxation. Let your thoughts wander freely and more deeply.',
  };

  function setVideoMode(mode) {
    state.videoMode = mode;
    const isOn = mode === 'on';
    els.videoToggle.setAttribute('aria-checked', String(isOn));
    els.videoLabelOff.classList.toggle('is-active', !isOn);
    els.videoLabelOn.classList.toggle('is-active', isOn);
    els.videoHint.textContent = VIDEO_HINTS[mode];
  }

  els.videoToggle.addEventListener('click', () => {
    setVideoMode(state.videoMode === 'on' ? 'off' : 'on');
  });

  setVideoMode(state.videoMode);

  // ===================== Landing: start =====================

  els.startBtn.addEventListener('click', () => {
    if (state.durationMinutes <= 0) return;
    setupWebAudio();
    startCountdown();
  });

  // ===================== Countdown =====================

  function startCountdown() {
    state.countdownVal = 3;
    showScreen('countdown');
    renderCountdownTick();

    // Kick off the video load/play here, inside the click-triggered call
    // stack, so the browser's autoplay-with-sound allowance still applies
    // once the session screen actually appears a few seconds from now.
    playBgVideoIfNeeded(state.selectedSound);

    countdownTimer = setInterval(() => {
      state.countdownVal -= 1;
      if (state.countdownVal <= 0) {
        clearInterval(countdownTimer);
        countdownTimer = null;
        startSession();
        return;
      }
      renderCountdownTick();
    }, 1000);
  }

  function renderCountdownTick() {
    els.countdownNum.classList.remove('is-visible');
    els.countdownNum.textContent = state.countdownVal;
    // force reflow so the transition re-triggers on each tick
    void els.countdownNum.offsetWidth;
    els.countdownNum.classList.add('is-visible');
  }

  // ===================== Session =====================

  function setBgPhotoSrc(imgEl, sound, index) {
    imgEl.classList.remove('placeholder', 'sound-forest', 'sound-sea', 'sound-fireplace', 'sound-tropical-beach', 'sound-canadian-forest', 'sound-british-library');
    imgEl.removeAttribute('src');
    const url = `assets/images/${sound}-${index + 1}.jpg`;
    const probe = new Image();
    probe.onload = () => { imgEl.src = url; };
    probe.onerror = () => { imgEl.classList.add('placeholder', `sound-${sound}`); };
    probe.src = url;
  }

  function renderBackgrounds() {
    const hasVideo = hasBgVideo();
    els.bgVideo.hidden = !hasVideo;
    els.videoTapBtn.hidden = !hasVideo;
    if (!hasVideo) setVideoTapEnabled(false);
    els.bgPhotos.forEach((img) => { img.hidden = hasVideo; });
    if (hasVideo) return;
    els.bgPhotos.forEach((img, i) => {
      setBgPhotoSrc(img, state.selectedSound, i);
      img.classList.toggle('active', i === state.bgIndex);
    });
  }

  // Lets a user click straight through to the underlying YouTube iframe (e.g.
  // to hit the native "Skip Ad" button) -- off by default so the video stays
  // a non-interactive background and taps go to the app's own controls.
  function setVideoTapEnabled(enabled) {
    els.bgVideo.classList.toggle('tap-enabled', enabled);
    els.videoTapBtn.setAttribute('aria-pressed', String(enabled));
    els.videoTapLabel.textContent = enabled ? 'Tap video: on' : 'Tap video';
  }

  els.videoTapBtn.addEventListener('click', () => {
    setVideoTapEnabled(!els.bgVideo.classList.contains('tap-enabled'));
  });

  function advanceBgIndex() {
    if (hasBgVideo()) return;
    state.bgIndex = (state.bgIndex + 1) % IMAGES_PER_SOUND;
    els.bgPhotos.forEach((img, i) => {
      img.classList.toggle('active', i === state.bgIndex);
    });
  }

  function setPauseButtonState(isPaused) {
    els.pauseBtn.classList.toggle('is-paused', isPaused);
    els.pauseBtn.setAttribute('aria-label', isPaused ? 'Resume' : 'Pause');
  }

  function sessionTick() {
    const totalSeconds = state.durationMinutes * 60;
    // Elapsed time comes from the wall clock rather than a tick count: browsers
    // throttle timers in background tabs (often to once a minute), which would
    // otherwise stretch a 10-minute session well past 10 minutes.
    state.elapsedSeconds = Math.min(
      totalSeconds,
      Math.floor((Date.now() - sessionStartMs - pausedTotalMs) / 1000)
    );
    const pct = Math.min(100, (state.elapsedSeconds / totalSeconds) * 100);
    els.progressFill.style.width = `${pct}%`;

    const remainingSeconds = totalSeconds - state.elapsedSeconds;
    if (!ambientFadeStarted && remainingSeconds <= AMBIENT_FADE_LEAD_SECONDS) {
      ambientFadeStarted = true;
      fadeOutAmbient();
    }
    if (!breathingFadeStarted && remainingSeconds <= BREATHING_FADE_DURATION_SECONDS) {
      breathingFadeStarted = true;
      fadeOutBreathing();
    }

    if (state.elapsedSeconds >= totalSeconds) {
      endSession();
    }
  }

  function startSessionTimers() {
    // Sub-second polling so the session ends close to the exact mark even if a
    // tick is delayed; the tick itself is idempotent (it reads the clock).
    sessionTickTimer = setInterval(sessionTick, 250);
    photoTimer = setInterval(advanceBgIndex, PHOTO_INTERVAL_MS);
  }

  function startSession() {
    sessionStartMs = Date.now();
    pausedTotalMs = 0;
    pauseStartedMs = 0;
    state.elapsedSeconds = 0;
    state.bgIndex = 0;
    state.showStopConfirm = false;
    state.isPaused = false;
    state.videoUnavailable = false;
    ytVideoStarted = false;
    ambientFadeStarted = false;
    ambientFadeComplete = false;
    breathingFadeStarted = false;
    breathingFadeComplete = false;
    ambientGain = 1;
    breathingGain = 1;
    els.stopScrim.hidden = true;
    setVolumePanelOpen(false);
    renderVolumeControls();
    els.progressFill.style.width = '0%';
    setPauseButtonState(false);

    renderBackgrounds();
    playBgVideoIfNeeded(state.selectedSound);
    showScreen('session');

    // When a background video is providing its own ambient sound, skip the
    // local nature-sound loop so it doesn't clash with the video's audio.
    // Muted videos are silent, so the local loop plays underneath them instead.
    if (!hasBgVideo() || isBgVideoMuted()) {
      els.audioAmbient.src = `assets/sounds/${state.selectedSound}.mp3`;
      setElementVolume(els.audioAmbient, ambientVolume());
      els.audioAmbient.currentTime = 0;
      els.audioAmbient.play().catch(() => {});
    }

    els.audioBreathing.src = BREATHING_SRC;
    setElementVolume(els.audioBreathing, breathingVolume());
    els.audioBreathing.currentTime = 0;
    els.audioBreathing.play().catch(() => {});

    startSessionTimers();
    startIdleWatcher();
  }

  function pauseSession() {
    if (state.isPaused) return;
    state.isPaused = true;
    pauseStartedMs = Date.now();
    clearSessionTimers();
    pauseEl(els.audioAmbient);
    pauseEl(els.audioBreathing);
    pauseBgVideo();
    setPauseButtonState(true);
  }

  function resumeSession() {
    if (!state.isPaused) return;
    state.isPaused = false;
    if (pauseStartedMs) {
      pausedTotalMs += Date.now() - pauseStartedMs;
      pauseStartedMs = 0;
    }
    setPauseButtonState(false);

    if (!ambientFadeComplete) {
      els.audioAmbient.play().catch(() => {});
      playBgVideoIfNeeded(state.selectedSound);
      if (ambientFadeStarted) fadeOutAmbient();
    }
    els.audioBreathing.play().catch(() => {});
    if (!breathingFadeComplete && breathingFadeStarted) fadeOutBreathing();

    startSessionTimers();
  }

  function stopAudio() {
    if (ambientFadeTimer) { clearInterval(ambientFadeTimer); ambientFadeTimer = null; }
    if (breathingFadeTimer) { clearInterval(breathingFadeTimer); breathingFadeTimer = null; }
    if (ytStartTimeoutTimer) { clearTimeout(ytStartTimeoutTimer); ytStartTimeoutTimer = null; }
    if (ytStartPollTimer) { clearInterval(ytStartPollTimer); ytStartPollTimer = null; }
    ambientGain = 1;
    breathingGain = 1;
    pauseEl(els.audioAmbient);
    els.audioAmbient.currentTime = 0;
    setElementVolume(els.audioAmbient, ambientVolume());
    pauseEl(els.audioBreathing);
    els.audioBreathing.currentTime = 0;
    setElementVolume(els.audioBreathing, breathingVolume());
    stopBgVideo();
  }

  // The ambient nature loop (or, for video-backed sounds, the video's own
  // audio) fades to silence first, over AMBIENT_FADE_DURATION_SECONDS. Only
  // once it's fully quiet does the breathing pacer begin its own fade (see
  // fadeOutBreathing below), so the background always winds down before the
  // pacer does rather than the two fading together.
  function fadeOutAmbient() {
    if (ambientFadeTimer) return;
    // Resume mid-fade restarts from the gain left behind.
    const gainStart = ambientGain;
    const steps = (AMBIENT_FADE_DURATION_SECONDS * 1000) / AMBIENT_FADE_STEP_MS;
    let stepsTaken = 0;

    ambientFadeTimer = setInterval(() => {
      stepsTaken += 1;
      const remaining = Math.max(0, 1 - stepsTaken / steps);
      if (stepsTaken >= steps) {
        clearInterval(ambientFadeTimer);
        ambientFadeTimer = null;
        ambientFadeComplete = true;
        ambientGain = 0;
        applyAmbientVolume();
        if (hasBgVideo() && !isBgVideoMuted()) {
          pauseBgVideo();
        } else {
          pauseEl(els.audioAmbient);
        }
        return;
      }
      ambientGain = gainStart * fadeCurve(remaining);
      applyAmbientVolume();
    }, AMBIENT_FADE_STEP_MS);
  }

  // Eases a 1 -> 0 fade so it neither drops the moment it starts nor arrives at
  // silence on a hard edge -- a raised cosine is flat at both ends, so the last
  // seconds taper away instead of stopping. Steeper curves (squaring this one)
  // hit silence well before the fade is over and waste the tail.
  function fadeCurve(remaining) {
    return (1 - Math.cos(Math.PI * remaining)) / 2;
  }

  // Breathing pacer's own fade-out, over the final BREATHING_FADE_DURATION_SECONDS
  // of the session -- starts after the ambient/video fade has already finished.
  function fadeOutBreathing() {
    if (breathingFadeTimer) return;
    // Resume mid-fade restarts from the gain left behind, so rescale the
    // curve to that level instead of jumping back up to the full volume.
    const gainStart = breathingGain;
    const steps = (BREATHING_FADE_DURATION_SECONDS * 1000) / AMBIENT_FADE_STEP_MS;
    let stepsTaken = 0;

    breathingFadeTimer = setInterval(() => {
      stepsTaken += 1;
      const remaining = Math.max(0, 1 - stepsTaken / steps);
      if (stepsTaken >= steps) {
        clearInterval(breathingFadeTimer);
        breathingFadeTimer = null;
        breathingFadeComplete = true;
        breathingGain = 0;
        applyBreathingVolume();
        return;
      }
      breathingGain = gainStart * fadeCurve(remaining);
      applyBreathingVolume();
    }, AMBIENT_FADE_STEP_MS);
  }

  function clearSessionTimers() {
    if (sessionTickTimer) { clearInterval(sessionTickTimer); sessionTickTimer = null; }
    if (photoTimer) { clearInterval(photoTimer); photoTimer = null; }
    if (ambientFadeTimer) { clearInterval(ambientFadeTimer); ambientFadeTimer = null; }
    if (breathingFadeTimer) { clearInterval(breathingFadeTimer); breathingFadeTimer = null; }
  }

  function endSession() {
    clearSessionTimers();
    stopIdleWatcher();
    stopAudio();
    state.elapsedSeconds = 0;
    state.bgIndex = 0;
    state.showStopConfirm = false;
    state.isPaused = false;
    setPauseButtonState(false);
    setVolumePanelOpen(false);
    els.stopScrim.hidden = true;
    showScreen('landing');
  }

  // ===================== Pause =====================

  function togglePause() {
    resumeAudioContext();
    if (state.isPaused) resumeSession();
    else pauseSession();
  }

  els.pauseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePause();
  });

  // Tap anywhere on the session screen to pause/resume, except the Stop
  // button (has its own action) and the stop-confirmation dialog (its own
  // buttons should not also toggle pause underneath).
  els.screens.session.addEventListener('click', (e) => {
    if (state.showStopConfirm) return;
    if (e.target.closest('.session-controls')) return;
    if (e.target.closest('.modal-scrim')) return;
    // With the volume panel open, a tap outside it just closes the panel.
    if (state.showVolumePanel) {
      setVolumePanelOpen(false);
      return;
    }
    togglePause();
  });

  // ===================== Stop confirmation =====================

  els.stopBtn.addEventListener('click', () => {
    state.showStopConfirm = true;
    els.stopScrim.hidden = false;
  });

  els.continueBtn.addEventListener('click', () => {
    state.showStopConfirm = false;
    els.stopScrim.hidden = true;
  });

  els.endBtn.addEventListener('click', () => {
    endSession();
  });

  // ===================== Init =====================

  function init() {
    loadVolumeLevels();
    renderVolumeControls();
    renderStepper();
    setDurationOption('10');
    setSelectedSound('forest');
    showScreen('landing');
  }

  init();
})();
