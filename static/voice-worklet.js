/*
 * Microphone capture for voice chat.
 * Runs on the audio thread: downsamples the mic to 16 kHz mono and
 * posts 40 ms frames (640 samples) to the page, which sends them to
 * the game server over the existing WebSocket.
 */

const TARGET_RATE = 16000;
const FRAME_SAMPLES = 640;

class VoiceCaptureProcessor extends AudioWorkletProcessor {
    constructor() {
        super();

        // `sampleRate` is the AudioContext rate (usually 48000 or 44100).
        this.step = sampleRate / TARGET_RATE;
        this.position = 0;
        this.sum = 0;
        this.count = 0;
        this.frame = new Float32Array(FRAME_SAMPLES);
        this.filled = 0;
    }

    process(inputs) {
        const channel = inputs[0] && inputs[0][0];

        if (!channel) return true;

        for (let i = 0; i < channel.length; i++) {
            // Average the input samples that fall into each output sample
            // (a simple low-pass + decimate).
            this.sum += channel[i];
            this.count += 1;
            this.position += 1;

            if (this.position >= this.step) {
                this.position -= this.step;
                this.frame[this.filled++] = this.sum / this.count;
                this.sum = 0;
                this.count = 0;

                if (this.filled === FRAME_SAMPLES) {
                    this.port.postMessage(this.frame.slice(0));
                    this.filled = 0;
                }
            }
        }

        return true;
    }
}

registerProcessor("voice-capture", VoiceCaptureProcessor);
