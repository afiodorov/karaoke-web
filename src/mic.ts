// Microphone capture and pitch detection on the main thread.

import workletUrl from './pitch-processor.ts?worker&url';
import { micClosed, micOpened, micOpening } from './ios-audio';   // ios-audio hack
import type { PcmMessage, PitchMessage, PitchSource } from './types';

export interface MicOptions {
  deviceId?: string;
  echoCancellation?: boolean;
  threshold?: number;
  /** Foldback: how much of this microphone to put back through the speakers,
   *  0 for none. */
  monitor?: number;
}

export class Mic implements PitchSource {
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private monitorGain: GainNode | null = null;
  private tone = -1;
  private toneAbs = -1;
  private lastValidAt = 0;

  volume = 0;

  /** Raw input, while `record` is on: the samples, and the microphone
   *  context's time of the first one. */
  private pcmListener: ((pcm: Float32Array, at: number) => void) | null = null;

  static async devices(): Promise<MediaDeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((device) => device.kind === 'audioinput');
  }

  async start({
    deviceId, echoCancellation = true, threshold = 0.05, monitor = 0,
  }: MicOptions = {}): Promise<this> {
    const audio: MediaTrackConstraints = {
      echoCancellation,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    };
    micOpening();                                   // ios-audio hack
    if (deviceId) {
      audio.deviceId = { exact: deviceId };
      this.stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    } else {
      this.stream = await this.systemDefault(audio);
    }
    micOpened();                                    // ios-audio hack

    // Everything past here can still fail — a 404 on the worklet chunk after a
    // deploy, say. Without this the tracks stay live and unreachable, and the
    // browser's recording indicator stays lit for the rest of the session.
    try {
      await this.connect(threshold, monitor);
    } catch (error) {
      this.stop();
      throw error;
    }
    return this;
  }

  /**
   * The stream from whatever the operating system currently calls the default
   * input.
   *
   * Asking with no deviceId at all does NOT do this: Chrome remembers a device
   * per site and keeps handing that one over, so plugging in a USB microphone
   * and selecting it in macOS Sound settings changes nothing. Chrome exposes a
   * pseudo-device with the id "default" that does track the system, and only
   * an `exact` constraint is strong enough to override its remembered choice —
   * `ideal` loses to it. Browsers without that pseudo-device reject `exact`
   * with OverconstrainedError, so fall back to an unconstrained request there.
   */
  private async systemDefault(audio: MediaTrackConstraints): Promise<MediaStream> {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...audio, deviceId: { exact: 'default' } },
        video: false,
      });
    } catch (error) {
      // A refused permission must still reach the caller; only a missing
      // pseudo-device is worth retrying.
      if (!(error instanceof Error) || error.name !== 'OverconstrainedError') throw error;
      return navigator.mediaDevices.getUserMedia({ audio, video: false });
    }
  }

  private get track(): MediaStreamTrack | undefined {
    return this.stream?.getAudioTracks()[0];
  }

  /** What the browser calls the microphone actually in use, once started. */
  get label(): string {
    return this.track?.label ?? '';
  }

  /**
   * Whether the browser is really cancelling the echo, which is not always
   * what was asked for: a device or a driver can refuse the constraint and
   * getUserMedia says nothing about it — the stream simply arrives
   * unprocessed, and the setting sits there ticked and inert. null when the
   * browser will not say.
   */
  get cancellingEcho(): boolean | null {
    const applied = this.track?.getSettings().echoCancellation;
    return typeof applied === 'boolean' ? applied : null;
  }

  /** Whether this microphone can cancel echo at all, when the browser says. */
  get canCancelEcho(): boolean | null {
    const able = this.track?.getCapabilities?.().echoCancellation;
    return able ? able.includes(true) : null;
  }

  private async connect(threshold: number, monitor: number): Promise<void> {
    if (!this.stream) throw new Error('no microphone stream');
    this.context = new AudioContext();
    await this.context.audioWorklet.addModule(workletUrl);
    const source = this.context.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.context, 'pitch-processor', { numberOfOutputs: 1 });
    this.node.port.postMessage({ threshold });
    this.node.port.onmessage = (event: MessageEvent<PitchMessage | PcmMessage>) => {
      const message = event.data;
      if ('pcm' in message) {
        this.pcmListener?.(message.pcm, message.at);
        return;
      }
      this.volume = message.volume;
      if (message.valid) {
        this.tone = message.tone;
        this.toneAbs = message.toneAbs;
        this.lastValidAt = performance.now();
      }
    };

    // A worklet only runs while connected to the graph, and a zero gain keeps
    // the microphone out of the speakers, which would feed back.
    const silence = this.context.createGain();
    silence.gain.value = 0;
    source.connect(this.node).connect(silence).connect(this.context.destination);

    // Foldback — the singer's own voice in the speakers — is its own branch
    // off the source, NOT that gain turned up: `PitchProcessor.process`
    // reads its input and never writes an output, so the worklet's side of
    // the graph carries silence however far it is opened.
    this.monitorGain = this.context.createGain();
    this.monitorGain.gain.value = monitor;
    source.connect(this.monitorGain).connect(this.context.destination);
  }

  /** Hand every sample this microphone hears to `listener`, or stop. */
  record(listener: ((pcm: Float32Array, at: number) => void) | null): void {
    this.pcmListener = listener;
    this.node?.port.postMessage({ record: listener !== null });
  }

  /** The microphone context's clock, in seconds; 0 once stopped. */
  get contextTime(): number {
    return this.context?.currentTime ?? 0;
  }

  get sampleRate(): number {
    return this.context?.sampleRate ?? 48_000;
  }

  setThreshold(threshold: number): void {
    this.node?.port.postMessage({ threshold });
  }

  /** How much of this microphone goes back through the speakers. */
  setMonitor(level: number): void {
    if (!this.monitorGain || !this.context) return;
    // Ramped, not stepped: a jump in gain is a click in the speakers.
    this.monitorGain.gain.setTargetAtTime(level, this.context.currentTime, 0.02);
  }

  /**
   * Milliseconds between singing a note and hearing it back, as the browser
   * reckons it: the time already in the audio graph plus the time the output
   * device takes. Past about 30 ms a singer hears it as a slap, and Bluetooth
   * speakers are an order of magnitude worse than that. null when the browser
   * will not say.
   */
  get monitorDelay(): number | null {
    if (!this.context) return null;
    const output = (this.context as AudioContext & { outputLatency?: number }).outputLatency;
    if (typeof output !== 'number' || !Number.isFinite(output)) return null;
    return Math.round((this.context.baseLatency + output) * 1000);
  }

  currentTone(maxAgeMs = 120): number {
    if (this.tone < 0) return -1;
    return performance.now() - this.lastValidAt <= maxAgeMs ? this.tone : -1;
  }

  currentToneAbs(maxAgeMs = 120): number {
    if (this.toneAbs < 0) return -1;
    return performance.now() - this.lastValidAt <= maxAgeMs ? this.toneAbs : -1;
  }

  stop(): void {
    this.pcmListener = null;
    this.monitorGain = null;
    const wasOpen = this.stream !== null;
    this.stream?.getTracks().forEach((track) => track.stop());
    if (wasOpen) micClosed();                       // ios-audio hack
    void this.context?.close();
    this.context = null;
    this.stream = null;
    this.node = null;
  }
}
