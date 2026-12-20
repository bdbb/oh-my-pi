/** Dictation records at the viewer that requested it, but runs the recognizer here. */
import { nativeTspConnection } from "@oh-my-pi/pi-tui";
import type { TspAudioEndpoints, TspConnection } from "@oh-my-pi/pi-tui/native/connection";
import { type MicrophoneAudio, openMicrophone } from "../utils/microphone";

const RATE = 16_000;
const FEATURE = "mic-stream";
const OPEN_MS = 20_000;
const DRAIN_MS = 2_000;

export interface CaptureHandle {
	/** Remote capture delivers all audio preceding the close reply before resolving. */
	stop(): void | Promise<void>;
}

export type CaptureFactory = (onAudio: MicrophoneAudio, signal: AbortSignal) => Promise<CaptureHandle>;
type Link = Pick<TspConnection, "confirmation" | "hasFeature" | "sendJson" | "onEvent" | "onReply" | "onClosing"> & {
	audioEndpoints(): TspAudioEndpoints | undefined;
};

/** Pin the origin before model preflight. Never retry a failed remote recording in another room. */
export function dictationCapture(current: () => Link | undefined = nativeTspConnection): CaptureFactory {
	const link = current();
	if (!link) return openMicrophone;
	const state = link.audioEndpoints();
	// Before the first endpoint report we cannot attribute this gesture, even if a viewer appears during preflight.
	if (!state && (link.confirmation !== "confirmed" || link.hasFeature(FEATURE) || link.hasFeature("live-audio"))) {
		return async (_onAudio, signal) => {
			signal.throwIfAborted();
			throw new Error("Tern was still connecting when dictation started. Try dictating again.");
		};
	}
	if (!state?.remote && !state?.active) {
		return (onAudio, signal) => {
			signal.throwIfAborted();
			const latest = link.audioEndpoints();
			if (link !== current() || latest?.active || latest?.remote) {
				return Promise.reject(new Error("The active Tern viewer changed. Try dictating again."));
			}
			return openMicrophone(onAudio, signal);
		};
	}
	const endpoint = state.active;
	return (onAudio, signal) => {
		signal.throwIfAborted();
		if (!endpoint || link !== current() || !available(link, endpoint)) {
			return Promise.reject(
				new Error(
					"The active Tern viewer cannot stream its microphone. Check the connection and update Tern on both machines.",
				),
			);
		}
		return openStream(link, endpoint, onAudio, signal);
	};
}

function available(link: Link, endpoint: string): boolean {
	const state = link.audioEndpoints();
	return (
		link.hasFeature(FEATURE) && state?.active === endpoint && state.endpoints.some(e => e.id === endpoint && e.mic)
	);
}

/** One pair of subscriptions per utterance, never a process-wide listener or audio buffer. */
function openStream(
	link: Link,
	endpoint: string,
	onAudio: MicrophoneAudio,
	signal: AbortSignal,
): Promise<CaptureHandle> {
	const stream = crypto.randomUUID();
	const opening = Promise.withResolvers<CaptureHandle>();
	const closed = Promise.withResolvers<void>();
	let phase: "opening" | "recording" | "closing" | "closed" = "opening";
	let ready = false;
	let timer: NodeJS.Timeout;
	const close = () => link.sendJson("q", { q: "mic-close", stream });
	function finish(error?: Error, cancel = false): void {
		if (phase === "closed") return;
		const previous = phase;
		phase = "closed";
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
		offEvent();
		offReply();
		closed.resolve();
		offClosing();
		if (error) {
			if (previous === "opening") opening.reject(error);
			else if (previous === "recording") {
				if (ready) onAudio(error, new Float32Array());
				else queueMicrotask(() => onAudio(error, new Float32Array()));
			}
		}
		if (cancel && previous !== "closing") close();
	}
	function abort(): void {
		finish(
			signal.reason instanceof Error ? signal.reason : new DOMException("Dictation cancelled", "AbortError"),
			true,
		);
	}
	function stop(): Promise<void> {
		if (phase === "recording") {
			phase = "closing";
			timer = setTimeout(() => finish(), DRAIN_MS);
			close();
		}
		return closed.promise;
	}
	const offClosing = link.onClosing(() => finish(new Error("The Tern connection closed"), true));
	const offReply = link.onReply(reply => {
		if (reply.r === "mic-close" && reply.stream === stream && phase === "closing") finish();
		if (reply.r !== "mic-open" || reply.stream !== stream || phase !== "opening") return;
		if (reply.error) return finish(new Error(reply.error));
		if (reply.rate !== RATE) return finish(new Error("Unexpected remote microphone sample rate"), true);
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
		phase = "recording";
		opening.resolve({ stop });
		// One stdin read can contain this reply and the first packet. Let the
		// caller attach its recorder before dispatching such a packet.
		queueMicrotask(() => {
			ready = true;
		});
	});
	const offEvent = link.onEvent(event => {
		if ((event.ev === "audio-endpoints" || event.ev === "features") && !available(link, endpoint)) {
			return finish(new Error("The recording viewer is no longer available"), true);
		}
		if (event.ev === "mic-ended" && event.stream === stream) return finish(new Error(event.error));
		if (event.ev !== "mic-audio" || event.stream !== stream || phase === "opening") return;
		const pcm = Buffer.from(event.pcm, "base64");
		if (!pcm.length || pcm.length % 2 !== 0 || pcm.length > RATE / 10) {
			return finish(new Error("Invalid remote microphone audio"), true);
		}
		const samples = new Float32Array(pcm.length / 2);
		for (let i = 0; i < samples.length; ++i) samples[i] = pcm.readInt16LE(2 * i) / 32768;
		if (ready) onAudio(null, samples);
		else
			queueMicrotask(() => {
				if (phase !== "closed") onAudio(null, samples);
			});
	});
	signal.addEventListener("abort", abort, { once: true });
	timer = setTimeout(() => finish(new Error("The Tern viewer did not answer mic-open"), true), OPEN_MS);
	link.sendJson("q", { q: "mic-open", stream, endpoint, rate: RATE });
	return opening.promise;
}
