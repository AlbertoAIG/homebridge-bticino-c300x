'use strict';

const fs = require('fs');
const path = require('path');
const { AgentClient } = require('./agent-client');
const { AgentEvents } = require('./events');
const { StreamingDelegate } = require('./streaming-delegate');
const { RecordingDelegate } = require('./recording-delegate');
const { probeFfmpeg, delay } = require('./util');

const PLUGIN_NAME = 'homebridge-bticino-c300x';
const PLATFORM_NAME = 'BticinoC300X';

function defaultFfmpegPath() {
  try {
    // eslint-disable-next-line global-require
    const bundled = require('ffmpeg-for-homebridge');
    if (bundled) {
      return bundled;
    }
  } catch (e) {
    // not installed
  }
  return 'ffmpeg';
}

class BticinoC300XPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.hap = api.hap;

    if (!this.config.host || !this.config.token) {
      this.log.error('Set "host" and "token" (the agent API token) in the configuration.');
      this.disabled = true;
      return;
    }
    this.host = this.config.host;
    this.name = this.config.name || 'Videoportero';
    this.rtspPort = Number(this.config.rtspPort) || 6554;
    this.rtspPath = this.config.rtspPath || '/doorbell';
    this.rtspVideoPath = this.config.rtspVideoPath || '/doorbell-video';
    // Motion sensor linked to the camera: "motion" while someone rings.
    this.motionSensor = this.config.motionSensor !== false || Boolean(this.config.ringMotionSensor);
    this.motionSeconds = Math.max(10, Number(this.config.motionSeconds) || 30);
    this.recording = this.config.recording !== false;
    this.recordingEncoder = this.config.recordingEncoder || 'libx264';
    // A HomeKit switch that plays a ring without anyone at the door.
    this.simulateRingSwitch = Boolean(this.config.simulateRingSwitch);
    this.simulateSeconds = Math.min(90, Math.max(5, Number(this.config.simulateSeconds) || 20));
    this.recordingTailSeconds = Number.isFinite(Number(this.config.recordingTailSeconds)) ? Number(this.config.recordingTailSeconds) : 3;
    this.ffmpegPath = this.config.videoProcessor || defaultFfmpegPath();
    this.videoCodec = this.config.videoCodec || 'copy';
    this.maxBitrate = Number(this.config.maxBitrate) || 1500;
    this.audioCodec = this.config.audioCodec === 'OPUS' ? 'OPUS' : 'AAC-ELD';
    this.twoWayAudio = this.config.twoWayAudio !== false;
    this.talkGain = Number(this.config.talkGain) || 1;
    this.answerOnStream = this.config.answerOnStream !== false;
    this.hangupOnStreamEnd = this.config.hangupOnStreamEnd !== false;
    this.snapshotFromStream = this.config.snapshotFromStream !== false;
    this.ringSnapshotDelayMs = Number(this.config.ringSnapshotDelayMs) || 1200;
    this.unlockResetSeconds = Number(this.config.unlockResetSeconds) || 5;
    this.debugFfmpeg = Boolean(this.config.debugFfmpeg);
    this.ffmpegCaps = {};

    this.client = new AgentClient({
      host: this.host,
      port: Number(this.config.apiPort) || 8091,
      token: this.config.token,
      log,
    });
    this.units = [];
    this.defaultUnit = null;
    this.ring = null; // { callId, pressSeq, unit, state, at, answeredByUs }
    this.statePath = path.join(api.user.storagePath(), 'bticino-c300x.json');
    this.state = this.loadState();

    api.on('didFinishLaunching', () => {
      this.start().catch((err) => this.log.error(`Start-up failed: ${err.stack || err.message}`));
    });
    api.on('shutdown', () => {
      if (this.events) {
        this.events.stop();
      }
      if (this.delegate) {
        this.delegate.shutdown();
      }
      if (this.recordingDelegate) {
        this.recordingDelegate.shutdown();
      }
    });
  }

  // The doorbell is published as an external accessory (cameras need that),
  // so there is nothing to restore from the cache.
  configureAccessory() {}

  loadState() {
    try {
      return JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    } catch (e) {
      return {};
    }
  }

  saveState() {
    try {
      fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2));
    } catch (e) {
      this.log.debug(`Could not save state: ${e.message}`);
    }
  }

  async start() {
    if (this.disabled) {
      return;
    }
    this.ffmpegCaps = await probeFfmpeg(this.ffmpegPath);
    if (!this.ffmpegCaps.found) {
      this.log.error(`FFmpeg not found at "${this.ffmpegPath}". Install ffmpeg-for-homebridge or set "videoProcessor".`);
    } else {
      if (this.audioCodec === 'AAC-ELD' && !this.ffmpegCaps.libfdk_aac) {
        this.log.warn('This FFmpeg has no libfdk_aac (needed for AAC-ELD audio). Use ffmpeg-for-homebridge or set "audioCodec": "OPUS".');
      }
      if (this.audioCodec === 'OPUS' && !this.ffmpegCaps.libopus) {
        this.log.warn('This FFmpeg has no libopus (needed for OPUS audio).');
      }
      if (this.recording && this.recordingEncoder === 'libx264' && !this.ffmpegCaps.libx264) {
        this.log.warn('This FFmpeg has no libx264, which HomeKit Secure Video recording needs.');
      }
      if (this.videoCodec === 'libx264' && !this.ffmpegCaps.libx264) {
        this.log.warn('This FFmpeg has no libx264; use "videoCodec": "copy".');
      }
    }

    await this.discover(true);

    this.events = new AgentEvents({
      client: this.client,
      log: this.log,
      mode: this.config.eventMode === 'webhook' ? 'webhook' : 'poll',
      pollIntervalMs: Number(this.config.pollIntervalMs) || 300,
      webhookPort: Number(this.config.webhookPort) || 8581,
      webhookHost: this.config.webhookHost || '',
    });
    this.events.on('ring', (e) => this.onRing(e));
    this.events.on('unit', (e) => this.onUnit(e));
    this.events.on('answered', (e) => {
      if (this.ring && this.ring.callId === e.callId) {
        this.ring.state = 'answered';
        if (e.by && e.by !== 'ha') {
          this.log.info(`The call was answered at ${e.by === 'station' ? 'the station' : e.by}.`);
        }
      }
    });
    this.events.on('ended', (e) => {
      if (this.ring && this.ring.callId === e.callId) {
        this.ring.state = 'ended';
        this.ring.endedAt = Date.now();
        // The motion sensor stays on a little longer, but the recording lets
        // go of the camera right away so that no view is kept out.
        if (this.recordingDelegate) {
          this.recordingDelegate.callEnded();
        }
        // The call is over: no motion any more, but keep at least 10 s.
        this.scheduleMotionEnd(Math.max(0, this.ring.at + 10000 - Date.now()));
      }
    });
    this.events.on('door', (e) => this.setDoorContact(e.unit, e.open));
    this.events.on('unitsChanged', () => this.discover(false));
    this.events.on('agentRestarted', () => this.discover(false));
    this.events.on('online', () => this.log.info('Connected to the C300X agent.'));
    this.events.on('offline', () => this.log.warn('Lost the connection to the C300X agent.'));

    this.publishDoorbell();
    await this.events.start();

    // Door contacts, names and units: refresh now and then.
    setInterval(() => this.discover(false), 60 * 1000);
  }

  // ------------------------------------------------------------- discovery
  async discover(initial) {
    for (let attempt = 0; attempt < (initial ? 3 : 1); attempt++) {
      try {
        if (initial || !this.capabilities) {
          this.capabilities = await this.client.capabilities();
        }
        const payload = await this.client.outdoorUnits();
        this.units = Array.isArray(payload.units) ? payload.units : [];
        this.defaultUnit = payload.default_unit || null;
        if (initial) {
          const ids = this.units.map((u) => `${u.id}${u.name ? ` "${u.name}"` : ''}${u.default ? ' [default]' : ''} (${u.source})`);
          this.log.info(`Outdoor units: ${ids.join(', ') || 'none listed'}; station default: ${this.defaultUnit || 'unknown'}.`);
          this.log.info(`Outdoor unit used for the door and the live view: ${this.preferredUnit() || 'station default'} (${this.preferredUnitReason}).`);
          const video = this.capabilities && this.capabilities.capabilities && this.capabilities.capabilities.video;
          if (video === false) {
            this.log.warn('The agent reports video as disabled; set up video in Home Assistant first.');
          }
        }
        for (const unit of this.units) {
          if (unit.door && typeof unit.door === 'object' && unit.door.state) {
            this.setDoorContact(unit.id, unit.door.state === 'open');
          }
        }
        return;
      } catch (err) {
        if (initial) {
          this.log.warn(`Could not read the station (${err.message}); retrying.`);
          await delay(3000);
        } else {
          this.log.debug(`Discovery failed: ${err.message}`);
        }
      }
    }
  }

  /**
   * Which outdoor unit the door button and the live view use when no call
   * tells otherwise. Order: the configured unit; the only unit the station
   * has; the unit whose caller frame named it on the last ring (learned, so
   * a door at 21 instead of the usual 20 is found by itself); the station's
   * default unit (conf.xml p_default).
   */
  preferredUnit() {
    const configured = String(this.config.unit || '').trim();
    if (configured) {
      this.preferredUnitReason = 'configured';
      return configured;
    }
    const known = new Set(this.units.map((u) => u.id));
    if (this.units.length === 1) {
      this.preferredUnitReason = 'the only outdoor unit';
      return this.units[0].id;
    }
    if (this.state.learnedUnit && (known.size === 0 || known.has(this.state.learnedUnit))) {
      this.preferredUnitReason = 'learned from the last ring';
      return this.state.learnedUnit;
    }
    if (this.defaultUnit) {
      this.preferredUnitReason = 'station default';
      return this.defaultUnit;
    }
    this.preferredUnitReason = 'none known yet';
    return null;
  }

  activeRing() {
    const ring = this.ring;
    if (!ring || ring.state === 'ended') {
      return null;
    }
    // The station gives up after 90 s without an answer, 180 s after one.
    const limit = ring.state === 'answered' ? 200000 : 95000;
    if (Date.now() - ring.at > limit) {
      return null;
    }
    return ring;
  }

  // ---------------------------------------------------------------- events
  onRing({ callId, pressSeq, unit }) {
    // Ring HomeKit first: every millisecond counts here.
    if (this.doorbellController) {
      this.doorbellController.ringDoorbell();
    }
    this.log.info(`Ding dong${unit ? ` (outdoor unit ${unit})` : ''}.`);
    if (this.ring && this.ring.simulated) {
      // Someone is really at the door: the simulation gives way.
      this.log.info('A real ring replaces the simulated one.');
      clearTimeout(this.simTimer);
      this.setSimSwitch(false);
      this.ring = null;
    }
    if (!this.ring || this.ring.callId !== callId) {
      this.ring = { callId, pressSeq, unit, state: 'ringing', at: Date.now(), answeredByUs: false };
    } else {
      this.ring.pressSeq = pressSeq;
      this.ring.at = Date.now();
      if (unit) {
        this.ring.unit = unit;
      }
    }
    if (this.delegate) {
      this.delegate.prefetchRingSnapshot();
    }
    if (this.recordingDelegate) {
      this.recordingDelegate.eventStarted();
    }
    this.setMotion(true);
    this.scheduleMotionEnd(this.motionSeconds * 1000);
  }

  setMotion(detected) {
    if (!this.motionService) {
      return;
    }
    const { Characteristic } = this.hap;
    if (this.motionDetected !== detected) {
      this.motionDetected = detected;
      this.log.debug(`Motion ${detected ? 'detected' : 'cleared'}.`);
    }
    this.motionService.updateCharacteristic(Characteristic.MotionDetected, detected);
  }

  scheduleMotionEnd(ms) {
    clearTimeout(this.motionTimer);
    this.motionTimer = setTimeout(() => {
      this.setMotion(false);
      if (this.recordingDelegate) {
        this.recordingDelegate.eventEnded();
      }
    }, ms);
  }

  onUnit({ callId, unit, attribution }) {
    if (this.ring && this.ring.callId === callId) {
      this.ring.unit = unit;
    }
    // Learn only from a caller frame: a "default_fallback" names the
    // station's default unit, which is exactly what may be wrong.
    if (unit && attribution === 'caller_frame' && this.state.learnedUnit !== unit) {
      this.state.learnedUnit = unit;
      this.saveState();
      this.log.info(`Learned outdoor unit ${unit} from the ring.`);
    }
  }

  // ------------------------------------------------------------- accessory
  publishDoorbell() {
    const { Service, Characteristic, Categories } = this.hap;
    const deviceId = (this.capabilities && this.capabilities.device && this.capabilities.device.id) || this.host;
    const uuid = this.hap.uuid.generate(`${PLUGIN_NAME}:${deviceId}`);
    const accessory = new this.api.platformAccessory(this.name, uuid, Categories.VIDEO_DOORBELL);
    this.accessory = accessory;

    const device = (this.capabilities && this.capabilities.device) || {};
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'BTicino')
      .setCharacteristic(Characteristic.Model, `Classe 300X ${device.article || ''}`.trim())
      .setCharacteristic(Characteristic.SerialNumber, String(device.id || this.host))
      .setCharacteristic(Characteristic.FirmwareRevision, String(device.firmware || '1.0.0').replace(/[^0-9.]/g, '') || '1.0.0');

    if (this.motionSensor) {
      // Linked to the camera: HomeKit Secure Video needs it. It shows motion
      // only while someone is at the door (from the press of the bell).
      this.motionService = accessory.addService(Service.MotionSensor, 'Timbre', 'ring-motion');
      this.setConfiguredName(this.motionService, 'Timbre');
      this.motionService.getCharacteristic(Characteristic.MotionDetected).onGet(() => Boolean(this.motionDetected));
      this.motionDetected = false;
    }
    if (this.recording) {
      if (!this.motionService) {
        this.log.warn('HomeKit Secure Video needs the motion sensor; recording is off.');
      } else {
        this.recordingDelegate = new RecordingDelegate(this);
      }
    }
    this.delegate = new StreamingDelegate(this);
    this.doorbellController = this.delegate.createController({
      motionService: this.motionService,
      recordingDelegate: this.recordingDelegate,
    });
    accessory.configureController(this.doorbellController);

    // Main door: shown as the unlock button inside the doorbell's live view.
    this.addLock(accessory, {
      subtype: 'door',
      name: this.config.doorName || 'Puerta',
      unlock: () => this.unlockMainDoor(),
    });

    // One more lock per further outdoor unit, if wanted.
    if (this.config.exposeAllUnits) {
      for (const unit of this.units) {
        this.addLock(accessory, {
          subtype: `unit-${unit.id}`,
          name: unit.name || `Puerta ${unit.id}`,
          unlock: () => this.unlockUnit(unit.id),
        });
      }
    }

    if (this.config.stairLight) {
      const service = accessory.addService(Service.Switch, this.config.stairLightName || 'Luz escalera', 'stair-light');
      this.setConfiguredName(service, this.config.stairLightName || 'Luz escalera');
      service.getCharacteristic(Characteristic.On)
        .onGet(() => false)
        .onSet(async (value) => {
          if (!value) {
            return;
          }
          try {
            await this.client.stairLight(this.config.stairLightAddress || undefined);
          } catch (err) {
            this.log.error(`Stair light: ${err.message}`);
          }
          setTimeout(() => service.updateCharacteristic(Characteristic.On, false), 1000);
        });
    }

    if (this.simulateRingSwitch) {
      const name = this.config.simulateRingName || 'Simular timbre';
      const service = accessory.addService(Service.Switch, name, 'simulate-ring');
      this.setConfiguredName(service, name);
      this.simService = service;
      service.getCharacteristic(Characteristic.On)
        .onGet(() => Boolean(this.ring && this.ring.simulated && this.activeRing()))
        .onSet((value) => {
          if (value) {
            this.simulateRing().catch((err) => this.log.error(`Simulated ring: ${err.message}`));
          } else {
            this.endSimulation('switched off');
          }
        });
    }

    if (this.config.doorContacts !== false) {
      this.contactServices = new Map();
      for (const unit of this.units) {
        if (unit.door && typeof unit.door === 'object') {
          const name = `${unit.name || `Puerta ${unit.id}`} contacto`;
          const service = accessory.addService(Service.ContactSensor, name, `contact-${unit.id}`);
          this.setConfiguredName(service, name);
          this.contactServices.set(unit.id, service);
          if (unit.door.state) {
            this.setDoorContact(unit.id, unit.door.state === 'open');
          }
        }
      }
    }

    this.api.publishExternalAccessories(PLUGIN_NAME, [accessory]);
    this.log.info(`Published "${this.name}". Add it in the Home app with the Homebridge PIN (it is a separate accessory).`);
  }

  setConfiguredName(service, name) {
    const { Characteristic } = this.hap;
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    service.setCharacteristic(Characteristic.ConfiguredName, name);
  }

  addLock(accessory, { subtype, name, unlock }) {
    const { Service, Characteristic } = this.hap;
    const service = accessory.addService(Service.LockMechanism, name, subtype);
    this.setConfiguredName(service, name);
    const SECURED = Characteristic.LockCurrentState.SECURED;
    const UNSECURED = Characteristic.LockCurrentState.UNSECURED;
    let current = SECURED;
    let target = Characteristic.LockTargetState.SECURED;
    let timer = null;
    service.getCharacteristic(Characteristic.LockCurrentState).onGet(() => current);
    service.getCharacteristic(Characteristic.LockTargetState)
      .onGet(() => target)
      .onSet(async (value) => {
        if (value !== Characteristic.LockTargetState.UNSECURED) {
          target = value;
          return;
        }
        target = value;
        try {
          await unlock();
        } catch (err) {
          this.log.error(`Could not open "${name}": ${err.message}`);
          target = Characteristic.LockTargetState.SECURED;
          setTimeout(() => service.updateCharacteristic(Characteristic.LockTargetState, target), 200);
          throw new this.api.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        current = UNSECURED;
        service.updateCharacteristic(Characteristic.LockCurrentState, current);
        clearTimeout(timer);
        timer = setTimeout(() => {
          target = Characteristic.LockTargetState.SECURED;
          current = SECURED;
          service.updateCharacteristic(Characteristic.LockTargetState, target);
          service.updateCharacteristic(Characteristic.LockCurrentState, current);
        }, this.unlockResetSeconds * 1000);
      });
    return service;
  }

  setDoorContact(unitId, open) {
    if (!this.contactServices) {
      return;
    }
    const service = this.contactServices.get(unitId);
    if (!service) {
      return;
    }
    const { Characteristic } = this.hap;
    service.updateCharacteristic(
      Characteristic.ContactSensorState,
      open ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED : Characteristic.ContactSensorState.CONTACT_DETECTED,
    );
  }

  // ------------------------------------------------------------ simulation
  /**
   * Plays a ring without anyone pressing the bell: HomeKit gets the doorbell
   * event, the motion sensor, a snapshot and the recording, and the live
   * view works, all from the real outdoor camera, which is switched on as an
   * on-demand view. No call is made, so nothing is answered or hung up, and
   * the door opens only if asked to, as usual.
   */
  async simulateRing() {
    const current = this.activeRing();
    if (current && !current.simulated) {
      this.log.warn('A real call is running; no simulated ring.');
      this.setSimSwitch(false);
      return;
    }
    if (current) {
      return; // already playing
    }
    const unit = this.preferredUnit();
    const ring = { callId: `sim-${Date.now()}`, pressSeq: 1, unit, state: 'ringing', at: Date.now(), answeredByUs: false, simulated: true };
    this.ring = ring;
    this.setSimSwitch(true);
    this.log.info(`Simulated ring (outdoor unit ${unit || 'default'}) for ${this.simulateSeconds} s: switching the camera on.`);
    try {
      await this.client.activateVideo({ audio: true, unit: unit || undefined });
    } catch (err) {
      if (unit && err.status === 409 && /unit_video_unsupported|unknown_unit/.test(err.code || '')) {
        await this.client.activateVideo({ audio: true });
      } else {
        this.log.error(`Simulated ring: the camera did not start (${err.message}).`);
        if (this.ring === ring) {
          this.ring = null;
        }
        this.setSimSwitch(false);
        return;
      }
    }
    if (this.ring !== ring) {
      return; // a real ring came in meanwhile
    }
    if (this.doorbellController) {
      this.doorbellController.ringDoorbell();
    }
    this.log.info('Ding dong (simulated).');
    // The recording first: it writes the picture of the simulated ring.
    const recording = this.recordingDelegate ? this.recordingDelegate.eventStarted() : null;
    if (this.delegate) {
      this.delegate.prefetchRingSnapshot();
    }
    // The camera of an on-demand view takes a moment to start. "Motion" makes
    // the home hub ask for the recording, and it gives up when no video comes
    // within 5 s: so tell it once the video is there (at most 4 s later).
    if (recording) {
      await recording.waitForInit(4000);
      if (this.ring !== ring || ring.state === 'ended') {
        return;
      }
    }
    this.setMotion(true);
    this.scheduleMotionEnd(this.motionSeconds * 1000);
    clearTimeout(this.simTimer);
    this.simTimer = setTimeout(() => this.endSimulation('time is up'), this.simulateSeconds * 1000);
  }

  endSimulation(reason) {
    const ring = this.ring;
    clearTimeout(this.simTimer);
    this.setSimSwitch(false);
    if (!ring || !ring.simulated || ring.state === 'ended') {
      return;
    }
    ring.state = 'ended';
    ring.endedAt = Date.now();
    this.log.info(`Simulated ring over (${reason}).`);
    if (this.recordingDelegate) {
      this.recordingDelegate.callEnded();
    }
    this.scheduleMotionEnd(Math.max(0, ring.at + 10000 - Date.now()));
    // A live view still open keeps the camera; it switches it off itself.
    if (!(this.delegate && this.delegate.hasViewSessions())) {
      this.client.stopVideo().catch((err) => this.log.debug(`Stop view: ${err.message}`));
    }
  }

  setSimSwitch(on) {
    if (this.simService) {
      this.simService.updateCharacteristic(this.hap.Characteristic.On, on);
    }
  }

  // --------------------------------------------------------------- actions
  /** Opens the door of the caller during a call, else of the preferred unit. */
  async unlockMainDoor() {
    const recent = this.ring && this.ring.endedAt && Date.now() - this.ring.endedAt < 55000;
    const ring = this.activeRing() || (recent ? this.ring : null);
    if (ring && !ring.simulated) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await this.client.unlockUnit('current', ring.callId);
          this.log.info(`Door of outdoor unit ${result.unit || ring.unit || '?'} opened (call).`);
          return;
        } catch (err) {
          if (err.status === 409 && err.code === 'call_unit_pending') {
            await delay(Math.min(1000, Number(err.body && err.body.retry_after_ms) || 500));
            continue;
          }
          this.log.debug(`Unlock for the call failed (${err.code || err.message}); opening the preferred door.`);
          break;
        }
      }
    }
    const unit = this.preferredUnit();
    if (unit) {
      try {
        await this.unlockUnit(unit);
        return;
      } catch (err) {
        if (!(err.status === 404)) {
          throw err;
        }
        this.log.warn(`Outdoor unit ${unit} is unknown to the agent; using the station's default lock.`);
      }
    }
    const result = await this.client.unlockDefaultLock();
    this.log.info(`Door opened (${result.lock_where || 'default lock'}).`);
  }

  async unlockUnit(unitId) {
    const result = await this.client.unlockUnit(unitId);
    this.log.info(`Door of outdoor unit ${result.unit || unitId} opened.`);
    return result;
  }
}

module.exports = { BticinoC300XPlatform, PLUGIN_NAME, PLATFORM_NAME };
